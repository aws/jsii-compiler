/*
 * ---------------------------------------------------------------------------
 * The middleman between an editor and TypeScript 7's language server
 * (`tsc --lsp --stdio`). It forwards every message in both directions, and adds
 * the diagnostics of jsii (`jsii-items.ts`) to those of TypeScript for the same
 * file.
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

import { jsiiCompletions, jsiiHover, mergeCompletions, mergeHover } from './doc-help';
import { Checker, JsiiItems } from './jsii-items';
import {
  encodeMessage,
  LspDiagnostic,
  LspMessage,
  MessageReader,
  mergePublishParams,
  mergePullResponse,
} from './lsp-protocol';
import { FIX_ALL_KIND, fixAllAction, jsiiQuickFixes, RenameActionData } from './quick-fixes';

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

const REFRESH_ID_PREFIX = 'jsii-refresh-';
const RENAME_ID_PREFIX = 'jsii-rename-';

/** The command of the code action that deletes the cache of the checks and checks the project again. */
const CLEAR_CACHE_COMMAND = 'jsii.clearCache';
const CLEAR_CACHE_KIND = 'source.jsii.clearCache';

function clearCacheAction(root: string) {
  const title = 'Clear jsii cache and check all';
  return { title, kind: CLEAR_CACHE_KIND, command: { title, command: CLEAR_CACHE_COMMAND, arguments: [root] } };
}

/** The kind of the code action that suppresses a jsii warning. */
const QUICK_FIX_KIND = 'quickfix';

/** Whether a code action request with `only` asks for actions of `wanted`, or of a kind that includes it. */
function wantsKind(only: readonly string[] | undefined, wanted: string): boolean {
  return only == null || only.some((kind) => wanted === kind || wanted.startsWith(`${kind}.`));
}

/** The answer to `initialize`, with the command and the kinds of the code actions of jsii. */
function withJsiiCodeActions(result: any): any {
  const capabilities = result?.capabilities ?? {};
  const codeActions = capabilities.codeActionProvider;
  const kinds: string[] = codeActions?.codeActionKinds ?? [];
  return {
    ...result,
    capabilities: {
      ...capabilities,
      // The renames of jsii are resolved when the client picks them.
      codeActionProvider:
        codeActions === true
          ? { resolveProvider: true }
          : {
              ...codeActions,
              codeActionKinds: [
                ...kinds,
                ...(kinds.includes(QUICK_FIX_KIND) ? [] : [QUICK_FIX_KIND]),
                FIX_ALL_KIND,
                CLEAR_CACHE_KIND,
              ],
              resolveProvider: true,
            },
      executeCommandProvider: {
        ...capabilities.executeCommandProvider,
        commands: [...(capabilities.executeCommandProvider?.commands ?? []), CLEAR_CACHE_COMMAND],
      },
    },
  };
}

export class Middleman {
  private readonly clientReader = new MessageReader();
  private readonly serverReader = new MessageReader();
  private readonly items: JsiiItems;
  /** The `textDocument/diagnostic` requests that wait for TypeScript's answer, with the URI they ask about. */
  private readonly pulls = new Map<number | string, string>();
  /** What TypeScript last pushed for each URI, for a client that cannot pull. */
  private readonly pushedByTypeScript = new Map<string, LspDiagnostic[]>();
  /** The requests whose answer from TypeScript gets something of jsii added, with what adds it. */
  private readonly answersToAmend = new Map<number | string, (result: any) => any>();
  private clientPulls = false;
  private clientRefreshes = false;
  private clientSnippetEdits = false;
  private clientResolvesEdits = false;
  /** Whether the client takes snippets as completion items. */
  private clientSnippets = false;
  private serverResolvesCodeActions = false;
  private refreshCount = 0;
  private renameCount = 0;
  /** The renames asked of TypeScript's server, by the id of the request, with the client's request they answer. */
  private readonly renames = new Map<string, { readonly id: number | string; readonly action: unknown }>();

  public constructor(private readonly options: MiddlemanOptions) {
    const { createChecker, debounceMs, log } = options;
    this.items = new JsiiItems({ createChecker, debounceMs, log, onChanged: (uris) => this.showChangedUris(uris) });
    options.client.input.on('data', (chunk: Buffer) => this.read(this.clientReader, chunk, (m) => this.fromClient(m)));
    options.server.output.on('data', (chunk: Buffer) => this.read(this.serverReader, chunk, (m) => this.fromServer(m)));
  }

  /** Stop the checks. The streams are the caller's to close. */
  public close(): void {
    this.items.close();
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
    const params = message.params;
    switch (message.method) {
      case 'initialize':
        this.initialize(params);
        this.answersToAmend.set(message.id!, (result) => {
          this.serverResolvesCodeActions = result?.capabilities?.codeActionProvider?.resolveProvider === true;
          return withJsiiCodeActions(result);
        });
        break;
      case 'codeAction/resolve':
        if (this.answerCodeActionResolve(message)) {
          return;
        }
        break;
      case 'textDocument/codeAction': {
        const actions = this.jsiiCodeActions(params);
        if (actions.length > 0) {
          this.answersToAmend.set(message.id!, (fromTypeScript) => [...(fromTypeScript ?? []), ...actions]);
        }
        break;
      }
      case 'textDocument/completion':
        this.amendCompletion(message);
        break;
      case 'textDocument/hover':
        this.amendHover(message);
        break;
      case 'workspace/executeCommand':
        if (params?.command === CLEAR_CACHE_COMMAND) {
          this.items.clearCache(params.arguments?.[0]);
          this.toClient({ id: message.id, result: null });
          return;
        }
        break;
      case 'textDocument/didOpen':
        this.items.documentOpened(params.textDocument.uri, params.textDocument.version, params.textDocument.text);
        break;
      case 'textDocument/didChange':
        this.items.documentChanged(params.textDocument.uri, params.textDocument.version, params.contentChanges);
        break;
      case 'textDocument/didSave':
        this.items.fileSaved(params.textDocument.uri);
        break;
      case 'workspace/didChangeWatchedFiles':
        for (const change of params?.changes ?? []) {
          this.items.watchedFileChanged(change.uri);
        }
        break;
      case 'textDocument/didClose':
        this.items.documentClosed(params.textDocument.uri);
        break;
      case 'textDocument/diagnostic':
        // Without a result id, TypeScript always answers with the full report, and so does this.
        this.pulls.set(message.id!, params.textDocument.uri);
        this.toServer({ ...message, params: { ...params, previousResultId: undefined } });
        return;
      default:
        if (message.method == null && typeof message.id === 'string' && message.id.startsWith(REFRESH_ID_PREFIX)) {
          return; // The answer to a request of this middleman.
        }
    }
    this.toServer(message);
  }

  /** Answers a `codeAction/resolve` request here when it needs no TypeScript. Returns whether it did. */
  private answerCodeActionResolve(message: LspMessage): boolean {
    const params = message.params;
    const rename = (params?.data as RenameActionData | undefined)?.jsiiRename;
    if (rename != null) {
      this.resolveRename(message.id!, params, rename);
      return true;
    }
    if (!this.serverResolvesCodeActions) {
      // TypeScript resolves no code actions of its own: the action is complete as it is.
      this.toClient({ id: message.id, result: params });
      return true;
    }
    return false;
  }

  private amendCompletion(message: LspMessage) {
    const params = message.params;
    const text = this.textOfRequest(params);
    const jsii =
      text != null
        ? jsiiCompletions(text, params.position, this.items.itemsOf(params.textDocument.uri), this.clientSnippets)
        : [];
    if (jsii.length > 0) {
      this.answersToAmend.set(message.id!, (fromTypeScript) => mergeCompletions(fromTypeScript, jsii));
    }
  }

  private amendHover(message: LspMessage) {
    const params = message.params;
    const text = this.textOfRequest(params);
    const jsii = text != null ? jsiiHover(text, params.position) : undefined;
    if (jsii != null) {
      this.answersToAmend.set(message.id!, (fromTypeScript) => mergeHover(fromTypeScript, jsii));
    }
  }

  /**
   * The code actions of jsii for a `textDocument/codeAction` request: quick fixes, the fix of all problems of the
   * file, and the one that clears the cache.
   */
  private jsiiCodeActions(params: any): unknown[] {
    const uri: string = params.textDocument.uri;
    const root = this.items.rootOf(uri);
    const text = this.items.textOf(uri);
    const only = params.context?.only;
    const fixAll =
      text != null && wantsKind(only, FIX_ALL_KIND) ? fixAllAction(uri, text, this.items.itemsOf(uri)) : undefined;
    return [
      ...(text != null && wantsKind(only, QUICK_FIX_KIND)
        ? jsiiQuickFixes(uri, text, this.items.itemsOf(uri), params.range, {
            snippets: this.clientSnippetEdits,
            resolves: this.clientResolvesEdits,
          })
        : []),
      ...(fixAll != null ? [fixAll] : []),
      ...(root != null && wantsKind(only, CLEAR_CACHE_KIND) ? [clearCacheAction(root)] : []),
    ];
  }

  /** The text of the open document a request with a position is about, if any. */
  private textOfRequest(params: any): string | undefined {
    const uri = params?.textDocument?.uri;
    return typeof uri === 'string' && params.position != null ? this.items.textOf(uri) : undefined;
  }

  private initialize(params: any) {
    this.clientSnippetEdits = params?.capabilities?.workspace?.workspaceEdit?.snippetEditSupport === true;
    const resolvable: unknown = params?.capabilities?.textDocument?.codeAction?.resolveSupport?.properties;
    this.clientResolvesEdits = Array.isArray(resolvable) && resolvable.includes('edit');
    this.clientSnippets = params?.capabilities?.textDocument?.completion?.completionItem?.snippetSupport === true;
    this.clientPulls = params?.capabilities?.textDocument?.diagnostic != null;
    this.clientRefreshes = params?.capabilities?.workspace?.diagnostics?.refreshSupport === true;
    const folders: string[] = (params?.workspaceFolders ?? []).map((f: { uri: string }) => fileURLToPath(f.uri));
    if (params?.rootUri != null) {
      folders.push(fileURLToPath(params.rootUri));
    }
    this.items.addFolders(folders);
  }

  // ---- from TypeScript's server -----------------------------------------------------------------------------------

  private fromServer(message: LspMessage) {
    if (message.method === 'textDocument/publishDiagnostics') {
      const uri = message.params.uri;
      this.pushedByTypeScript.set(uri, message.params.diagnostics ?? []);
      this.toClient({ ...message, params: mergePublishParams(message.params, this.items.itemsOfProject(uri)) });
      return;
    }
    if (message.method == null && message.id != null && this.pulls.has(message.id)) {
      const uri = this.pulls.get(message.id)!;
      this.pulls.delete(message.id);
      this.toClient(mergePullResponse(message, uri, this.items.itemsOfProject(uri)));
      return;
    }
    const rename = message.method == null && typeof message.id === 'string' ? this.renames.get(message.id) : undefined;
    if (rename != null) {
      this.renames.delete(message.id as string);
      this.toClient(
        message.error != null || message.result == null
          ? { id: rename.id, error: message.error ?? { code: -32803, message: 'TypeScript cannot rename this name' } }
          : { id: rename.id, result: { ...(rename.action as object), edit: message.result } },
      );
      return;
    }
    const amend = message.method == null && message.id != null ? this.answersToAmend.get(message.id) : undefined;
    if (amend != null) {
      this.answersToAmend.delete(message.id!);
      this.toClient(message.error != null ? message : { ...message, result: amend(message.result) });
      return;
    }
    this.toClient(message);
  }

  /** Answer the client's `codeAction/resolve` of a rename of jsii with the edit of TypeScript's rename, in every file. */
  private resolveRename(id: number | string, action: unknown, rename: RenameActionData['jsiiRename']) {
    const renameId = `${RENAME_ID_PREFIX}${++this.renameCount}`;
    this.renames.set(renameId, { id, action });
    this.toServer({
      id: renameId,
      method: 'textDocument/rename',
      params: { textDocument: { uri: rename.uri }, position: rename.position, newName: rename.newName },
    });
  }

  // ---- the checks of jsii -----------------------------------------------------------------------------------------

  /**
   * Show the items of the URIs that changed: a client that pulls is asked to pull again. The items of a file that is
   * no TypeScript or JavaScript, such as the note on `package.json`, are pushed, as the client only pulls for those.
   */
  private showChangedUris(changedUris: string[]) {
    const notPulled = changedUris.filter((uri) => !/\.[cm]?[jt]sx?$/.test(uri));
    for (const uri of notPulled) {
      for (const item of this.items.itemsOf(uri)) {
        this.options.log(item.message);
      }
    }
    if (this.clientPulls && this.clientRefreshes && notPulled.length < changedUris.length) {
      this.toClient({ id: `${REFRESH_ID_PREFIX}${++this.refreshCount}`, method: 'workspace/diagnostic/refresh' });
    }
    for (const uri of this.clientPulls ? notPulled : changedUris) {
      this.toClient({
        method: 'textDocument/publishDiagnostics',
        params: mergePublishParams(
          { uri, version: this.items.versionOf(uri), diagnostics: this.pushedByTypeScript.get(uri) ?? [] },
          this.items.itemsOfProject(uri),
        ),
      });
    }
  }
}
