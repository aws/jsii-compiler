import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as log4js from 'log4js';

import { makeProjectInfo } from './make-project-info';
import { Compiler, EmitResult } from '../../../src/compiler';
import { stripAnsi } from '../../../src/utils';

// The watch mode of the `Compiler` class, which a test can only stop through the class: the CLI's --watch runs until
// the process is killed (test/cli-watch.test.ts starts it in a process of its own, which jest cannot see the coverage
// of). The configuration as a build reads it is in test/compiler-config.test.ts.

let sourceDir: string;
const recording = log4js.recording();

beforeEach(() => {
  sourceDir = mkdtempSync(join(tmpdir(), 'jsii-compiler-config-'));
  writeFileSync(join(sourceDir, 'index.ts'), 'export class MarkerA {}');
  writeFileSync(join(sourceDir, 'README.md'), '# Test Package');
  log4js.configure({
    appenders: { recording: { type: 'recording' } },
    categories: { default: { appenders: ['recording'], level: 'trace' } },
  });
  recording.erase();
});

afterEach(() => {
  log4js.configure({
    appenders: { console: { type: 'console' } },
    categories: { default: { appenders: ['console'], level: 'off' } },
  });
  rmSync(sourceDir, { force: true, recursive: true });
});

describe('"watch" mode', () => {
  test('logs jsii diagnostics of each compilation', async () => {
    rmSync(join(sourceDir, 'README.md'));
    const compiler = new Compiler({ projectInfo: makeProjectInfo(sourceDir, 'index.d.ts') });

    let compiled!: (result: EmitResult) => void;
    const firstCompilation = new Promise<EmitResult>((resolve) => {
      compiled = resolve;
    });
    const watch = await compiler.watch({
      nonBlocking: true,
      reportDiagnostics: () => undefined,
      reportWatchStatus: () => undefined,
      compilationComplete: (emitResult) => compiled(emitResult),
    });
    try {
      expect((await firstCompilation).emitSkipped).toBe(false);
    } finally {
      watch.close();
    }

    const logged = recording
      .replay()
      .filter((event) => event.categoryName === 'diagnostics')
      .map((event) => stripAnsi(event.data.join(' ')));
    expect(logged).toEqual([expect.stringContaining('JSII0003: There is no "README.md" file.')]);
  }, 25_000);
});
