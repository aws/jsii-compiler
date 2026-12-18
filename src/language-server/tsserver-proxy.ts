/*
 * ---------------------------------------------------------------------------
 * The middleman between VS Code's built-in TypeScript support and TypeScript
 * 6's `tsserver.js`. It forwards every message of the tsserver protocol in both
 * directions, and adds the diagnostics of jsii (`jsii-items.ts`) to those of
 * TypeScript for the same file: to the `semanticDiag` events, which answer
 * `geterr`, and to the answers to `semanticDiagnosticsSync`. After a run of the
 * checks of jsii, it sends a new `semanticDiag` event for each file whose items
 * changed, which VS Code takes as the semantic diagnostics of that file.
 * ---------------------------------------------------------------------------
 */
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { Checker, JsiiItems, uriOf } from './jsii-items';
import { ContentChange, JSII_SOURCE, LspDiagnostic, LspPosition, TAG_UNNECESSARY } from './lsp-protocol';

/** A message of the tsserver protocol: a request, a response or an event. */
export interface TsServerMessage {
  readonly seq: number;
  readonly type: 'request' | 'response' | 'event';
  readonly command?: string;
  readonly event?: string;
  readonly request_seq?: number;
  readonly arguments?: any;
  readonly body?: any;
  readonly [key: string]: unknown;
}

/** A way to send and receive messages: the IPC channel of a process, or framed text on its streams. */
export interface TsServerChannel {
  send(message: TsServerMessage): void;
  onMessage(handler: (message: TsServerMessage) => void): void;
}

export interface TsServerProxyOptions {
  /** The messages of VS Code. */
  readonly client: TsServerChannel;
  /** The messages of TypeScript's `tsserver.js`. */
  readonly server: TsServerChannel;
  readonly createChecker: (projectRoot: string) => Checker;
  readonly debounceMs: number;
  readonly log: (message: string) => void;
}

/** A position of the tsserver protocol: 1-based line and character (`offset`). */
interface Location {
  readonly line: number;
  readonly offset: number;
}

export class TsServerProxy {
  private readonly items: JsiiItems;
  /**
   * The semantic diagnostics TypeScript sent last for each open file, by its URI, with the file name as TypeScript
   * gave it. TypeScript gives file names with `/` separators, also on Windows, so they are compared as URIs.
   */
  private readonly typeScriptDiagnostics = new Map<
    string,
    { readonly file: string; readonly diagnostics: unknown[] }
  >();
  /** The `semanticDiagnosticsSync` requests that wait for TypeScript's answer, with the file they ask about. */
  private readonly syncRequests = new Map<number, string>();
  /** A version for each open file, which the tsserver protocol does not have. */
  private readonly versions = new Map<string, number>();

  public constructor(private readonly options: TsServerProxyOptions) {
    const { createChecker, debounceMs, log } = options;
    this.items = new JsiiItems({ createChecker, debounceMs, log, onChanged: (uris) => this.showChangedUris(uris) });
    options.client.onMessage((message) => this.fromClient(message));
    options.server.onMessage((message) => this.fromServer(message));
  }

  /** Stop the checks. */
  public close(): void {
    this.items.close();
  }

  private fromClient(message: TsServerMessage) {
    if (message.type === 'request') {
      this.request(message.command, message.arguments ?? {}, message.seq);
    }
    this.options.server.send(message);
  }

  private request(command: string | undefined, args: any, seq: number) {
    switch (command) {
      case 'open':
        this.opened(args);
        break;
      case 'updateOpen':
        for (const opened of args.openFiles ?? []) {
          this.opened({ ...opened, fileContent: opened.fileContent ?? opened.content });
        }
        for (const { fileName, textChanges } of args.changedFiles ?? []) {
          this.changed(fileName, (textChanges ?? []).map(toContentChange));
        }
        for (const file of args.closedFiles ?? []) {
          this.closed(typeof file === 'string' ? file : file.file);
        }
        break;
      case 'change':
        this.changed(args.file, [
          toContentChange({
            start: { line: args.line, offset: args.offset },
            end: { line: args.endLine, offset: args.endOffset },
            newText: args.insertString ?? '',
          }),
        ]);
        break;
      case 'close':
        this.closed(args.file);
        break;
      case 'watchChange':
        for (const change of Array.isArray(args) ? args : [args]) {
          for (const file of [...(change.created ?? []), ...(change.deleted ?? []), ...(change.updated ?? [])]) {
            this.items.watchedFileChanged(uriOf(file));
          }
        }
        break;
      case 'semanticDiagnosticsSync':
        // shortcut: with `includeLinePosition`, the diagnostics have another shape, and get no items of jsii. VS Code
        // does not ask for them; add them if a client does.
        if (!args.includeLinePosition) {
          this.syncRequests.set(seq, args.file);
        }
        break;
    }
  }

  private opened(args: { file: string; fileContent?: string; projectRootPath?: string }) {
    if (args.projectRootPath != null) {
      this.items.addFolders([args.projectRootPath]);
    }
    const text = args.fileContent ?? readFileIfAny(args.file);
    if (text != null) {
      this.versions.set(args.file, 1);
      this.items.documentOpened(uriOf(args.file), 1, text);
    }
  }

  private changed(file: string, changes: readonly ContentChange[]) {
    const version = (this.versions.get(file) ?? 0) + 1;
    this.versions.set(file, version);
    this.items.documentChanged(uriOf(file), version, changes);
  }

  private closed(file: string) {
    this.versions.delete(file);
    this.typeScriptDiagnostics.delete(uriOf(file));
    this.items.documentClosed(uriOf(file));
  }

  private fromServer(message: TsServerMessage) {
    if (message.type === 'event' && message.event === 'semanticDiag' && message.body?.file != null) {
      const file: string = message.body.file;
      this.typeScriptDiagnostics.set(uriOf(file), { file, diagnostics: message.body.diagnostics ?? [] });
      this.options.client.send(this.semanticDiagEvent(message, file));
      return;
    }
    const file = message.type === 'response' ? this.syncRequests.get(message.request_seq!) : undefined;
    if (file != null) {
      this.syncRequests.delete(message.request_seq!);
      if (message.success === true && Array.isArray(message.body)) {
        this.options.client.send({ ...message, body: [...message.body, ...this.jsiiDiagnosticsOf(file)] });
        return;
      }
    }
    this.options.client.send(message);
  }

  private semanticDiagEvent(event: TsServerMessage, file: string): TsServerMessage {
    const diagnostics = [
      ...(this.typeScriptDiagnostics.get(uriOf(file))?.diagnostics ?? []),
      ...this.jsiiDiagnosticsOf(file),
    ];
    return { ...event, body: { ...event.body, file, diagnostics } };
  }

  private jsiiDiagnosticsOf(file: string) {
    return this.items.itemsOf(uriOf(file)).map(toTsServerDiagnostic);
  }

  /**
   * Send the semantic diagnostics again for each open file whose items changed. The items of other files, such as the
   * note on `package.json`, go to the log: VS Code shows the diagnostics of tsserver only for the files it opened.
   */
  private showChangedUris(uris: readonly string[]) {
    for (const uri of uris) {
      const file = this.typeScriptDiagnostics.get(uri)?.file;
      if (file != null) {
        // TypeScript has sent its diagnostics of the file. Until then, its own event brings the items of jsii too.
        const event: TsServerMessage = { seq: 0, type: 'event', event: 'semanticDiag', body: { file } };
        this.options.client.send(this.semanticDiagEvent(event, file));
      } else {
        for (const item of this.items.itemsOf(uri)) this.options.log(item.message);
      }
    }
  }
}

function toContentChange(edit: { start: Location; end: Location; newText: string }): ContentChange {
  return { range: { start: toPosition(edit.start), end: toPosition(edit.end) }, text: edit.newText };
}

function toPosition(location: Location): LspPosition {
  return { line: location.line - 1, character: location.offset - 1 };
}

function toLocation(position: LspPosition): Location {
  return { line: position.line + 1, offset: position.character + 1 };
}

/**
 * The categories of tsserver for the severities of LSP. VS Code shows a `suggestion` as a hint, and has no category
 * for information, so information is shown as a hint too.
 */
const CATEGORIES: Record<number, string> = { 1: 'error', 2: 'warning', 3: 'suggestion', 4: 'suggestion' };

/** A jsii item as a diagnostic of the tsserver protocol. */
export function toTsServerDiagnostic(item: LspDiagnostic) {
  return {
    start: toLocation(item.range.start),
    end: toLocation(item.range.end),
    text: item.message,
    code: item.code,
    category: CATEGORIES[item.severity] ?? 'error',
    source: JSII_SOURCE,
    ...((item.tags as number[] | undefined)?.includes(TAG_UNNECESSARY) ? { reportsUnnecessary: true } : {}),
    ...(item.relatedInformation != null
      ? {
          relatedInformation: item.relatedInformation.map(({ location, message }) => ({
            span: {
              start: toLocation(location.range.start),
              end: toLocation(location.range.end),
              file: fileURLToPath(location.uri),
            },
            message,
            category: 'message',
          })),
        }
      : {}),
  };
}

function readFileIfAny(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}
