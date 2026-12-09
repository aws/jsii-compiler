/*
 * ---------------------------------------------------------------------------
 * The process that runs the checks of jsii for the language server. The checks
 * are synchronous and take seconds on a big project, so they run here and not
 * in the process that forwards the messages of the editor. The parent sends
 * `check` messages and gets one `result` or `failed` message for each.
 * ---------------------------------------------------------------------------
 */
import { JsiiChecker } from './jsii-checker';
import { LspDiagnostic } from './lsp-protocol';

/** A message from the language server to this process. */
export interface CheckRequest {
  readonly type: 'check';
  readonly id: number;
  /** The text of the open files by file name. */
  readonly overlay: Record<string, string>;
  /** The files whose text changed since the last request. */
  readonly changed: string[];
}

/** A message from this process to the language server. */
export type CheckReply =
  | { readonly type: 'ready' }
  | {
      readonly type: 'result';
      readonly id: number;
      readonly diagnostics: Array<[string, LspDiagnostic[]]>;
      readonly ms: number;
    }
  | { readonly type: 'failed'; readonly id: number; readonly message: string };

/** The IPC channel of a child process, as `process` has it. */
export interface CheckChannel {
  send(reply: CheckReply): void;
  on(event: 'message', listener: (request: CheckRequest) => void): void;
  on(event: 'disconnect', listener: () => void): void;
}

/** Answer the requests on `channel` for the project at `projectRoot`, until the channel closes. */
export function serve(projectRoot: string, channel: CheckChannel, exit: () => void): void {
  let checker: JsiiChecker | undefined;
  channel.on('message', (request) => {
    const started = Date.now();
    try {
      checker ??= JsiiChecker.open(projectRoot);
      const diagnostics = [...checker.check(request.overlay, request.changed)].map(
        ([uri, items]) => [uri, [...items]] as [string, LspDiagnostic[]],
      );
      channel.send({ type: 'result', id: request.id, diagnostics, ms: Date.now() - started });
    } catch (e: any) {
      channel.send({ type: 'failed', id: request.id, message: e?.stack ?? String(e) });
    }
  });
  channel.on('disconnect', () => {
    checker?.close();
    exit();
  });
  channel.send({ type: 'ready' });
}

if (process.send != null && process.argv[2] != null) {
  serve(process.argv[2], process as unknown as CheckChannel, () => process.exit(0));
}
