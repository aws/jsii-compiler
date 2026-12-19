import * as fs from 'node:fs';
import * as path from 'node:path';
import { SPEC_FILE_NAME, SPEC_FILE_NAME_COMPRESSED } from '@jsii/spec';

import { makeCliProject, mockYargsToTrackParse, runCli } from './cli-helpers';

jest.mock('yargs', () => mockYargsToTrackParse());

const projects = new Array<string>();
const project = (...args: Parameters<typeof makeCliProject>) => {
  const dir = makeCliProject(...args);
  projects.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of projects.splice(0)) {
    fs.rmSync(dir, { force: true, recursive: true });
  }
});

describe('jsii compile', () => {
  test('compiles the project in the current directory by default', async () => {
    const dir = project();

    const result = await runCli(dir);

    expect(result.exitCode).toBeUndefined();
    expect(result.stdout).toContain('✨ Successful');
    expect(fs.existsSync(path.join(dir, SPEC_FILE_NAME))).toBe(true);
  });

  test('"compile" is the default command', async () => {
    const dir = project();

    const result = await runCli(dir, 'compile');

    expect(result.exitCode).toBeUndefined();
    expect(fs.existsSync(path.join(dir, SPEC_FILE_NAME))).toBe(true);
  });

  test('compiles the project at PROJECT_ROOT', async () => {
    const dir = project();

    const result = await runCli(path.dirname(dir), dir);

    expect(result.exitCode).toBeUndefined();
    expect(fs.existsSync(path.join(dir, SPEC_FILE_NAME))).toBe(true);
  });

  test('fails with exit code 1 when compilation fails', async () => {
    const dir = project({ 'index.ts': 'export class Klass extends Missing {}' });

    const result = await runCli(dir);

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain("Cannot find name 'Missing'");
    expect(result.stdout).toContain('❌ Failed with errors');
  });

  // https://github.com/aws/jsii-compiler/issues/2980
  test('does not write the assembly when TypeScript reports errors', async () => {
    const dir = project({ 'index.ts': "export class Klass {}\nexport const n: number = 'a';" });

    const result = await runCli(dir);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('Compilation errors prevented the JSII assembly from being created');
    expect(result.stdout).toContain('TS2322');
    expect(fs.existsSync(path.join(dir, SPEC_FILE_NAME))).toBe(false);
  });

  // https://github.com/aws/jsii-compiler/issues/3337
  test('does not write the assembly when --fail-on-warnings fails on warnings only', async () => {
    const dir = project({ 'README.md': null });

    const result = await runCli(dir, '--fail-on-warnings');

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('Type model warnings failed the build (--fail-on-warnings treats them as errors)');
    expect(result.stdout).toContain('JSII0003');
    expect(fs.existsSync(path.join(dir, SPEC_FILE_NAME))).toBe(false);
  });

  test('reports diagnostics from the project info', async () => {
    const dir = project({}, { peerDependencies: { 'does-not-matter': '*' }, dependencies: {} });

    const result = await runCli(dir);

    // The peer dependency cannot be resolved, which is reported as an error
    expect(result.exitCode).toBe(-1);
    expect(result.stderr).toContain('Unable to locate jsii assembly for "does-not-matter"');
  });

  test('reports a JsiiError without a stack trace and with exit code -1', async () => {
    const dir = project({}, { license: 'Not an SPDX licence ID' });

    const result = await runCli(dir);

    expect(result.exitCode).toBe(-1);
    expect(result.stderr).toContain('Invalid license identifier "Not an SPDX licence ID"');
    expect(result.stderr).not.toContain('at Object');
  });

  test('reports a missing package.json as a short error, without the help text', async () => {
    const dir = fs.realpathSync(project({ 'package.json': null }));

    const result = await runCli(dir);

    expect(result.exitCode).toBe(-1);
    expect(result.stderr).toContain(`Could not find a "package.json" file in ${dir}`);
    expect(result.stderr).not.toContain('ENOENT');
    expect(result.stdout + result.stderr).not.toContain('--help');
  });

  test('prints diagnostic codes with four digits', async () => {
    const result = await runCli(project({ 'README.md': null }));

    expect(result.stdout).toContain('warning JSII0003: There is no "README.md" file.');
  });

  describe('--fail-on-warnings', () => {
    test('treats warnings as errors', async () => {
      const dir = project({ 'README.md': null });

      const result = await runCli(dir, '--fail-on-warnings');

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('There is no "README.md" file');
    });

    // https://github.com/aws/jsii-compiler/issues/2981
    test('says that warnings, not errors, failed the build', async () => {
      const result = await runCli(project({ 'README.md': null }), '--fail-on-warnings');

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(
        'Type model warnings failed the build (--fail-on-warnings treats them as errors)',
      );
      expect(result.stderr).not.toContain('Type model errors');
      expect(result.stderr).not.toContain('prevented the JSII assembly from being created');
      expect(result.stdout).toContain('❌ Failed with warnings treated as errors');
      expect(result.stdout).toContain('Errors: 0 | Warnings: 1');
    });

    test('still reports errors as errors', async () => {
      const result = await runCli(
        project({ 'README.md': null, 'index.ts': 'export class Klass extends Missing {}' }),
        '--fail-on-warnings',
      );

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('Compilation errors prevented the JSII assembly from being created');
      expect(result.stdout).toContain('❌ Failed with errors');
    });

    test('is not enabled by default', async () => {
      const dir = project({ 'README.md': null });

      const result = await runCli(dir);

      expect(result.exitCode).toBeUndefined();
      expect(result.stdout).toContain('✨ Successful with warnings');
    });
  });

  describe('--silence-warnings', () => {
    test.each([
      ['a JSII code', 'JSII3'],
      ['a number', '3'],
      ['a diagnostic name', 'missing-readme'],
      ['a diagnostic category', 'metadata'],
    ])('silences a warning given as %s', async (_description, silenced) => {
      const dir = project({ 'README.md': null });

      const result = await runCli(dir, '--fail-on-warnings', '--silence-warnings', silenced);

      expect(result.exitCode).toBeUndefined();
      expect(result.stdout).toContain('(+1 silenced)');
    });

    // https://github.com/aws/jsii-compiler/issues/2960
    test('rejects an unknown warning with a short error, without a stack trace or the help text', async () => {
      const dir = project();

      const result = await runCli(dir, '--silence-warnings', 'not-a-warning');

      expect(result.exitCode).toBe(-1);
      expect(result.stderr).toContain('Unknown warning "not-a-warning"');
      expect(result.stderr).not.toMatch(/\n\s+at /);
      expect(result.stdout + result.stderr).not.toContain('--help');
    });
  });

  test('applies the diagnostics categories configured in package.json', async () => {
    const dir = project(
      { 'README.md': null },
      { jsii: { targets: {}, diagnostics: { 'metadata/missing-readme': 'error' } } },
    );

    const result = await runCli(dir);

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('There is no "README.md" file');
  });

  describe('--compress-assembly', () => {
    test('emits a compressed assembly', async () => {
      const dir = project();

      await runCli(dir, '--compress-assembly');

      expect(fs.existsSync(path.join(dir, SPEC_FILE_NAME_COMPRESSED))).toBe(true);
    });

    test('is not enabled by default', async () => {
      const dir = project();

      await runCli(dir);

      expect(fs.existsSync(path.join(dir, SPEC_FILE_NAME_COMPRESSED))).toBe(false);
    });
  });

  describe('--add-deprecation-warnings', () => {
    const source = "export class Klass {\n  /** @deprecated use something else */\n  public old() { return 'old'; }\n}";

    test('emits the deprecation warnings file', async () => {
      const dir = project(
        { 'index.ts': source },
        { exports: { '.': './index.js', './.warnings.jsii.js': './.warnings.jsii.js' } },
      );

      const result = await runCli(dir, '--add-deprecation-warnings');

      expect(result.exitCode).toBeUndefined();
      expect(fs.existsSync(path.join(dir, '.warnings.jsii.js'))).toBe(true);
    });

    test('is not enabled by default', async () => {
      const dir = project({ 'index.ts': source });

      await runCli(dir);

      expect(fs.existsSync(path.join(dir, '.warnings.jsii.js'))).toBe(false);
    });
  });

  describe('--strip-deprecated', () => {
    const source =
      "export class Klass {\n  /** @deprecated use something else */\n  public old() { return 'old'; }\n  public current() { return 'current'; }\n}";
    const methodsOf = (dir: string) =>
      (
        JSON.parse(fs.readFileSync(path.join(dir, SPEC_FILE_NAME), 'utf-8')).types['cli-test-package.Klass'].methods ??
        []
      ).map((method: { name: string }) => method.name);

    test('removes deprecated members from the assembly', async () => {
      const dir = project({ 'index.ts': source });

      const result = await runCli(dir, '--strip-deprecated');

      expect(result.exitCode).toBeUndefined();
      expect(methodsOf(dir)).toEqual(['current']);
    });

    test('only removes the members that are listed in the allow list file', async () => {
      const dir = project({ 'index.ts': source, 'allowlist.txt': 'cli-test-package.Klass#unrelated\n' });

      const result = await runCli(dir, '--strip-deprecated', 'allowlist.txt');

      expect(result.exitCode).toBeUndefined();
      expect(methodsOf(dir).sort()).toEqual(['current', 'old']);
    });
  });

  describe('TypeScript configuration', () => {
    test('--generate-tsconfig writes the configuration to the given file', async () => {
      const dir = project();

      const result = await runCli(dir, '--generate-tsconfig', 'tsconfig.jsii.json');

      expect(result.exitCode).toBeUndefined();
      expect(fs.existsSync(path.join(dir, 'tsconfig.jsii.json'))).toBe(true);
      expect(fs.existsSync(path.join(dir, 'tsconfig.json'))).toBe(false);
    });

    test('--project-references enables project references', async () => {
      const dir = project();

      const result = await runCli(dir, '--project-references');

      expect(result.exitCode).toBeUndefined();
      expect(JSON.parse(fs.readFileSync(path.join(dir, 'tsconfig.json'), 'utf-8')).compilerOptions.composite).toBe(
        true,
      );
    });

    test('--tsconfig uses the given configuration', async () => {
      const dir = project({ 'tsconfig.dev.json': JSON.stringify(userTsconfig()) });

      const result = await runCli(dir, '--tsconfig', 'tsconfig.dev.json');

      expect(result.exitCode).toBeUndefined();
      expect(result.stdout).toContain('✨ Successful');
      expect(fs.existsSync(path.join(dir, 'tsconfig.json'))).toBe(false);
    });

    test.each([
      ['strict', { notAnOption: true }, 'TS5023', 'notAnOption'],
      ['strict', { noEmitOnErorr: true }, 'TS5025', 'noEmitOnErorr'],
      ['off', { target: 'es1999' }, 'TS6046', '--target'],
      ['minimal', { declaration: 'true' }, 'TS5024', 'declaration'],
    ])('reports invalid compiler options with validation set to %s', async (rules, overrides, code, option) => {
      const dir = project({ 'tsconfig.json': JSON.stringify(userTsconfig(overrides)) });
      const result = await runCli(dir, '--tsconfig', 'tsconfig.json', '--validate-tsconfig', rules);
      const output = result.stdout + result.stderr;

      expect(result.exitCode).toBe(-1);
      expect(output).toContain(code);
      expect(output).toContain(option);
      expect(output).not.toContain('got: undefined');
    });

    test('jsii.tsconfig in package.json selects the configuration', async () => {
      const dir = project(
        { 'tsconfig.dev.json': JSON.stringify(userTsconfig()) },
        { jsii: { targets: {}, tsconfig: 'tsconfig.dev.json' } },
      );

      const result = await runCli(dir);

      expect(result.exitCode).toBeUndefined();
      expect(fs.existsSync(path.join(dir, 'tsconfig.json'))).toBe(false);
    });

    test('--tsconfig and --generate-tsconfig are mutually exclusive', async () => {
      const dir = project();

      const result = await runCli(dir, '--tsconfig', 'a.json', '--generate-tsconfig', 'b.json');

      expect(result.exitCode).not.toBeUndefined();
      expect(result.stderr).toContain('mutually exclusive');
    });

    // https://github.com/aws/jsii-compiler/issues/2983
    describe('JSII4009 (validation disabled)', () => {
      const compileWithValidationOff = async (...args: string[]) =>
        runCli(
          project({ 'tsconfig.dev.json': JSON.stringify(userTsconfig()) }),
          '--tsconfig',
          'tsconfig.dev.json',
          '--validate-tsconfig',
          'off',
          ...args,
        );

      test('is counted as a warning', async () => {
        const result = await compileWithValidationOff();

        expect(result.exitCode).toBeUndefined();
        expect(result.stdout).toContain('warning JSII4009');
        expect(result.stdout).toContain('Warnings: 1');
      });

      test('fails the build with --fail-on-warnings', async () => {
        const result = await compileWithValidationOff('--fail-on-warnings');

        expect(result.exitCode).toBe(1);
      });

      // https://github.com/aws/jsii-compiler/issues/3337
      test('does not write the assembly with --fail-on-warnings', async () => {
        const dir = project({ 'tsconfig.dev.json': JSON.stringify(userTsconfig()) });

        const result = await runCli(
          dir,
          '--tsconfig',
          'tsconfig.dev.json',
          '--validate-tsconfig',
          'off',
          '--fail-on-warnings',
        );

        expect(result.exitCode).toBe(1);
        expect(result.stdout).toContain('warning JSII4009');
        expect(fs.existsSync(path.join(dir, SPEC_FILE_NAME))).toBe(false);
      });

      test('is counted as silenced with --silence-warnings', async () => {
        const result = await compileWithValidationOff('--silence-warnings', 'JSII4009');

        expect(result.stdout).not.toContain('warning JSII4009');
        expect(result.stdout).toContain('Warnings: 0 (+1 silenced)');
      });

      test('fails the build when jsii.diagnostics makes it an error', async () => {
        const dir = project(
          { 'tsconfig.dev.json': JSON.stringify(userTsconfig()) },
          { jsii: { targets: {}, diagnostics: { JSII4009: 'error' } } },
        );

        const result = await runCli(dir, '--tsconfig', 'tsconfig.dev.json', '--validate-tsconfig', 'off');

        expect(result.exitCode).toBe(1);
        expect(result.stdout).toContain('error JSII4009');
        expect(result.stdout).toContain('Failed with errors');
        expect(fs.existsSync(path.join(dir, SPEC_FILE_NAME))).toBe(false);
      });
    });

    test('--validate-tsconfig selects the rule set', async () => {
      const dir = project({ 'tsconfig.dev.json': JSON.stringify(userTsconfig({ strict: false })) });

      const strict = await runCli(dir, '--tsconfig', 'tsconfig.dev.json', '--validate-tsconfig', 'strict');
      const off = await runCli(dir, '--tsconfig', 'tsconfig.dev.json', '--validate-tsconfig', 'off');

      expect(strict.exitCode).toBe(-1);
      expect(strict.stderr).toContain('Failed validation of tsconfig "compilerOptions" in "tsconfig.dev.json"');
      expect(strict.stdout).toContain('are not passing validation against rule set "strict"');
      expect(off.exitCode).toBeUndefined();
    });

    test('jsii.validateTsconfig in package.json selects the rule set', async () => {
      const dir = project(
        { 'tsconfig.dev.json': JSON.stringify(userTsconfig({ strict: false })) },
        { jsii: { targets: {}, tsconfig: 'tsconfig.dev.json', validateTsconfig: 'off' } },
      );

      const result = await runCli(dir);

      expect(result.exitCode).toBeUndefined();
    });
  });

  describe('--verbose', () => {
    // Diagnostics are shown by their category: warnings by default, suggestions (such as the missing description)
    // only when the output is at its most verbose.
    test('shows suggestions only at the highest levels of verbosity', async () => {
      const quiet = await runCli(project({}, { description: undefined }));
      const verbose = await runCli(project({}, { description: undefined }), '-vvv');

      expect(quiet.exitCode).toBeUndefined();
      expect(quiet.stdout).not.toContain('JSII0001');
      expect(verbose.exitCode).toBeUndefined();
      expect(verbose.stdout).toContain('JSII0001');
      expect(verbose.stderr).not.toContain('Debug Failure');
    });

    test('shows messages (such as the use of unsupported syntax) from the second level of verbosity', async () => {
      const dir = project({
        'index.ts': 'export class Klass { public static value = 0; static { Klass.value = 1; } }',
      });

      const info = await runCli(dir, '-v');
      const debug = await runCli(dir, '-vv');

      expect(info.stdout).not.toContain('JSII9998');
      expect(debug.stdout).toContain('JSII9998');
    });

    test.each([[['-v']], [['-vv']], [['-vvvv']]])('is accepted as %j', async (flags) => {
      const dir = project();

      const result = await runCli(dir, ...flags);

      expect(result.exitCode).toBeUndefined();
    });
  });
});

describe('@jsii suppress', () => {
  const source = (directive: string) => ({
    'index.ts': `export class Foo {
      ${directive}
      public foo(): void {}
    }`,
  });

  test('hides the warning it names', async () => {
    const result = await runCli(project(source('/** @jsii suppress JSII5019 */')));

    expect(result.exitCode).toBeUndefined();
    expect(result.stdout).not.toContain('JSII5019');
  });

  test('ignores an identifier that is not a diagnostic, and shows the warning', async () => {
    const result = await runCli(project(source('/** @jsii suppress not-a-diagnostic */')));

    expect(result.exitCode).toBeUndefined();
    expect(result.stdout).toContain('JSII5019');
  });
});

describe('jsii rules', () => {
  test('prints the rules of every rule set by default', async () => {
    const result = await runCli(process.cwd(), 'rules');

    expect(result.exitCode).toBeUndefined();
    expect(result.stdout).toContain('strict');
    expect(result.stdout).toContain('generated');
    expect(result.stdout).toContain('minimal');
    expect(result.stdout).toContain('─'.repeat(72));
  });

  test('prints the rules of a single rule set', async () => {
    const result = await runCli(process.cwd(), 'rules', 'strict');

    expect(result.exitCode).toBeUndefined();
    expect(result.stdout).toContain('strict');
    expect(result.stdout).not.toContain('─'.repeat(72));
  });
});

describe('jsii validate-tsconfig', () => {
  test('reports a valid configuration', async () => {
    const dir = project({ 'tsconfig.json': JSON.stringify(userTsconfig()) });

    const result = await runCli(dir, 'validate-tsconfig');

    expect(result.exitCode).toBeUndefined();
    expect(result.stdout).toContain('✨ "tsconfig.json" is valid against rule set "strict"');
  });

  test('reports an invalid configuration', async () => {
    const dir = project({ 'tsconfig.json': JSON.stringify(userTsconfig({ strict: false })) });

    const result = await runCli(dir, 'validate-tsconfig');

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('are not passing validation against rule set "strict"');
  });

  test('--rule-set selects the rule set, and "off" disables validation', async () => {
    const dir = project({ 'tsconfig.json': JSON.stringify(userTsconfig({ strict: false })) });

    const result = await runCli(dir, 'validate-tsconfig', '--rule-set', 'off');

    expect(result.exitCode).toBeUndefined();
    expect(result.stdout).toContain('Validation of typescript config "tsconfig.json" is disabled');
  });

  test('uses the configuration and rule set from package.json', async () => {
    const dir = project(
      { 'custom.json': JSON.stringify(userTsconfig()) },
      { jsii: { targets: {}, tsconfig: 'custom.json', validateTsconfig: 'strict' } },
    );

    const result = await runCli(dir, 'validate-tsconfig');

    expect(result.exitCode).toBeUndefined();
    expect(result.stdout).toContain('"custom.json" is valid against rule set "strict"');
  });

  // https://github.com/aws/jsii-compiler/issues/3144
  test('reports an unknown rule set in package.json the way compile does', async () => {
    const dir = project(
      { 'tsconfig.json': JSON.stringify(userTsconfig()) },
      { jsii: { targets: {}, validateTsconfig: 'bogus' } },
    );
    const error = '[ERROR] Invalid validateTsconfig "bogus", it must be one of strict, generated, minimal, off';

    const validated = await runCli(dir, 'validate-tsconfig');
    const compiled = await runCli(dir);

    expect(validated.exitCode).toBe(-1);
    expect(validated.stderr).toContain(error);
    expect(validated.stderr).not.toContain('TypeError');
    expect(compiled.exitCode).toBe(-1);
    expect(compiled.stderr).toContain(error);
  });

  test('fails when the configuration cannot be read', async () => {
    const dir = project();

    const result = await runCli(dir, 'validate-tsconfig', 'missing.json');

    expect(result.exitCode).toBe(-1);
    expect(result.stderr).toContain('Failed to read tsconfig at');
  });

  // https://github.com/aws/jsii-compiler/issues/2987
  test.each([
    [{ target: 'es5' }, 'target: Expected value to be one of ["es2022","es2023","esnext"], got: "es5"'],
    [
      { module: 'amd' },
      'module: Expected value to be one of ["node16","node18","node20","nodenext","commonjs"], got: "amd"',
    ],
    [{ noEmit: true }, 'noEmit: Expected value not to be true, got: true'],
    [{ downlevelIteration: true }, 'downlevelIteration: Unexpected field, got: downlevelIteration'],
  ])('describes the violation of %j the way the rule reads', async (overrides, violation) => {
    const dir = project({ 'tsconfig.json': JSON.stringify(userTsconfig(overrides)) });

    const result = await runCli(dir, 'validate-tsconfig');

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain(violation);
  });

  test('the configuration file and --rule-set given on the command line win over package.json', async () => {
    const dir = project(
      {
        'tsconfig.json': JSON.stringify(userTsconfig({ strict: false })),
        'custom.json': JSON.stringify(userTsconfig()),
      },
      { jsii: { targets: {}, tsconfig: 'tsconfig.json', validateTsconfig: 'off' } },
    );

    const result = await runCli(dir, 'validate-tsconfig', 'custom.json', '--rule-set', 'minimal');

    expect(result.exitCode).toBeUndefined();
    expect(result.stdout).toContain('✨ "custom.json" is valid against rule set "minimal"');
  });

  test('works without a package.json', async () => {
    const dir = project({ 'package.json': null, 'tsconfig.json': JSON.stringify(userTsconfig()) });

    const result = await runCli(dir, 'validate-tsconfig');

    expect(result.exitCode).toBeUndefined();
    expect(result.stdout).toContain('is valid');
  });
});

describe('colors', () => {
  // ANSI escape sequences, such as "\u001b[91m" for red.
  // eslint-disable-next-line no-control-regex
  const ANSI = /\u001b\[[\d;]*m/;

  /** Runs the CLI as if standard output and standard error were (or were not) a terminal. */
  async function runCliOnTerminal(isTTY: boolean, cwd: string, ...args: string[]) {
    const original = { stdout: process.stdout.isTTY, stderr: process.stderr.isTTY };
    process.stdout.isTTY = isTTY;
    process.stderr.isTTY = isTTY;
    try {
      return await runCli(cwd, ...args);
    } finally {
      process.stdout.isTTY = original.stdout;
      process.stderr.isTTY = original.stderr;
    }
  }

  const brokenProject = () => project({ 'index.ts': 'export class Klass { public method(): string { return 1; } }' });

  test('are used for diagnostics and errors when the output is a terminal', async () => {
    const result = await runCliOnTerminal(true, brokenProject());

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('TS2322');
    expect(result.stdout).toMatch(ANSI);
    expect(result.stderr).toContain('Compilation errors prevented the JSII assembly from being created');
    expect(result.stderr).toMatch(ANSI);
  });

  test('are used for the errors of the CLI when the output is a terminal', async () => {
    const result = await runCliOnTerminal(true, project(), '--tsconfig', 'missing.json');

    expect(result.exitCode).toBe(-1);
    expect(result.stderr).toContain('\u001b[91m[ERROR]\u001b[39m Failed to load tsconfig at');
  });

  test('are not used when the output is not a terminal', async () => {
    const compiled = await runCliOnTerminal(false, brokenProject());
    const failed = await runCliOnTerminal(false, project(), '--tsconfig', 'missing.json');

    expect(compiled.stdout).toContain('TS2322');
    expect(compiled.stdout).not.toMatch(ANSI);
    expect(compiled.stderr).not.toMatch(ANSI);
    expect(failed.stderr).toContain('[ERROR] Failed to load tsconfig at');
    expect(failed.stderr).not.toMatch(ANSI);
  });

  test('are not used for config parse errors when the output is not a terminal', async () => {
    const dir = project({ 'tsconfig.json': JSON.stringify({ extends: './missing.json' }) });
    const result = await runCliOnTerminal(false, dir, 'validate-tsconfig');

    expect(result.exitCode).toBe(-1);
    expect(result.stderr).toContain('TS5083');
    expect(result.stderr).not.toMatch(ANSI);
  });
});

describe('jsii --version', () => {
  test('prints the jsii and typescript versions', async () => {
    const result = await runCli(process.cwd(), '--version');

    expect(result.stdout).toMatch(/^\d+\.\d+\.\d+\S* \(build .+\), typescript \d+\.\d+\.\d+/);
  });
});

// These tests document current behavior that looks wrong. Each one references the issue that describes it.
describe('current behavior that is reported as an issue', () => {
  const run = async (dir: string, ...args: string[]) => runCli(dir, ...args);

  // https://github.com/aws/jsii-compiler/issues/2982
  test('reports the TS18003 error of a tsconfig that matches no input files', async () => {
    const { include, exclude, ...config } = userTsconfig({ outDir: 'lib', rootDir: 'lib' });
    const dir = project(
      { 'tsconfig.json': JSON.stringify(config), 'lib/index.ts': 'export class Klass {}', 'index.ts': null },
      { main: 'lib/index.js', types: 'lib/index.d.ts' },
    );

    const result = await run(dir, '--tsconfig', 'tsconfig.json');

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('TS18003');
    expect(result.stdout).toContain('No inputs were found');
    expect(result.stdout).toContain('JSII0004: Could not find "main" file');
  });

  describe('tsconfig validation with "paths"', () => {
    // https://github.com/aws/jsii-compiler/issues/2992
    test('allows "paths" without failing on internal "pathsBasePath"', async () => {
      const dir = project({ 'tsconfig.dev.json': JSON.stringify(userTsconfig({ paths: { '@x/*': ['./lib/*'] } })) });

      const validateResult = await run(dir, 'validate-tsconfig', 'tsconfig.dev.json');
      expect(validateResult.exitCode).toBeUndefined();

      const compileResult = await run(dir, '--tsconfig', 'tsconfig.dev.json', '--validate-tsconfig', 'strict');
      expect(compileResult.exitCode).toBeUndefined();
    });
  });
});

describe('user tsconfig inheritance', () => {
  describe('a tsconfig in a subdirectory with "extends"', () => {
    const files = () => ({
      'sub/tsconfig.json': JSON.stringify({ extends: './base.json', ...userTsconfig() }),
      'sub/base.json': JSON.stringify({ compilerOptions: { baseUrl: '.' } }),
    });

    // https://github.com/aws/jsii-compiler/issues/2991
    test('is resolved against its own directory when compiling, so the base is read', async () => {
      const result = await runCli(project(files()), '--tsconfig', 'sub/tsconfig.json', '--validate-tsconfig', 'strict');

      expect(result.exitCode).toBe(-1);
      expect(result.stdout).toContain('baseUrl: Unexpected field');
    });

    // https://github.com/aws/jsii-compiler/issues/2991
    test('is resolved against its own directory by validate-tsconfig, so the base is read', async () => {
      const result = await runCli(project(files()), 'validate-tsconfig', 'sub/tsconfig.json');

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('baseUrl: Unexpected field');
    });
  });

  test('resolves inherited paths at their origin and applies child overrides', async () => {
    const dir = project(
      {
        'index.ts': null,
        'src/index.ts': 'export class Nested {}',
        'src/excluded.ts': 'export const invalid: number = "not a number";',
        'base.json': JSON.stringify(userTsconfig({ baseUrl: '.' })),
        'sub/tsconfig.json': JSON.stringify({
          extends: './base.json',
          compilerOptions: { strict: true, outDir: '../lib', rootDir: '../src' },
        }),
        'sub/base.json': JSON.stringify({ extends: '../shared/base.json' }),
        'shared/base.json': JSON.stringify({
          ...userTsconfig({ strict: false }),
          include: ['../src/**/*.ts'],
          exclude: ['../src/excluded.ts'],
        }),
      },
      { main: 'lib/index.js', types: 'lib/index.d.ts' },
    );

    const validated = await runCli(dir, 'validate-tsconfig', 'sub/tsconfig.json');
    const compiled = await runCli(dir, '--tsconfig', 'sub/tsconfig.json');

    expect(validated.exitCode).toBeUndefined();
    expect(compiled.exitCode).toBeUndefined();
    expect(fs.existsSync(path.join(dir, 'lib/index.js'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'lib/index.d.ts'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'lib/excluded.js'))).toBe(false);
    const assembly = JSON.parse(fs.readFileSync(path.join(dir, SPEC_FILE_NAME), 'utf-8'));
    expect(Object.keys(assembly.types)).toEqual(['cli-test-package.Nested']);
  });

  describe.each([
    ['compile', ['--tsconfig', 'tsconfig.json'], 1],
    ['compile with validation off', ['--tsconfig', 'tsconfig.json', '--validate-tsconfig', 'off'], 1],
    ['validate-tsconfig', ['validate-tsconfig', 'tsconfig.json'], -1],
  ] as const)('%s', (_name, args, exitCode) => {
    test.each([
      ['missing base', null, 5083],
      ['malformed base', '{', 1005],
      ['circular inheritance', JSON.stringify({ extends: './tsconfig.json' }), 18000],
    ] as const)('reports %s', async (_failure, base, code) => {
      const dir = project({
        'tsconfig.json': JSON.stringify({ extends: './base.json', ...userTsconfig() }),
        'base.json': base,
      });

      const result = await runCli(dir, ...args);
      const output = result.stdout + result.stderr;

      expect(result.exitCode).toBe(exitCode);
      expect(output).toContain(`TS${code}`);
      expect(output).toContain('base.json');
      expect(output).not.toContain('JSII4000');
    });
  });

  test('reports failed inheritance before validating incomplete compiler options', async () => {
    const dir = project({
      'tsconfig.json': JSON.stringify({ extends: './missing.json', compilerOptions: { skipLibCheck: true } }),
    });

    const result = await runCli(dir, '--tsconfig', 'tsconfig.json');

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('TS5083');
    expect(result.stdout + result.stderr).not.toContain('JSII4000');
  });

  test.each([{ include: ['missing/**/*.ts'] }, { files: [] }])(
    'validates compiler options without requiring source files: %j',
    async (inputs) => {
      const dir = project({
        'tsconfig.json': JSON.stringify({ compilerOptions: userTsconfig().compilerOptions, ...inputs }),
      });

      const result = await runCli(dir, 'validate-tsconfig');

      expect(result.exitCode).toBeUndefined();
      expect(result.stdout).toContain('is valid against rule set "strict"');
    },
  );

  test('standalone validation remains disabled with the off rule set', async () => {
    const result = await runCli(project(), 'validate-tsconfig', 'missing.json', '--rule-set', 'off');

    expect(result.exitCode).toBeUndefined();
    expect(result.stdout).toContain('is disabled');
  });
});

/** A tsconfig that is valid for the "strict" rule set, with optional overrides to compiler options. */
function userTsconfig(overrides: Record<string, unknown> = {}) {
  return {
    compilerOptions: {
      alwaysStrict: true,
      declaration: true,
      esModuleInterop: true,
      lib: ['es2023'],
      module: 'node16',
      moduleResolution: 'node16',
      noEmitOnError: true,
      skipLibCheck: true,
      strict: true,
      target: 'es2023',
      ...overrides,
    },
    include: ['**/*.ts'],
    exclude: ['node_modules'],
  };
}
