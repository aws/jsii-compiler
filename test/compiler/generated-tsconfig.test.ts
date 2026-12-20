import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { compileJsiiForTest } from '../../src/helpers';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsii-generated-tsconfig-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Compiles a small project, and returns the tsconfig.json that jsii generated for it. */
async function generatedTsconfig(
  jsii: Record<string, unknown> = {},
  source = 'export class Klass {}',
  packageJson: Record<string, unknown> = {},
) {
  await compileJsiiForTest(source, { compilationDirectory: dir, packageJson: { ...packageJson, jsii } as any });
  return JSON.parse(fs.readFileSync(path.join(dir, 'tsconfig.json'), 'utf-8'));
}

describe('the generated tsconfig.json', () => {
  test('has the compiler options that jsii requires', async () => {
    expect((await generatedTsconfig()).compilerOptions).toMatchObject({
      declaration: true,
      strict: true,
      noEmitOnError: true,
      skipLibCheck: true,
      target: 'es2023',
      lib: ['es2023'],
      module: 'node20',
      esModuleInterop: true,
      noUnusedLocals: true,
      noUnusedParameters: true,
    });
  });

  test('includes all TypeScript files, and excludes node_modules', async () => {
    const tsconfig = await generatedTsconfig();

    expect(tsconfig.include).toEqual(['**/*.ts']);
    expect(tsconfig.exclude).toEqual(['node_modules']);
  });

  test('excludes the files of jsii.excludeTypescript', async () => {
    expect((await generatedTsconfig({ excludeTypescript: ['scripts/**', 'test/**'] })).exclude).toEqual([
      'node_modules',
      'scripts/**',
      'test/**',
    ]);
  });

  test('compiles into jsii.tsc.outDir, and leaves the compiled files out of the sources', async () => {
    const tsconfig = await generatedTsconfig({ tsc: { outDir: 'lib' } }, 'export class Klass {}', {
      main: 'lib/index.js',
      types: 'lib/index.d.ts',
    });

    expect(tsconfig.compilerOptions.outDir).toBe('lib');
    expect(tsconfig.exclude).toEqual(['node_modules', 'lib/**/*.ts']);
  });

  test('passes the optional jsii.tsc settings to TypeScript', async () => {
    expect(
      (
        await generatedTsconfig({
          tsc: {
            forceConsistentCasingInFileNames: true,
            noImplicitOverride: true,
            noPropertyAccessFromIndexSignature: true,
            noUncheckedIndexedAccess: true,
          },
        })
      ).compilerOptions,
    ).toMatchObject({
      forceConsistentCasingInFileNames: true,
      noImplicitOverride: true,
      noPropertyAccessFromIndexSignature: true,
      noUncheckedIndexedAccess: true,
    });
  });

  test('does not set the optional jsii.tsc settings that were not given', async () => {
    const options = (await generatedTsconfig()).compilerOptions;

    for (const option of [
      'noImplicitOverride',
      'noUncheckedIndexedAccess',
      'noPropertyAccessFromIndexSignature',
      'outDir',
      'rootDir',
      'paths',
    ]) {
      expect(options).not.toHaveProperty(option);
    }
  });

  test('embeds the source maps in the compiled files by default', async () => {
    const options = (await generatedTsconfig()).compilerOptions;

    expect(options).toMatchObject({ inlineSourceMap: true, inlineSources: true });
    expect(options.sourceMap).toBeUndefined();
  });

  test('is not a composite project by default', async () => {
    expect((await generatedTsconfig()).compilerOptions.composite).toBe(false);
  });

  test('is a composite project when jsii.projectReferences is set', async () => {
    expect((await generatedTsconfig({ projectReferences: true })).compilerOptions.composite).toBe(true);
  });
});

// The existing tsconfig.json is read to see whether jsii generated it. jsii on TypeScript 6 read it with
// `ts.readConfigFile`, so it takes the same JSON with comments and trailing commas.
describe('an existing tsconfig.json', () => {
  const MARKER = '"_generated_by_jsii_": "earlier"';

  test.each([
    ['a string with ",}" in it', `{ "compilerOptions": { "outDir": "a,}b" }, ${MARKER} }`],
    ['a string with ",]" in it', `{ "include": ["x,]y"], ${MARKER} }`],
    ['a string with "//" and "/*" in it', `{ "a": "// not a comment", "b": "/* nor this */", ${MARKER} }`],
    ['an escaped quote in a string', `{ "a": "say \\"hi\\",}", ${MARKER} }`],
    ['trailing commas', `{ "a": [1, 2, ], "b": { "c": true, }, ${MARKER}, }`],
    ['comments', `{ // line\n "a": 1, /* block */ "b": [2 /* in */, ], ${MARKER} }`],
    ['a trailing comma after a comment', `{ "a": [1, // last\n ], ${MARKER} }`],
    ['a block comment that is never closed', `{ ${MARKER} } /* open`],
  ])('with %s is replaced when jsii generated it', async (_name, text) => {
    fs.writeFileSync(path.join(dir, 'tsconfig.json'), text);

    await compileJsiiForTest('export class Klass {}', { compilationDirectory: dir });

    expect(JSON.parse(fs.readFileSync(path.join(dir, 'tsconfig.json'), 'utf-8'))).toMatchObject({
      _generated_by_jsii_: expect.stringContaining('Generated by jsii'),
    });
  });

  test.each([
    ['a string with ",}" in it', '{ "compilerOptions": { "outDir": "a,}b" } }'],
    ['an escaped quote in a string', '{ "a": "say \\"hi\\" _generated_by_jsii_" }'],
    ['comments', '{ // "_generated_by_jsii_": 1\n "a": 1, /* "_generated_by_jsii_": 2 */ }'],
  ])('with %s is not replaced when jsii did not generate it', async (_name, text) => {
    fs.writeFileSync(path.join(dir, 'tsconfig.json'), text);

    await expect(async () =>
      compileJsiiForTest('export class Klass {}', { compilationDirectory: dir }),
    ).rejects.toThrow(/Aborting instead of overwriting/);
    expect(fs.readFileSync(path.join(dir, 'tsconfig.json'), 'utf-8')).toBe(text);
  });
});
