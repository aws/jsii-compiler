import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { compileJsiiForTest, JsiiDiagnostic } from '../../src';

// A project of 200 TypeScript files or more is type checked and emitted in a worker thread, with its own TypeScript 7
// process, while the build assembles it (src/background-check.ts). These tests build such projects.

// Under jest the worker runs the compiled `lib/background-check.js`, not the source: fail here when it is missing
// (the worker is then skipped silently). Build first.
// shortcut: a stale build is not detected (the build only rewrites a file whose content changed, so its date says little).
test('the compiled worker is there', () => {
  expect(fs.existsSync(path.resolve(__dirname, '../../lib/background-check.js'))).toBe(true);
});

const SOURCE = {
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
  'README.md': '# Test package',
};

/** 200 more files, which the index does not export: they make the project big enough for the background check. */
const FILLERS = Object.fromEntries(
  Array.from({ length: 200 }, (_, i) => [`filler/f${i}.ts`, `export class Filler${i} {}\n`]),
);

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsii-background-check-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a big project is checked and emitted', async () => {
  const result = await compileJsiiForTest({ ...SOURCE, ...FILLERS }, { compilationDirectory: dir });

  expect(Object.keys(result.assembly.types ?? {}).sort()).toEqual(['testpkg.A', 'testpkg.B', 'testpkg.C']);
  expect(fs.existsSync(path.join(dir, 'filler', 'f199.js'))).toBe(true);
});

test('the type errors of a big project are reported, and it is not emitted', async () => {
  const result = await compileJsiiForTest(
    { ...SOURCE, ...FILLERS, 'filler/f0.ts': 'export const x: number = "a";\n' },
    { compilationDirectory: dir, captureDiagnostics: true },
  );

  expect(result.type).toBe('failure');
  expect(result.diagnostics.filter((d) => !JsiiDiagnostic.isJsiiDiagnostic(d)).map((d) => d.code)).toEqual([2322]);
  expect(fs.existsSync(path.join(dir, 'filler', 'f1.js'))).toBe(false);
});

test('a big project with a type error is emitted when its tsconfig does not have noEmitOnError', async () => {
  const tsconfig = {
    compilerOptions: {
      target: 'es2022',
      module: 'node20',
      strict: true,
      declaration: true,
      lib: ['es2022'],
      noEmitOnError: false,
    },
    include: ['**/*.ts'],
    exclude: ['node_modules'],
  };
  const result = await compileJsiiForTest(
    {
      ...SOURCE,
      ...FILLERS,
      'filler/f0.ts': 'export const x: number = "a";\n',
      'tsconfig.json': JSON.stringify(tsconfig),
    },
    { compilationDirectory: dir, captureDiagnostics: true },
    { typeScriptConfig: 'tsconfig.json', validateTypeScriptConfig: 'off' as any },
  );

  expect(result.type).toBe('failure');
  expect(result.diagnostics.filter((d) => !JsiiDiagnostic.isJsiiDiagnostic(d)).map((d) => d.code)).toEqual([2322]);
  expect(fs.existsSync(path.join(dir, 'filler', 'f1.js'))).toBe(true);
});

test('the emitted files and the assembly are the same as for a small project', async () => {
  const small = await compileJsiiForTest(SOURCE, undefined, { addDeprecationWarnings: true });
  const big = await compileJsiiForTest({ ...SOURCE, ...FILLERS }, undefined, { addDeprecationWarnings: true });

  for (const file of Object.keys(small.files)) {
    expect([file, big.files[file]]).toEqual([file, small.files[file]]);
  }
  expect(big.assembly.types).toEqual(small.assembly.types);
});
