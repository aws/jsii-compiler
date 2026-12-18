import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadAssemblyFromPath } from '@jsii/spec';

import { makeProjectInfo } from './make-project-info';
import { Compiler } from '../../../src/compiler';
import { TypeScriptConfigValidationRuleSet } from '../../../src/tsconfig';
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
      'index.ts': "export * from './a';\nexport * from './b';\n",
      'a.ts': 'export class MarkerA {\n  public readonly name = "a";\n}\n',
      'b.ts': 'export class MarkerB {}\n',
      'readme.md': '# Test Package',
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
      ['a.js', 'a.d.ts', 'b.js', 'b.d.ts', 'index.js', '.jsii'].map((name) => readFileSync(join(dir, name), 'utf8'));

    test.each([
      { description: 'a comment', text: `${files['a.ts']}// a comment\n`, marker: 'a comment', rewritesOthers: false },
      {
        description: 'a new property',
        text: 'export class MarkerA {\n  public readonly name = "a";\n  public readonly other = 1;\n}\n',
        marker: 'other',
        rewritesOthers: true,
      },
    ])(
      'after $description writes the same files as a new build',
      async ({ text, marker, rewritesOthers }) => {
        const compiler = new Compiler({
          projectInfo: makeProjectInfo(sourceDir, 'index.d.ts'),
          failOnWarnings: true,
          projectReferences: false,
        });
        watch = await watchCompiler(compiler);
        await watch.nextBuild();
        const untouched = statSync(join(sourceDir, 'b.js')).mtimeMs;

        await watch.nextBuild(
          () => readFileSync(join(sourceDir, 'a.js'), 'utf8').includes(marker),
          () => writeFileSync(join(sourceDir, 'a.ts'), text),
        );
        watch.close();

        // Only the changed file is written, unless its declarations changed.
        expect(statSync(join(sourceDir, 'b.js')).mtimeMs !== untouched).toBe(rewritesOthers);

        const fresh = mkdtempSync(join(tmpdir(), 'jsii-compiler-watch-incremental-fresh-'));
        try {
          for (const [name, content] of Object.entries({ ...files, 'a.ts': text })) {
            writeFileSync(join(fresh, name), content);
          }
          const build = new Compiler({
            projectInfo: makeProjectInfo(fresh, 'index.d.ts'),
            failOnWarnings: true,
            projectReferences: false,
          }).emit();
          expect(build.emitSkipped).toBeFalsy();
          expect(outputs(sourceDir)).toEqual(outputs(fresh));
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
