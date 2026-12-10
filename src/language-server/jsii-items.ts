/*
 * ---------------------------------------------------------------------------
 * The items of jsii for each file that an editor has open, as both language
 * servers need them: the one for TypeScript 7 (`middleman.ts`) and the one for
 * TypeScript 6 (`tsserver-proxy.ts`). It finds the jsii project of each file,
 * runs the checks of each project when the text has not changed for a moment,
 * and tells the protocol adapter which files got other items.
 * ---------------------------------------------------------------------------
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { cacheDir } from './check-cache';
import { isJsiiProject } from './jsii-checker';
import {
  applyContentChanges,
  ContentChange,
  JsiiDiagnosticsByUri,
  LspDiagnostic,
  mapThroughChanges,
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

export interface JsiiItemsOptions {
  /** Make the checker of a jsii project. */
  readonly createChecker: (projectRoot: string) => Checker;
  /** How long to wait after the last event before the checks run. */
  readonly debounceMs: number;
  readonly log: (message: string) => void;
  /** Called with the URIs whose items differ from those of the run before. */
  readonly onChanged: (uris: string[]) => void;
}

/** The files of a jsii project whose change needs a new full pass: the settings of the package and of TypeScript. */
const PROJECT_SETTINGS_FILES = ['package.json', 'tsconfig.json'];

/** The files that jsii checks: TypeScript sources. */
const SOURCE_FILE = /\.(m|c)?tsx?$/;

export class JsiiItems {
  /** The checks of each jsii project, by project root. A project is added when its first file opens. */
  private readonly projects = new Map<string, ProjectChecks>();
  private projectRoots = new ProjectRoots([]);
  private readonly folders = new Set<string>();

  public constructor(private readonly options: JsiiItemsOptions) {}

  /** Stop the checks. */
  public close(): void {
    for (const project of this.projects.values()) {
      project.close();
    }
  }

  /** The folders of the workspace, where the search for the jsii project of a file stops. */
  public addFolders(folders: readonly string[]): void {
    const before = this.folders.size;
    for (const folder of folders) this.folders.add(folder);
    if (this.folders.size !== before) {
      this.projectRoots = new ProjectRoots([...this.folders]);
    }
  }

  /** The items of jsii for the file at `uri`. */
  public itemsOf(uri: string): readonly LspDiagnostic[] {
    return this.itemsOfProject(uri).get(uri) ?? [];
  }

  /** The items of jsii of the project of the file at `uri`, for all its files. */
  public itemsOfProject(uri: string): JsiiDiagnosticsByUri {
    return this.projectOf(uri)?.diagnostics ?? new Map();
  }

  /** The version of the open document at `uri`, if any. */
  public versionOf(uri: string): number | undefined {
    return this.projectOf(uri)?.versionOf(uri);
  }

  /** The text of the open document at `uri`, if any. */
  public textOf(uri: string): string | undefined {
    return this.projectOf(uri)?.textOf(uri);
  }

  /** The root of the jsii project of the file at `uri`, if it belongs to one. */
  public rootOf(uri: string): string | undefined {
    return uri.startsWith('file:') ? this.projectRoots.of(fileURLToPath(uri)) : undefined;
  }

  public documentOpened(uri: string, version: number, text: string): void {
    const file = uri.startsWith('file:') ? fileURLToPath(uri) : undefined;
    const root = file != null ? this.projectRoots.of(file) : undefined;
    if (root != null && SOURCE_FILE.test(file!)) {
      this.projectAt(root).documentOpened(uri, { path: file!, version, text });
    }
  }

  public documentChanged(uri: string, version: number, changes: readonly ContentChange[]): void {
    this.projectOf(uri)?.documentChanged(uri, version, changes);
  }

  public documentClosed(uri: string): void {
    this.projectOf(uri)?.documentClosed(uri);
  }

  public fileSaved(uri: string): void {
    if (!this.settingsFileChanged(uri)) {
      this.projectOf(uri)?.schedule();
    }
  }

  /** A file changed on disk, as the editor's watchers report. */
  public watchedFileChanged(uri: string): void {
    if (!this.settingsFileChanged(uri)) {
      this.declarationFileChanged(uri);
    }
  }

  /**
   * Delete the cache of the checks of a jsii project, and check it all again. `root` comes from the client, so only
   * the cache directory of a jsii project is deleted.
   */
  public clearCache(root: unknown): void {
    if (typeof root !== 'string' || !isJsiiProject(root)) {
      return;
    }
    const project = this.projects.get(root);
    // The check process stops first, so that it does not write the cache meanwhile.
    project?.restartChecker();
    fs.rmSync(cacheDir(root), { recursive: true, force: true });
    project?.schedule();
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

  /** The jsii project that the file at `uri` belongs to, once one of its files has been opened. */
  private projectOf(uri: string): ProjectChecks | undefined {
    const root = this.rootOf(uri);
    return root == null ? undefined : this.projects.get(root);
  }

  private projectAt(root: string): ProjectChecks {
    let project = this.projects.get(root);
    if (project == null) {
      const { debounceMs, log, onChanged } = this.options;
      project = new ProjectChecks(this.options.createChecker(root), debounceMs, log, onChanged);
      this.projects.set(root, project);
    }
    return project;
  }
}

/** The URI of a file, as the items name it. */
export function uriOf(file: string): string {
  return pathToFileURL(file).href;
}

interface OpenDocument {
  readonly path: string;
  version: number;
  text: string;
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
    private readonly onChangedUris: (uris: string[]) => void,
  ) {}

  public get diagnostics(): JsiiDiagnosticsByUri {
    return this.jsii;
  }

  public versionOf(uri: string): number | undefined {
    return this.documents.get(uri)?.version;
  }

  public textOf(uri: string): string | undefined {
    return this.documents.get(uri)?.text;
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

  public documentChanged(uri: string, version: number, changes: readonly ContentChange[]) {
    const document = this.documents.get(uri);
    if (document == null) {
      return;
    }
    document.text = applyContentChanges(document.text, changes);
    document.version = version;
    // Until the next check, the items of the file move with the text.
    this.jsii = withItems(this.jsii, uri, mapThroughChanges(this.jsii.get(uri) ?? [], changes));
    if (this.running) {
      this.changesDuringRun.push({ uri, changes });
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
      this.onChangedUris(changedUris);
    }
  }
}
