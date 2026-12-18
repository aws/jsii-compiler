import * as fs from 'node:fs';
import * as path from 'node:path';
import * as spec from '@jsii/spec';
import chalk from 'chalk';
import * as log4js from 'log4js';

import { Assembler, ReusedTypes, TypeContribution } from './assembler';
import { BackgroundCheck, BackgroundCheckResult, MIN_FILES_FOR_BACKGROUND_CHECK } from './background-check';
import { findDependencyDirectory } from './common/find-utils';
import { CompilerHost, TypeScriptProject } from './compiler-host';
import { Diagnostic, DiagnosticCategory, flattenDiagnosticMessageText } from './diagnostic';
import { emitProject, EmitProjectResult } from './emitter';
import { assemblyFiles, fingerprint } from './fingerprint';
import { JsiiDiagnostic } from './jsii-diagnostic';
import { FileShape, mergeDiagnostics, ReusableRun, RunDiagnostic } from './language-server/reuse';
import * as literate from './literate';
import { partialRun, shapeOf, statementsOf, typeLocations } from './partial-assembly';
import { ProjectInfo } from './project-info';
import { DeclarationsStripping } from './transforms/deprecated-remover';
import { DeprecationWarningsInjector, WARNINGSCODE_FILE_NAME } from './transforms/deprecation-warnings';
import { TypeScriptConfig, TypeScriptConfigValidationRuleSet } from './tsconfig';
import { BASE_COMPILER_OPTIONS, convertForJson } from './tsconfig/compiler-options';
import { parseTsconfigJson, readTypeScriptConfigFile, TsconfigReadError } from './tsconfig/read';
import { TypeScriptConfigValidator } from './tsconfig/tsconfig-validator';
import { ValidationError } from './tsconfig/validator';
import * as utils from './utils';
import { diagsHaveAbortableErrors } from './warnings';

const LOG = log4js.getLogger('jsii/compiler');
export const DIAGNOSTICS = 'diagnostics';
export const JSII_DIAGNOSTICS_CODE = 9999;
/** Unknown option (TS5023, TS5025 with a suggestion), value of the wrong type (TS5024), value not allowed (TS6046). */
const INVALID_OPTION_ERRORS = new Set([5023, 5024, 5025, 6046]);

export interface CompilerOptions {
  /** The information about the project to be built */
  projectInfo: ProjectInfo;
  /**
   * Whether the compiler should watch for changes or just compile once.
   */
  watch?: boolean;
  /** Whether to detect and generate TypeScript project references */
  projectReferences?: boolean;
  /** Whether to fail when a warning is emitted */
  failOnWarnings?: boolean;
  /** Whether to strip deprecated members from emitted artifacts */
  stripDeprecated?: boolean;
  /** The path to an allowlist of FQNs to strip if stripDeprecated is set */
  stripDeprecatedAllowListFile?: string;
  /**
   * Whether to add warnings for deprecated elements.
   *
   * Writes the `.warnings.jsii.js` module and adds calls into it to the
   * emitted `.js`.
   */
  addDeprecationWarnings?: boolean;
  /**
   * The name of the tsconfig file to generate.
   * Cannot be used at the same time as `typeScriptConfig`.
   * @default "tsconfig.json"
   */
  generateTypeScriptConfig?: string;
  /**
   * The name of the tsconfig file to use.
   * Cannot be used at the same time as `generateTypeScriptConfig`.
   * @default - generate the tsconfig file
   */
  typeScriptConfig?: string;
  /**
   * The ruleset to validate the provided tsconfig file against.
   * Can only be used when `typeScriptConfig` is provided.
   * @default TypeScriptConfigValidationRuleSet.STRICT - if `typeScriptConfig` is provided
   */
  validateTypeScriptConfig?: TypeScriptConfigValidationRuleSet;
  /**
   * Whether to compress the assembly
   * @default false
   */
  compressAssembly?: boolean;
  /**
   * Diagnostics produced while loading project info, to include in build results and failure checks.
   * @internal
   */
  projectInfoDiagnostics?: readonly Diagnostic[];
}

export interface EmitResult {
  readonly emitSkipped: boolean;
  readonly diagnostics: readonly Diagnostic[];
  /** The files written by the compiler (absolute paths). */
  readonly emittedFiles?: readonly string[];
}

/** Handle to stop watching. */
export interface WatchHandle {
  close(): void;
}

export interface NonBlockingWatchOptions {
  /** Return a handle instead of never resolving. */
  readonly nonBlocking: true;
  /** Receives the TypeScript diagnostics of each compilation (default: logged). jsii's own are always logged. */
  readonly reportDiagnostics?: (diagnostic: Diagnostic) => void;
  /** Receives the watch status messages (default: printed). */
  readonly reportWatchStatus?: (diagnostic: Diagnostic) => void;
  /** Called after each compilation. */
  readonly compilationComplete?: (emitResult: EmitResult) => void;
}

function defaultWatchStatusReporter(diagnostic: Diagnostic) {
  console.log(`[${new Date().toLocaleTimeString()}] ${flattenDiagnosticMessageText(diagnostic.messageText)}\n`);
}

/** Reports a watch status message, such as "Starting compilation in watch mode...". */
type WatchStatus = (code: number, messageText: string) => void;

function watchStatus(report: (diagnostic: Diagnostic) => void): WatchStatus {
  return (code, messageText) =>
    report({
      category: DiagnosticCategory.Message,
      code,
      messageText,
      file: undefined,
      start: undefined,
      length: undefined,
    });
}

/** What watch mode knows from the last build: the inputs to watch, and the files the build wrote. */
interface WatchState {
  files: Set<string>;
  configFiles: Set<string>;
  directories: WatchInputs['directories'];
  outputDirectories: readonly string[];
  emitted: Set<string>;
}

/** Take the inputs of a build. jsii writes the generated tsconfig on every build, so a change of it does not count. */
function updateWatchState(state: WatchState, inputs: WatchInputs, generatedTsconfig: string | undefined): void {
  state.files = new Set(inputs.files);
  state.configFiles = new Set(inputs.configFiles.filter((f) => f !== generatedTsconfig));
  state.directories = inputs.directories;
  state.outputDirectories = inputs.outputDirectories;
}

/**
 * Poll the tsconfig and the files it extends, as the TypeScript 6 watch program does, and stop polling the files it
 * no longer uses. A directory watch can miss their change on macOS, and only polling sees a missing base appear.
 */
function updatePolledConfigFiles(polled: Set<string>, wanted: ReadonlySet<string>, onChange: fs.StatsListener): void {
  for (const file of wanted) {
    if (!polled.has(file)) {
      polled.add(file);
      fs.watchFile(file, { interval: 250 }, onChange);
    }
  }
  for (const file of polled) {
    if (!wanted.has(file)) {
      polled.delete(file);
      fs.unwatchFile(file, onChange);
    }
  }
}

/**
 * Whether a file event starts a new build, as in the TypeScript 6 watch program: a change of a file of the program,
 * or a new or removed source file that the `include` patterns can match. Like TypeScript's wildcard directory watch,
 * this skips the files the build itself writes. The tsconfig and the files it extends are polled instead.
 */
function isWatchedChange(state: WatchState, event: string, file: string): boolean {
  if (state.files.has(file)) {
    return true;
  }
  if (event !== 'rename' || !/\.(?:[cm]?ts|tsx)$/.test(file) || state.emitted.has(file)) {
    return false;
  }
  if (state.outputDirectories.some((d) => isUnder(file, d))) {
    return false;
  }
  const source = file.replace(/\.d(\.[cm]?ts)$/, '$1');
  if (source !== file && (state.files.has(source) || state.files.has(`${source}x`))) {
    return false;
  }
  return state.directories.some(
    (d) =>
      (d.recursive ? isUnder(file, d.path) : path.dirname(file) === d.path) &&
      !path.relative(d.path, file).split(path.sep).includes('node_modules'),
  );
}

/**
 * The changes since the last build in watch mode. The next build can update its program with the changed files only
 * when each change is a new text of a source file of the project. A file that is created, deleted or outside of the
 * project, or a change of the configuration, makes the next build open the project again.
 */
class PendingChanges {
  private readonly files = new Set<string>();
  private other = false;

  public constructor(private readonly root: string) {}

  public add(state: WatchState, file: string): void {
    const isProjectSource =
      state.files.has(file) && isUnder(file, this.root) && !file.split(path.sep).includes('node_modules');
    if (isProjectSource && /\.tsx?$/.test(file) && !/\.d\.ts$/.test(file) && fs.existsSync(file)) {
      this.files.add(file);
    } else {
      this.other = true;
    }
  }

  public addOtherChange(): void {
    this.other = true;
  }

  /** The changed source files, or `undefined` when something else changed. This forgets the changes. */
  public take(): string[] | undefined {
    const files = this.other || this.files.size === 0 ? undefined : [...this.files];
    this.files.clear();
    this.other = false;
    return files;
  }
}

/** Whether `file` is inside `dir`, and not `dir` itself. */
function isUnder(file: string, dir: string): boolean {
  const rel = path.relative(dir, file);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * The directories outside of the project root that hold inputs, and whether each is watched recursively. They are
 * those of dependencies, or of an `include` or `extends` outside of the project.
 */
function outsideDirectories(state: WatchState, root: string): Map<string, boolean> {
  const wanted = new Map<string, boolean>();
  for (const d of state.directories) {
    if (!isUnder(d.path, root) && d.path !== root) {
      wanted.set(d.path, wanted.get(d.path) || d.recursive);
    }
  }
  for (const file of state.files) {
    const dir = path.dirname(file);
    if (!isUnder(file, root) && !wanted.has(dir)) {
      wanted.set(dir, false);
    }
  }
  return wanted;
}

type WatchEventHandler = (dir: string) => (event: string, name: string | Buffer | null) => void;

function watcherKey(dir: string, recursive: boolean): string {
  return `${dir}\0${recursive}`;
}

/** Watch a directory. A watched directory that goes away ends its watcher; that is not an error of the build. */
function watchDirectory(dir: string, recursive: boolean, onEvent: WatchEventHandler): fs.FSWatcher {
  return fs.watch(dir, { recursive }, onEvent(dir)).on('error', () => undefined);
}

/** Start watching the `wanted` directories, and stop watching the others. The project root stays watched. */
function updateWatchers(
  watchers: Map<string, fs.FSWatcher>,
  wanted: ReadonlyMap<string, boolean>,
  root: string,
  onEvent: WatchEventHandler,
): void {
  for (const [dir, recursive] of wanted) {
    const key = watcherKey(dir, recursive);
    if (!watchers.has(key) && fs.existsSync(dir)) {
      watchers.set(key, watchDirectory(dir, recursive, onEvent));
    }
  }
  for (const [key, watcher] of watchers) {
    const [dir, recursive] = key.split('\0');
    if (dir !== root && wanted.get(dir) !== (recursive === 'true')) {
      watcher.close();
      watchers.delete(key);
    }
  }
}

/**
 * Build again after a file change in watch mode. Nothing is built when the project directory was removed, since there
 * is nothing to build and no place to write to. A `JsiiError` is logged, and watching goes on.
 */
function rebuildAfterChange(root: string, status: WatchStatus, compile: () => void): void {
  if (!fs.existsSync(root)) {
    return;
  }
  status(6032, 'File change detected. Starting incremental compilation...');
  try {
    compile();
  } catch (e) {
    if (!(e instanceof utils.JsiiError)) {
      throw e;
    }
    LOG.error(e.message);
  }
}

/** Log the diagnostics and the summary of a build in watch mode, then the "Found N errors" status. */
function reportWatchBuild(
  emitResult: EmitResult,
  startTime: number,
  projectRoot: string,
  status: WatchStatus,
  opts: NonBlockingWatchOptions | undefined,
): void {
  for (const diag of emitResult.diagnostics) {
    if (diag.code === JSII_DIAGNOSTICS_CODE || opts?.reportDiagnostics == null) {
      utils.logDiagnostic(diag, projectRoot);
    } else {
      opts.reportDiagnostics(diag);
    }
  }
  console.log(utils.formatCompilationSummary(emitResult.diagnostics, emitResult.emitSkipped, Date.now() - startTime));
  // Like main, where the TypeScript 6 watch program counts its own errors: not jsii's.
  const errors = emitResult.diagnostics.filter(
    (d) => d.category === DiagnosticCategory.Error && d.code !== JSII_DIAGNOSTICS_CODE,
  ).length;
  status(errors === 1 ? 6193 : 6194, `Found ${errors} error${errors === 1 ? '' : 's'}. Watching for file changes.`);
  opts?.compilationComplete?.(emitResult);
}

/**
 * Compiles a jsii project with the TypeScript 7 programmatic API.
 *
 * The compiler owns the `tsconfig.json` handling (generating one from the
 * project's `package.json`, or validating a user-provided one) and delegates the
 * type analysis, assembly generation and emit to `buildProject`, which drives the
 * out-of-process TypeScript 7 compiler.
 */
export class Compiler {
  private readonly userProvidedTypeScriptConfig: boolean;
  private readonly tsconfig: TypeScriptConfig;
  /** Diagnostics about the TypeScript configuration, reported with those of every build. */
  private readonly configDiagnostics: Diagnostic[] = [];
  private readonly configPath: string;
  private readonly projectRoot: string;
  /** Set by {@link watch}: builds then list their {@link WatchInputs}, and keep their TypeScript 7 process. */
  private watchSession: WatchSession | undefined;
  /** Set by {@link watch} for a build after a change of source files alone: the files that changed. */
  private changedFiles: readonly string[] | undefined;
  private watchInputs: WatchInputs | undefined;

  public constructor(private readonly options: CompilerOptions) {
    if (options.generateTypeScriptConfig != null && options.typeScriptConfig != null) {
      throw new utils.JsiiError(
        'Cannot use `generateTypeScriptConfig` and `typeScriptConfig` together. Provide only one of them.',
      );
    }

    this.projectRoot = this.options.projectInfo.projectRoot;
    const configFileName = options.typeScriptConfig ?? options.generateTypeScriptConfig ?? 'tsconfig.json';
    this.configPath = path.join(this.projectRoot, configFileName);
    this.userProvidedTypeScriptConfig = Boolean(options.typeScriptConfig);
    this.tsconfig = this.configureTypeScript();
  }

  /** The name of the tsconfig file this compiler builds from (relative to the project root). */
  public get configFileName(): string {
    return path.relative(this.projectRoot, this.configPath);
  }

  /**
   * Compiles the configured project once.
   *
   * @param files can be specified to override the standard source code location
   *              logic. The generated tsconfig then lists exactly these files.
   *              This is useful, for example, to test "negatives".
   */
  public emit(...files: string[]): EmitResult {
    if (files.length > 0 && this.userProvidedTypeScriptConfig) {
      throw new utils.JsiiError('Explicit source files cannot be combined with a user-provided tsconfig');
    }
    if (!this.userProvidedTypeScriptConfig) {
      this.writeTypeScriptConfig(files);
    }

    const preDiagnostics: Diagnostic[] = [...this.configDiagnostics, ...(this.options.projectInfoDiagnostics ?? [])];

    const result = buildProject({
      projectRoot: this.projectRoot,
      projectInfo: this.options.projectInfo,
      tsconfigFileName: this.configFileName,
      generatedTsconfig: !this.userProvidedTypeScriptConfig,
      stripDeprecated: this.options.stripDeprecated,
      stripDeprecatedAllowListFile: this.options.stripDeprecatedAllowListFile,
      addDeprecationWarnings: this.options.addDeprecationWarnings,
      compressAssembly: this.options.compressAssembly,
      failOnWarnings: this.options.failOnWarnings,
      configFailsBuild: diagsHaveAbortableErrors(preDiagnostics, this.options.failOnWarnings),
      listWatchInputs: this.watchSession != null,
      session: this.watchSession,
      changedFiles: this.changedFiles,
    });
    this.watchInputs = result.watchInputs;

    // Some extra validation on the config.
    // Make sure that { "./.warnings.jsii.js": "./.warnings.jsii.js" } is in the set of
    // exports, if they are specified.
    const diagnostics: Diagnostic[] = [...result.diagnostics, ...preDiagnostics];
    if (this.options.addDeprecationWarnings && this.options.projectInfo.exports !== undefined) {
      const expected = `./${WARNINGSCODE_FILE_NAME}`;
      const warningsExport = Object.entries(this.options.projectInfo.exports).filter(
        ([k, v]) => k === expected && v === expected,
      );

      if (warningsExport.length === 0) {
        diagnostics.push(JsiiDiagnostic.JSII_0007_MISSING_WARNINGS_EXPORT.createDetached());
      }
    }

    return {
      emitSkipped: result.emitSkipped || diagsHaveAbortableErrors(diagnostics, this.options.failOnWarnings),
      // TypeScript and jsii diagnostics together, sorted and de-duplicated.
      diagnostics: sortAndDeduplicateDiagnostics(diagnostics),
      emittedFiles: result.emittedFiles,
    };
  }

  /**
   * Watches for file-system changes and dynamically recompiles the project as needed. In non-blocking mode, this
   * returns a handle to stop watching.
   *
   * @internal
   */
  public async watch(opts: NonBlockingWatchOptions): Promise<WatchHandle>;
  /**
   * Watches for file-system changes and dynamically recompiles the project as needed. In blocking mode, this results
   * in a never-resolving promise.
   */
  public async watch(): Promise<never>;
  public async watch(opts?: NonBlockingWatchOptions): Promise<WatchHandle | never> {
    const status = watchStatus(opts?.reportWatchStatus ?? defaultWatchStatusReporter);
    const root = path.resolve(this.projectRoot);
    const state: WatchState = {
      files: new Set(),
      configFiles: new Set(),
      directories: [],
      outputDirectories: [],
      emitted: new Set(),
    };
    const generatedTsconfig = this.userProvidedTypeScriptConfig ? undefined : path.resolve(this.configPath);

    let timer: NodeJS.Timeout | undefined;
    const pending = new PendingChanges(root);
    const rebuild = () => rebuildAfterChange(root, status, compile);
    const onEvent = (dir: string) => (event: string, name: string | Buffer | null) => {
      const file = name != null ? path.resolve(dir, name.toString()) : undefined;
      if (file != null && isWatchedChange(state, event, file)) {
        pending.add(state, file);
        // Coalesce bursts of changes, like TypeScript does.
        clearTimeout(timer);
        timer = setTimeout(rebuild, 250);
      }
    };
    // The project root is watched first, so a change made during the first compilation is not missed.
    const watchers = new Map([[watcherKey(root, true), watchDirectory(root, true, onEvent)]]);
    const polledConfigFiles = new Set<string>();
    const onConfigFileChange = (curr: fs.Stats, prev: fs.Stats) => {
      if (curr.mtimeMs !== prev.mtimeMs) {
        pending.addOtherChange();
        clearTimeout(timer);
        timer = setTimeout(rebuild, 250);
      }
    };

    let firstBuild = true;
    const compile = () => {
      const startTime = Date.now();
      this.watchSession ??= {};
      this.changedFiles = firstBuild ? undefined : pending.take();
      // The constructor validated the tsconfig before the first build.
      const invalid = firstBuild ? undefined : this.revalidateUserTsconfig();
      if (invalid != null) {
        // This build reads no file, so the next one must not rely on the changes it took.
        pending.addOtherChange();
      }
      firstBuild = false;
      const emitResult: EmitResult = invalid != null ? { emitSkipped: true, diagnostics: [invalid] } : this.emit();
      if (this.watchInputs != null) {
        updateWatchState(state, this.watchInputs, generatedTsconfig);
        updateWatchers(watchers, outsideDirectories(state, root), root, onEvent);
        updatePolledConfigFiles(polledConfigFiles, state.configFiles, onConfigFileChange);
      }
      state.emitted = new Set((emitResult.emittedFiles ?? []).map((f) => path.resolve(f)));
      reportWatchBuild(emitResult, startTime, this.projectRoot, status, opts);
    };

    const handle: WatchHandle = {
      close: () => {
        clearTimeout(timer);
        for (const watcher of watchers.values()) {
          watcher.close();
        }
        watchers.clear();
        updatePolledConfigFiles(polledConfigFiles, new Set(), onConfigFileChange);
        this.watchSession?.host?.close();
        this.watchSession = undefined;
      },
    };

    status(6031, 'Starting compilation in watch mode...');
    try {
      compile();
    } catch (e) {
      handle.close();
      throw e;
    }

    if (opts?.nonBlocking) {
      return handle;
    }
    // Stop when the process that started `jsii --watch` goes away and this one gets another parent, so a watcher whose
    // launcher was killed, as `tsx` is in tests, does not keep building. jsii on TypeScript 6 kept running.
    const parent = process.ppid;
    setInterval(() => {
      if (process.ppid !== parent) {
        handle.close();
        process.exit();
      }
    }, 500).unref();
    // In blocking mode, returns a never-resolving promise.
    return new Promise<never>(() => null);
  }

  private configureTypeScript(): TypeScriptConfig {
    if (this.userProvidedTypeScriptConfig) {
      let config: TypeScriptConfig;
      let configErrors: readonly unknown[];
      try {
        ({ config, errors: configErrors } = readTypeScriptConfigFile(this.configPath));
      } catch (e) {
        if (!(e instanceof TsconfigReadError)) {
          throw e;
        }
        // TypeScript's error is logged, then a short one.
        utils.logDiagnostic(toDiagnostic(e.diagnostic, readSourceFile), this.projectRoot);
        throw new utils.JsiiError(`Failed to load tsconfig at ${this.configPath}`);
      }
      // Options TypeScript rejects (and leaves out of the result) stop the build.
      const invalidOptions = configErrors.filter((d: any) => INVALID_OPTION_ERRORS.has(d.code));
      if (invalidOptions.length > 0) {
        for (const diagnostic of invalidOptions) {
          utils.logDiagnostic(toDiagnostic(diagnostic, readSourceFile), this.projectRoot);
        }
        throw new utils.JsiiError(`Invalid compiler options in ${this.configPath}`);
      }

      // emit a warning if validation is disabled
      const rules = this.options.validateTypeScriptConfig ?? TypeScriptConfigValidationRuleSet.NONE;
      if (rules === TypeScriptConfigValidationRuleSet.NONE) {
        this.configDiagnostics.push(
          JsiiDiagnostic.JSII_4009_DISABLED_TSCONFIG_VALIDATION.create(undefined, this.configPath),
        );
      }

      // Validate the user tsconfig only when TypeScript found no errors in it. The build reports those errors, as tsc
      // does. Checking the rule set as well would report the same mistakes again as JSII4000.
      if (rules !== TypeScriptConfigValidationRuleSet.NONE && configErrors.length === 0) {
        const diagnostic = this.validateTypeScriptConfig(config);
        if (diagnostic != null) {
          utils.logDiagnostic(diagnostic, this.projectRoot);
          const configName = path.relative(this.projectRoot, this.configPath);
          throw new utils.JsiiError(
            `Failed validation of tsconfig "compilerOptions" in "${configName}" against rule set "${rules}"!`,
          );
        }
      }

      return config;
    }

    // generated config if none is provided by the user
    return this.buildTypeScriptConfig();
  }

  /** JSII4000 when the options of a tsconfig break the rule set, or `undefined` when they pass. */
  private validateTypeScriptConfig(config: TypeScriptConfig): JsiiDiagnostic | undefined {
    const rules = this.options.validateTypeScriptConfig ?? TypeScriptConfigValidationRuleSet.NONE;
    try {
      new TypeScriptConfigValidator(rules).validate({
        ...config,
        // convert the internal format to the user format which is what the validator operates on
        compilerOptions: convertForJson(config.compilerOptions),
      });
      return undefined;
    } catch (error: unknown) {
      if (error instanceof ValidationError) {
        const configName = path.relative(this.projectRoot, this.configPath);
        return JsiiDiagnostic.JSII_4000_FAILED_TSCONFIG_VALIDATION.create(
          undefined,
          configName,
          rules,
          error.violations,
        );
      }
      throw error;
    }
  }

  /**
   * Validate the user tsconfig again before a rebuild in watch mode, as main does: it may have changed, or a base it
   * `extends` may have come back. TypeScript's errors for the tsconfig are left to the build to report.
   */
  private revalidateUserTsconfig(): JsiiDiagnostic | undefined {
    const rules = this.options.validateTypeScriptConfig ?? TypeScriptConfigValidationRuleSet.NONE;
    if (!this.userProvidedTypeScriptConfig || rules === TypeScriptConfigValidationRuleSet.NONE) {
      return undefined;
    }
    let read;
    try {
      read = readTypeScriptConfigFile(this.configPath);
    } catch (e) {
      if (e instanceof TsconfigReadError) {
        return undefined;
      }
      throw e;
    }
    return read.errors.length === 0 ? this.validateTypeScriptConfig(read.config) : undefined;
  }

  /**
   * Builds the TypeScript config object from jsii config.
   *
   * This is the object that will be written to disk unless an existing tsconfig
   * is passed in.
   */
  private buildTypeScriptConfig(): TypeScriptConfig {
    let references: string[] | undefined;

    const isComposite =
      this.options.projectReferences !== undefined
        ? this.options.projectReferences
        : this.options.projectInfo.projectReferences !== undefined
        ? this.options.projectInfo.projectReferences
        : false;

    if (isComposite) {
      references = this.findProjectReferences();
    }

    const pi = this.options.projectInfo;

    return {
      compilerOptions: {
        ...pi.tsc,
        ...BASE_COMPILER_OPTIONS,
        // Enable composite mode if project references are enabled
        composite: isComposite,
        // When incremental, configure a tsbuildinfo file
        tsBuildInfoFile: utils.posixPath(path.join(pi.tsc?.outDir ?? '.', 'tsconfig.tsbuildinfo')),
      },
      include: [
        utils.posixPath(pi.tsc?.rootDir != null ? path.join(pi.tsc.rootDir, '**', '*.ts') : path.join('**', '*.ts')),
      ],
      exclude: [
        'node_modules',
        ...(pi.excludeTypescript ?? []),
        ...(pi.tsc?.outDir != null &&
        (pi.tsc?.rootDir == null || path.resolve(pi.tsc.outDir).startsWith(path.resolve(pi.tsc.rootDir) + path.sep))
          ? [utils.posixPath(path.join(pi.tsc.outDir, '**', '*.ts'))]
          : []),
      ],
      // Change the references a little. We write 'originalpath' to the
      // file under the 'path' key, which is the same as what the
      // TypeScript compiler does. Make it relative so that the files are
      // movable. Not strictly required but looks better.
      references: references?.map((p) => ({ path: utils.posixPath(p) })),
    };
  }

  /**
   * Creates a `tsconfig.json` file to improve the IDE experience.
   */
  private writeTypeScriptConfig(files: string[] = []): void {
    const commentKey = '_generated_by_jsii_';
    const commentValue = 'Generated by jsii - safe to delete, and ideally should be in .gitignore';

    (this.tsconfig as any)[commentKey] = commentValue;

    if (fs.existsSync(this.configPath)) {
      const currentConfig = parseTsconfigJson(fs.readFileSync(this.configPath, 'utf8'), this.configPath);
      if (currentConfig && !(commentKey in currentConfig)) {
        throw new utils.JsiiError(
          `A '${this.configPath}' file that was not generated by jsii is in ${this.options.projectInfo.projectRoot}. Aborting instead of overwriting.`,
        );
      }
    }

    const config: TypeScriptConfig =
      files.length > 0
        ? {
            ...this.tsconfig,
            files: files.map((f) => path.relative(this.projectRoot, path.resolve(this.projectRoot, f))),
            include: undefined,
          }
        : this.tsconfig;
    LOG.debug(`Creating or updating ${chalk.blue(this.configPath)}`);
    fs.writeFileSync(this.configPath, JSON.stringify(config, null, 2), 'utf8');
  }

  /**
   * Find all dependencies that look like TypeScript projects.
   *
   * Enumerate all dependencies, if they have a tsconfig.json file with
   * "composite: true" we consider them project references.
   *
   * (Note: TypeScript seems to only correctly find transitive project references
   * if there's an "index" tsconfig.json of all projects somewhere up the directory
   * tree)
   */
  private findProjectReferences(): string[] {
    const pkg = this.options.projectInfo.packageJson;

    const ret = new Array<string>();

    const dependencyNames = new Set<string>();
    for (const dependencyMap of [pkg.dependencies, pkg.devDependencies, pkg.peerDependencies]) {
      if (dependencyMap === undefined) {
        continue;
      }
      for (const name of Object.keys(dependencyMap)) {
        dependencyNames.add(name);
      }
    }

    for (const tsconfigFile of Array.from(dependencyNames).map((depName) => this.findMonorepoPeerTsconfig(depName))) {
      if (!tsconfigFile) {
        continue;
      }

      const tsconfig = parseTsconfigJson(fs.readFileSync(tsconfigFile, 'utf8'), tsconfigFile);

      // Add references to any TypeScript package we find that is 'composite' enabled.
      // Make it relative. The peer's path has its symlinks resolved, so the project root's are resolved too. Both as
      // native real paths: on Windows, the JavaScript realpath keeps 8.3 short names such as RUNNER~1.
      if (tsconfig.compilerOptions?.composite) {
        ret.push(utils.relativeRealPath(this.options.projectInfo.projectRoot, path.dirname(tsconfigFile)));
      } else {
        // Not a composite package--if this package is in a 'node_modules' directory, that is most
        // likely correct, otherwise it is most likely an error (heuristic).
        if (tsconfigFile.includes('node_modules')) {
          LOG.warn('%s: not a composite TypeScript package, but it probably should be', path.dirname(tsconfigFile));
        }
      }
    }

    return ret;
  }

  /**
   * Find source files for a dependency that is also a sibling in a monorepo.
   *
   * This method is used to find project references.
   */
  private findMonorepoPeerTsconfig(depName: string): string | undefined {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { builtinModules } = require('node:module');
    if ((builtinModules ?? []).includes(depName)) {
      // Can happen for modules like 'punycode' which are declared as dependency for polyfill purposes
      return undefined;
    }

    try {
      const depDir = findDependencyDirectory(depName, this.options.projectInfo.projectRoot);

      const dep = path.join(depDir, 'tsconfig.json');
      if (!fs.existsSync(dep)) {
        return undefined;
      }

      // Resolve symlinks, to get a correct relative path
      const dependencyRealPath = fs.realpathSync(dep);
      if (dependencyRealPath.split(path.sep).includes('node_modules')) {
        return undefined;
      }

      return dependencyRealPath;
    } catch (e: any) {
      // @types modules cannot be required, for example
      if (['MODULE_NOT_FOUND', 'ERR_PACKAGE_PATH_NOT_EXPORTED'].includes(e.code)) {
        return undefined;
      }
      throw e;
    }
  }
}

export interface BuildProjectOptions {
  readonly projectRoot: string;
  readonly projectInfo: ProjectInfo;
  /** The tsconfig file to open, relative to `projectRoot` (default `tsconfig.json`). */
  readonly tsconfigFileName?: string;
  /**
   * Whether the tsconfig was generated by jsii (as opposed to user-provided).
   * A generated config may be amended with an inferred `rootDir`.
   */
  readonly generatedTsconfig?: boolean;
  readonly stripDeprecated?: boolean;
  readonly stripDeprecatedAllowListFile?: string;
  /** Whether to write `.warnings.jsii.js` (`--add-deprecation-warnings`). */
  readonly addDeprecationWarnings?: boolean;
  readonly compressAssembly?: boolean;
  /** Treat warnings as errors when deciding whether the build failed and whether to write `.jsii`. */
  readonly failOnWarnings?: boolean;
  /** Whether the diagnostics of the configuration (such as JSII4009) fail the build. No `.jsii` is written then. */
  readonly configFailsBuild?: boolean;
  /** Whether to return the {@link WatchInputs} of the program (for watch mode). */
  readonly listWatchInputs?: boolean;
  /** In watch mode: keeps the TypeScript 7 process of this build for the next one. */
  readonly session?: WatchSession;
  /**
   * In watch mode: the source files whose text changed since the last build, when nothing else did. The build then
   * updates the program it kept instead of opening a new one, and writes only the output files that can change.
   */
  readonly changedFiles?: readonly string[];
}

/** What watch mode keeps from one build to the next: the TypeScript 7 process, with the program of the last build. */
export interface WatchSession {
  host?: CompilerHost;
  /** What the last build found, when it had no error. The next build keeps from it what an edit cannot change. */
  last?: BuildRun;
}

/** What a build found, for the next build in watch mode (see `ReusableRun`). */
interface BuildRun extends ReusableRun {
  readonly diagnostics: readonly BuildDiagnostic[];
  readonly contributions: ReadonlyMap<string, TypeContribution>;
  /** The diagnostics of TypeScript, in the shape of the API. */
  readonly tsDiagnostics: readonly any[];
}

/** A diagnostic of the assembler, with where it came from (see `RunDiagnostic`). */
interface BuildDiagnostic extends RunDiagnostic {
  readonly diagnostic: JsiiDiagnostic;
}

/** What a run of the assembler leaves for the next build, before the type check adds its diagnostics. */
type ReusableBuildRun = Omit<BuildRun, 'tsDiagnostics'>;

/** A run of the assembler. */
interface AssemblerRun {
  readonly assembler: Assembler;
  /** It is absent when the assembler failed. */
  readonly assembly?: spec.Assembly;
  readonly error?: any;
  readonly jsiiDiagnostics: readonly JsiiDiagnostic[];
  /** In watch mode: what the next build can keep of this run. */
  readonly reusable?: ReusableBuildRun;
}

/**
 * The --strip-deprecated settings of the assembler: those of the options when they give them, else
 * `cdk-build.stripDeprecated` of package.json with no allow-list. The CLI always gives them, from its flag.
 *
 * @internal for the jsii language server, which builds its assembler like a build does.
 */
export function stripDeprecatedSettings(
  options: Pick<BuildProjectOptions, 'stripDeprecated' | 'stripDeprecatedAllowListFile'>,
  projectInfo: ProjectInfo,
): { readonly stripDeprecated: boolean; readonly stripDeprecatedAllowListFile?: string } {
  return {
    stripDeprecated: options.stripDeprecated ?? !!(projectInfo.packageJson as any)['cdk-build']?.stripDeprecated,
    stripDeprecatedAllowListFile: options.stripDeprecatedAllowListFile,
  };
}

export interface BuildProjectResult {
  readonly assembly?: spec.Assembly;
  readonly typeCount: number;
  readonly emittedFiles: string[];
  readonly emitSkipped: boolean;
  readonly diagnostics: readonly Diagnostic[];
  /** With `listWatchInputs`. */
  readonly watchInputs?: WatchInputs;
}

/** What a change of makes watch mode build again (absolute paths). */
export interface WatchInputs {
  /** The source files of the program. */
  readonly files: readonly string[];
  /** The tsconfig and the files it `extends`, also those that do not exist yet. */
  readonly configFiles: readonly string[];
  /** The directories of the `include` patterns: a new source file there is a change. */
  readonly directories: ReadonlyArray<{ readonly path: string; readonly recursive: boolean }>;
  /** Where the build writes its output (`outDir`, `declarationDir`): new files there are not changes. */
  readonly outputDirectories: readonly string[];
}

/**
 * The inputs of a program for watch mode, like those the TypeScript 6 watch program watches.
 *
 * shortcut: the `include` patterns are those of the tsconfig itself (or `**` / `*` when it has neither `include` nor
 * `files`), not ones it inherits from an `extends` base; read the bases' patterns if that comes up.
 */
function watchInputs(project: TypeScriptProject): WatchInputs {
  const program = project.program;
  const options = program.getCompilerOptions();
  const configFileNames: readonly string[] = program.getConfigFileNames();
  const configDir = configFileNames.length > 0 ? path.dirname(configFileNames[0]) : program.getCurrentDirectory();
  const raw = project.parsedCommandLine.raw ?? {};
  const include: readonly string[] = raw.include ?? (raw.files == null ? ['**/*'] : []);
  return {
    files: program.getSourceFileNames().map((f: string) => path.resolve(f)),
    configFiles: configFileNames.map((f) => path.resolve(f)),
    directories: include.map((pattern) => {
      const segments = pattern.split(/[\\/]/);
      const wildcard = segments.findIndex((s) => /[*?]/.test(s));
      const base = wildcard < 0 ? segments.slice(0, -1) : segments.slice(0, wildcard);
      const rest = wildcard < 0 ? [] : segments.slice(wildcard);
      return {
        path: path.resolve(configDir, ...base),
        recursive: rest.length > 1 || rest.some((s) => s.includes('**')),
      };
    }),
    outputDirectories: [options.outDir, options.declarationDir]
      .filter((d): d is string => d != null)
      .map((d) => path.resolve(configDir, d)),
  };
}

/**
 * Derive the entrypoint .ts from the project's declared `types` entry.
 *
 * This works like the assembler of jsii on TypeScript 6. It starts from the declared `types` and turns the `.d.ts`
 * into `.ts`. When tsc has an `outDir`, it moves the path from the `outDir` into the `rootDir`. This handles both
 * `src` -> `lib` layouts and in-place layouts, where `rootDir` is the same as `outDir`.
 */
function deriveEntry(projectRoot: string, projectInfo: ProjectInfo, rootDir?: string, outDir?: string): string {
  const dts: string = projectInfo.types ?? 'index.d.ts';
  let mainFile = dts.replace(/\.d\.ts(x?)$/, '.ts$1');

  if (outDir != null) {
    // strip the outDir prefix, then prepend rootDir when there is one
    const rel = path.relative(outDir, mainFile);
    mainFile = rootDir != null ? path.join(rootDir, rel) : rel;
  }
  return path.resolve(projectRoot, mainFile);
}

/**
 * The program reports config paths as absolute paths. Record them relative to the project, as jsii on TypeScript 6
 * does.
 */
function relativeConfigPath(projectRoot: string, configPath: string | undefined): string | undefined {
  return configPath != null && path.isAbsolute(configPath)
    ? utils.posixPath(path.relative(projectRoot, configPath))
    : configPath;
}

/**
 * The diagnostic for an entry point that is not part of the program. When package.json's `types` is outside of tsc's
 * outDir, it cannot be re-rooted from there. The diagnostic then says so, and where tsc puts the declarations.
 */
function missingEntryDiagnostic(entry: string, projectInfo: ProjectInfo, rootDir?: string, outDir?: string) {
  const dts: string = projectInfo.types ?? 'index.d.ts';
  const mainFile = dts.replace(/\.d\.ts(x?)$/, '.ts$1');
  if (outDir == null || !isOutsideOfDirectory(path.relative(outDir, mainFile))) {
    return JsiiDiagnostic.JSII_0004_COULD_NOT_FIND_ENTRYPOINT.createDetached(entry);
  }
  const fromRootDir = path.relative(rootDir ?? '.', dts);
  const suggestion = isOutsideOfDirectory(fromRootDir) ? undefined : utils.posixPath(path.join(outDir, fromRootDir));
  return JsiiDiagnostic.JSII_0008_TYPES_OUTSIDE_OUT_DIR.createDetached(dts, outDir, suggestion);
}

/** Whether a path that is relative to some directory points outside of that directory. */
function isOutsideOfDirectory(relativePath: string): boolean {
  return relativePath === '..' || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath);
}

/**
 * Run the ts backend for a package: produce and write the `.jsii` assembly.
 */
export function buildProject(options: BuildProjectOptions): BuildProjectResult {
  const { host, project, edit } = openProject(options);
  const layout = outputLayout(options, project);
  // After an edit that keeps the declarations, the build checks only the edited files, and emits only them. After
  // another edit, the background check only type-checks, and the kept program emits all files.
  const check = edit?.declarationsKept ? undefined : startBackgroundCheck(host, project, options.projectRoot, !edit);
  const session = options.session;
  try {
    const build = new ProjectBuild(options, host, project, layout, check, edit);
    const result = build.run();
    if (session != null) {
      session.last = build.reusableRun();
    }
    return result;
  } catch (error) {
    // The kept process may be in a state that the next build cannot use.
    session?.host?.close();
    if (session != null) {
      session.host = undefined;
      session.last = undefined;
    }
    throw error;
  } finally {
    logTimingInfo(host);
    check?.wait();
    if (session == null) {
      host.close();
    }
  }
}

/** What opening the project gives: the host and its project, and in watch mode, the edit since the last build. */
interface OpenedProject {
  readonly host: CompilerHost;
  readonly project: TypeScriptProject;
  readonly edit?: Edit;
}

/** The source files that changed since the last build in watch mode, when nothing else changed. */
interface Edit {
  readonly files: readonly string[];
  /** The shape of each file before the edit, for the partial run of the assembler. */
  readonly shapesBefore: readonly FileShape[];
  /** Whether TypeScript emits the same declarations for the files as before. The other files then see no change. */
  readonly declarationsKept: boolean;
  /** What the last build found, to keep from it what the edit cannot change. */
  readonly last: BuildRun;
}

/**
 * The project of the build. In watch mode, the TypeScript 7 process of the last build is kept and updated with the
 * changed files, which gives it the chance to reuse its program. Else the project is opened new.
 */
function openProject(options: BuildProjectOptions): OpenedProject {
  const { session, changedFiles } = options;
  const kept = session?.host;
  const last = session?.last;
  if (kept != null && last != null && changedFiles != null) {
    try {
      const edit = updateKeptProject(kept, changedFiles, last);
      return { host: kept, project: kept.getProject(), edit };
    } catch (error) {
      LOG.debug(`the kept program could not be updated, opening a new one: ${String((error as Error)?.message)}`);
    }
  }
  kept?.close();
  const opened = openNewProject(options);
  if (session != null) {
    session.host = opened.host;
  }
  return opened;
}

/** Update the project of `host` with the source files that changed, and say what changed for the build. */
function updateKeptProject(host: CompilerHost, files: readonly string[], last: BuildRun): Edit {
  const shapesBefore = files.map((file) => shapeOf(statementsOf(host, file)));
  const declarationsBefore = declarationTexts(host, files);
  host.update({}, files);
  const declarationsAfter = declarationTexts(host, files);
  const declarationsKept = declarationsBefore != null && declarationsBefore === declarationsAfter;
  return { files, shapesBefore, declarationsKept, last };
}

/** The declaration files TypeScript emits for `files`, as one text to compare. Gives `undefined` when it emits none. */
function declarationTexts(host: CompilerHost, files: readonly string[]): string | undefined {
  const output = host.getProject().program.getDeclarationEmit(files);
  return output.emitSkipped || output.outputFiles.size === 0 ? undefined : JSON.stringify([...output.outputFiles]);
}

/**
 * Open the TypeScript 7 project of the tsconfig.
 *
 * TypeScript 7 no longer infers `rootDir` from the common directory of the sources when `outDir` is set. jsii on
 * TypeScript 6 relied on that inference for the output layout, and recorded the inferred directory as
 * `metadata.tscRootDir`. For a generated tsconfig with an `outDir` and no `rootDir`, this infers it from the root files,
 * writes it into the tsconfig and opens the project again. TypeScript does not always report this case (TS5011), for
 * example not for a composite project, so it is checked on the options.
 */
function openNewProject(options: BuildProjectOptions): OpenedProject {
  const { projectRoot, projectInfo, tsconfigFileName } = options;
  const host = CompilerHost.open(projectRoot, tsconfigFileName);
  const project = host.getProject();
  if (!options.generatedTsconfig || projectInfo.tsc?.rootDir != null) {
    return { host, project };
  }
  const compilerOptions = project.program.getCompilerOptions();
  const inferred =
    compilerOptions.outDir != null && compilerOptions.rootDir == null
      ? inferRootDir(project.rootFileNames, projectRoot)
      : undefined;
  if (!inferred) {
    return { host, project };
  }
  const tsconfigPath = path.join(projectRoot, tsconfigFileName ?? 'tsconfig.json');
  const tsconfig = JSON.parse(fs.readFileSync(tsconfigPath, 'utf8'));
  tsconfig.compilerOptions = { ...tsconfig.compilerOptions, rootDir: inferred };
  fs.writeFileSync(tsconfigPath, JSON.stringify(tsconfig, null, 2), 'utf8');
  host.close();
  const reopened = CompilerHost.open(projectRoot, tsconfigFileName);
  return { host: reopened, project: reopened.getProject() };
}

/**
 * Where the build reads the package from and writes its output, as the assembly records it.
 *
 * @internal for the jsii language server, which builds its assembler like a build does.
 */
export interface OutputLayout {
  readonly tscOutDir?: string;
  /** Only set with an `outDir`. */
  readonly tscRootDir?: string;
  /** The `.ts` file of the package's `types` entry. */
  readonly entry: string;
}

/**
 * Take `outDir` and `rootDir` from the program's options, relative to the project root. `rootDir` only counts with
 * an `outDir`. When it is not set, the common directory of the sources is used, as tsc did.
 *
 * @internal for the jsii language server, which builds its assembler like a build does.
 */
export function outputLayout(options: BuildProjectOptions, project: TypeScriptProject): OutputLayout {
  const { projectRoot, projectInfo } = options;
  const programOptions = project.program.getCompilerOptions();
  const outDir = relativeConfigPath(projectRoot, programOptions.outDir);
  const rootDir = relativeConfigPath(projectRoot, programOptions.rootDir);
  const tscRootDir = outDir != null ? rootDir ?? inferRootDir(project.rootFileNames, projectRoot) : undefined;
  return { tscOutDir: outDir, tscRootDir, entry: deriveEntry(projectRoot, projectInfo, tscRootDir, outDir) };
}

/**
 * Start the type check and the emit of the whole program in a big project. Both are slow, and the assembler does not
 * need their results. So the background check runs them in a worker, with its own TypeScript 7 process, while this
 * process assembles. The build collects the results when it needs them.
 */
function startBackgroundCheck(
  host: CompilerHost,
  project: TypeScriptProject,
  projectRoot: string,
  emitAll: boolean,
): BackgroundCheck | undefined {
  if (project.rootFileNames.length < MIN_FILES_FOR_BACKGROUND_CHECK) {
    return undefined;
  }
  return BackgroundCheck.start({
    packageDir: host.ts.packageDir,
    projectRoot,
    emit: emitAll,
    tsconfigPath: host.tsconfigPath,
    errorCategory: DiagnosticCategory.Error,
    categories: Object.values(DiagnosticCategory).filter((c): c is number => typeof c === 'number'),
    noEmitOnError: !!project.program.getCompilerOptions().noEmitOnError,
  });
}

/** With `JSII_TS7_TIMING`, log how many requests the build sent to the TypeScript 7 process, and their cost. */
function logTimingInfo(host: CompilerHost) {
  if (!process.env.JSII_TS7_TIMING) {
    return;
  }
  const t = host.getTimingInfo?.();
  if (t?.totals) {
    LOG.info(
      `ts timing: requests=${t.totals.requestCount} roundTripMs=${Math.round(t.totals.roundTripMs)} ` +
        `serverTimeMs=${Math.round(t.totals.serverTimeMs ?? 0)} transportOverheadMs=${Math.round(
          t.totals.transportOverheadMs ?? 0,
        )} ` +
        `sent=${t.totals.bytesSent} recv=${t.totals.bytesReceived}`,
    );
  }
}

/** What the assembler made, for the emit and the `.jsii` file. */
interface AssembleResult {
  /** The assembly. It is also set when making the deprecation warnings failed. */
  readonly assembly?: spec.Assembly;
  /** Whether the assembler reported an error or failed. The `.jsii` file is then not written. */
  readonly jsiiFailed: boolean;
  /** Whether the assembler's diagnostics fail the build, warnings included with `failOnWarnings`. */
  readonly jsiiFailsBuild?: boolean;
  readonly deprecationWarnings?: DeprecationWarningsInjector;
  readonly strippedClasses?: readonly spec.ClassType[];
  readonly declarationsStripping?: DeclarationsStripping;
}

/**
 * One build of a project: type check, assemble, emit, and write the `.jsii` file.
 *
 * Like jsii on TypeScript 6, every step runs even when an earlier one failed, so all diagnostics are reported together.
 * The build logs one error line for the first step that fails: TypeScript ("Compilation errors"), then the assembler
 * ("Type model errors"), then the emit ("Compilation errors"). Warnings count with `failOnWarnings`.
 */
class ProjectBuild {
  private readonly diagnostics: Diagnostic[] = [];
  private failureLogged = false;
  private tsSettled = false;
  private tsHasErrors = false;
  private checkedEmit: BackgroundCheckResult['emit'];
  /** The diagnostics of TypeScript, in the shape of the API. */
  private tsDiagnostics: readonly any[] = [];
  /** In watch mode: what the next build can keep of the run of the assembler. */
  private reusable?: ReusableBuildRun;
  /** Whether the build had no error, so that the next build in watch mode can keep what it found. */
  private succeeded = false;

  public constructor(
    private readonly options: BuildProjectOptions,
    private readonly host: CompilerHost,
    private readonly project: TypeScriptProject,
    private readonly layout: OutputLayout,
    private readonly check: BackgroundCheck | undefined,
    /** In watch mode, the edit since the last build, when only source files changed. */
    private readonly edit?: Edit,
  ) {}

  public run(): BuildProjectResult {
    if (this.check == null) {
      this.settleTsDiagnostics();
    }
    const assembled = this.assemble();

    // No `.jsii` is written when TypeScript reported errors, or when the configuration's or the assembler's diagnostics
    // fail the build (with `failOnWarnings`, their warnings too). The type model is still checked and reported.
    const assemblyToWrite =
      assembled.assembly != null &&
      !assembled.jsiiFailed &&
      !assembled.jsiiFailsBuild &&
      !this.tsHasErrors &&
      !this.options.configFailsBuild
        ? assembled.assembly
        : undefined;
    const filesFromWorker = this.startAssemblyFiles(assemblyToWrite);
    const emit = this.emit(assembled);
    this.writeAssemblyFile(assemblyToWrite, filesFromWorker);

    // The diagnostics of the emit itself, such as TS5033 when an output file cannot be written, fail the build too.
    const emitDiagnostics = emit.diagnostics.map((d) => toDiagnostic(d, readSourceFile));
    this.logFailure('Compilation', emitDiagnostics);
    this.diagnostics.push(...emitDiagnostics);

    const failed = emit.failed || this.diagnostics.some(isError);
    this.succeeded = !failed && assemblyToWrite != null;
    return {
      assembly: assembled.jsiiFailed ? undefined : assembled.assembly,
      typeCount: failed ? 0 : Object.keys(assembled.assembly?.types ?? {}).length,
      emittedFiles: failed ? [] : emit.emittedFiles,
      emitSkipped: failed,
      diagnostics: this.diagnostics,
      watchInputs: this.options.listWatchInputs ? watchInputs(this.project) : undefined,
    };
  }

  /** Log the error line for the first step that fails, `undefined` diagnostics meaning a failure with no diagnostic. */
  private logFailure(stage: 'Compilation' | 'Type model', diagnostics: readonly Diagnostic[] | undefined) {
    const hasError = diagnostics == null || diagnostics.some(isError);
    if (!this.failureLogged && (hasError || diagsHaveAbortableErrors(diagnostics ?? [], this.options.failOnWarnings))) {
      this.failureLogged = true;
      LOG.error(
        hasError
          ? `${stage} errors prevented the JSII assembly from being created`
          : `${stage} warnings failed the build (--fail-on-warnings treats them as errors)`,
      );
    }
  }

  /** Take the results of the type check, from the background check when one runs, and report them first. */
  private settleTsDiagnostics() {
    if (this.tsSettled) {
      return;
    }
    this.tsSettled = true;
    const checked = this.check?.wait();
    this.tsDiagnostics = this.edit?.declarationsKept
      ? diagnosticsAfterEdit(this.project.program, this.edit)
      : checked?.diagnostics ?? tsDiagnosticsOf(this.project.program);
    const tsDiagnostics = toDiagnostics(this.tsDiagnostics);
    this.checkedEmit = checked?.emit;
    this.logFailure('Compilation', tsDiagnostics);
    // As on main, a configuration that fails the build is checked next, and logs no line of its own. The later steps
    // then log none either.
    if (this.options.configFailsBuild) {
      this.failureLogged = true;
    }
    this.tsHasErrors = tsDiagnostics.some(isError);
    this.diagnostics.push(...tsDiagnostics);
  }

  /**
   * Run the assembler. Like jsii on TypeScript 6, a failure while assembling is reported as a JSII9997 error
   * diagnostic rather than crashing the build. TypeScript's diagnostics are reported before the assembler's.
   */
  private assemble(): AssembleResult {
    const { entry, tscRootDir, tscOutDir } = this.layout;
    if (!this.project.program.getSourceFile(entry)) {
      this.settleTsDiagnostics();
      log4js.getLogger('jsii/assembler').debug('Skipping emit due to errors.');
      this.logFailure('Type model', undefined);
      this.diagnostics.push(missingEntryDiagnostic(entry, this.options.projectInfo, tscRootDir, tscOutDir));
      return { jsiiFailed: true };
    }

    const run = (this.edit != null ? this.assembleEdit(this.edit) : undefined) ?? this.watchedRun(this.runAssembler());
    this.reusable = run.reusable;
    this.settleTsDiagnostics();

    let result: AssembleResult;
    if (run.assembly != null) {
      result = this.takeAssembly(run.assembler, run.assembly, run.jsiiDiagnostics);
    } else {
      this.diagnostics.push(...run.jsiiDiagnostics, JsiiDiagnostic.JSII_9997_UNKNOWN_ERROR.createDetached(run.error));
      result = { jsiiFailed: true };
    }
    return result;
  }

  /** Run the assembler, with the types of an earlier run to keep (`reuse`) or without. */
  private runAssembler(reuse?: ReusedTypes): AssemblerRun {
    const assembler = this.newAssembler(reuse);
    try {
      const assembly = assembler.assemble();
      return { assembler, assembly, jsiiDiagnostics: assembler.diagnostics };
    } catch (error) {
      return { assembler, error, jsiiDiagnostics: assembler.diagnostics };
    }
  }

  /**
   * Assemble after an edit in watch mode, visiting only the types the edit can change (see `partialRun`). Gives
   * `undefined` when that is not the same as a full pass; the build then runs the assembler on all types.
   */
  private assembleEdit(edit: Edit): AssemblerRun | undefined {
    const partial = partialRun(this.host, this.project, edit.last, edit.files, edit.shapesBefore, [], (reuse) => {
      const run = this.runAssembler(reuse);
      return { ...this.reusableRunOf(run), run };
    });
    if (partial == null) {
      return undefined;
    }
    const { run, ...reusable } = partial.run;
    if (partial.revisitFiles == null) {
      return { ...run, reusable };
    }
    const diagnostics = mergeDiagnostics(edit.last, reusable, partial.revisitFiles);
    return { ...run, jsiiDiagnostics: diagnostics.map((d) => d.diagnostic), reusable: { ...reusable, diagnostics } };
  }

  /** In watch mode, the run with what the next build can keep of it. */
  private watchedRun(run: AssemblerRun): AssemblerRun {
    return this.options.session != null ? { ...run, reusable: this.reusableRunOf(run) } : run;
  }

  /** What the run of the assembler found, as the next build in watch mode can keep it. */
  private reusableRunOf(run: AssemblerRun): ReusableBuildRun {
    const { assembler, assembly } = run;
    const { fileOfType, typeNames } = typeLocations(assembler.typeDeclarations());
    return {
      assembled: assembly != null,
      validated: !assembler.typeModelFailed,
      types: assembly?.types ?? {},
      submodules: Object.keys(assembly?.submodules ?? {}),
      exportWalk: assembler.exportWalk(),
      contributions: assembler.typeContributions(),
      fileOfType,
      typeNames,
      diagnostics: run.jsiiDiagnostics.map((diagnostic) => {
        const owner = assembler.ownerOf(diagnostic);
        return {
          diagnostic,
          ownerFile: owner != null ? fileOfType.get(owner) : undefined,
          file: diagnostic.file?.fileName,
          isError: diagnostic.category === DiagnosticCategory.Error,
          fromValidation: assembler.isFromValidation(diagnostic),
        };
      }),
    };
  }

  /**
   * What this build found, for the next build in watch mode, or `undefined` when it had an error: the next build is
   * then a full one.
   */
  public reusableRun(): BuildRun | undefined {
    return this.reusable != null && this.succeeded
      ? { ...this.reusable, tsDiagnostics: this.tsDiagnostics }
      : undefined;
  }

  private newAssembler(reuse?: ReusedTypes): Assembler {
    const { projectRoot, projectInfo } = this.options;
    return new Assembler(this.host.ts, this.project, {
      packageJson: projectInfo.packageJson,
      projectInfo,
      projectRoot,
      entry: this.layout.entry,
      assemblyName: projectInfo.name,
      defaultStability: projectInfo.stability,
      ...stripDeprecatedSettings(this.options, projectInfo),
      tscRootDir: this.layout.tscRootDir,
      tscOutDir: this.layout.tscOutDir,
      readme: loadReadme(projectRoot),
      compressAssembly: this.options.compressAssembly,
      hasTypeScriptErrors: () => {
        this.settleTsDiagnostics();
        return this.tsHasErrors;
      },
      reuse,
    });
  }

  /**
   * Report the assembler's diagnostics, and make the deprecation warnings. When making the warnings fails, the build
   * reports JSII9997 instead of the assembler's diagnostics, and emits no warnings.
   */
  private takeAssembly(
    assembler: Assembler,
    assembly: spec.Assembly,
    jsiiDiagnostics: readonly JsiiDiagnostic[],
  ): AssembleResult {
    const result = {
      assembly,
      strippedClasses: assembler.strippedClasses,
      declarationsStripping: assembler.declarationsStripping,
    };
    try {
      const deprecationWarnings = this.makeDeprecationWarnings(assembler, assembly);
      this.diagnostics.push(...jsiiDiagnostics);
      this.logFailure('Type model', jsiiDiagnostics);
      return {
        ...result,
        deprecationWarnings,
        jsiiFailed: jsiiDiagnostics.some(isError),
        jsiiFailsBuild: diagsHaveAbortableErrors(jsiiDiagnostics, this.options.failOnWarnings),
      };
    } catch (e: any) {
      this.diagnostics.push(JsiiDiagnostic.JSII_9997_UNKNOWN_ERROR.createDetached(e));
      // shortcut: jsii on TypeScript 6 emitted the warnings made before the failure; this emits none.
      return { ...result, jsiiFailed: true };
    }
  }

  /**
   * Make the deprecation warnings with `--add-deprecation-warnings`. They are made when the type model has no errors
   * and no public API uses a type that `--strip-deprecated` removes (JSII3999: the warnings cannot be made for that
   * type), even when a validator reports an error.
   */
  private makeDeprecationWarnings(
    assembler: Assembler,
    assembly: spec.Assembly,
  ): DeprecationWarningsInjector | undefined {
    if (assembler.typeModelFailed || assembler.strippedTypeInUse || !this.options.addDeprecationWarnings) {
      return undefined;
    }
    assembly.metadata = {
      ...assembly.metadata,
      jsii: { ...(assembly.metadata?.jsii ?? {}), compiledWithDeprecationWarnings: true },
    };
    const deprecationWarnings = new DeprecationWarningsInjector(
      this.host.ts,
      this.project,
      assembler.enumMemberDeclarations,
    );
    deprecationWarnings.process(assembly, this.options.projectInfo);
    return deprecationWarnings;
  }

  /**
   * Start making the `.jsii` file in the background check's worker, and say whether it started. The fingerprint and
   * the file contents take about 2s for aws-cdk-lib, and the emit does not need them. So the worker makes them while
   * this thread emits, and sends the bytes back.
   */
  private startAssemblyFiles(assembly: spec.Assembly | undefined): boolean {
    if (assembly == null) {
      return false;
    }
    // `fingerprint` removes the old fingerprint from the assembly the build returns; do it before the worker copies it.
    delete (assembly as any).fingerprint;
    return this.check?.startAssemblyFiles(assembly, this.options.compressAssembly ?? false) === true;
  }

  /**
   * Write the `.jsii` file as `assemblyFiles` makes it: the same text as jsii on TypeScript 6 writes, compressed or not.
   * It is written after the emit, so a tool that waits for `.jsii`, such as the `--watch` test, also sees the emitted
   * `.js` and `.d.ts` files. The file comes from the worker when it made it, else from this thread.
   */
  private writeAssemblyFile(assembly: spec.Assembly | undefined, fromWorker: boolean) {
    if (assembly == null) {
      return;
    }
    const projectRoot = this.options.projectRoot;
    const files =
      (fromWorker ? this.check?.assemblyFiles() : undefined) ??
      assemblyFiles(fingerprint(assembly), this.options.compressAssembly ?? false);
    // The same files, in the same order, as `writeAssembly` writes them.
    for (const file of files) {
      fs.writeFileSync(path.join(projectRoot, file.name), file.data);
    }
  }

  /**
   * Emit the .js and .d.ts files, and add jsii's runtime type information to the .js files. The emit runs even after
   * jsii errors. A failed emit fails the build with a diagnostic, while the `.jsii` file is still written to help
   * debugging.
   */
  private emit(assembled: AssembleResult): EmitProjectResult & { readonly failed: boolean } {
    const skipped = { emittedFiles: [], diagnostics: [], failed: true };
    // With TypeScript errors and `noEmitOnError`, TypeScript writes no files, so jsii does not call the emit. After a
    // background check, that call makes TypeScript type-check the program again in this process.
    if (this.tsHasErrors && this.project.program.getCompilerOptions().noEmitOnError) {
      return skipped;
    }
    try {
      const result = emitProject(this.host.ts, this.project, {
        projectRoot: this.options.projectRoot,
        assembly:
          assembled.assembly ?? ({ version: this.options.projectInfo.version, types: {} } as unknown as spec.Assembly),
        outDir: this.layout.tscOutDir,
        rootDir: this.layout.tscRootDir,
        deprecationWarnings: assembled.deprecationWarnings,
        strippedClasses: assembled.strippedClasses,
        emitResult: this.checkedEmit,
        onlyFiles: this.edit?.declarationsKept ? this.edit.files : undefined,
        declarationsStripping: assembled.declarationsStripping,
      });
      return { ...result, failed: false };
    } catch (err) {
      // With TypeScript errors, those errors already explain the failure.
      // shortcut: any emit failure is silent then, even without `noEmitOnError`; tell them apart if one shows up.
      if (!this.tsHasErrors) {
        LOG.error(`ts backend: emit pipeline failed: ${(err as Error).stack ?? (err as Error).message}`);
        this.logFailure('Compilation', undefined);
        this.diagnostics.push(syntheticErrorDiagnostic(`ts backend: emit pipeline failed: ${(err as Error).message}`));
      }
      return skipped;
    }
  }
}

function isError(diagnostic: Diagnostic): boolean {
  return diagnostic.category === DiagnosticCategory.Error;
}

/** The text of a file a diagnostic points into, if it can be read. */
function readSourceFile(fileName: string): string | undefined {
  try {
    return fs.readFileSync(fileName, 'utf8');
  } catch {
    return undefined;
  }
}

/**
 * The program's diagnostics that are about the tsconfig file, reported first, as tsc does. TypeScript reports some
 * errors, such as TS18002, only as tsconfig errors. They also stop the emit, so jsii must report them itself.
 * Otherwise the build fails with "TS0: emit pipeline failed" and no reason.
 */
const CONFIG_DIAGNOSTICS = ['getConfigFileParsingDiagnostics', 'getProgramDiagnostics'];
const ALL_DIAGNOSTICS = [
  ...CONFIG_DIAGNOSTICS,
  'getGlobalDiagnostics',
  'getSyntacticDiagnostics',
  'getSemanticDiagnostics',
];

/**
 * The diagnostics of the program after an edit that kept the declarations of the edited files: those of the last
 * build for the other files, which see no change, and those of the edited files, checked again.
 */
function diagnosticsAfterEdit(program: any, edit: Edit): any[] {
  const edited = new Set(edit.files);
  const kept = edit.last.tsDiagnostics.filter((d) => !edited.has(d.fileName));
  return [...kept, ...program.getSyntacticDiagnostics(edit.files), ...program.getSemanticDiagnostics(edit.files)];
}

/** The program's pre-emit diagnostics, in the shape of the API. */
function tsDiagnosticsOf(program: any, names = ALL_DIAGNOSTICS): any[] {
  const call = (name: string): any[] => (typeof program[name] === 'function' ? program[name]() ?? [] : []);
  return names.flatMap(call);
}

/** The diagnostics of the API as jsii's, with the text of the files they point into. */
function toDiagnostics(raw: readonly any[]): Diagnostic[] {
  const texts = new Map<string, string | undefined>();
  const readSource = (fileName: string): string | undefined => {
    if (!texts.has(fileName)) {
      try {
        texts.set(fileName, fs.readFileSync(fileName, 'utf8'));
      } catch {
        texts.set(fileName, undefined);
      }
    }
    return texts.get(fileName);
  };
  return raw.map((d) => toDiagnostic(d, readSource));
}

/**
 * Map one TypeScript 7 API diagnostic (`{ fileName, pos, end, code, category, text }`)
 * to jsii's `Diagnostic`. The file text is attached so the formatter renders the
 * same `file:line:col - error TSxxxx:` layout, with source context, as main.
 * Exported for unit tests.
 */
export function toDiagnostic(d: any, readSource: (fileName: string) => string | undefined): Diagnostic {
  const category = Object.values(DiagnosticCategory).includes(d.category)
    ? (d.category as DiagnosticCategory)
    : DiagnosticCategory.Error;
  const fileName: string | undefined = typeof d.fileName === 'string' ? d.fileName : undefined;
  const file = fileName != null ? { fileName, text: readSource(fileName) } : undefined;
  const hasRange = file != null && typeof d.pos === 'number' && typeof d.end === 'number' && d.end >= d.pos;
  return {
    category,
    code: typeof d.code === 'number' ? d.code : 0,
    file,
    start: hasRange ? d.pos : undefined,
    length: hasRange ? d.end - d.pos : undefined,
    messageText: typeof d.text === 'string' ? d.text : d.messageText ?? d.message ?? String(d),
  };
}

/** Compare like TypeScript's `compareDiagnostics`: file name, start, length, code, message. */
function compareDiagnostics(a: Diagnostic, b: Diagnostic): number {
  return (
    compareValues(a.file?.fileName, b.file?.fileName) ||
    compareValues(a.start, b.start) ||
    compareValues(a.length, b.length) ||
    compareValues(a.code, b.code) ||
    compareValues(flattenDiagnosticMessageText(a.messageText), flattenDiagnosticMessageText(b.messageText))
  );
}

/** Ordinal comparison; `undefined` sorts first. */
function compareValues<T extends string | number>(a: T | undefined, b: T | undefined): number {
  if (a === b) {
    return 0;
  }
  if (a === undefined) {
    return -1;
  }
  if (b === undefined) {
    return 1;
  }
  return a < b ? -1 : 1;
}

/**
 * Port of `ts.sortAndDeduplicateDiagnostics` (stable sort, then drop adjacent
 * duplicates, keeping the first). The category is not part of the comparison.
 * shortcut: no related information, and message chains are compared by their
 * flattened text; upgrade if jsii starts producing chains.
 */
export function sortAndDeduplicateDiagnostics(diagnostics: readonly Diagnostic[]): Diagnostic[] {
  const sorted = [...diagnostics].sort(compareDiagnostics);
  return sorted.filter((d, i) => i === 0 || compareDiagnostics(sorted[i - 1], d) !== 0);
}

/** An error diagnostic with no source location. */
function syntheticErrorDiagnostic(messageText: string): Diagnostic {
  return {
    category: DiagnosticCategory.Error,
    code: 0,
    file: undefined,
    start: undefined,
    length: undefined,
    messageText,
  };
}

/**
 * Load and render the package README the same way the default backend does
 * (including literate example inclusion), so `assembly.readme` matches.
 *
 * @internal for the jsii language server, which builds its assembler like a build does.
 */
export function loadReadme(projectRoot: string): spec.ReadMe | undefined {
  const fileName = fs.readdirSync(projectRoot).find((file) => file.toLocaleLowerCase() === 'readme.md');
  if (fileName == null) {
    return undefined;
  }
  const readmePath = path.join(projectRoot, fileName);
  return {
    markdown: literate
      .includeAndRenderExamples(literate.loadFromFile(readmePath), literate.fileSystemLoader(projectRoot), projectRoot)
      .join('\n'),
  };
}

/**
 * The rootDir inferred for a configuration: the longest directory (relative to the
 * project root) shared by all root files of the configuration, or `undefined`
 * when they only share the project root itself.
 */
function inferRootDir(rootFileNames: readonly string[], projectRoot: string): string | undefined {
  const directories = rootFileNames
    .filter((fileName) => !fileName.split(path.sep).includes('node_modules'))
    .map((fileName) => path.relative(projectRoot, path.dirname(fileName)))
    .map(segmentPath);
  if (directories.length === 0) {
    return undefined;
  }
  const maxPrefix = Math.min(...directories.map((segments) => segments.length - 1));
  let commonIndex = -1;
  while (commonIndex < maxPrefix && new Set(directories.map((segments) => segments[commonIndex + 1])).size === 1) {
    commonIndex++;
  }
  if (commonIndex < 0) {
    return undefined;
  }
  return directories[0][commonIndex];

  function segmentPath(fileName: string): string[] {
    const result = new Array<string>();
    for (let parent = fileName; parent !== path.dirname(parent); parent = path.dirname(parent)) {
      result.unshift(parent);
    }
    return result;
  }
}
