/*
 * ---------------------------------------------------------------------------
 * Access to the TypeScript 7 programmatic API: loading the `sync` client and
 * the AST enums of the TypeScript package (`#typescript`), and the
 * `CompilerHost` that owns an API session and the project snapshot opened for
 * a tsconfig (program + checker). The assembler reads the raw handles the
 * session returns; nothing here imitates the in-process `ts.Program` /
 * `ts.TypeChecker` of TypeScript 6.
 *
 * The TypeScript package is installed under the `@typescript/native` alias and
 * imported as `#typescript` (see the `imports` field of package.json); the
 * plain `typescript` dev dependency is TypeScript 6, for the development tools
 * that still need the in-process compiler API.
 *
 * The API is loaded with Node's own `require` rather than a static `import`:
 * the package is ESM, and a test runner's module loader (jest) cannot load ES
 * modules through `require()`, while Node >= 22.13 can without a warning.
 * ---------------------------------------------------------------------------
 */
import * as nodeModule from 'node:module';
import * as path from 'node:path';
import * as semver from 'semver';
import { PipeTransport } from './pipe-transport';

/** Minimum TypeScript version that ships the `sync` programmatic API. */
export const TS7_MIN_VERSION = '7.1.0-0';

/**
 * A very small, intentionally loose view of the pieces of the TypeScript 7 API
 * surface that the compiler consumes. This favours a working `.jsii` over
 * precise typings (see the file header of `assembler.ts`).
 */
export interface TypeScriptApi {
  /* eslint-disable @typescript-eslint/naming-convention */
  readonly API: any;
  /** The `API` of the async client, which the build uses: it keeps many requests in flight. */
  readonly AsyncAPI: any;
  readonly SymbolFlags: any;
  readonly TypeFlags: any;
  readonly SyntaxKind: any;
  readonly NodeFlags: any;
  /** The AST node factory (`#typescript/ast/factory`), for code printed by `api.printer`. */
  readonly factory: any;
  /** The enums of the compiler options a parsed tsconfig holds as numbers (`#typescript/proto`). */
  readonly ScriptTarget: any;
  readonly ModuleKind: any;
  readonly ModuleResolutionKind: any;
  readonly ModuleDetectionKind: any;
  readonly JsxEmit: any;
  readonly NewLineKind: any;
  /* eslint-enable @typescript-eslint/naming-convention */
  /** Combines request generators so `api.batch(all(...))` issues them in one round-trip. */
  readonly all: (...generators: any[]) => any;
  /** Directory of the TypeScript package the API was loaded from. */
  readonly packageDir: string;
  /** Version of that package. */
  readonly version: string;
}

/**
 * The directory of the TypeScript 7 package (`#typescript`), after checking
 * that it is new enough to expose the `sync` API. Exported for unit tests.
 */
export function resolveTypeScript7PackageDir(): string {
  const dir = path.dirname(nodeCreateRequire(__filename).resolve('#typescript/package.json'));
  const version = readPackageVersion(dir);
  if (!isNewEnough(version)) {
    throw new Error(
      `The TypeScript package at ${dir} is typescript ${version ?? '<unknown>'}; ` +
        `jsii needs typescript >= 7.1 (${TS7_MIN_VERSION}) for its programmatic API.`,
    );
  }
  return dir;
}

function readPackageVersion(dir: string): string | undefined {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const pkg = require(path.join(dir, 'package.json'));
    return typeof pkg.version === 'string' ? pkg.version : undefined;
  } catch {
    return undefined;
  }
}

function isNewEnough(version: string | undefined): boolean {
  return version != null && semver.valid(version) != null && semver.gte(version, TS7_MIN_VERSION);
}

/**
 * `createRequire` from Node's own `Module`, even when a test runner (jest) hands
 * out a sandboxed subclass whose loader cannot load ES modules: the real class is
 * the deepest one on the prototype chain that still provides `createRequire`.
 */
function nodeCreateRequire(filename: string): NodeJS.Require {
  let real: any = (nodeModule as any).Module ?? nodeModule;
  while (typeof Object.getPrototypeOf(real)?.createRequire === 'function') {
    real = Object.getPrototypeOf(real);
  }
  return real.createRequire(filename);
}

let cached: TypeScriptApi | undefined;

/**
 * Load the TypeScript 7 `sync` API and the AST enums.
 */
export function loadTypeScriptApi(): TypeScriptApi {
  if (cached) {
    return cached;
  }
  const packageDir = resolveTypeScript7PackageDir();
  const version = readPackageVersion(packageDir) ?? '<unknown>';

  const nativeRequire = nodeCreateRequire(__filename);
  let apiModule: any;
  let asyncApiModule: any;
  let astModule: any;
  let factoryModule: any;
  let protoModule: any;
  try {
    apiModule = nativeRequire('#typescript/sync');
    asyncApiModule = nativeRequire('#typescript/async');
    astModule = nativeRequire('#typescript/ast');
    factoryModule = nativeRequire('#typescript/ast/factory');
    protoModule = nativeRequire('#typescript/proto');
  } catch (err) {
    throw new Error(
      `Failed to load the TypeScript 7 programmatic API from "${packageDir}" (typescript ${version}): ${
        (err as Error).message
      }`,
    );
  }

  cached = {
    API: apiModule.API,
    AsyncAPI: asyncApiModule.API,
    SymbolFlags: apiModule.SymbolFlags,
    TypeFlags: apiModule.TypeFlags,
    SyntaxKind: astModule.SyntaxKind,
    NodeFlags: astModule.NodeFlags,
    factory: factoryModule,
    ScriptTarget: protoModule.ScriptTarget,
    ModuleKind: protoModule.ModuleKind,
    ModuleResolutionKind: protoModule.ModuleResolutionKind,
    ModuleDetectionKind: protoModule.ModuleDetectionKind,
    JsxEmit: protoModule.JsxEmit,
    NewLineKind: protoModule.NewLineKind,
    all: apiModule.all,
    packageDir,
    version,
  };
  return cached;
}

export interface TypeScriptProject {
  /** The raw `Program` handle. */
  readonly program: any;
  /** The raw `TypeChecker` handle. */
  readonly checker: any;
  /** The owning `API` session (exposes `batch()` for multi-request round-trips). */
  readonly api: any;
  /** The root files of the configuration (`parsedCommandLine.fileNames`). */
  readonly rootFileNames: readonly string[];
  /** The parsed configuration (`fileNames`, `options`, `raw`, ...). */
  readonly parsedCommandLine: any;
}

/**
 * Owns a single API session and the snapshot opened for a project.
 */
export class CompilerHost {
  /**
   * Open an API session against `projectRoot`/`tsconfig.json` and return a host
   * bound to the resulting program + checker.
   */
  public static async open(projectRoot: string, tsconfigFileName = 'tsconfig.json'): Promise<CompilerHost> {
    const ts = loadTypeScriptApi();
    const tsconfigPath = path.join(projectRoot, tsconfigFileName);

    // collectTiming lets us report RPC request counts / bytes for perf work
    // (opt-in via JSII_TS7_TIMING; negligible overhead but off by default).
    const collectTiming = !!process.env.JSII_TS7_TIMING;
    const api = new ts.AsyncAPI({ transport: pipeTransport(ts.packageDir, projectRoot, collectTiming), collectTiming });
    const snapshot = await api.createSnapshot({ openProjects: [tsconfigPath] });

    return new CompilerHost(ts, api, snapshot, tsconfigPath);
  }

  /** The snapshot of the files on disk, without the layer {@link update} adds. */
  private diskSnapshot: any;

  private constructor(
    public readonly ts: TypeScriptApi,
    private readonly api: any,
    private snapshot: any,
    public readonly tsconfigPath: string,
  ) {
    this.diskSnapshot = snapshot;
  }

  /**
   * Make the project see `overlay` (file name to text, such as the unsaved text of an editor) instead of the files on
   * disk, and re-read `changed` files. The TypeScript 7 process keeps what did not change.
   *
   * @internal for the jsii language server.
   */
  public async update(overlay: Readonly<Record<string, string>>, changed: readonly string[]): Promise<void> {
    // A layer stays in every snapshot made from the one that has it. So the files on disk are kept in a snapshot of
    // their own, and the snapshot the project reads is that one with the current layer.
    // Without `ensurePrograms`, a new snapshot keeps the old program and does not read the changes.
    const previous = this.snapshot;
    const onDisk = changed.filter((file) => !Object.hasOwn(overlay, file));
    if (onDisk.length > 0) {
      const base = await this.diskSnapshot.update({ fileNotifications: { changed: onDisk }, ensurePrograms: true });
      if (base !== this.diskSnapshot && this.diskSnapshot !== previous) {
        await this.diskSnapshot.dispose();
      }
      this.diskSnapshot = base;
    }
    const open = Object.keys(overlay);
    this.snapshot =
      open.length === 0
        ? this.diskSnapshot
        : await this.diskSnapshot.update({
            fileNotifications: { changed: open },
            fileSystem: { kind: 'layer', files: { ...overlay } },
            ensurePrograms: true,
          });
    if (previous !== this.snapshot && previous !== this.diskSnapshot) {
      await previous.dispose();
    }
  }

  /**
   * The files that refer to the symbol a name node declares, as TypeScript finds the references.
   *
   * @internal for the jsii language server.
   */
  public async filesReferring(name: any): Promise<string[]> {
    const project = this.snapshot.getConfiguredProject(this.tsconfigPath);
    const entries: any[] = await project.languageService.getReferencedSymbolsForNode(name, name.end - 1);
    return entries.flatMap((entry) => entry.references.map((reference: any) => reference.path as string));
  }

  /** RPC timing info (requestCount/bytes) when JSII_TS7_TIMING is enabled. */
  public async getTimingInfo(): Promise<any> {
    try {
      return await this.api.getTimingInfo();
    } catch {
      return undefined;
    }
  }

  /** The program + checker for the opened project. */
  public getProject(): TypeScriptProject {
    const project = this.snapshot.getConfiguredProject(this.tsconfigPath);
    if (!project) {
      throw new Error(`TypeScript project not found for ${this.tsconfigPath}`);
    }
    return {
      program: project.program,
      checker: withMemoizedTypeAtLocation(project.checker, this.api),
      api: this.api,
      rootFileNames: project.parsedCommandLine.fileNames,
      parsedCommandLine: project.parsedCommandLine,
    };
  }

  /** Dispose the snapshot and close the API session / native process. */
  public async close(): Promise<void> {
    // Tolerate a channel that is already gone (e.g. the server process exited):
    // dispose/close can throw EPIPE, which must not mask the real result.
    try {
      await this.snapshot.dispose();
      if (this.diskSnapshot !== this.snapshot) {
        await this.diskSnapshot.dispose();
      }
    } catch {
      /* ignore */
    }
    try {
      await this.api.close();
    } catch {
      /* ignore */
    }
  }
}

/**
 * The checker, with `getTypeAtLocation(node)` sent to the TypeScript 7 process
 * once per node. Every call is a round trip, and the assembler asks for the type
 * of the same node many times (aws-cdk-lib: 238k calls for 28k nodes). The API
 * hands out one object per type id, so the cached answer is the object a new
 * call would return.
 */
function withMemoizedTypeAtLocation(checker: any, api: any): any {
  const types = new Map<string, Promise<any>>();
  const getTypeAtLocation = async (node: any): Promise<any> => {
    if (Array.isArray(node)) {
      // An array of nodes is one request for the nodes not answered yet.
      if (node.some((n) => typeof n?.id !== 'string')) {
        return checker.getTypeAtLocation(node);
      }
      const missing = [...new Set(node.filter((n) => !types.has(n.id)))];
      if (missing.length > 0) {
        const fetched: Promise<any[]> = checker.getTypeAtLocation(missing);
        // A failed request is forgotten, so a later call for one of the nodes asks again on its own.
        fetched.catch(() => {
          for (const n of missing) types.delete(n.id);
        });
        for (const [i, n] of missing.entries()) types.set(n.id, handled(fetched.then((all) => all[i])));
      }
      return Promise.all(node.map(async (n) => types.get(n.id)));
    }
    const id = node?.id;
    if (typeof id !== 'string') {
      return checker.getTypeAtLocation(node);
    }
    let answer = types.get(id);
    if (answer === undefined) {
      answer = checker.getTypeAtLocation(node) as Promise<any>;
      types.set(id, answer);
    }
    return answer;
  };
  const memoized: Record<string, (...args: any[]) => any> = {
    getTypeAtLocation,
    getPropertyOfType: memoize(checker, api, 'getPropertyOfType', (type, name) =>
      typeof name === 'string' ? idsOf(type, name) : undefined,
    ),
    getTypeArguments: memoize(checker, api, 'getTypeArguments', (type) => idsOf(type)),
    getTypeFromTypeNode: memoize(checker, api, 'getTypeFromTypeNode', (node) => idsOf(node)),
    getFullyQualifiedName: memoize(checker, api, 'getFullyQualifiedName', (sym) => idsOf(sym)),
    getAliasedSymbol: memoize(checker, api, 'getAliasedSymbol', (sym) => idsOf(sym)),
    getSymbolAtLocation: memoize(checker, api, 'getSymbolAtLocation', (node) => idsOf(node)),
    getTypeOfSymbolAtLocation: memoize(checker, api, 'getTypeOfSymbolAtLocation', (sym, node) => idsOf(sym, node)),
    getTypeOfSymbol: memoize(checker, api, 'getTypeOfSymbol', (sym) => idsOf(sym)),
    getDeclaredTypeOfSymbol: memoize(checker, api, 'getDeclaredTypeOfSymbol', (sym) => idsOf(sym)),
    // Reading it ahead also fills the type object's own cache, which `type.getBaseTypes()` reads.
    getBaseTypes: memoize(checker, api, 'getBaseTypes', (type) => idsOf(type)),
  };
  return new Proxy(checker, {
    get: (target, prop) =>
      typeof prop === 'string' && Object.hasOwn(memoized, prop) ? memoized[prop] : Reflect.get(target, prop, target),
  });
}

/** A transport to a new TypeScript process for `projectRoot`, started with the arguments the sync client uses. */
function pipeTransport(packageDir: string, projectRoot: string, collectTiming: boolean): PipeTransport {
  const nativeRequire = nodeCreateRequire(__filename);
  const { getAPIProcessArgs } = nativeRequire(`${packageDir}/dist/api/options.js`);
  const { getDefaultExePath } = nativeRequire(`${packageDir}/dist/api/nodeProcess.js`);
  return new PipeTransport(getDefaultExePath(), getAPIProcessArgs({ cwd: projectRoot, collectTiming }, false));
}

/** `promise`, marked as handled: a read ahead that fails and that no call awaits is not an unhandled rejection. */
function handled<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => undefined);
  return promise;
}

/**
 * The cache key of a call: the ids of its symbol, type and node arguments, and its string arguments, or `undefined`
 * when an argument has no id (such as an array of nodes).
 */
function idsOf(...args: any[]): string | undefined {
  const parts: string[] = [];
  for (const arg of args) {
    const part = typeof arg === 'string' ? JSON.stringify(arg) : arg?.id;
    if ((typeof part !== 'string' && typeof part !== 'number') || Array.isArray(arg)) {
      return undefined;
    }
    parts.push(String(part));
  }
  return parts.join('|');
}

/**
 * A checker method that is sent to the TypeScript 7 process once per argument list. The assembler asks the same
 * questions many times (aws-cdk-lib: 37k repeated calls), and the answers do not change, because the program does
 * not change while it is open. The API hands out one object per symbol and type id, so a cached object is the one a
 * new call would return. An array answer is copied, so a caller that changes it does not change the cache. A call
 * whose arguments have no id is sent as it is.
 *
 * `readAhead(argLists)` asks for the answers to many argument lists in a few batched requests and caches them, so
 * that the calls that follow find them.
 */
function memoize(checker: any, _api: any, method: string, key: (...args: any[]) => string | undefined): MemoizedCall {
  const answers = new Map<string, Promise<any>>();
  const ask = (k: string, args: readonly any[]): Promise<any> => {
    let answer = answers.get(k);
    if (answer === undefined) {
      answer = checker[method](...args) as Promise<any>;
      answers.set(k, answer);
    }
    return answer;
  };
  const call: MemoizedCall = async (...args: any[]) => {
    const k = key(...args);
    if (k == null) {
      return checker[method](...args);
    }
    const answer = await ask(k, args);
    return Array.isArray(answer) ? [...answer] : answer;
  };
  call.readAhead = async (argLists: ReadonlyArray<readonly any[]>) => {
    const todo = new Map<string, readonly any[]>();
    for (const args of argLists) {
      const k = key(...args);
      if (k != null && !answers.has(k)) {
        todo.set(k, args);
      }
    }
    const entries = [...todo];
    for (let i = 0; i < entries.length; i += READ_AHEAD_CHUNK) {
      const chunk = entries.slice(i, i + READ_AHEAD_CHUNK);
      // A failed read ahead is forgotten, so the call that needs the answer asks again on its own, as before.
      await Promise.all(chunk.map(async ([k, args]) => handled(ask(k, args)).catch(() => answers.delete(k))));
    }
  };
  return call;
}

/** A memoized checker method, with a batched read-ahead. */
interface MemoizedCall {
  (...args: any[]): Promise<any>;
  readAhead?: (argLists: ReadonlyArray<readonly any[]>) => Promise<void>;
}

/** How many calls go into one batched request when a memoized method reads ahead. */
const READ_AHEAD_CHUNK = 5000;
