/*
 * ---------------------------------------------------------------------------
 * The entry point of the jsii language server, started by `tsdk/tsgo` or by
 * `jsii --lsp --stdio`. The arguments (`--lsp --stdio`) go to the TypeScript 7
 * compiler, which runs as the real language server, and this process sits
 * between it and the editor.
 * ---------------------------------------------------------------------------
 */
import { spawn } from 'node:child_process';
import * as path from 'node:path';

import { resolveTypeScript7PackageDir } from '../compiler-host';
import { Middleman } from './middleman';
import { ProcessChecker } from './process-checker';

/** How long to wait after the last open, save or edit before the checks of jsii run. */
const DEBOUNCE_MS = 300;

export function main(args: readonly string[]): void {
  const tsc = path.join(resolveTypeScript7PackageDir(), 'bin', 'tsc');
  const server = spawn(process.execPath, [tsc, ...args], { stdio: ['pipe', 'pipe', 'inherit'] });
  const middleman = new Middleman({
    client: { input: process.stdin, output: process.stdout },
    server: { input: server.stdin, output: server.stdout },
    createChecker: (projectRoot) => new ProcessChecker(projectRoot),
    debounceMs: DEBOUNCE_MS,
    log: (message) => process.stderr.write(`[jsii] ${message}\n`),
  });
  const stop = (code: number) => {
    middleman.close();
    server.kill();
    process.exit(code);
  };
  server.on('exit', (code) => stop(code ?? 0));
  process.stdin.on('end', () => stop(0));
}
