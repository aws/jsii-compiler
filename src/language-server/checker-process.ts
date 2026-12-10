/*
 * ---------------------------------------------------------------------------
 * The process that runs the checks of jsii for the language server. The checks
 * are synchronous and take seconds on a big project, so they run here and not
 * in the process that forwards the messages of the editor. The parent sends
 * `check` messages and gets one `result` or `failed` message for each. Before
 * the first result, it gets a `cached` message with the items of the cache,
 * when there is one (`check-cache.ts`). Once the checks are idle, this process
 * writes the cache of the last run.
 * ---------------------------------------------------------------------------
 */
import { loadProjectInfo } from '../project-info';
import { hashFiles, readCache, writeCache } from './check-cache';
import { byUri, JsiiChecker, settingsKey } from './jsii-checker';
import { JsiiDiagnosticsByUri, LspDiagnostic } from './lsp-protocol';

/** A message from the language server to this process. */
export interface CheckRequest {
  readonly type: 'check';
  readonly id: number;
  /** The text of the open files by file name. */
  readonly overlay: Record<string, string>;
  /** The files whose text changed since the last request. */
  readonly changed: string[];
}

type WireDiagnostics = Array<[string, LspDiagnostic[]]>;

/** A message from this process to the language server. */
export type CheckReply =
  | { readonly type: 'ready' }
  | { readonly type: 'cached'; readonly id: number; readonly diagnostics: WireDiagnostics }
  | { readonly type: 'result'; readonly id: number; readonly diagnostics: WireDiagnostics; readonly ms: number }
  | { readonly type: 'failed'; readonly id: number; readonly message: string };

/** The IPC channel of a child process, as `process` has it. */
export interface CheckChannel {
  /** `sent` is called once the reply has left this process. */
  send(reply: CheckReply, sent?: () => void): void;
  on(event: 'message', listener: (request: CheckRequest) => void): void;
  on(event: 'disconnect', listener: () => void): void;
}

/** How long the checks must be idle before the cache is written. */
const CACHE_WRITE_DELAY_MS = 1_000;

/** Answer the requests on `channel` for the project at `projectRoot`, until the channel closes. */
export function serve(projectRoot: string, channel: CheckChannel, exit: () => void): void {
  const service = new CheckService(projectRoot, channel);
  let answering = Promise.resolve();
  channel.on('message', (request) => {
    service.stopCacheWrite();
    answering = answering.then(() => service.answer(request));
  });
  channel.on('disconnect', () => {
    service.close();
    exit();
  });
  channel.send({ type: 'ready' });
}

class CheckService {
  private checker: JsiiChecker | undefined;
  private cacheTimer: NodeJS.Timeout | undefined;
  private stopWrite = false;
  /** The run the cache on disk holds, so that it is not written again. */
  private cachedRun: unknown;
  /** The hashing of the files on disk, which the cache waits for. */
  private hashing: Promise<void> = Promise.resolve();

  public constructor(private readonly projectRoot: string, private readonly channel: CheckChannel) {}

  public async answer(request: CheckRequest): Promise<void> {
    const started = Date.now();
    try {
      const changedSinceCache = this.checker == null ? await this.start(request.id) : [];
      const result = this.checker!.check(request.overlay, [...request.changed, ...changedSinceCache]);
      this.channel.send({ type: 'result', id: request.id, diagnostics: toWire(result), ms: Date.now() - started });
      this.writeCacheWhenIdle();
    } catch (e: any) {
      this.channel.send({ type: 'failed', id: request.id, message: e?.stack ?? String(e) });
    }
  }

  /** A new check came: the cache waits until it is done. */
  public stopCacheWrite(): void {
    clearTimeout(this.cacheTimer);
    this.stopWrite = true;
  }

  public close(): void {
    this.stopCacheWrite();
    this.checker?.close();
  }

  /**
   * Open the project. With a cache of the same settings, send its items first, and hash the files on disk while
   * TypeScript opens the project. Gives the files that changed since the cache was written.
   */
  private async start(id: number): Promise<string[]> {
    const cache = readCache(
      this.projectRoot,
      settingsKey(this.projectRoot, loadProjectInfo(this.projectRoot).projectInfo),
    );
    if (cache != null) {
      await new Promise<void>((sent) =>
        this.channel.send({ type: 'cached', id, diagnostics: toWire(byUri(cache.diagnostics)) }, sent),
      );
    }
    const hashing = cache != null ? hashFiles(cache.files.map((f) => f.file)) : undefined;
    const checker = (this.checker = JsiiChecker.open(this.projectRoot));
    const changed = cache != null ? checker.seed(cache, await hashing!) : undefined;
    if (changed != null) {
      this.cachedRun = checker.cacheContents()?.run;
      return changed;
    }
    // Without a cache, the files are hashed while the first run checks them.
    this.hashing = hashFiles(checker.sourceFiles()).then((hashes) => checker.addFileHashes(hashes));
    return [];
  }

  private writeCacheWhenIdle(): void {
    clearTimeout(this.cacheTimer);
    this.cacheTimer = setTimeout(() => void this.writeCache(), CACHE_WRITE_DELAY_MS);
    this.cacheTimer.unref();
  }

  private async writeCache(): Promise<void> {
    this.stopWrite = false;
    await this.hashing;
    const unhashed = this.checker?.unhashedFiles() ?? [];
    if (unhashed.length > 0) {
      this.checker?.addFileHashes(await hashFiles(unhashed));
    }
    const contents = this.checker?.cacheContents();
    if (this.stopWrite || contents == null || contents.run === this.cachedRun) {
      return;
    }
    try {
      if (await writeCache(this.projectRoot, contents, () => this.stopWrite)) {
        this.cachedRun = contents.run;
      }
    } catch {
      // The cache is best effort: the next run that is idle long enough writes it again.
    }
  }
}

function toWire(diagnostics: JsiiDiagnosticsByUri): WireDiagnostics {
  return [...diagnostics].map(([uri, items]) => [uri, [...items]]);
}

if (process.send != null && process.argv[2] != null) {
  serve(process.argv[2], process as unknown as CheckChannel, () => process.exit(0));
}
