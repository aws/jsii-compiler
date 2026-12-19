import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

import { compileJsiiForTest, TestWorkspace } from '../src';
import { makeCliProject } from './cli-helpers';

jest.setTimeout(120_000);

// Run the CLI in this one node process. The `tsx` command starts the CLI in a second process,
// which a signal sent to the command does not reach.
const TSX_IMPORT = pathToFileURL(path.join(__dirname, '..', 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
const MAIN = path.join(__dirname, '..', 'src', 'main.ts');

describe('jsii --watch', () => {
  let dir: string;
  let child: ReturnType<typeof spawn> | undefined;
  let output = '';

  /**
   * Waits for the condition. With `change`, the change is made again every second until then, because a file system may
   * drop or delay the event of a change made right after the watch started. Such a change must be safe to repeat.
   */
  async function eventually(condition: () => boolean, what: string, change?: () => void) {
    const deadline = Date.now() + 60_000;
    let lastChange = 0;
    while (!condition()) {
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for ${what}. The output so far:\n${output}`);
      }
      if (change != null && Date.now() - lastChange >= 1_000) {
        lastChange = Date.now();
        change();
      }
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  beforeEach(() => {
    dir = makeCliProject();
    output = '';
  });

  afterEach(async () => {
    // Wait for the watcher to stop, so it does not write to the directory while it is removed.
    if (child != null && child.exitCode == null && child.signalCode == null) {
      const exited = new Promise((resolve) => child!.once('exit', resolve));
      child.kill('SIGKILL');
      await exited;
    }
    if (child?.pid != null) {
      // No watcher process is left behind: signal 0 only checks that the process exists.
      expect(() => process.kill(child!.pid!, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
    }
    child = undefined;
    // Second safety net: retry in case a late write is still finishing.
    fs.rmSync(dir, { force: true, recursive: true, maxRetries: 10, retryDelay: 100 });
  });

  function start(flag: string, ...args: string[]) {
    child = spawn(process.execPath, ['--import', TSX_IMPORT, MAIN, flag, ...args], {
      cwd: dir,
      env: { ...process.env, JSII_SILENCE_SUPPORT_WARNING: '1', NO_COLOR: '1' },
    });
    child.stdout?.on('data', (chunk) => (output += chunk));
    child.stderr?.on('data', (chunk) => (output += chunk));
  }

  // The watcher may still be writing .jsii when the test reads it. A file that is not
  // valid JSON yet counts as "not written", and the next poll reads it again.
  const assembly = () => {
    try {
      return JSON.parse(fs.readFileSync(path.join(dir, '.jsii'), 'utf-8'));
    } catch (e) {
      if (e instanceof SyntaxError) {
        return {};
      }
      throw e;
    }
  };
  const hasType = (name: string) => fs.existsSync(path.join(dir, '.jsii')) && name in (assembly().types ?? {});

  test('reports config parse errors and recovered validation errors once', async () => {
    fs.writeFileSync(
      path.join(dir, 'tsconfig.json'),
      JSON.stringify({
        extends: './base.json',
        compilerOptions: { declaration: false },
        watchOptions: { watchFile: 'dynamicPriorityPolling' },
      }),
    );

    start('--watch', '--tsconfig', 'tsconfig.json', '--validate-tsconfig', 'strict');
    await eventually(() => output.includes('Watching for file changes.'), 'the config error to be reported');

    expect(output.match(/TS5083/g)).toHaveLength(1);

    const strictBase = fs.readFileSync(path.join(__dirname, '..', 'tsconfig-bases', 'tsconfig.strict.json'));
    output = '';
    await eventually(
      () => output.includes('Watching for file changes.'),
      'the validation error to be reported',
      () => fs.writeFileSync(path.join(dir, 'base.json'), strictBase),
    );

    // Copying the file again can start more builds; only the first one counts.
    const firstBuild = output.slice(0, output.indexOf('Watching for file changes.'));
    expect(firstBuild.match(/JSII4000/g)).toHaveLength(1);
    expect(firstBuild).not.toContain('TS5083');
    expect(child?.exitCode).toBeNull();
  });

  test.each(['--watch', '-w'])('%s compiles, keeps running, and recompiles when a file changes', async (flag) => {
    start(flag);

    await eventually(() => hasType('cli-test-package.Klass'), 'the first compilation');
    expect(child?.exitCode).toBeNull();

    await eventually(
      () => hasType('cli-test-package.Added'),
      'the recompilation',
      () => fs.writeFileSync(path.join(dir, 'index.ts'), 'export class Klass {}\nexport class Added {}\n'),
    );
    expect(child?.exitCode).toBeNull();
  });

  test('reports JSII0006 for a peer dependency with no devDependency', async () => {
    const packageJson = path.join(dir, 'package.json');
    fs.writeFileSync(
      packageJson,
      JSON.stringify({
        ...JSON.parse(fs.readFileSync(packageJson, 'utf-8')),
        dependencies: { dependency: '^0.0.1' },
        peerDependencies: { dependency: '^0.0.1' },
      }),
    );
    await TestWorkspace.withWorkspace(async (ws) => {
      ws.addDependency(await compileJsiiForTest('export class Foreign {}', { packageJson: { name: 'dependency' } }));
      fs.cpSync(ws.dependencyDir('dependency'), path.join(dir, 'node_modules', 'dependency'), { recursive: true });
    });

    start('--watch');
    await eventually(() => output.includes('Watching for file changes.'), 'the first compilation');

    // A warning does not fail the build: the assembly is written before the status line.
    expect(hasType('cli-test-package.Klass')).toBe(true);
    expect(output).toContain('warning JSII0006');
    expect(child?.exitCode).toBeNull();
  });

  test('reports a compilation error and keeps watching', async () => {
    start('--watch');
    await eventually(() => hasType('cli-test-package.Klass'), 'the first compilation');

    await eventually(
      () => output.includes("Cannot find name 'Missing'"),
      'the error to be reported',
      () => fs.writeFileSync(path.join(dir, 'index.ts'), 'export class Klass extends Missing {}\n'),
    );
    expect(child?.exitCode).toBeNull();

    await eventually(
      () => hasType('cli-test-package.Fixed'),
      'the compilation after the fix',
      () => fs.writeFileSync(path.join(dir, 'index.ts'), 'export class Klass {}\nexport class Fixed {}\n'),
    );
  });
});
