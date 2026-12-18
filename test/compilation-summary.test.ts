import * as fs from 'node:fs';

import { makeCliProject, mockYargsToTrackParse, runCli } from './cli-helpers';

jest.mock('yargs', () => mockYargsToTrackParse());

// The summary that the `jsii` CLI prints at the end of a build.

const projects = new Array<string>();
afterEach(() => {
  for (const dir of projects.splice(0)) {
    fs.rmSync(dir, { force: true, recursive: true });
  }
});

async function build(files: Record<string, string | null>, pkgJson: Record<string, unknown> = {}, ...args: string[]) {
  const dir = makeCliProject(files, pkgJson);
  projects.push(dir);
  return (await runCli(dir, ...args)).stdout;
}

/** Two JSII5018 warnings: properties named with words that are reserved in other languages. */
const TWO_WARNINGS = 'export class Foo {\n  public readonly default = 1;\n  public readonly package = 2;\n}';
/** Two TypeScript errors. */
const TWO_ERRORS = 'export const a: number = "a";\nexport const b: number = "b";\n';

test('a build without diagnostics is successful', async () => {
  const out = await build({});

  expect(out).toContain('✨ Successful\n');
  expect(out).toMatch(/Errors: 0 \| Warnings: 0 \| Time: \d+\.\d\ds/);
  expect(out).not.toContain('with warnings');
});

test('a build with warnings is successful with warnings', async () => {
  const out = await build({ 'index.ts': TWO_WARNINGS });

  expect(out).toContain('✨ Successful with warnings');
  expect(out).toContain('Errors: 0 | Warnings: 2');
  expect(out).not.toContain('silenced');
});

test('a build with errors failed with errors, and counts its warnings', async () => {
  const out = await build({ 'index.ts': TWO_ERRORS, 'README.md': null });

  expect(out).toContain('❌ Failed with errors');
  expect(out).toContain('Errors: 2 | Warnings: 1');
});

test('a build that only --fail-on-warnings fails failed with warnings treated as errors', async () => {
  const out = await build({ 'README.md': null }, {}, '--fail-on-warnings');

  expect(out).toContain('❌ Failed with warnings treated as errors');
  expect(out).not.toContain('Failed with errors');
  expect(out).toContain('Errors: 0 | Warnings: 1');
});

test('counts the silenced warnings apart', async () => {
  const out = await build({ 'index.ts': TWO_WARNINGS, 'README.md': null }, {}, '--silence-warnings', 'JSII5018');

  expect(out).toContain('✨ Successful with warnings');
  expect(out).toContain('Warnings: 1 (+2 silenced)');
});

test('a build whose warnings are all silenced is successful', async () => {
  const out = await build({ 'index.ts': TWO_WARNINGS }, {}, '--silence-warnings', 'JSII5018');

  expect(out).toContain('✨ Successful\n');
  expect(out).not.toContain('with warnings');
  expect(out).toContain('Warnings: 0 (+2 silenced)');
});

test('does not count suggestions and messages', async () => {
  // No description and no homepage: JSII0001 and JSII0002, which are suggestions. The missing README is made a message.
  const out = await build(
    {},
    {
      description: undefined,
      homepage: undefined,
      jsii: { targets: {}, diagnostics: { 'metadata/missing-readme': 'message' } },
    },
  );

  expect(out).toContain('✨ Successful\n');
  expect(out).toContain('Errors: 0 | Warnings: 0');
});
