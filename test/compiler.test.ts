import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import {
  CollectionKind,
  loadAssemblyFromPath,
  PrimitiveType,
  SPEC_FILE_NAME,
  SPEC_FILE_NAME_COMPRESSED,
} from '@jsii/spec';
import * as ts from 'typescript';
import { makeCliProject, mockYargsToTrackParse, runCli } from './cli-helpers';
import { compileJsiiForErrors } from './compiler-helpers';
import { compile, Lock } from './fixtures';
import { compileJsiiForTest, HelperDiagnostic, JsiiDiagnostic } from '../src';

jest.mock('yargs', () => mockYargsToTrackParse());

// These tests build projects with `compileJsiiForTest` or the `jsii` CLI and check what the build produces. The watch
// mode, which only the `Compiler` class can stop, is in test/compiler/internals/watch-mode.test.ts.

let sourceDir: string;

beforeEach(() => {
  sourceDir = mkdtempSync(join(tmpdir(), 'jsii-compiler-'));
});

afterEach(() => {
  rmSync(sourceDir, { force: true, recursive: true });
  jest.restoreAllMocks();
});

/** The jsii diagnostics of a build, without JSII0001 and JSII0002 (no description and homepage in package.json). */
function jsiiDiagnostics(diagnostics: readonly HelperDiagnostic[]) {
  return diagnostics.filter((d) => JsiiDiagnostic.isJsiiDiagnostic(d) && d.jsiiCode > 2);
}

/** Runs the CLI on a project in `sourceDir`: makeCliProject's files, without index.ts, and these files. */
async function cli(files: Record<string, string | null>, pkgJson: Record<string, unknown>, ...args: string[]) {
  const dir = makeCliProject({ 'index.ts': null, ...files }, pkgJson);
  const result = await runCli(dir, ...args);
  return { dir, result };
}

describe('the generated tsconfig', () => {
  test('is tsconfig.json by default', async () => {
    const { dir } = await cli({ 'index.ts': 'export class MarkerA {}' }, {});
    try {
      expect(JSON.parse(readFileSync(join(dir, 'tsconfig.json'), 'utf-8'))).toEqual(expectedTypeScriptConfig());
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  test('can have another file name', async () => {
    const { dir } = await cli(
      { 'index.ts': 'export class MarkerA {}' },
      {},
      '--generate-tsconfig',
      'tsconfig.jsii.json',
    );
    try {
      expect(JSON.parse(readFileSync(join(dir, 'tsconfig.jsii.json'), 'utf-8'))).toEqual(expectedTypeScriptConfig());
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  test('passes the validation of the "generated" rule set', async () => {
    const { dir } = await cli({ 'index.ts': 'export class MarkerA {}' }, {});
    try {
      const result = await runCli(dir, 'validate-tsconfig', 'tsconfig.json', '--rule-set', 'generated');

      expect(result.exitCode).toBeUndefined();
      expect(result.stdout).toContain('"tsconfig.json" is valid against rule set "generated"');
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  test('records rootDir and outDir in the assembly', async () => {
    const { dir, result } = await cli(
      { 'jsii-rootdir/index.ts': 'export class MarkerA {}' },
      {
        types: 'jsii-outdir/index.d.ts',
        main: 'jsii-outdir/index.js',
        jsii: { targets: {}, tsc: { outDir: 'jsii-outdir', rootDir: 'jsii-rootdir' } },
      },
      '--fail-on-warnings',
    );
    try {
      expect(result.exitCode).toBeUndefined();
      expect(loadAssemblyFromPath(dir).metadata).toEqual(
        expect.objectContaining({ tscRootDir: 'jsii-rootdir', tscOutDir: 'jsii-outdir' }),
      );
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  test.each([{ flags: [] }, { flags: ['--project-references'] }])(
    'infers rootDir from the sources when only outDir is set (flags: $flags)',
    async ({ flags }) => {
      const { dir, result } = await cli(
        { 'lib/index.ts': 'export class MarkerA {}' },
        { types: 'build/index.d.ts', main: 'build/index.js', jsii: { targets: {}, tsc: { outDir: 'build' } } },
        '--fail-on-warnings',
        ...flags,
      );
      try {
        expect(result.exitCode).toBeUndefined();
        expect(existsSync(join(dir, 'build', 'index.js'))).toBe(true);
        expect(loadAssemblyFromPath(dir).metadata).toEqual(
          expect.objectContaining({ tscRootDir: 'lib', tscOutDir: 'build' }),
        );
      } finally {
        rmSync(dir, { force: true, recursive: true });
      }
    },
  );

  test('records an absolute rootDir relative to the package root in the assembly', async () => {
    const dir = makeCliProject({ 'index.ts': null, 'jsii-rootdir/index.ts': 'export class MarkerA {}' });
    try {
      // An absolute rootDir, as in out-of-source builds: a machine-specific path in `metadata.tscRootDir` would break
      // the fingerprint check of downstream consumers.
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf-8'));
      pkg.types = 'jsii-outdir/index.d.ts';
      pkg.main = 'jsii-outdir/index.js';
      pkg.jsii.tsc = { outDir: 'jsii-outdir', rootDir: join(dir, 'jsii-rootdir') };
      writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg));

      const result = await runCli(dir, '--fail-on-warnings');

      expect(result.exitCode).toBeUndefined();
      const metadata = loadAssemblyFromPath(dir).metadata!;
      expect(metadata.tscRootDir).toBe('jsii-rootdir');
      expect(isAbsolute(metadata.tscRootDir as string)).toBe(false);
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  test.each([
    { sources: '.', rootDir: undefined, advice: 'Set it to "dist/index.d.ts"' },
    { sources: 'lib', rootDir: 'lib', advice: 'Point "types" and "main" at the compiled files' },
  ])('reports "types" outside of outDir (sources in $sources)', async ({ sources, rootDir, advice }) => {
    const { dir, result } = await cli(
      { [join(sources, 'index.ts')]: 'export class MarkerA {}' },
      { types: 'index.d.ts', main: 'index.js', jsii: { targets: {}, tsc: { outDir: 'dist', rootDir } } },
    );
    try {
      expect(result.exitCode).toBe(1);
      // The misplaced "types" is reported, not a missing entry point next to the outDir.
      expect(result.stdout.match(/JSII\d+/g)).toEqual(['JSII0008']);
      expect(result.stdout).toContain(advice);
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  test('emits a declaration map when jsii.tsc.declarationMap is set', async () => {
    await compileJsiiForTest(
      'export class MarkerA {}',
      { compilationDirectory: sourceDir, packageJson: { jsii: { tsc: { declarationMap: true } } } as any },
      { generateTypeScriptConfig: 'tsconfig.jsii.json' },
    );

    expect(existsSync(join(sourceDir, 'index.d.ts.map'))).toBe(true);
  });

  describe('project references', () => {
    let lock: Lock | undefined;

    beforeAll(async () => {
      lock = await Lock.acquire();
    }, 120_000);

    afterAll(async () => {
      await lock?.release();
      lock = undefined;
    }, 120_000);

    test('can resolve project references', async () => {
      // link the composite package
      const fixture = '@fixtures/jsii-composite';
      const fixtureLocation = await compile(lock!, fixture, false);
      const linkLocation = join(sourceDir, 'node_modules', fixture);
      mkdirSync(dirname(linkLocation), { recursive: true });
      symlinkSync(fixtureLocation, linkLocation, 'dir');

      await compileJsiiForTest(
        { 'index.ts': 'export class MarkerA {}', 'README.md': '# Test Package' },
        { compilationDirectory: sourceDir, packageJson: { devDependencies: { '@fixtures/jsii-composite': '*' } } },
        { projectReferences: true },
      );

      expect(JSON.parse(readFileSync(join(sourceDir, 'tsconfig.json'), 'utf-8'))).toMatchObject({
        compilerOptions: { composite: true },
        references: [{ path: expect.stringMatching('fixtures/@fixtures/jsii-composite') }],
      });
    }, 120_000);
  });
});

describe('a user-provided tsconfig', () => {
  const tsconfigPath = 'tsconfig.dev.json';

  test('is used', async () => {
    const result = await compileJsiiForTest(
      {
        'index.ts': 'export class MarkerA {}',
        'README.md': '# Test Package',
        [tsconfigPath]: JSON.stringify(tsconfigForNode18Strict(), null, 2),
      },
      { compilationDirectory: sourceDir, captureDiagnostics: true },
      { typeScriptConfig: tsconfigPath },
    );

    // No rule set is given, so validation is off and only JSII4009 says so.
    expect(jsiiDiagnostics(result.diagnostics)).toEqual([
      expect.objectContaining({ jsiiCode: 4009, category: ts.DiagnosticCategory.Warning }),
    ]);
    expect(result.type).toBe('success');
  });

  // TypeScript 7 writes no build info file (TYPESCRIPT-7.md: "`tsconfig.tsbuildinfo` is not written").
  test.skip('derives the build info path from an incremental user config', async () => {
    const config = tsconfigForNode18Strict();
    await compileJsiiForTest(
      {
        'index.ts': 'export class MarkerA {}',
        'README.md': '# Test Package',
        [tsconfigPath]: JSON.stringify({
          ...config,
          compilerOptions: { ...config.compilerOptions, incremental: true },
        }),
      },
      { compilationDirectory: sourceDir },
      { typeScriptConfig: tsconfigPath },
    );

    expect(existsSync(join(sourceDir, 'tsconfig.dev.tsbuildinfo'))).toBe(true);
  });

  // TypeScript 7 does not infer rootDir for a user tsconfig (TYPESCRIPT-7.md: "A user tsconfig with `outDir` needs `rootDir`").
  test.skip('builds a user config with an outDir and no rootDir', async () => {
    const config = tsconfigForNode18Strict();
    const { dir, result } = await cli(
      {
        'src/index.ts': 'export class MarkerA {}',
        [tsconfigPath]: JSON.stringify({
          ...config,
          compilerOptions: { ...config.compilerOptions, outDir: 'lib' },
          include: ['src/**/*.ts'],
        }),
      },
      { types: 'lib/index.d.ts', main: 'lib/index.js', jsii: { targets: {}, tsconfig: tsconfigPath } },
    );
    try {
      expect(result.exitCode).toBeUndefined();
      expect(existsSync(join(dir, 'lib', 'index.js'))).toBe(true);
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  test('uses its include and exclude', async () => {
    const { dir, result } = await cli(
      {
        'index.ts': 'export class MarkerA {}',
        // A file with an implicit any, which fails against the config if it is not excluded.
        'sub/index.ts': 'export class MarkerB { constructor(public foobar) {} }',
        [tsconfigPath]: JSON.stringify({
          compilerOptions: { lib: ['es2023'], module: 'node16', target: 'es2023', noImplicitAny: true },
          include: ['**/*.ts'],
          exclude: ['sub/**'],
        }),
      },
      {},
      '--tsconfig',
      tsconfigPath,
      '--validate-tsconfig',
      'off',
    );
    try {
      // Validation is off, and JSII4009 says so.
      expect(result.exitCode).toBeUndefined();
      expect(result.stdout.match(/JSII\d+/g)).toEqual(['JSII4009']);
      expect(existsSync(join(dir, 'sub', 'index.js'))).toBe(false);
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });
});

describe('Compiler', () => {
  describe('package name', () => {
    test.each([
      { desc: 'a class', name: '@foo/example.jsii-dot-error', source: 'export class Foo {}' },
      { desc: 'a dot in the scope', name: '@foo.bar/baz', source: 'export class Foo {}' },
      {
        desc: 'a subclass',
        name: '@foo/example.jsii-dot-error',
        source: 'export class Base {}\nexport class Derived extends Base {}',
      },
      {
        desc: 'a class that implements an extended interface',
        name: '@foo/example.jsii-dot-error',
        source:
          'export interface IA { readonly a: string; }\nexport interface IB extends IA { readonly b: string; }\n' +
          "export class Foo implements IB { public readonly a = ''; public readonly b = ''; }",
      },
      {
        desc: 'a class that uses an interface',
        name: '@foo/example.jsii-dot-error',
        source:
          'export interface Props { readonly name: string; }\nexport class Foo { public constructor(_props: Props) {} }',
      },
    ])('reports a package name that contains a dot ($desc)', async ({ name, source }) => {
      const result = await compileJsiiForTest(source, { captureDiagnostics: true, projectInfo: { name } });

      // Only the package name is reported, not the types that jsii looked up by name.
      const errors = result.diagnostics
        .filter(JsiiDiagnostic.isJsiiDiagnostic)
        .filter((diag) => diag.category === ts.DiagnosticCategory.Error);
      expect(errors.map((diag) => diag.jsiiCode)).toEqual([9]);
      expect(ts.flattenDiagnosticMessageText(errors[0].messageText, '\n')).toContain(
        `${JSON.stringify(name)} contains a "."`,
      );
    });

    test('does not report a package name without a dot', async () => {
      const result = await compileJsiiForTest('export class Foo {}', {
        captureDiagnostics: true,
        projectInfo: { name: '@foo/example-jsii-dot-error' },
      });

      expect(result.diagnostics.filter(JsiiDiagnostic.isJsiiDiagnostic).map((diag) => diag.jsiiCode)).not.toContain(9);
    });
  });

  describe('compressed assembly option', () => {
    test('creates a gzipped assembly file', async () => {
      const { dir } = await cli({ 'index.ts': 'export class MarkerA {}' }, {}, '--compress-assembly');
      try {
        expect(existsSync(join(dir, SPEC_FILE_NAME_COMPRESSED))).toBe(true);
      } finally {
        rmSync(dir, { force: true, recursive: true });
      }
    });

    test('creates file equivalent to uncompressed file', async () => {
      const uncompressed = await cli({ 'index.ts': 'export class MarkerA {}' }, {});
      const compressed = await cli({ 'index.ts': 'export class MarkerA {}' }, {}, '--compress-assembly');
      try {
        expect(existsSync(join(uncompressed.dir, SPEC_FILE_NAME))).toBe(true);
        expect(existsSync(join(compressed.dir, SPEC_FILE_NAME_COMPRESSED))).toBe(true);
        expect(loadAssemblyFromPath(compressed.dir).types).toEqual(loadAssemblyFromPath(uncompressed.dir).types);
      } finally {
        rmSync(uncompressed.dir, { force: true, recursive: true });
        rmSync(compressed.dir, { force: true, recursive: true });
      }
    });
  });
});

const ARRAY_OF_STRING = {
  collection: {
    elementtype: { primitive: PrimitiveType.String },
    kind: CollectionKind.Array,
  },
};

describe('readonly arrays', () => {
  test('mutable string[] control compiles as an array collection', async () => {
    const result = await compileJsiiForTest(`
      export interface Props {
        readonly values: string[];
      }
    `);

    expect(result.assembly.types!['testpkg.Props']).toEqual(
      expect.objectContaining({
        datatype: true,
        kind: 'interface',
        properties: [
          expect.objectContaining({
            immutable: true,
            name: 'values',
            type: ARRAY_OF_STRING,
          }),
        ],
      }),
    );
    expect(result.files['index.d.ts']).toContain('readonly values: string[]');
  });

  test('readonly string[] compiles as an array collection', async () => {
    const result = await compileJsiiForTest(`
      export interface Props {
        readonly values: readonly string[];
      }
    `);

    expect(result.assembly.types!['testpkg.Props']).toEqual(
      expect.objectContaining({
        datatype: true,
        kind: 'interface',
        properties: [
          expect.objectContaining({
            immutable: true,
            name: 'values',
            type: ARRAY_OF_STRING,
          }),
        ],
      }),
    );
    expect(result.files['index.d.ts']).toContain('readonly values: readonly string[]');
  });

  test('ReadonlyArray<string> compiles as an array collection', async () => {
    const result = await compileJsiiForTest(`
      export interface Props {
        readonly values: ReadonlyArray<string>;
      }
    `);

    expect(result.assembly.types!['testpkg.Props']).toEqual(
      expect.objectContaining({
        datatype: true,
        kind: 'interface',
        properties: [
          expect.objectContaining({
            immutable: true,
            name: 'values',
            type: ARRAY_OF_STRING,
          }),
        ],
      }),
    );
    expect(result.files['index.d.ts']).toContain('readonly values: ReadonlyArray<string>');
  });

  test('readonly arrays recursively validate element types', async () => {
    const result = await compileJsiiForTest(`
      export interface Item {
        readonly n: number;
      }

      export interface Props {
        readonly items: readonly Item[];
      }
    `);

    expect(result.assembly.types!['testpkg.Props']).toEqual(
      expect.objectContaining({
        properties: [
          expect.objectContaining({
            name: 'items',
            type: {
              collection: {
                elementtype: { fqn: 'testpkg.Item' },
                kind: CollectionKind.Array,
              },
            },
          }),
        ],
      }),
    );
  });

  test('constructor parameter and inferred return value of readonly arrays compile', async () => {
    const result = await compileJsiiForTest(`
      export interface Props {
        readonly p: readonly string[];
      }

      export class C {
        private s: readonly string[];
        constructor(p: Props) {
          this.s = p.p;
        }
        f() {
          return this.s;
        }
      }
    `);

    expect(result.assembly.types!['testpkg.Props']).toEqual(
      expect.objectContaining({
        properties: [
          expect.objectContaining({
            name: 'p',
            type: ARRAY_OF_STRING,
          }),
        ],
      }),
    );
    expect(result.assembly.types!['testpkg.C']).toEqual(
      expect.objectContaining({
        kind: 'class',
        initializer: expect.objectContaining({
          parameters: [
            expect.objectContaining({
              name: 'p',
              type: { fqn: 'testpkg.Props' },
            }),
          ],
        }),
        methods: [
          expect.objectContaining({
            name: 'f',
            returns: { type: ARRAY_OF_STRING },
          }),
        ],
      }),
    );
    expect(result.files['index.d.ts']).toContain('readonly p: readonly string[]');
    expect(result.files['index.d.ts']).toMatch(/f\(\):\s*readonly string\[\]/);
  });

  test('tuple types remain unsupported', async () => {
    expect(
      await compileJsiiForErrors(`
        export interface Props {
          readonly pair: [string, number];
        }
      `),
    ).toContainEqual('Tuple types are not supported in jsii APIs. Consider using arrays instead.');
  });

  test('readonly tuple types remain unsupported', async () => {
    expect(
      await compileJsiiForErrors(`
        export interface Props {
          readonly pair: readonly [string, number];
        }
      `),
    ).toContainEqual('Tuple types are not supported in jsii APIs. Consider using arrays instead.');
  });

  test('user-defined type named ReadonlyArray is not treated as an array', async () => {
    const result = await compileJsiiForTest(`
      export class ReadonlyArray {
        public readonly marker = true;
      }

      export class Consumer {
        public readonly values: ReadonlyArray = new ReadonlyArray();
      }
    `);

    expect(result.assembly.types!['testpkg.Consumer']).toEqual(
      expect.objectContaining({
        properties: [
          expect.objectContaining({
            name: 'values',
            type: { fqn: 'testpkg.ReadonlyArray' },
          }),
        ],
      }),
    );
    expect(result.files['index.d.ts']).toContain('readonly values: ReadonlyArray');
    expect(result.files['index.d.ts']).not.toContain('readonly values: readonly');
  });
});

/** The tsconfig.json that a build generates for a package.json without jsii.tsc settings. */
function expectedTypeScriptConfig() {
  return {
    _generated_by_jsii_: 'Generated by jsii - safe to delete, and ideally should be in .gitignore',
    compilerOptions: {
      alwaysStrict: true,
      composite: false,
      declaration: true,
      declarationMap: false,
      esModuleInterop: true,
      incremental: true,
      inlineSourceMap: true,
      inlineSources: true,
      lib: ['es2023'],
      module: 'node20',
      noEmitOnError: true,
      noFallthroughCasesInSwitch: true,
      noImplicitAny: true,
      noImplicitReturns: true,
      noImplicitThis: true,
      noUncheckedSideEffectImports: true,
      noUnusedLocals: true,
      noUnusedParameters: true,
      resolveJsonModule: true,
      skipLibCheck: true,
      strict: true,
      strictNullChecks: true,
      strictPropertyInitialization: true,
      stripInternal: false,
      target: 'es2023',
      tsBuildInfoFile: 'tsconfig.tsbuildinfo',
      // A build without jsii.tsc.types in package.json takes all of them.
      types: ['*'],
    },
    exclude: ['node_modules'],
    include: ['**/*.ts'],
  };
}

/**
 * An example of a user-provided config, based on the popular tsconfig/bases project & adjusted for the strict rule set
 * @see https://github.com/tsconfig/bases/blob/main/bases/node18.json
 */
function tsconfigForNode18Strict() {
  return {
    compilerOptions: {
      lib: ['es2023'] as string[] | undefined,
      module: 'node16',
      target: 'es2023',

      strict: true,
      esModuleInterop: true,
      skipLibCheck: true,
      noEmitOnError: true,
      moduleResolution: 'node16',
      declaration: true,
    },
    exclude: ['node_modules'],
    include: [join('**', '*.ts')],
  };
}
