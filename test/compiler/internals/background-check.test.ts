import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { BackgroundCheck } from '../../../src/background-check';
import { DiagnosticCategory } from '../../../src/diagnostic';
import { compileJsiiForTest } from '../../../src/helpers';

// The background check as a build runs it is in test/compiler/background-check.test.ts. A build cannot make its worker
// fail, nor make the build wait for the parses of the worker: these tests do.

let projectRoot: string;

beforeEach(() => {
  projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jsii-background-check-'));
  fs.writeFileSync(
    path.join(projectRoot, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { target: 'es2022', module: 'node20', strict: true, outDir: 'out', rootDir: '.' },
    }),
  );
});

afterEach(() => {
  fs.rmSync(projectRoot, { recursive: true, force: true });
  jest.restoreAllMocks();
});

test('gives no result when the worker fails, so the build checks and emits in its own process', () => {
  fs.writeFileSync(path.join(projectRoot, 'a.ts'), 'export class A {}\n');

  const failing = BackgroundCheck.start({
    packageDir: path.join(projectRoot, 'no-typescript-here'),
    projectRoot,
    tsconfigPath: path.join(projectRoot, 'tsconfig.json'),
    errorCategory: DiagnosticCategory.Error,
    categories: [DiagnosticCategory.Error],
    noEmitOnError: true,
    sourceFiles: [],
  });

  expect(failing?.wait()).toBeUndefined();
  expect(fs.existsSync(path.join(projectRoot, 'out', 'a.js'))).toBe(false);
});

// The worker parses the emitted `.js` files after it posts its result, and the build takes a parse when it is there in
// time (src/emitter.ts, `parseEmittedJs`). Whether it is depends on how fast each thread is, so a build cannot be made
// to take it: the spy waits for each parse.
test('the emitted files are the same when the build takes the parse of the emitted JavaScript from the worker', () => {
  const source = {
    'index.ts': `
      export * from './other';
      /** @deprecated use B */
      export class A {
        /** @deprecated use B */
        public constructor(public readonly x: number) {}
      }
      export abstract class B {
        public method(a: A): string { return \`\${a.x}\`; }
      }
    `,
    'other.ts': `
      export class C { public static readonly y = 1; }
      export function f() { return class Anonymous {}; }
    `,
  };
  // 200 more files, which the index does not export: they make the project big enough for the background check.
  const fillers = Object.fromEntries(
    Array.from({ length: 200 }, (_, i) => [`filler/f${i}.ts`, `export class Filler${i} {}\n`]),
  );
  const inProcess = compileJsiiForTest(source, undefined, { addDeprecationWarnings: true });

  const parsedJs = (BackgroundCheck.prototype as any).parsedJs;
  const decoded: string[] = [];
  jest.spyOn(BackgroundCheck.prototype as any, 'parsedJs').mockImplementation(function (this: any, ...args: any[]) {
    const sleep = new Int32Array(new SharedArrayBuffer(4));
    for (let tries = 0; tries < 1_000; tries++) {
      const parsed = parsedJs.apply(this, args);
      if (parsed != null) {
        decoded.push(args[0]);
        return parsed;
      }
      Atomics.wait(sleep, 0, 0, 10);
    }
    return undefined;
  });
  const inBackground = compileJsiiForTest({ ...source, ...fillers }, undefined, { addDeprecationWarnings: true });

  expect(decoded).toEqual(
    expect.arrayContaining([expect.stringMatching(/index\.js$/), expect.stringMatching(/other\.js$/)]),
  );
  for (const file of Object.keys(inProcess.files)) {
    expect([file, inBackground.files[file]]).toEqual([file, inProcess.files[file]]);
  }
  expect(inBackground.assembly.types).toEqual(inProcess.assembly.types);
});
