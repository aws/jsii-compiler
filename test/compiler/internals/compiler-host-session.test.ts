import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { CompilerHost } from '../../../src/compiler-host';
import { compileJsiiForTest } from '../../../src/helpers';

// The session with the TypeScript 7 process. Compiling a project is what drives it (opening it, the program and the
// checker, the types of nodes, closing it): that is what the first test does. The others use the host directly, for
// what no project makes happen: a process that does not answer, and what only the language server asks for.

let projectRoot: string;
let host: CompilerHost | undefined;

beforeEach(() => {
  projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jsii-compiler-host-'));
  fs.writeFileSync(
    path.join(projectRoot, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { target: 'es2022', module: 'node20', strict: true }, include: ['*.ts'] }),
  );
  fs.writeFileSync(path.join(projectRoot, 'a.ts'), 'export class A { public readonly x = 1; }\nexport const b = 2;\n');
});

afterEach(() => {
  host?.close();
  host = undefined;
  delete process.env.JSII_TS7_TIMING;
  fs.rmSync(projectRoot, { recursive: true, force: true });
});

test('compiling a project reports the requests to the TypeScript process when asked to', () => {
  process.env.JSII_TS7_TIMING = '1';
  const result = compileJsiiForTest('export class A {}\nexport interface IB { readonly x: string; }');
  expect(Object.keys(result.assembly.types ?? {})).toEqual(['testpkg.A', 'testpkg.IB']);
});

// Direct: a project the host did not open is only asked for by a host that was given another configuration.
test('fails when the configuration is not a project it opened', () => {
  host = CompilerHost.open(projectRoot);
  (host as any).tsconfigPath = path.join(projectRoot, 'other.json');
  expect(() => host!.getProject()).toThrow(`TypeScript project not found for ${path.join(projectRoot, 'other.json')}`);
});

// Direct: the assembler only asks for the types of nodes that have an id.
test('passes on nodes that have no id to the checker', () => {
  host = CompilerHost.open(projectRoot);
  const { checker } = host.getProject();
  expect(() => checker.getTypeAtLocation({})).toThrow();
  expect(() => checker.getTypeAtLocation([{}])).toThrow();
});

// Direct: the process answering with an error is not something a project makes happen.
test('has no timing when its process cannot tell', () => {
  host = CompilerHost.open(projectRoot);
  const real = (host as any).api;
  (host as any).api = {
    getTimingInfo: () => {
      throw new Error('gone');
    },
  };
  expect(host.getTimingInfo()).toBeUndefined();
  (host as any).api = real;
});

// Direct: a process that is gone (it exited, or its pipe is closed) is not something a project makes happen.
test('closes when the snapshot and the process cannot be closed any more', () => {
  host = CompilerHost.open(projectRoot);
  const gone = () => {
    throw new Error('EPIPE');
  };
  const real = { snapshot: (host as any).snapshot, api: (host as any).api };
  (host as any).snapshot = { dispose: gone };
  (host as any).api = { close: gone };
  expect(() => host!.close()).not.toThrow();
  // Close the real ones, so the process does not outlive the test.
  real.snapshot.dispose();
  real.api.close();
});

// Direct: only the jsii language server changes the files of an open project.
test('reads the text of an overlay instead of the disk, and the disk again once the overlay is gone', () => {
  host = CompilerHost.open(projectRoot);
  const file = path.join(projectRoot, 'a.ts');
  const textOf = () => host!.getProject().program.getSourceFile(file)?.text;
  expect(textOf()).toContain('class A');

  host.update({ [file]: 'export class Edited {}\n' }, [file]);
  expect(textOf()).toBe('export class Edited {}\n');

  fs.writeFileSync(file, 'export class OnDisk {}\n');
  host.update({}, [file]);
  expect(textOf()).toBe('export class OnDisk {}\n');
});

// Direct: only the jsii language server asks which files use a declaration.
test('finds the files that refer to a declaration', () => {
  fs.writeFileSync(path.join(projectRoot, 'c.ts'), "import { A } from './a';\nexport const c = new A();\n");
  host = CompilerHost.open(projectRoot);
  const declaration = host.getProject().program.getSourceFile(path.join(projectRoot, 'a.ts')).statements[0];
  const files = host.filesReferring(declaration.name).map((f) => path.basename(f));
  expect([...new Set(files)].sort()).toEqual(['a.ts', 'c.ts']);
});
