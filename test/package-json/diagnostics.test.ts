import * as fs from 'node:fs';
import * as path from 'node:path';
import { SPEC_FILE_NAME } from '@jsii/spec';

import { compileJsiiForTest, TestWorkspace } from '../../src';
import { makeCliProject, mockYargsToTrackParse, runCli } from '../cli-helpers';

jest.mock('yargs', () => mockYargsToTrackParse());

// What the `jsii` CLI reports about the package.json of a project: the categories that `jsii.diagnostics` sets, and the
// warnings about peer dependencies.

const projects = new Array<string>();
afterEach(() => {
  for (const dir of projects.splice(0)) {
    fs.rmSync(dir, { force: true, recursive: true });
  }
});

/** Builds a project with these package.json attributes, with the jsii package "dependency" (0.0.1) installed. */
async function build(pkgJson: Record<string, unknown>, files: Record<string, string | null> = {}, ...args: string[]) {
  const dir = makeCliProject(files, pkgJson);
  projects.push(dir);
  const dependency = await TestWorkspace.withWorkspace(async (ws) => {
    ws.addDependency(await compileJsiiForTest('export class Foreign {}', { packageJson: { name: 'dependency' } }));
    const installed = path.join(dir, 'node_modules', 'dependency');
    fs.cpSync(ws.dependencyDir('dependency'), installed, { recursive: true });
    return installed;
  });
  expect(fs.existsSync(path.join(dependency, '.jsii'))).toBe(true);
  return { ...(await runCli(dir, ...args)), dir };
}

/** A peer dependency on "dependency" with no devDependency on it, which jsii reports as JSII0006. */
const PEER = { dependencies: { dependency: '^0.0.1' }, peerDependencies: { dependency: '^0.0.1' } };

describe('jsii.diagnostics', () => {
  test('sets the category of a diagnostic, in any case', async () => {
    const result = await build({
      description: undefined,
      homepage: undefined,
      jsii: {
        targets: {},
        diagnostics: {
          'metadata/package-json-missing-description': 'error',
          'metadata/package-json-missing-homepage': ' Warning ',
        },
      },
    });

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toMatch(/error JSII0001: A "description" field should be specified/);
    expect(result.stdout).toMatch(/warning JSII0002: A "homepage" field should be specified/);
  });

  test.each(['suggestion', 'message'])('can make a warning a %s', async (category) => {
    // No README.md: JSII0003, a warning by default, which fails the build with --fail-on-warnings.
    const NO_README = { 'README.md': null };
    const failing = await build({}, NO_README, '--fail-on-warnings');
    const result = await build(
      { jsii: { targets: {}, diagnostics: { 'metadata/missing-readme': category } } },
      NO_README,
      '--fail-on-warnings',
    );

    expect(failing.exitCode).toBe(1);
    expect(result.exitCode).toBeUndefined();
    expect(result.stdout).not.toContain('JSII0003');
  });

  test('applies to JSII0006 when raised to error, failing the build', async () => {
    const result = await build({ ...PEER, jsii: { targets: {}, diagnostics: { JSII0006: 'error' } } });

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('error JSII0006');
    expect(result.stdout).not.toContain('warning JSII0006');
    expect(result.stdout).toContain('Failed with errors');
    expect(fs.existsSync(path.join(result.dir, SPEC_FILE_NAME))).toBe(false);
  });

  test.each(['suggestion', 'message'])('applies to JSII0006 when lowered to %s', async (category) => {
    const failing = await build(PEER, {}, '--fail-on-warnings');
    const result = await build(
      { ...PEER, jsii: { targets: {}, diagnostics: { 'metadata/missing-dev-dependency': category } } },
      {},
      '--fail-on-warnings',
    );

    expect(failing.exitCode).toBe(1);
    expect(failing.stdout).toContain('warning JSII0006');
    expect(fs.existsSync(path.join(failing.dir, SPEC_FILE_NAME))).toBe(false);
    expect(result.exitCode).toBeUndefined();
    expect(result.stdout).not.toContain('JSII0006');
    expect(fs.existsSync(path.join(result.dir, SPEC_FILE_NAME))).toBe(true);
  });

  test('rejects an unknown category', async () => {
    const result = await build({
      jsii: { targets: {}, diagnostics: { 'metadata/missing-readme': 'invalid-category' } },
    });

    expect(result.exitCode).toBe(-1);
    expect(result.stderr).toContain("Invalid category 'invalid-category' for code 'metadata/missing-readme'");
  });
});

describe('peer dependencies', () => {
  test('a dependency does not have to be a peer dependency', async () => {
    const result = await build({ dependencies: { dependency: '^0.0.1' } });

    expect(result.exitCode).toBeUndefined();
    expect(result.stdout).not.toContain('JSII0006');
  });

  test('warns when a peer dependency has no devDependency (JSII0006)', async () => {
    const result = await build(PEER);

    expect(result.stdout).toContain('warning JSII0006');
  });

  test('warns when the devDependency of a peer dependency is another version (JSII0006)', async () => {
    const result = await build({ ...PEER, devDependencies: { dependency: '4.5.6' } });

    expect(result.stdout).toContain('warning JSII0006');
  });

  test('does not warn when the devDependency is a version in the range of the peer dependency', async () => {
    const result = await build({ ...PEER, devDependencies: { dependency: '0.0.1' } });

    expect(result.exitCode).toBeUndefined();
    expect(result.stdout).not.toContain('JSII0006');
  });

  test('a JSII0006 silenced with --silence-warnings does not fail the build with --fail-on-warnings', async () => {
    const failing = await build(PEER, {}, '--fail-on-warnings');
    const result = await build(PEER, {}, '--fail-on-warnings', '--silence-warnings', 'JSII0006');

    expect(failing.exitCode).toBe(1);
    expect(result.exitCode).toBeUndefined();
    expect(result.stdout).not.toContain('warning JSII0006');
    expect(result.stdout).toContain('Warnings: 0 (+1 silenced)');
    expect(fs.existsSync(path.join(result.dir, SPEC_FILE_NAME))).toBe(true);
  });
});
