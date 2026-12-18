import * as fs from 'node:fs';

import { makeCliProject, mockYargsToTrackParse, runCli } from '../cli-helpers';

jest.mock('yargs', () => mockYargsToTrackParse());

// The tsconfig rule sets, as a user sees them: `jsii rules` prints them, and `jsii validate-tsconfig` checks a
// tsconfig file against one of them.

const projects = new Array<string>();
afterEach(() => {
  for (const dir of projects.splice(0)) {
    fs.rmSync(dir, { force: true, recursive: true });
  }
});

/** A project with a tsconfig.json that has these compiler options. */
function withCompilerOptions(compilerOptions: Record<string, unknown>): string {
  const dir = makeCliProject({ 'tsconfig.json': JSON.stringify({ compilerOptions }) });
  projects.push(dir);
  return dir;
}

/** The compiler options that pass the "strict" rule set. */
const STRICT = {
  strict: true,
  target: 'es2023',
  lib: ['es2023'],
  module: 'node16',
  esModuleInterop: true,
  skipLibCheck: true,
  noEmitOnError: true,
  declaration: true,
};

async function validate(compilerOptions: Record<string, unknown>, ruleSet: string) {
  return runCli(withCompilerOptions(compilerOptions), 'validate-tsconfig', '--rule-set', ruleSet);
}

async function rules(ruleSet: string): Promise<string> {
  const result = await runCli(process.cwd(), 'rules', ruleSet);
  expect(result.exitCode).toBeUndefined();
  // The CLI colors its output.
  // eslint-disable-next-line no-control-regex
  return result.stdout.replace(/\u001b\[[0-9;]*m/g, '');
}

describe('jsii rules', () => {
  test.each(['strict', 'generated', 'minimal', 'off'])('prints a heading and a description for %s', async (set) => {
    const [heading, description] = (await rules(set)).split('\n');
    expect(heading).toBe(`Rule set: ${set}`);
    expect(description.length).toBeGreaterThan(0);
  });

  test('strict rejects unknown options and shows required and allowed values', async () => {
    const out = await rules('strict');
    expect(out).toContain('Validates the provided config against a strict rule set');
    expect(out).toContain('other options: rejected');
    expect(out).toMatch(/target\s+required; must be one of: es2022, es2023, esnext\n/);
  });

  test('shows strings as they are, and other values as JSON', async () => {
    const out = await rules('strict');
    expect(out).toMatch(/module\s+required; must be one of: node16, node18, node20, nodenext, commonjs\n/);
    expect(out).toMatch(/lib\s+required; must be one of: \["es2022"\], \["es2023"\], \["esnext"\]\n/);
    expect(out).toMatch(/strict\s+required; must be true\n/);
  });

  test('shows a rule that allows anything as "any value"', async () => {
    expect(await rules('strict')).toMatch(/outDir\s+any value\n/);
  });

  test('shows a constraint that several rules give once', async () => {
    const out = await rules('strict');
    // alwaysStrict is constrained by two rules that both read "must be true"
    expect(out).not.toContain('must be true; must be true');
    expect(out).toMatch(/alwaysStrict\s+must be true$/m);
  });

  test('minimal allows unknown options', async () => {
    const out = await rules('minimal');
    expect(out).toContain('other options: allowed');
    expect(out).toMatch(/noEmit\s+must not be true/);
  });

  test('off has no rules', async () => {
    const out = await rules('off');
    expect(out).toContain('Rule set: off');
    expect(out).toContain('No rules.');
  });
});

describe('jsii validate-tsconfig', () => {
  describe('the minimal rule set', () => {
    test('rejects a config without declaration', async () => {
      const result = await validate({}, 'minimal');
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('declaration: Expected value true, got: undefined');
    });

    test('accepts declaration', async () => {
      const result = await validate({ declaration: true }, 'minimal');
      expect(result.exitCode).toBeUndefined();
      expect(result.stdout).toContain('is valid against rule set "minimal"');
    });

    test('accepts composite without declaration', async () => {
      const result = await validate({ composite: true }, 'minimal');
      expect(result.exitCode).toBeUndefined();
    });

    test('rejects composite: false without declaration', async () => {
      const result = await validate({ composite: false }, 'minimal');
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('declaration: Expected value true, got: undefined');
    });

    test('rejects declaration: false even with composite', async () => {
      const result = await validate({ composite: true, declaration: false }, 'minimal');
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('declaration: Expected value not to be false, got: false');
    });
  });

  describe('the strict rule set', () => {
    test('accepts a config that satisfies it', async () => {
      const result = await validate(STRICT, 'strict');
      expect(result.exitCode).toBeUndefined();
      expect(result.stdout).toContain('is valid against rule set "strict"');
    });

    test('can set outDir', async () => {
      expect((await validate({ ...STRICT, outDir: 'lib' }, 'strict')).exitCode).toBeUndefined();
    });

    test('accepts decorator metadata and type roots', async () => {
      const result = await validate(
        { ...STRICT, emitDecoratorMetadata: true, typeRoots: ['./node_modules/@types'] },
        'strict',
      );
      expect(result.exitCode).toBeUndefined();
    });

    test('rejects a config that breaks it', async () => {
      const result = await validate({ ...STRICT, strict: false }, 'strict');
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('strict: Expected value true, got: false');
    });

    test('rejects composite without declaration', async () => {
      const { declaration: _, ...withoutDeclaration } = STRICT;
      const result = await validate({ ...withoutDeclaration, composite: true }, 'strict');
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('declaration: Expected value true, got: undefined');
    });

    test('flags a TypeScript option that is not on its allowlist', async () => {
      const result = await validate({ ...STRICT, removeComments: true }, 'strict');
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('removeComments: Unexpected field, got: removeComments');
    });

    test.each(['es2016', 'es2017', 'es2018', 'es2019', 'es2020', 'es2021'])(
      'reports a "target" of %s as it is written in the tsconfig file',
      async (target) => {
        const result = await validate({ ...STRICT, target }, 'strict');
        expect(result.exitCode).toBe(1);
        expect(result.stdout).toContain(
          `target: Expected value to be one of ["es2022","es2023","esnext"], got: "${target}"`,
        );
      },
    );

    test('accepts a "target" of es2022', async () => {
      expect((await validate({ ...STRICT, target: 'es2022' }, 'strict')).exitCode).toBeUndefined();
    });
  });
});
