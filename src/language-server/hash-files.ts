/*
 * ---------------------------------------------------------------------------
 * Hashes the text of files for the cache of the jsii checks (`check-cache.ts`).
 * The check process hashes thousands of files when it starts, while TypeScript
 * opens the project, so the hashing runs in a worker thread. This file is also
 * the code of that worker.
 * ---------------------------------------------------------------------------
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

import * as log4js from 'log4js';

const LOG = log4js.getLogger('jsii/language-server/hash-files');

/** What marks the `workerData` of the thread this file starts (jest's own workers have other data). */
const WORKER_KIND = 'jsii-hash-files';

interface WorkerData {
  readonly kind: typeof WORKER_KIND;
  readonly files: readonly string[];
}

export function hashText(text: string | Buffer): string {
  return crypto.hash('sha1', text, 'base64');
}

/** The hash of the text of each of `files` that can be read. */
function hashesOf(files: readonly string[]): Array<[string, string]> {
  return files.flatMap((file): Array<[string, string]> => {
    try {
      return [[file, hashText(fs.readFileSync(file))]];
    } catch {
      return [];
    }
  });
}

if (!isMainThread && workerData?.kind === WORKER_KIND) {
  parentPort!.postMessage(hashesOf((workerData as WorkerData).files));
}

/**
 * The hash of the text of each of `files` that can be read, computed in a worker thread, so that the check process
 * can open the project meanwhile. When no worker can run, this thread hashes them, with the same result.
 */
export function hashFiles(files: readonly string[]): Promise<Map<string, string>> {
  const inThisThread = (reason: string) => {
    LOG.debug(`hashing ${files.length} files in this thread: ${reason}`);
    return new Map(hashesOf(files));
  };
  // This file is also the worker's code. When the tests run it from the sources, it is TypeScript, which a worker
  // cannot load. The worker then uses the compiled file in `lib/`. When that file does not exist, no worker starts.
  const file = __filename.endsWith('.ts')
    ? path.resolve(__dirname, '..', '..', 'lib', 'language-server', 'hash-files.js')
    : __filename;
  if (!fs.existsSync(file)) {
    return Promise.resolve(inThisThread(`${file} does not exist`));
  }
  return new Promise((resolve) => {
    let answered = false;
    const answer = (hashes: () => Map<string, string>) => {
      if (!answered) {
        answered = true;
        resolve(hashes());
      }
    };
    try {
      const data: WorkerData = { kind: WORKER_KIND, files };
      const worker = new Worker(file, { workerData: data });
      // The worker does not keep the process alive; the check process waits for its answer when it needs it.
      worker.unref();
      worker.once('message', (hashes: Array<[string, string]>) => answer(() => new Map(hashes)));
      worker.once('error', (error) => answer(() => inThisThread(`the worker failed: ${error?.message ?? error}`)));
      worker.once('exit', (code) => answer(() => inThisThread(`the worker stopped with code ${code}`)));
    } catch (error: any) {
      answer(() => inThisThread(`the worker did not start: ${error?.message ?? error}`));
    }
  });
}
