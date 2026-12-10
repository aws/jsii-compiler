/*
 * ---------------------------------------------------------------------------
 * The entry point of the jsii language server for VS Code's built-in
 * TypeScript support, started by `tsdk-ts6/lib/tsserver.js`. It starts the
 * `tsserver.js` of TypeScript 6 (`tsserver-location.ts`) with the same
 * arguments, and sits between it and VS Code (`tsserver-proxy.ts`).
 *
 * VS Code talks to tsserver over the IPC channel of the process when it passes
 * `--useNodeIpc`, else over the standard streams: a request is a line of JSON,
 * and a response or an event is framed by a `Content-Length` header.
 * ---------------------------------------------------------------------------
 */
import { ChildProcess, fork } from 'node:child_process';
import * as path from 'node:path';
import * as readline from 'node:readline';
import { Readable, Writable } from 'node:stream';

import { MessageReader } from './lsp-protocol';
import { ProcessChecker } from './process-checker';
import { findTsServer } from './tsserver-location';
import { TsServerChannel, TsServerMessage, TsServerProxy } from './tsserver-proxy';

/** How long to wait after the last open, save or edit before the checks of jsii run. */
const DEBOUNCE_MS = 300;

export function main(args: readonly string[]): void {
  const location = findTsServer(packageRootOfJsii(path.resolve(__dirname, '..', '..')), process.execPath);
  if (location == null) {
    process.stderr.write(
      '[jsii] Found no tsserver.js of TypeScript 6 or older: neither the project\'s own "typescript" nor the one that ' +
        'ships with VS Code. Install typescript@6 in the project, or use the TypeScript 7 server ' +
        '("js/ts.experimental.useTsgo": true and "js/ts.tsdk.path": "./node_modules/jsii/tsdk").\n',
    );
    process.exit(1);
  }
  const log = (message: string) => process.stderr.write(`[jsii] ${message}\n`);
  log(`Using ${location.tsserver} (${location.source === 'project' ? "the project's TypeScript" : "VS Code's"})`);

  const ipc = args.includes('--useNodeIpc');
  // `fork` needs an IPC channel; tsserver uses it only with `--useNodeIpc`.
  const server = fork(location.tsserver, args, {
    stdio: ipc ? ['inherit', 'inherit', 'inherit', 'ipc'] : ['pipe', 'pipe', 'inherit', 'ipc'],
  });
  const client = ipc ? ipcChannel(process) : streamChannel(process.stdin, process.stdout, 'framed');
  const serverChannel = ipc ? ipcChannel(server) : streamChannel(server.stdout!, server.stdin!, 'lines');

  // Only a semantic server has the diagnostics of a file. A syntactic one just forwards the messages.
  const mode = args[args.indexOf('--serverMode') + 1];
  const semantic = !args.includes('--serverMode') || mode === 'semantic';
  let proxy: TsServerProxy | undefined;
  if (semantic) {
    proxy = new TsServerProxy({
      client,
      server: serverChannel,
      createChecker: (projectRoot) => new ProcessChecker(projectRoot),
      debounceMs: DEBOUNCE_MS,
      log,
    });
  } else {
    client.onMessage((message) => serverChannel.send(message));
    serverChannel.onMessage((message) => client.send(message));
  }

  const stop = (code: number) => {
    proxy?.close();
    server.kill();
    process.exit(code);
  };
  server.on('exit', (code) => stop(code ?? 0));
  if (ipc) {
    process.on('disconnect', () => stop(0));
  } else {
    process.stdin.on('end', () => stop(0));
  }
}

/**
 * The directory from which the project's own `typescript` resolves: that of the package that depends on jsii, when
 * jsii is installed in its `node_modules`, else that of jsii itself.
 */
export function packageRootOfJsii(jsiiRoot: string): string {
  const parent = path.dirname(jsiiRoot);
  if (path.basename(parent) === 'node_modules') {
    return path.dirname(parent);
  }
  // A scoped install, `node_modules/@scope/jsii`.
  if (path.basename(parent).startsWith('@') && path.basename(path.dirname(parent)) === 'node_modules') {
    return path.dirname(path.dirname(parent));
  }
  return jsiiRoot;
}

/** The IPC channel of a process: this one, to VS Code, or the child, to tsserver. */
export function ipcChannel(proc: NodeJS.Process | ChildProcess): TsServerChannel {
  return {
    send: (message) => proc.send!(message),
    onMessage: (handler) => proc.on('message', (message) => handler(message as TsServerMessage)),
  };
}

/**
 * The standard streams of a process. tsserver reads one request per line, and writes each response or event with a
 * `Content-Length` header. `write` is the way this side writes: `framed` to VS Code, `lines` to tsserver.
 */
export function streamChannel(input: Readable, output: Writable, write: 'framed' | 'lines'): TsServerChannel {
  return {
    send: (message) => {
      const json = JSON.stringify(message);
      if (write === 'lines') {
        output.write(`${json}\r\n`);
      } else {
        // As tsserver writes it: the length counts the newline after the JSON.
        output.write(`Content-Length: ${Buffer.byteLength(json, 'utf8') + 1}\r\n\r\n${json}\n`);
      }
    },
    onMessage: (handler) => {
      if (write === 'framed') {
        // This side reads the lines of VS Code.
        readline.createInterface({ input, crlfDelay: Infinity }).on('line', (line) => {
          if (line.trim() !== '') {
            handler(JSON.parse(line));
          }
        });
      } else {
        const reader = new MessageReader();
        input.on('data', (chunk: Buffer) => {
          for (const message of reader.push(chunk)) {
            handler(message as unknown as TsServerMessage);
          }
        });
      }
    },
  };
}
