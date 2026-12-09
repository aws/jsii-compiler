/*
 * ---------------------------------------------------------------------------
 * The middleman between an editor and TypeScript 7's language server
 * (`tsc --lsp --stdio`). It forwards every message in both directions, and adds
 * the diagnostics of jsii to those of TypeScript for the same file.
 *
 * TypeScript 7 delivers diagnostics only when the client asks for them
 * (`textDocument/diagnostic`, the pull model). Its answer to that request gets
 * the items of jsii added. After a run of the checks of jsii, a client that
 * supports it is asked to pull again (`workspace/diagnostic/refresh`). A client
 * that cannot pull gets `textDocument/publishDiagnostics` notifications, in
 * which the items of jsii are added to the ones TypeScript pushed last.
 * ---------------------------------------------------------------------------
 */
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { isJsiiProject } from './jsii-checker';
import {
  applyContentChanges,
  encodeMessage,
  JsiiDiagnosticsByUri,
  LspDiagnostic,
  LspMessage,
  MessageReader,
  mergePublishParams,
  mergePullResponse,
  sameDiagnostics,
} from './lsp-protocol';

/** Runs the checks of jsii on the text of the open files. */
export interface Checker {
  /** Resolves with the diagnostics, or rejects with {@link CheckCancelled} when `cancel` is called first. */
  check(overlay: Record<string, string>, changed: string[]): Promise<JsiiDiagnosticsByUri>;
  /** Stop the run in progress, if any. */
  cancel(): void;
  close(): void;
}

export class CheckCancelled extends Error {
  public constructor() {
    super('The check was cancelled');
  }
}

export interface MiddlemanOptions {
  /** The messages of the editor: read from `input`, answered on `output`. */
  readonly client: { readonly input: Readable; readonly output: Writable };
  /** The messages of TypeScript's server: read from `output` of the server, written to its `input`. */
  readonly server: { readonly input: Writable; readonly output: Readable };
  /** Make the checker of a jsii project. */
  readonly createChecker: (projectRoot: string) => Checker;
  /** How long to wait after the last event before the checks run. */
  readonly debounceMs: number;
  readonly log: (message: string) => void;
}

interface OpenDocument {
  readonly path: string;
  version: number;
  text: string;
}

const REFRESH_ID_PREFIX = 'jsii-refresh-';

export class Middleman {
  private readonly clientReader = new MessageReader();
  private readonly serverReader = new MessageReader();
  /** Open documents of the jsii project, by URI. */
  private readonly documents = new Map<string, OpenDocument>();
  /** Files whose text changed since the checks last started. */
  private readonly changedPaths = new Set<string>();
  /** The `textDocument/diagnostic` requests that wait for TypeScript's answer, with the URI they ask about. */
  private readonly pulls = new Map<number | string, string>();
  /** What TypeScript last pushed for each URI, for a client that cannot pull. */
  private readonly pushedByTypeScript = new Map<string, LspDiagnostic[]>();
  private jsii: JsiiDiagnosticsByUri = new Map();
  private projectRoot: string | undefined;
  private checker: Checker | undefined;
  private clientPulls = false;
  private clientRefreshes = false;
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private refreshCount = 0;

  public constructor(private readonly options: MiddlemanOptions) {
    options.client.input.on('data', (chunk: Buffer) => this.read(this.clientReader, chunk, (m) => this.fromClient(m)));
    options.server.output.on('data', (chunk: Buffer) => this.read(this.serverReader, chunk, (m) => this.fromServer(m)));
  }

  /** Stop the checks. The streams are the caller's to close. */
  public close(): void {
    clearTimeout(this.timer);
    this.checker?.close();
  }

  private read(reader: MessageReader, chunk: Buffer, handle: (message: LspMessage) => void) {
    for (const message of reader.push(chunk)) {
      handle(message);
    }
  }

  private toServer(message: LspMessage) {
    this.options.server.input.write(encodeMessage(message));
  }

  private toClient(message: LspMessage) {
    this.options.client.output.write(encodeMessage(message));
  }

  // ---- from the editor --------------------------------------------------------------------------------------------

  private fromClient(message: LspMessage) {
    switch (message.method) {
      case 'initialize':
        this.initialize(message.params);
        break;
      case 'textDocument/didOpen':
        this.documentOpened(message.params.textDocument);
        break;
      case 'textDocument/didChange':
        this.documentChanged(message.params);
        break;
      case 'textDocument/didSave':
        this.schedule();
        break;
      case 'textDocument/didClose':
        this.documentClosed(message.params.textDocument.uri);
        break;
      case 'textDocument/diagnostic':
        // Without a result id, TypeScript always answers with the full report, and so does this.
        this.pulls.set(message.id!, message.params.textDocument.uri);
        this.toServer({ ...message, params: { ...message.params, previousResultId: undefined } });
        return;
      default:
        if (message.method == null && typeof message.id === 'string' && message.id.startsWith(REFRESH_ID_PREFIX)) {
          return; // The answer to a request of this middleman.
        }
    }
    this.toServer(message);
  }

  private initialize(params: any) {
    this.clientPulls = params?.capabilities?.textDocument?.diagnostic != null;
    this.clientRefreshes = params?.capabilities?.workspace?.diagnostics?.refreshSupport === true;
    const folders: string[] = (params?.workspaceFolders ?? []).map((f: { uri: string }) => fileURLToPath(f.uri));
    if (params?.rootUri != null) {
      folders.push(fileURLToPath(params.rootUri));
    }
    this.projectRoot = folders.find(isJsiiProject);
    if (this.projectRoot != null) {
      this.checker = this.options.createChecker(this.projectRoot);
    }
  }

  private isProjectSource(file: string): boolean {
    return (
      this.projectRoot != null &&
      /\.(m|c)?tsx?$/.test(file) &&
      file.startsWith(this.projectRoot) &&
      !file.includes('/node_modules/')
    );
  }

  private documentOpened(textDocument: { uri: string; version: number; text: string }) {
    const file = fileURLToPath(textDocument.uri);
    if (this.checker == null || !this.isProjectSource(file)) {
      return;
    }
    this.documents.set(textDocument.uri, { path: file, version: textDocument.version, text: textDocument.text });
    this.changedPaths.add(file);
    this.schedule();
  }

  private documentChanged(params: { textDocument: { uri: string; version: number }; contentChanges: any[] }) {
    const document = this.documents.get(params.textDocument.uri);
    if (document == null) {
      return;
    }
    document.text = applyContentChanges(document.text, params.contentChanges);
    document.version = params.textDocument.version;
    this.changedPaths.add(document.path);
    if (this.running) {
      // The run in progress reads text that is out of date. It stops, and the checks run again when typing pauses.
      this.checker?.cancel();
      this.schedule();
    }
  }

  private documentClosed(uri: string) {
    const document = this.documents.get(uri);
    if (document != null) {
      this.documents.delete(uri);
      this.changedPaths.add(document.path);
      this.schedule();
    }
  }

  // ---- from TypeScript's server -----------------------------------------------------------------------------------

  private fromServer(message: LspMessage) {
    if (message.method === 'textDocument/publishDiagnostics') {
      this.pushedByTypeScript.set(message.params.uri, message.params.diagnostics ?? []);
      this.toClient({ ...message, params: mergePublishParams(message.params, this.jsii) });
      return;
    }
    if (message.method == null && message.id != null && this.pulls.has(message.id)) {
      const uri = this.pulls.get(message.id)!;
      this.pulls.delete(message.id);
      this.toClient(mergePullResponse(message, uri, this.jsii));
      return;
    }
    this.toClient(message);
  }

  // ---- the checks of jsii -----------------------------------------------------------------------------------------

  private schedule() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.startCheck(), this.options.debounceMs);
  }

  private startCheck() {
    if (this.checker == null) {
      return;
    }
    if (this.running) {
      // A run is in progress and will finish or be cancelled; it starts the next one if the text changed.
      this.schedule();
      return;
    }
    this.running = true;
    const overlay = Object.fromEntries([...this.documents.values()].map((d) => [d.path, d.text]));
    const changed = [...this.changedPaths];
    this.changedPaths.clear();
    this.checker.check(overlay, changed).then(
      (result) => {
        this.running = false;
        this.showResult(result);
      },
      (error) => {
        this.running = false;
        if (error instanceof CheckCancelled) {
          // The cancelled run did not read all of `changed`: the next one reads them again.
          for (const file of changed) {
            this.changedPaths.add(file);
          }
          this.schedule();
        } else {
          this.options.log(`The jsii checks failed: ${error?.message ?? error}`);
        }
      },
    );
  }

  private showResult(result: JsiiDiagnosticsByUri) {
    const before = this.jsii;
    this.jsii = result;
    const uris = new Set([...before.keys(), ...result.keys()]);
    const changedUris = [...uris].filter((uri) => !sameDiagnostics(before.get(uri), result.get(uri)));
    if (changedUris.length === 0) {
      return;
    }
    if (this.clientPulls) {
      if (this.clientRefreshes) {
        this.toClient({ id: `${REFRESH_ID_PREFIX}${++this.refreshCount}`, method: 'workspace/diagnostic/refresh' });
      }
      return;
    }
    for (const uri of changedUris) {
      this.toClient({
        method: 'textDocument/publishDiagnostics',
        params: mergePublishParams(
          { uri, version: this.documents.get(uri)?.version, diagnostics: this.pushedByTypeScript.get(uri) ?? [] },
          result,
        ),
      });
    }
  }
}
