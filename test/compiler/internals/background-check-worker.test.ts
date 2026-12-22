import * as fs from 'node:fs';
import * as nodeModule from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { MessageChannel, receiveMessageOnPort } from 'node:worker_threads';
import * as zlib from 'node:zlib';
import * as spec from '@jsii/spec';

import { resolveTypeScript7PackageDir } from '../../../src/compiler-host';
import { DiagnosticCategory } from '../../../src/diagnostic';
import { fingerprint } from '../../../src/fingerprint';

// Jest does not report the code that runs in a worker thread. These tests run the worker's code in this thread
// instead: the module starts its work when it is loaded with the data of a worker, and posts its results on the port.

/** `createRequire` of Node's own `Module` (jest hands out a subclass whose loader cannot load ES modules). */
function nodeCreateRequire(filename: string): NodeJS.Require {
  let real: any = (nodeModule as any).Module ?? nodeModule;
  while (typeof Object.getPrototypeOf(real)?.createRequire === 'function') {
    real = Object.getPrototypeOf(real);
  }
  return real.createRequire(filename);
}

let projectRoot: string;

beforeEach(() => {
  projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jsii-worker-'));
  fs.writeFileSync(
    path.join(projectRoot, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { target: 'es2022', module: 'node20', strict: true, outDir: 'out', rootDir: '.' },
    }),
  );
});

afterEach(() => {
  fs.rmSync(projectRoot, { recursive: true, force: true });
});

/** Run the worker's code, and return what it posted (the result first, then the parsed `.js` files). */
function runWorker(
  options: {
    noEmitOnError?: boolean;
    packageDir?: string;
    stopParsing?: boolean;
    keepPort?: boolean;
    sourceFiles?: string[];
  } = {},
) {
  const done = new Int32Array(new SharedArrayBuffer(16));
  if (options.stopParsing) {
    Atomics.store(done, 2, 1);
  }
  const { port1, port2 } = new MessageChannel();
  const { port1: docs1, port2: docs2 } = new MessageChannel();
  const workerData = {
    kind: 'jsii-background-check',
    packageDir: options.packageDir ?? resolveTypeScript7PackageDir(),
    projectRoot,
    tsconfigPath: path.join(projectRoot, 'tsconfig.json'),
    errorCategory: DiagnosticCategory.Error,
    categories: [
      DiagnosticCategory.Warning,
      DiagnosticCategory.Error,
      DiagnosticCategory.Suggestion,
      DiagnosticCategory.Message,
    ],
    noEmitOnError: options.noEmitOnError ?? true,
    sourceFiles: options.sourceFiles ?? [],
    done,
    port: port2,
    docs: docs2,
  };
  jest.isolateModules(() => {
    jest.doMock('node:worker_threads', () => ({
      ...jest.requireActual('node:worker_threads'),
      isMainThread: false,
      workerData,
    }));
    // Jest cannot load the TypeScript API (an ES module): node does.
    const apiFile = `${workerData.packageDir}/dist/api/sync/api.js`;
    if (fs.existsSync(apiFile)) {
      jest.doMock(apiFile, () => nodeCreateRequire(__filename)(apiFile));
    }
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('../../../src/background-check');
  });
  const messages: any[] = [];
  for (let next = receiveMessageOnPort(port1); next != null; next = receiveMessageOnPort(port1)) {
    messages.push(next.message);
  }
  const docs: any[] = [];
  for (let next = receiveMessageOnPort(docs1); next != null; next = receiveMessageOnPort(docs1)) {
    docs.push(next.message);
  }
  docs1.close();
  if (!options.keepPort) {
    port1.close();
  }
  return { messages, docs, done, port: port1 };
}

// Direct: jest cannot see code that runs in a worker thread, so the worker code is loaded in this thread.
test('checks and emits the project, then parses the emitted files that hold classes', () => {
  fs.writeFileSync(path.join(projectRoot, 'a.ts'), 'export class A {}\n');
  fs.writeFileSync(path.join(projectRoot, 'b.ts'), 'export const b = 1;\n');

  const { messages, done } = runWorker();

  const [result, ...parsed] = messages;
  expect(result.diagnostics).toEqual([]);
  expect(result.emit.emittedFiles).toEqual(
    expect.arrayContaining([expect.stringMatching(/a\.js$/), expect.stringMatching(/b\.js$/)]),
  );
  // Only the file with a class is parsed.
  expect(parsed).toEqual([
    expect.objectContaining({
      jsFile: path.join(projectRoot, 'out', 'a.js'),
      text: expect.stringContaining('class A'),
      jsClassIndices: [expect.any(Number)],
    }),
  ]);
  expect(Atomics.load(done, 0)).toBe(1);
  expect(Atomics.load(done, 1)).toBe(1);
});

// Direct: jest cannot see code that runs in a worker thread, so the worker code is loaded in this thread.
test('sends the doc comments of the source files, and skips a file it cannot read', () => {
  const file = path.join(projectRoot, 'a.ts');
  fs.writeFileSync(file, '/** Hello */\nexport class A {}\n');

  const { docs } = runWorker({ sourceFiles: [path.join(projectRoot, 'missing.ts'), file] });

  expect(docs).toEqual([
    {
      fileName: file,
      textLength: fs.readFileSync(file, 'utf8').length,
      comments: new Map([[0, { end: 12, comment: { text: 'Hello', tags: [] } }]]),
    },
  ]);
});

// Direct: jest cannot see code that runs in a worker thread, so the worker code is loaded in this thread.
test('does not parse the emitted files once it was told to stop', () => {
  fs.writeFileSync(path.join(projectRoot, 'a.ts'), 'export class A {}\n');

  const { messages } = runWorker({ stopParsing: true });

  expect(messages).toHaveLength(1);
  expect(messages[0].emit.emittedFiles).toEqual([expect.stringMatching(/a\.js$/)]);
});

// Direct: jest cannot see code that runs in a worker thread, so the worker code is loaded in this thread.
test('does not emit when errors skip the emit', () => {
  fs.writeFileSync(path.join(projectRoot, 'a.ts'), 'export const x: number = "a";\n');

  const { messages } = runWorker();

  expect(messages).toEqual([
    { diagnostics: [expect.objectContaining({ code: 2322, category: DiagnosticCategory.Error })] },
  ]);
});

// Direct: jest cannot see code that runs in a worker thread, so the worker code is loaded in this thread.
test('emits despite errors when they do not skip the emit', () => {
  fs.writeFileSync(path.join(projectRoot, 'a.ts'), 'export const x: number = "a";\n');

  const { messages } = runWorker({ noEmitOnError: false });

  expect(messages[0].diagnostics).toHaveLength(1);
  expect(messages[0].emit.emittedFiles).toEqual([expect.stringMatching(/a\.js$/)]);
});

// Direct: jest cannot see worker threads, and no project makes the worker fail to load TypeScript.
test('posts the error when the TypeScript package cannot be loaded', () => {
  const { messages, done } = runWorker({ packageDir: path.join(projectRoot, 'no-typescript-here') });

  expect(messages).toEqual([{ error: expect.stringContaining('no-typescript-here') }]);
  expect(Atomics.load(done, 0)).toBe(1);
});

// Direct: jest cannot see code that runs in a worker thread, so the worker code is loaded in this thread.
test.each([false, true])(
  'makes the files of an assembly with the text writeAssembly writes (compress: %s)',
  async (compress) => {
    fs.writeFileSync(path.join(projectRoot, 'a.ts'), 'export class A {}\n');
    const assembly = {
      name: 'testpkg',
      version: '1.0.0',
      submodules: { 'testpkg.sub': {} },
      types: {
        'testpkg.A': { kind: 'class', fqn: 'testpkg.A' },
        'testpkg.sub.B': { kind: 'class', fqn: 'testpkg.sub.B' },
      },
    };
    const { port, done } = runWorker({ keepPort: true });

    port.postMessage({ assembly, compress });
    const { assemblyFiles } = await new Promise<any>((resolve) => port.once('message', resolve));
    port.close();

    const expected = fs.mkdtempSync(path.join(os.tmpdir(), 'jsii-worker-expected-'));
    const made = fs.mkdtempSync(path.join(os.tmpdir(), 'jsii-worker-made-'));
    try {
      spec.writeAssembly(expected, fingerprint(structuredClone(assembly) as any), { compress });
      // The compressed file has one gzip member per submodule, so its text is compared, not its bytes.
      const textOf = (name: string, data: Uint8Array) =>
        (name.endsWith('.gz') ? zlib.gunzipSync(data) : Buffer.from(data)).toString('utf8');
      expect(assemblyFiles.map((f: any) => [f.name, textOf(f.name, f.data)])).toEqual(
        fs.readdirSync(expected).map((name) => [name, textOf(name, fs.readFileSync(path.join(expected, name)))]),
      );
      // @jsii/spec's reader reads all the gzip members.
      for (const file of assemblyFiles) {
        fs.writeFileSync(path.join(made, file.name), file.data);
      }
      expect(spec.loadAssemblyFromPath(made, false)).toEqual(spec.loadAssemblyFromPath(expected, false));
    } finally {
      fs.rmSync(expected, { recursive: true, force: true });
      fs.rmSync(made, { recursive: true, force: true });
    }
    expect(Atomics.load(done, 3)).toBe(1);
  },
);
