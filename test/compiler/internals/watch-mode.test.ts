import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { loadAssemblyFromPath, writeAssembly } from '@jsii/spec';

import { makeProjectInfo } from './make-project-info';
import { Compiler } from '../../../src/compiler';
import { CompilerHost } from '../../../src/compiler-host';
import { Diagnostic } from '../../../src/diagnostic';
import { AssemblyFile, AssemblyFiles, assemblyFiles, fingerprint } from '../../../src/fingerprint';
import { TypeScriptConfigValidationRuleSet } from '../../../src/tsconfig';
import { posixPath } from '../../../src/utils';
import { programFileNames } from '../../../src/watch-edit';
import { assemblyHasType, watchCompiler, WatchedCompiler } from '../../watch-helpers';

// The watch mode of the `Compiler` class, which a test can only stop through the class: the CLI's --watch runs until
// the process is killed (test/cli-watch.test.ts starts it in a process of its own, which jest cannot see the coverage
// of). Moved from test/compiler.test.ts, whose other tests now build through the public helpers.

describe('a generated tsconfig', () => {
  test('"watch" mode', async () => {
    const sourceDir = mkdtempSync(join(tmpdir(), 'jsii-compiler-watch-mode-'));
    let watch: WatchedCompiler | undefined;

    try {
      writeFileSync(join(sourceDir, 'index.ts'), 'export class MarkerA {}');
      // Intentionally using lower case name - it should be case-insensitive
      writeFileSync(join(sourceDir, 'readme.md'), '# Test Package');

      const compiler = new Compiler({
        projectInfo: makeProjectInfo(sourceDir, 'index.d.ts'),
        failOnWarnings: true,
        projectReferences: false,
      });

      watch = await watchCompiler(compiler);
      const first = await watch.nextBuild();
      expect(first.emitSkipped).toBeFalsy();
      expect(assemblyHasType(sourceDir, 'jsii.MarkerA')).toBe(true);

      const second = await watch.nextBuild(
        () => assemblyHasType(sourceDir, 'jsii.MarkerB'),
        () => writeFileSync(join(sourceDir, 'index.ts'), 'export class MarkerB {}'),
      );
      expect(second.emitSkipped).toBeFalsy();
    } finally {
      watch?.close();
      rmSync(sourceDir, { force: true, recursive: true });
    }
  }, 100_000);

  describe('an incremental rebuild', () => {
    const files = {
      'index.ts': "export * from './a';\nexport * from './b';\nexport * from './c';\n",
      // The assembly records the line of the namespace, which is a submodule.
      'a.ts':
        'export class MarkerA {\n  public readonly name = "a";\n}\nexport namespace sub {\n  export class Inner {}\n}\n',
      // The build keeps what the visit of these types adds for the output: stripped members and enum members.
      'b.ts': [
        'export enum Color {',
        '  RED = "red",',
        '  /** @deprecated use RED */',
        '  CRIMSON = "crimson",',
        '}',
        'export class MarkerB {',
        '  public readonly color = Color.RED;',
        '  /** @deprecated gone */',
        '  public old(): void {}',
        '}',
        '',
      ].join('\n'),
      // The walk over the exports warns about the function (JSII9998). A comment before the import moves the warning.
      'c.ts': "import { MarkerB } from './b';\nexport function helper(): MarkerB {\n  return new MarkerB();\n}\n",
      'readme.md': '# Test Package',
    };
    // Only `old` is stripped, so the deprecated enum member gets a deprecation warning.
    const compilerFor = (dir: string) => {
      writeFileSync(join(dir, 'strip.txt'), 'jsii.MarkerB#old\n');
      return new Compiler({
        projectInfo: makeProjectInfo(dir, 'index.d.ts'),
        projectReferences: false,
        stripDeprecated: true,
        stripDeprecatedAllowListFile: join(dir, 'strip.txt'),
        addDeprecationWarnings: true,
        compressAssembly: true,
      });
    };
    let sourceDir: string;
    let watch: WatchedCompiler | undefined;
    beforeEach(() => {
      sourceDir = mkdtempSync(join(tmpdir(), 'jsii-compiler-watch-incremental-'));
      for (const [name, text] of Object.entries(files)) {
        writeFileSync(join(sourceDir, name), text);
      }
    });
    afterEach(() => {
      watch?.close();
      rmSync(sourceDir, { force: true, recursive: true });
    });

    const outputs = (dir: string) =>
      ['a.js', 'a.d.ts', 'b.js', 'b.d.ts', 'c.js', 'c.d.ts', 'index.js', '.jsii', '.jsii.gz', '.warnings.jsii.js'].map(
        (name) => readFileSync(join(dir, name)).toString('base64'),
      );
    // The diagnostics, with the file names of their files, and where in them they are.
    const places = (build: { diagnostics: readonly Diagnostic[] }) =>
      build.diagnostics.map((d) => [basename(d.file?.fileName ?? ''), d.start, d.code, d.messageText]);

    test.each([
      { description: 'a comment', file: 'a', text: `// a comment\n${files['a.ts']}`, rewritesImporter: false },
      {
        description: 'a new property',
        file: 'a',
        text: files['a.ts'].replace('"a";\n', '"a";\n  public readonly other = 1;\n'),
        rewritesImporter: true,
      },
      {
        description: 'a comment before an import',
        file: 'c',
        text: `// a comment\n${files['c.ts']}`,
        rewritesImporter: false,
      },
    ])(
      'after $description writes the same files as a new build',
      async ({ file, text, rewritesImporter }) => {
        watch = await watchCompiler(compilerFor(sourceDir));
        await watch.nextBuild();
        const written = () => ['b.js', 'index.js'].map((name) => statSync(join(sourceDir, name)).mtimeMs);
        const [bBefore, indexBefore] = written();

        const rebuilt = await watch.nextBuild(
          () =>
            readFileSync(join(sourceDir, `${file}.js`), 'utf8').includes(text.includes('other') ? 'other' : 'comment'),
          () => writeFileSync(join(sourceDir, `${file}.ts`), text),
        );
        watch.close();
        expect(rebuilt.emitSkipped).toBeFalsy();

        // Only the edited file is written, and the files that import it when its declarations changed.
        const [bAfter, indexAfter] = written();
        expect(bAfter).toBe(bBefore);
        expect(indexAfter !== indexBefore).toBe(rewritesImporter);

        const fresh = mkdtempSync(join(tmpdir(), 'jsii-compiler-watch-incremental-fresh-'));
        try {
          for (const [name, content] of Object.entries({ ...files, [`${file}.ts`]: text })) {
            writeFileSync(join(fresh, name), content);
          }
          const build = compilerFor(fresh).emit();
          expect(build.emitSkipped).toBeFalsy();
          // What the types of b.ts add to the output is there.
          expect(readFileSync(join(fresh, 'b.d.ts'), 'utf8')).not.toContain('old');
          expect(readFileSync(join(fresh, '.warnings.jsii.js'), 'utf8')).toContain('CRIMSON');
          expect(outputs(sourceDir)).toEqual(outputs(fresh));
          expect(places(rebuilt)).toEqual(places(build));
          expect(
            places(build).some(([name, , , message]) => name === 'c.ts' && String(message).includes('Unsupported')),
          ).toBe(true);
        } finally {
          rmSync(fresh, { force: true, recursive: true });
        }
      },
      100_000,
    );
  });
});

describe('a user-provided tsconfig', () => {
  let sourceDir: string;
  const tsconfigPath = 'tsconfig.dev.json';
  beforeEach(() => {
    sourceDir = mkdtempSync(join(tmpdir(), 'jsii-compiler-user-tsconfig-'));
  });

  afterEach(() => {
    rmSync(sourceDir, { force: true, recursive: true });
  });

  test.each([
    { description: 'inherited options', compilerOptions: {} },
    { description: 'unchanged options', compilerOptions: tsconfigForNode18Strict().compilerOptions },
    { description: 'invalid declarations', compilerOptions: { declaration: false }, violation: 'declaration' },
    { description: 'invalid noEmitOnError', compilerOptions: { noEmitOnError: false }, violation: 'noEmitOnError' },
    { description: 'validation disabled', compilerOptions: { declaration: false }, validationOff: true },
  ])(
    'watch recovers from a missing base with $description',
    async ({ compilerOptions, violation, validationOff }) => {
      writeFileSync(join(sourceDir, 'index.ts'), 'export class MarkerA {}');
      writeFileSync(join(sourceDir, 'README.md'), '# Test Package');
      const configPath = join(sourceDir, tsconfigPath);
      const config = {
        extends: './base.json',
        // Record the missing file synchronously so creating it immediately cannot race watcher initialization.
        watchOptions: { watchFile: 'dynamicPriorityPolling' },
      };
      writeFileSync(
        configPath,
        JSON.stringify({ ...config, compilerOptions: { skipLibCheck: true, ...compilerOptions } }),
      );
      const compiler = new Compiler({
        projectInfo: makeProjectInfo(sourceDir, 'index.d.ts'),
        typeScriptConfig: tsconfigPath,
        validateTypeScriptConfig: validationOff
          ? TypeScriptConfigValidationRuleSet.NONE
          : TypeScriptConfigValidationRuleSet.STRICT,
      });

      const watch = await watchCompiler(compiler);
      try {
        const first = await watch.nextBuild();
        expect(first.emitSkipped).toBe(true);
        expect(first.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: 5083 })]));

        let recovered = await watch.nextBuild(
          (build) => !build.diagnostics.some((d) => d.code === 5083),
          () => writeFileSync(join(sourceDir, 'base.json'), JSON.stringify(tsconfigForNode18Strict())),
        );
        if (violation) {
          expect(recovered.emitSkipped).toBe(true);
          expect(recovered.diagnostics).toEqual([
            expect.objectContaining({ jsiiCode: 4000, messageText: expect.stringContaining(violation) }),
          ]);
          recovered = await watch.nextBuild(
            (build) => !build.emitSkipped,
            () => writeFileSync(configPath, JSON.stringify(config)),
          );
        }

        expect(recovered.emitSkipped).toBe(false);
        expect(recovered.diagnostics).toEqual(validationOff ? [expect.objectContaining({ jsiiCode: 4009 })] : []);
        expect(loadAssemblyFromPath(sourceDir).types).toHaveProperty(['jsii.MarkerA']);
        expect(existsSync(join(sourceDir, 'index.d.ts'))).toBe(!validationOff);
      } finally {
        watch.close();
      }
    },
    25_000,
  );

  test('"watch" mode', async () => {
    writeFileSync(join(sourceDir, tsconfigPath), JSON.stringify(tsconfigForNode18Strict(), null, 2));
    writeFileSync(join(sourceDir, 'index.ts'), 'export class MarkerA {}');
    // Intentionally using lower case name - it should be case-insensitive
    writeFileSync(join(sourceDir, 'readme.md'), '# Test Package');

    const compiler = new Compiler({
      projectInfo: makeProjectInfo(sourceDir, 'index.d.ts'),
      failOnWarnings: true,
      typeScriptConfig: tsconfigPath,
      validateTypeScriptConfig: TypeScriptConfigValidationRuleSet.STRICT,
    });

    const watch = await watchCompiler(compiler);
    try {
      const first = await watch.nextBuild();
      expect(first.emitSkipped).toBeFalsy();
      expect(assemblyHasType(sourceDir, 'jsii.MarkerA')).toBe(true);

      const second = await watch.nextBuild(
        () => assemblyHasType(sourceDir, 'jsii.MarkerB'),
        () => writeFileSync(join(sourceDir, 'index.ts'), 'export class MarkerB {}'),
      );
      expect(second.emitSkipped).toBeFalsy();
    } finally {
      watch.close();
    }
  }, 25_000);
});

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

test('programFileNames gives the names TypeScript uses for paths the file watcher gives', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jsii-program-file-names-'));
  writeFileSync(join(dir, 'a.ts'), 'export class A {}\n');
  writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ include: ['*.ts'] }));
  const host = CompilerHost.open(dir);
  try {
    const file = join(dir, 'a.ts');
    // On Windows the file watcher gives `\` separators; TypeScript reads them on every system.
    const fromWatcher = [file.split('/').join('\\'), join(dir, 'sub', '..', 'a.ts')];
    expect(programFileNames(host.getProject(), fromWatcher)).toEqual([posixPath(file), posixPath(file)]);
  } finally {
    host.close();
    rmSync(dir, { force: true, recursive: true });
  }
});

test('AssemblyFiles makes the files a full build makes, and none again for the same assembly', () => {
  const type = (fqn: string) => ({ kind: 'class', fqn, name: fqn, assembly: 'pkg', docs: { summary: fqn } });
  const assembly: any = {
    version: '1.0.0',
    name: 'pkg',
    readme: undefined,
    submodules: { 'pkg.sub': {} },
    types: { 'pkg.sub.D': type('pkg.sub.D'), 'pkg.B': type('pkg.B') },
  };
  assembly.types['pkg.A'] = type('pkg.A');
  // The text of the compressed file is the text that @jsii/spec's writer writes.
  const writerText = (value: any) => {
    const dir = mkdtempSync(join(tmpdir(), 'jsii-assembly-files-'));
    try {
      writeAssembly(dir, fingerprint(structuredClone(value)), { compress: true });
      return gunzipSync(readFileSync(join(dir, '.jsii.gz'))).toString('utf8');
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  };
  const bytes = (files: AssemblyFile[] | undefined) => files?.map((f) => Buffer.from(f.data).toString('base64'));
  const fullBuild = (value: any) => assemblyFiles(fingerprint(structuredClone(value)), true);
  const check = (files: AssemblyFile[] | undefined, value: any) => {
    expect(bytes(files)).toEqual(bytes(fullBuild(value)));
    expect(gunzipSync(files![1].data).toString('utf8')).toBe(writerText(value));
    // @jsii/spec's reader reads all the gzip members.
    const dir = mkdtempSync(join(tmpdir(), 'jsii-assembly-files-read-'));
    try {
      for (const file of files!) writeFileSync(join(dir, file.name), file.data);
      expect(Object.keys(loadAssemblyFromPath(dir, false).types ?? {})).toEqual(Object.keys(value.types).sort());
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  };

  const files = new AssemblyFiles();
  check(files.compressed(assembly), assembly);
  expect(files.compressed({ ...assembly, types: { ...assembly.types } })).toBeUndefined();
  const changed = { ...assembly, types: { ...assembly.types, 'pkg.sub.D': type('pkg.sub.E') } };
  check(files.compressed(changed), changed);
  // The kept types cannot change behind the back of their kept texts.
  expect(() => (assembly.types['pkg.B'].docs.summary = 'other')).toThrow();
});
