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
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { cacheDir } from './check-cache';
import { isJsiiProject } from './jsii-checker';
import {
  applyContentChanges,
  ContentChange,
  encodeMessage,
  JsiiDiagnosticsByUri,
  LspDiagnostic,
  LspMessage,
  mapThroughChanges,
  MessageReader,
  mergePublishParams,
  mergePullResponse,
  sameDiagnostics,
} from './lsp-protocol';
import { ProjectRoots } from './project-roots';

/** Runs the checks of jsii on the text of the open files. */
export interface Checker {
  /**
   * Resolves with the diagnostics, or rejects with {@link CheckCancelled} when `restart` is called first. Before it
   * resolves, `onCached` may get the diagnostics of a cache of an earlier run.
   */
  check(
    overlay: Record<string, string>,
    changed: string[],
    onCached?: (cached: JsiiDiagnosticsByUri) => void,
  ): Promise<JsiiDiagnosticsByUri>;
  /** Stop the run in progress, if any, and read the whole project again with the next run. */
  restart(): void;
  close(): void;
}

export class CheckCancelled extends Error {
  public constructor() {
    super('The check was cancelled');
  }
}

/** The files of a jsii project whose change needs a new full pass: the settings of the package and of TypeScript. */
const PROJECT_SETTINGS_FILES = ['package.json', 'tsconfig.json'];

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

/** The command of the code action that deletes the cache of the checks and checks the project again. */
const CLEAR_CACHE_COMMAND = 'jsii.clearCache';
const CLEAR_CACHE_KIND = 'source.jsii.clearCache';

function clearCacheAction(root: string) {
  const title = 'jsii: Clear cache and check all';
  return { title, kind: CLEAR_CACHE_KIND, command: { title, command: CLEAR_CACHE_COMMAND, arguments: [root] } };
}

/** Whether a code action request asks for the kinds of actions that include the one that clears the cache. */
function wantsClearCacheAction(only: readonly string[] | undefined): boolean {
  return only == null || only.some((kind) => CLEAR_CACHE_KIND === kind || CLEAR_CACHE_KIND.startsWith(`${kind}.`));
}

/** The answer to `initialize`, with the command and the kind of code action that clears the cache. */
function withClearCacheCommand(result: any): any {
  const capabilities = result?.capabilities ?? {};
  const codeActions = capabilities.codeActionProvider;
  return {
    ...result,
    capabilities: {
      ...capabilities,
      codeActionProvider:
        codeActions === true
          ? true
          : { ...codeActions, codeActionKinds: [...(codeActions?.codeActionKinds ?? []), CLEAR_CACHE_KIND] },
      executeCommandProvider: {
        ...capabilities.executeCommandProvider,
        commands: [...(capabilities.executeCommandProvider?.commands ?? []), CLEAR_CACHE_COMMAND],
      },
    },
  };
}

/** `items` with the items of `uri` replaced. */
function withItems(items: JsiiDiagnosticsByUri, uri: string, itemsOfUri: LspDiagnostic[]): JsiiDiagnosticsByUri {
  return items.has(uri) ? new Map([...items, [uri, itemsOfUri]]) : items;
}

/** The checks of one jsii project: its open documents, its checker and the items of jsii found last. */
class ProjectChecks {
  /** Open documents of the project, by URI. */
  private readonly documents = new Map<string, OpenDocument>();
  /** Files whose text changed since the checks last started. */
  private readonly changedPaths = new Set<string>();
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  /** The edits of open documents since the run in progress started, in order. */
  private changesDuringRun: Array<{ readonly uri: string; readonly changes: readonly ContentChange[] }> = [];
  private jsii: JsiiDiagnosticsByUri = new Map();

  public constructor(
    private readonly checker: Checker,
    private readonly debounceMs: number,
    private readonly log: (message: string) => void,
    /** Called with the URIs whose items of jsii differ from the run before. */
    private readonly onChangedUris: (uris: string[], project: ProjectChecks) => void,
  ) {}

  public get diagnostics(): JsiiDiagnosticsByUri {
    return this.jsii;
  }

  public versionOf(uri: string): number | undefined {
    return this.documents.get(uri)?.version;
  }

  public close(): void {
    clearTimeout(this.timer);
    this.checker.close();
  }

  public documentOpened(uri: string, document: OpenDocument) {
    this.documents.set(uri, document);
    this.changedPaths.add(document.path);
    this.schedule();
  }

  public documentChanged(params: { textDocument: { uri: string; version: number }; contentChanges: any[] }) {
    const document = this.documents.get(params.textDocument.uri);
    if (document == null) {
      return;
    }
    const uri = params.textDocument.uri;
    document.text = applyContentChanges(document.text, params.contentChanges);
    document.version = params.textDocument.version;
    // Until the next check, the items of the file move with the text.
    this.jsii = withItems(this.jsii, uri, mapThroughChanges(this.jsii.get(uri) ?? [], params.contentChanges));
    if (this.running) {
      this.changesDuringRun.push({ uri, changes: params.contentChanges });
    }
    this.changedPaths.add(document.path);
    this.schedule();
  }

  /**
   * A settings file of the project changed, and the checks run again. The checker reads `package.json` again itself;
   * a change of TypeScript's settings starts it over.
   */
  public settingsChanged(fileName: string) {
    if (fileName === 'tsconfig.json') {
      this.checker.restart();
    }
    this.schedule();
  }

  /** Stop the checker, which reads the whole project again with the next run. */
  public restartChecker() {
    this.checker.restart();
  }

  /** A file that is not open changed on disk. */
  public fileChanged(file: string) {
    this.changedPaths.add(file);
    this.schedule();
  }

  public documentClosed(uri: string) {
    const document = this.documents.get(uri);
    if (document != null) {
      this.documents.delete(uri);
      this.changedPaths.add(document.path);
      this.schedule();
    }
  }

  public schedule() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.startCheck(), this.debounceMs);
  }

  private startCheck() {
    if (this.running) {
      // A run is in progress. The next one starts when it is done.
      this.schedule();
      return;
    }
    this.running = true;
    this.changesDuringRun = [];
    const overlay = Object.fromEntries([...this.documents.values()].map((d) => [d.path, d.text]));
    const changed = [...this.changedPaths];
    this.changedPaths.clear();
    // The run checks the text as it is now. Its items move with the edits made meanwhile; the next run, already
    // scheduled then, gives them for the new text.
    const showMapped = (items: JsiiDiagnosticsByUri) => this.showResult(this.mappedThroughChangesDuringRun(items));
    this.checker.check(overlay, changed, showMapped).then(
      (result) => {
        this.running = false;
        showMapped(result);
        this.changesDuringRun = [];
      },
      (error) => {
        this.running = false;
        this.changesDuringRun = [];
        if (error instanceof CheckCancelled) {
          // The cancelled run did not read all of `changed`: the next one reads them again.
          for (const file of changed) {
            this.changedPaths.add(file);
          }
          this.schedule();
        } else {
          this.log(`The jsii checks failed: ${error?.message ?? error}`);
        }
      },
    );
  }

  private mappedThroughChangesDuringRun(items: JsiiDiagnosticsByUri): JsiiDiagnosticsByUri {
    let result = items;
    for (const { uri, changes } of this.changesDuringRun) {
      result = withItems(result, uri, mapThroughChanges(result.get(uri) ?? [], changes));
    }
    return result;
  }

  private showResult(result: JsiiDiagnosticsByUri) {
    const before = this.jsii;
    this.jsii = result;
    const uris = new Set([...before.keys(), ...result.keys()]);
    const changedUris = [...uris].filter((uri) => !sameDiagnostics(before.get(uri), result.get(uri)));
    if (changedUris.length > 0) {
      this.onChangedUris(changedUris, this);
    }
  }
}

export class Middleman {
  private readonly clientReader = new MessageReader();
  private readonly serverReader = new MessageReader();
  /** The checks of each jsii project, by project root. A project is added when its first file opens. */
  private readonly projects = new Map<string, ProjectChecks>();
  /** The `textDocument/diagnostic` requests that wait for TypeScript's answer, with the URI they ask about. */
  private readonly pulls = new Map<number | string, string>();
  /** What TypeScript last pushed for each URI, for a client that cannot pull. */
  private readonly pushedByTypeScript = new Map<string, LspDiagnostic[]>();
  /** The requests whose answer from TypeScript gets something of jsii added, with what adds it. */
  private readonly answersToAmend = new Map<number | string, (result: any) => any>();
  private projectRoots = new ProjectRoots([]);
  private clientPulls = false;
  private clientRefreshes = false;
  private refreshCount = 0;

  public constructor(private readonly options: MiddlemanOptions) {
    options.client.input.on('data', (chunk: Buffer) => this.read(this.clientReader, chunk, (m) => this.fromClient(m)));
    options.server.output.on('data', (chunk: Buffer) => this.read(this.serverReader, chunk, (m) => this.fromServer(m)));
  }

  /** Stop the checks. The streams are the caller's to close. */
  public close(): void {
    for (const project of this.projects.values()) {
      project.close();
    }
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
        this.answersToAmend.set(message.id!, withClearCacheCommand);
        break;
      case 'textDocument/codeAction': {
        const root = this.rootOf(message.params.textDocument.uri);
        if (root != null && wantsClearCacheAction(message.params.context?.only)) {
          this.answersToAmend.set(message.id!, (actions) => [...(actions ?? []), clearCacheAction(root)]);
        }
        break;
      }
      case 'workspace/executeCommand':
        if (message.params?.command === CLEAR_CACHE_COMMAND) {
          this.clearCache(message.params.arguments?.[0]);
          this.toClient({ id: message.id, result: null });
          return;
        }
        break;
      case 'textDocument/didOpen':
        this.documentOpened(message.params.textDocument);
        break;
      case 'textDocument/didChange':
        this.projectOf(message.params.textDocument.uri)?.documentChanged(message.params);
        break;
      case 'textDocument/didSave':
        this.fileSaved(message.params.textDocument.uri);
        break;
      case 'workspace/didChangeWatchedFiles':
        for (const change of message.params?.changes ?? []) {
          if (!this.settingsFileChanged(change.uri)) {
            this.declarationFileChanged(change.uri);
          }
        }
        break;
      case 'textDocument/didClose':
        this.projectOf(message.params.textDocument.uri)?.documentClosed(message.params.textDocument.uri);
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
    this.projectRoots = new ProjectRoots(folders);
  }

  private fileSaved(uri: string) {
    if (!this.settingsFileChanged(uri)) {
      this.projectOf(uri)?.schedule();
    }
  }

  /** Tell the jsii project whose settings file is at `uri`, if any, that the file changed. */
  private settingsFileChanged(uri: string): boolean {
    const file = uri.startsWith('file:') ? fileURLToPath(uri) : undefined;
    const project = file != null ? this.projects.get(path.dirname(file)) : undefined;
    if (project == null || !PROJECT_SETTINGS_FILES.includes(path.basename(file!))) {
      return false;
    }
    project.settingsChanged(path.basename(file!));
    return true;
  }

  /**
   * Tell each jsii project that a declaration file outside the projects changed, such as one of a dependency in
   * `node_modules`. The check process has its own TypeScript process, which does not watch the files.
   */
  private declarationFileChanged(uri: string): void {
    const file = uri.startsWith('file:') ? fileURLToPath(uri) : undefined;
    if (file?.endsWith('.d.ts') && this.projectRoots.of(file) == null) {
      for (const project of this.projects.values()) {
        project.fileChanged(file);
      }
    }
  }

  private rootOf(uri: string): string | undefined {
    return uri.startsWith('file:') ? this.projectRoots.of(fileURLToPath(uri)) : undefined;
  }

  /**
   * Delete the cache of the checks of a jsii project, and check it all again. `root` comes from the client, so only
   * the cache directory of a jsii project is deleted.
   */
  private clearCache(root: unknown): void {
    if (typeof root !== 'string' || !isJsiiProject(root)) {
      return;
    }
    const project = this.projects.get(root);
    // The check process stops first, so that it does not write the cache meanwhile.
    project?.restartChecker();
    fs.rmSync(cacheDir(root), { recursive: true, force: true });
    project?.schedule();
  }

  /** The jsii project that the file at `uri` belongs to, once one of its files has been opened. */
  private projectOf(uri: string): ProjectChecks | undefined {
    const root = uri.startsWith('file:') ? this.projectRoots.of(fileURLToPath(uri)) : undefined;
    return root == null ? undefined : this.projects.get(root);
  }

  private documentOpened(textDocument: { uri: string; version: number; text: string }) {
    const file = fileURLToPath(textDocument.uri);
    const root = this.projectRoots.of(file);
    if (root == null || !/\.(m|c)?tsx?$/.test(file)) {
      return;
    }
    this.projectAt(root).documentOpened(textDocument.uri, {
      path: file,
      version: textDocument.version,
      text: textDocument.text,
    });
  }

  private projectAt(root: string): ProjectChecks {
    let project = this.projects.get(root);
    if (project == null) {
      const { debounceMs, log } = this.options;
      project = new ProjectChecks(this.options.createChecker(root), debounceMs, log, (uris, p) =>
        this.showChangedUris(uris, p),
      );
      this.projects.set(root, project);
    }
    return project;
  }

  // ---- from TypeScript's server -----------------------------------------------------------------------------------

  private fromServer(message: LspMessage) {
    if (message.method === 'textDocument/publishDiagnostics') {
      this.pushedByTypeScript.set(message.params.uri, message.params.diagnostics ?? []);
      this.toClient({ ...message, params: mergePublishParams(message.params, this.jsiiOf(message.params.uri)) });
      return;
    }
    if (message.method == null && message.id != null && this.pulls.has(message.id)) {
      const uri = this.pulls.get(message.id)!;
      this.pulls.delete(message.id);
      this.toClient(mergePullResponse(message, uri, this.jsiiOf(uri)));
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

  private jsiiOf(uri: string): JsiiDiagnosticsByUri {
    return this.projectOf(uri)?.diagnostics ?? new Map();
  }

  // ---- the checks of jsii -----------------------------------------------------------------------------------------

  /**
   * Show the items of the URIs that changed: a client that pulls is asked to pull again. The items of a file that is
   * no TypeScript or JavaScript, such as the note on `package.json`, are pushed, as the client only pulls for those.
   */
  private showChangedUris(changedUris: string[], project: ProjectChecks) {
    const notPulled = changedUris.filter((uri) => !/\.[cm]?[jt]sx?$/.test(uri));
    for (const uri of notPulled) {
      for (const item of project.diagnostics.get(uri) ?? []) {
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
          { uri, version: project.versionOf(uri), diagnostics: this.pushedByTypeScript.get(uri) ?? [] },
          project.diagnostics,
        ),
      });
    }
  }
}
