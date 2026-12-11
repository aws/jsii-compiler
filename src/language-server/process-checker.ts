import { ChildProcess, fork } from 'node:child_process';
import * as path from 'node:path';

import type { CheckReply, CheckRequest } from './checker-process';
import { Checker, CheckCancelled } from './jsii-items';
import { JsiiDiagnosticsByUri, LspDiagnostic } from './lsp-protocol';

/**
 * A {@link Checker} that runs in a child process (`checker-process.js`), so that the checks, which block for seconds,
 * do not hold up the messages of the editor. The process is started with the first run and stays, with its TypeScript 7
 * process, its snapshot and the results of its last run, until a restart. A restart kills the process, and the next
 * run starts a new one.
 */
export class ProcessChecker implements Checker {
  private child: ChildProcess | undefined;
  private nextId = 0;
  private pending:
    | {
        id: number;
        resolve: (r: JsiiDiagnosticsByUri) => void;
        reject: (e: Error) => void;
        onCached?: (r: JsiiDiagnosticsByUri) => void;
      }
    | undefined;

  public constructor(private readonly projectRoot: string) {}

  public check(
    overlay: Record<string, string>,
    changed: string[],
    onCached?: (cached: JsiiDiagnosticsByUri) => void,
  ): Promise<JsiiDiagnosticsByUri> {
    // A new process starts from the disk, so it reads every open file again.
    const fresh = this.child == null;
    const child = (this.child ??= this.start());
    const request: CheckRequest = {
      type: 'check',
      id: ++this.nextId,
      overlay,
      changed: fresh ? Object.keys(overlay) : changed,
    };
    return new Promise((resolve, reject) => {
      this.pending = { id: request.id, resolve, reject, onCached };
      child.send(request);
    });
  }

  public restart(): void {
    const pending = this.pending;
    this.pending = undefined;
    this.child?.kill('SIGKILL');
    this.child = undefined;
    pending?.reject(new CheckCancelled());
  }

  public close(): void {
    this.child?.kill();
    this.child = undefined;
  }

  private start(): ChildProcess {
    const child = fork(path.join(__dirname, 'checker-process.js'), [this.projectRoot], { execArgv: [] });
    child.on('message', (reply: CheckReply) => this.onReply(reply));
    child.on('exit', () => {
      if (this.child === child) {
        this.child = undefined;
        this.pending?.reject(new Error('The jsii check process stopped'));
        this.pending = undefined;
      }
    });
    return child;
  }

  private onReply(reply: CheckReply) {
    if (reply.type === 'ready' || this.pending?.id !== reply.id) {
      return;
    }
    if (reply.type === 'cached') {
      this.pending.onCached?.(new Map(reply.diagnostics));
      return;
    }
    const { resolve, reject } = this.pending;
    this.pending = undefined;
    if (reply.type === 'failed') {
      reject(new Error(reply.message));
    } else {
      resolve(new Map<string, readonly LspDiagnostic[]>(reply.diagnostics));
    }
  }
}
