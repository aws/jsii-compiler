import * as fs from 'node:fs';

import { compileJsiiForTest, Code, JsiiDiagnostic } from '../src';
import { makeCliProject, mockYargsToTrackParse, runCli } from './cli-helpers';

jest.mock('yargs', () => mockYargsToTrackParse());

const projects = new Array<string>();
afterEach(() => {
  for (const dir of projects.splice(0)) {
    fs.rmSync(dir, { force: true, recursive: true });
  }
});

/** Runs the CLI on a project with this index.ts, and a README.md so that JSII0003 is not reported. */
async function build(source: string, ...args: string[]) {
  const dir = makeCliProject({ 'index.ts': source });
  projects.push(dir);
  return runCli(dir, ...args);
}

/** A class with a JSII5018 warning (a property named "default") and a JSII5019 warning (a method named "foo"). */
const TWO_WARNINGS = 'export class Foo {\n  public readonly default = 1;\n  public foo(): void {}\n}';

/** The files of a project with this index.ts, and a README.md so that JSII0003 is not reported. */
function withReadme(source: string) {
  return { 'index.ts': source, 'README.md': '# Test package' };
}

describe('--silence-warnings', () => {
  test.each([
    ['a JSII code', 'JSII5018'],
    ['a JSII code in lower case', 'jsii5018'],
    ['a plain number', '5018'],
    ['a full diagnostic name', 'language-compatibility/reserved-word'],
    ['the name after the slash', 'reserved-word'],
  ])('takes %s', async (_name, silenced) => {
    const result = await build(TWO_WARNINGS, '--silence-warnings', silenced);

    expect(result.exitCode).toBeUndefined();
    expect(result.stdout).toContain('Warnings: 1 (+1 silenced)');
    expect(result.stdout).not.toContain('JSII5018');
    expect(result.stdout).toContain('JSII5019');
  });

  test('takes a category, which silences all of its warnings', async () => {
    const result = await build(TWO_WARNINGS, '--fail-on-warnings', '--silence-warnings', 'language-compatibility');

    expect(result.exitCode).toBeUndefined();
    expect(result.stdout).toContain('Warnings: 0 (+2 silenced)');
  });

  test.each(['does-not-exist', 'fake-category/fake-name'])('rejects the unknown warning %s', async (silenced) => {
    const result = await build(TWO_WARNINGS, '--silence-warnings', silenced);

    expect(result.exitCode).toBe(-1);
    expect(result.stderr).toContain(`Unknown warning "${silenced}"`);
    expect(result.stderr).not.toMatch(/\n\s+at /);
  });

  test('does not silence another warning', async () => {
    const result = await build(TWO_WARNINGS, '--fail-on-warnings', '--silence-warnings', 'JSII5019');

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('JSII5018');
  });

  test('does not silence an error', async () => {
    // JSII1999 (an index signature) is an error.
    const source = 'export class Foo {\n  [key: string]: unknown;\n}';

    const result = await build(source, '--silence-warnings', 'JSII1999');

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('error JSII1999');
  });

  test('does not silence a TypeScript error', async () => {
    const result = await build('export const x: number = "x";', '--silence-warnings', '2322');

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('TS2322');
  });

  test('a silenced warning does not fail the build with --fail-on-warnings', async () => {
    const result = await build(TWO_WARNINGS, '--fail-on-warnings', '--silence-warnings', 'JSII5018', 'JSII5019');

    expect(result.exitCode).toBeUndefined();
    expect(result.stdout).toContain('Warnings: 0 (+2 silenced)');
  });
});

describe('Code.lookupByPartialName', () => {
  test('exact full name match', () => {
    const results = Code.lookupByPartialName('language-compatibility/reserved-word');
    expect(results).toHaveLength(1);
    expect(results[0].code).toBe(5018);
  });

  test('no match for unknown full name', () => {
    expect(Code.lookupByPartialName('fake/name')).toHaveLength(0);
  });

  test('matches by category', () => {
    const results = Code.lookupByPartialName('language-compatibility');
    expect(results.length).toBeGreaterThan(1);
    expect(results.every((c) => c.name.startsWith('language-compatibility/'))).toBe(true);
  });

  test('matches by specific name', () => {
    const results = Code.lookupByPartialName('reserved-word');
    expect(results).toHaveLength(1);
    expect(results[0].name).toBe('language-compatibility/reserved-word');
  });

  test('no match for unknown partial name', () => {
    expect(Code.lookupByPartialName('nonexistent')).toHaveLength(0);
  });
});

describe('inline @jsii suppress', () => {
  test('suppresses by JSII code on a method', () => {
    const result = compileJsiiForTest(
      withReadme(`
      export class Foo {
        /** @jsii suppress JSII5019 */
        public foo(): void { /* noop */ }
      }
    `),
      { captureDiagnostics: true },
      { failOnWarnings: true },
    );
    expect(result.type).toBe('success');
  });

  test('suppresses by JSII code on a property', () => {
    const result = compileJsiiForTest(
      withReadme(`
      export class Foo {
        /** @jsii suppress JSII5019 */
        public readonly foo: string = 'bar';
      }
    `),
      { captureDiagnostics: true },
      { failOnWarnings: true },
    );
    expect(result.type).toBe('success');
  });

  test('suppresses by plain number', () => {
    const result = compileJsiiForTest(
      withReadme(`
      export class Foo {
        /** @jsii suppress 5019 */
        public foo(): void { /* noop */ }
      }
    `),
      { captureDiagnostics: true },
      { failOnWarnings: true },
    );
    expect(result.type).toBe('success');
  });

  test('suppresses by diagnostic name', () => {
    const result = compileJsiiForTest(
      withReadme(`
      export class Foo {
        /** @jsii suppress member-name-conflicts-with-type-name */
        public foo(): void { /* noop */ }
      }
    `),
      { captureDiagnostics: true },
      { failOnWarnings: true },
    );
    expect(result.type).toBe('success');
  });

  test('suppresses by category name', () => {
    const result = compileJsiiForTest(
      withReadme(`
      export class Foo {
        /** @jsii suppress language-compatibility */
        public foo(): void { /* noop */ }
      }
    `),
      { captureDiagnostics: true },
      { failOnWarnings: true },
    );
    expect(result.type).toBe('success');
  });

  test('ignores explanation text after the code', () => {
    const result = compileJsiiForTest(
      withReadme(`
      export class Foo {
        /** @jsii suppress JSII5019 this name is intentional */
        public foo(): void { /* noop */ }
      }
    `),
      { captureDiagnostics: true },
      { failOnWarnings: true },
    );
    expect(result.type).toBe('success');
  });

  test('a reason with a comma or on more lines does not fail the build', () => {
    const result = compileJsiiForTest(
      withReadme(`
      export class Foo {
        /**
         * @jsii suppress JSII5019 this name is intentional, it mirrors
         * the upstream API
         */
        public foo(): void { /* noop */ }
      }
    `),
      { captureDiagnostics: true },
      { failOnWarnings: true },
    );
    expect(result.type).toBe('success');
  });

  test('multiple tags suppress multiple warnings', () => {
    const result = compileJsiiForTest(
      withReadme(`
      export class Do {
        /**
         * @jsii suppress JSII5018
         * @jsii suppress JSII5019
         */
        public do(): void { /* noop */ }
      }
    `),
      { captureDiagnostics: true },
      { failOnWarnings: true },
    );
    expect(result.type).toBe('success');
  });

  test('does not suppress a different warning code', () => {
    const result = compileJsiiForTest(
      withReadme(`
      export class Foo {
        /** @jsii suppress JSII9999 */
        public foo(): void { /* noop */ }
      }
    `),
      { captureDiagnostics: true },
      { failOnWarnings: true },
    );
    expect(result.type).toBe('failure');
  });

  test('diagnostic is still emitted when suppressed', () => {
    const result = compileJsiiForTest(
      withReadme(`
      export class Foo {
        /** @jsii suppress JSII5019 */
        public foo(): void { /* noop */ }
      }
    `),
      { captureDiagnostics: true },
      { failOnWarnings: true },
    );
    expect(result.type).toBe('success');
    const diags5019 = result.diagnostics.filter((d) => JsiiDiagnostic.isJsiiDiagnostic(d) && d.jsiiCode === 5019);
    expect(diags5019.length).toBeGreaterThan(0);
  });

  test('class-level suppression applies to members', () => {
    const result = compileJsiiForTest(
      withReadme(`
      /** @jsii suppress JSII5019 */
      export class Foo {
        public foo(): void { /* noop */ }
      }
    `),
      { captureDiagnostics: true },
      { failOnWarnings: true },
    );
    expect(result.type).toBe('success');
  });
});
