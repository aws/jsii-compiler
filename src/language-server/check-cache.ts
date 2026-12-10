/*
 * ---------------------------------------------------------------------------
 * The cache of the jsii checks of the language server. A new server shows the
 * items of the last run from it at once, and then checks again only the files
 * that changed since. It is a private, best-effort cache under
 * `node_modules/.cache/jsii/language-server`, with no compatibility promise:
 * a file that cannot be read, or does not fit, makes the server ignore it.
 *
 * The layout follows the runtime index of `@jsii/kernel`: the format version is
 * in the file names and in a small manifest; the types are in a JSONL file, one
 * per line, found by a binary index (the fqns, then uint32 offsets) and parsed
 * on first use. Showing the items reads only the manifest and the diagnostics.
 * ---------------------------------------------------------------------------
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Worker } from 'node:worker_threads';

import type * as spec from '@jsii/spec';

import type { CheckedDiagnostic, FileShape, ReadSuppression, RunResult } from './reuse';

/** The version of the format of the cache. Change it whenever what is written changes. */
export const CACHE_VERSION = 2;
const SCHEMA = 'jsii/language-server-cache';

const MANIFEST = `manifest.v${CACHE_VERSION}.json`;
const FILES = `files.v${CACHE_VERSION}.json`;
const DIAGNOSTICS = `diagnostics.v${CACHE_VERSION}.json`;
const TYPES_INDEX = `types.v${CACHE_VERSION}.index`;
const TYPES = `types.v${CACHE_VERSION}.jsonl`;
const DATA_FILES = [FILES, DIAGNOSTICS, TYPES_INDEX, TYPES];

/** How many files or types are written between two pauses, which let the check process answer a new request. */
const CHUNK = 500;

interface Manifest {
  readonly schema: typeof SCHEMA;
  readonly version: number;
  /** See {@link CacheContents}. */
  readonly settingsKey: string;
  readonly compilerOptionsKey: string;
  readonly validated: boolean;
  readonly submodules: readonly string[];
  readonly typeCount: number;
  /** The byte length of the fqns in the index; the offsets follow them. */
  readonly namesLength: number;
  /** The size of each data file, so that a cut file is not read. */
  readonly sizes: Readonly<Record<string, number>>;
}

/** What the cache keeps of a source file. */
export interface CachedFile extends FileShape {
  readonly file: string;
  /** The hash of the text the run read. */
  readonly hash: string;
  /** The names of the jsii types declared at the top level of the file. */
  readonly typeNames: readonly string[];
  /** The fqns of the jsii types declared in the file. */
  readonly types: readonly string[];
  /** The `@jsii suppress` directives of the file that the run read. */
  readonly suppressions: readonly ReadSuppression[];
}

/** What the cache is written from. */
export interface CacheContents {
  /** The hash of the settings that feed the checks and can be read without TypeScript. */
  readonly settingsKey: string;
  /** The hash of the compiler options, as TypeScript resolves them. */
  readonly compilerOptionsKey: string;
  readonly run: RunResult;
  /** The hash of the text of each source file, as the run read it. */
  readonly fileHashes: ReadonlyMap<string, string>;
  /** The shape of a file in the run. */
  readonly shapeOf: (file: string) => FileShape;
}

/** A cache read from disk. */
export interface Cache {
  readonly compilerOptionsKey: string;
  readonly diagnostics: readonly CheckedDiagnostic[];
  readonly suppressions: ReadonlyMap<string, readonly ReadSuppression[]>;
  readonly files: readonly CachedFile[];
  /** The run of the cache, with its types read on first use, or `undefined` when the index of the types is broken. */
  run(): RunResult | undefined;
}

export function hashText(text: string | Buffer): string {
  return crypto.hash('sha1', text, 'base64');
}

export function cacheDir(projectRoot: string): string {
  return path.join(projectRoot, 'node_modules', '.cache', 'jsii', 'language-server');
}

/** Read the cache of the project, when there is one for `settingsKey`. */
export function readCache(projectRoot: string, settingsKey: string): Cache | undefined {
  const dir = cacheDir(projectRoot);
  try {
    const manifest: Manifest = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST), 'utf8'));
    if (
      manifest?.schema !== SCHEMA ||
      manifest.version !== CACHE_VERSION ||
      manifest.settingsKey !== settingsKey ||
      DATA_FILES.some((name) => fs.statSync(path.join(dir, name)).size !== manifest.sizes?.[name])
    ) {
      return undefined;
    }
    const files: CachedFile[] = JSON.parse(fs.readFileSync(path.join(dir, FILES), 'utf8'));
    const diagnostics: CheckedDiagnostic[] = JSON.parse(fs.readFileSync(path.join(dir, DIAGNOSTICS), 'utf8'));
    const suppressions = new Map(files.map((f) => [f.file, f.suppressions]));
    return {
      compilerOptionsKey: manifest.compilerOptionsKey,
      diagnostics,
      suppressions,
      files,
      run: () => cachedRun(dir, manifest, files, diagnostics, suppressions),
    };
  } catch {
    return undefined;
  }
}

function cachedRun(
  dir: string,
  manifest: Manifest,
  files: readonly CachedFile[],
  diagnostics: readonly CheckedDiagnostic[],
  suppressions: ReadonlyMap<string, readonly ReadSuppression[]>,
): RunResult | undefined {
  const types = lazyTypes(dir, manifest);
  if (types == null) {
    return undefined;
  }
  return {
    assembled: true,
    validated: manifest.validated,
    types,
    submodules: manifest.submodules,
    fileOfType: new Map(files.flatMap((f) => f.types.map((fqn) => [fqn, f.file] as const))),
    typeNames: new Map(files.map((f) => [f.file, new Set(f.typeNames)])),
    diagnostics,
    suppressions,
    shapes: new Map(files.map((f) => [f.file, { heads: f.heads, statements: f.statements }])),
  };
}

/**
 * The types of the cache, by fqn, each read from the JSONL file on first use. Gives `undefined` when the offsets of
 * the index do not fit the file. A line that does not hold its type throws, and the run that reads it fails.
 */
function lazyTypes(dir: string, manifest: Manifest): Record<string, spec.Type> | undefined {
  const index = fs.readFileSync(path.join(dir, TYPES_INDEX));
  const { typeCount, namesLength } = manifest;
  const offsetAt = (row: number) => index.readUInt32LE(namesLength + row * 4);
  if (index.length !== namesLength + (typeCount + 1) * 4 || offsetAt(typeCount) !== manifest.sizes[TYPES]) {
    return undefined;
  }
  for (let row = 0; row < typeCount; row++) {
    if (offsetAt(row) > offsetAt(row + 1)) {
      return undefined;
    }
  }
  const fqns = typeCount === 0 ? [] : index.toString('utf8', 0, namesLength).split('\n');
  const typesFile = path.join(dir, TYPES);
  let lines: Buffer | undefined;
  const types: Record<string, spec.Type> = {};
  for (const [row, fqn] of fqns.entries()) {
    Object.defineProperty(types, fqn, {
      enumerable: true,
      configurable: true,
      get: () => {
        lines ??= fs.readFileSync(typesFile);
        const type: spec.Type = JSON.parse(lines.toString('utf8', offsetAt(row), offsetAt(row + 1)));
        if (type.fqn !== fqn) {
          throw new Error(`The cache of the jsii checks does not hold ${fqn} where its index says`);
        }
        Object.defineProperty(types, fqn, { value: type, enumerable: true, writable: true, configurable: true });
        return type;
      },
    });
  }
  return types;
}

/**
 * Write the cache. Reading the shapes of the files and serializing the types is cut in chunks, with a pause after
 * each, and stops when `stopped()` says so, because a new check came and changes the program. Each file is written
 * to a temporary file and renamed, and the manifest last. Gives whether the cache was written.
 */
export async function writeCache(
  projectRoot: string,
  contents: CacheContents,
  stopped: () => boolean,
): Promise<boolean> {
  const { run } = contents;
  const typesByFile = new Map<string, string[]>();
  for (const [fqn, file] of run.fileOfType) {
    typesByFile.set(file, [...(typesByFile.get(file) ?? []), fqn]);
  }
  const files: CachedFile[] = [];
  const fileNames = new Set([...contents.fileHashes.keys(), ...typesByFile.keys(), ...run.suppressions.keys()]);
  for (const [i, file] of [...fileNames].entries()) {
    if (i % CHUNK === 0 && (await pausedAndStopped(stopped))) {
      return false;
    }
    files.push({
      file,
      hash: contents.fileHashes.get(file) ?? '',
      ...contents.shapeOf(file),
      typeNames: [...(run.typeNames.get(file) ?? [])],
      types: typesByFile.get(file) ?? [],
      suppressions: run.suppressions.get(file) ?? [],
    });
  }

  const fqns = Object.keys(run.types);
  const offsets = Buffer.alloc((fqns.length + 1) * 4);
  const lines: Buffer[] = [];
  let offset = 0;
  for (const [row, fqn] of fqns.entries()) {
    if (row % CHUNK === 0 && (await pausedAndStopped(stopped))) {
      return false;
    }
    offsets.writeUInt32LE(offset, row * 4);
    const line = Buffer.from(`${JSON.stringify(run.types[fqn])}\n`, 'utf8');
    lines.push(line);
    offset += line.length;
  }
  offsets.writeUInt32LE(offset, fqns.length * 4);
  const names = Buffer.from(fqns.join('\n'), 'utf8');

  const data: Record<string, Buffer> = {
    [FILES]: Buffer.from(JSON.stringify(files), 'utf8'),
    [DIAGNOSTICS]: Buffer.from(JSON.stringify(run.diagnostics), 'utf8'),
    [TYPES_INDEX]: Buffer.concat([names, offsets]),
    [TYPES]: Buffer.concat(lines),
  };
  const manifest: Manifest = {
    schema: SCHEMA,
    version: CACHE_VERSION,
    settingsKey: contents.settingsKey,
    compilerOptionsKey: contents.compilerOptionsKey,
    validated: run.validated,
    submodules: run.submodules,
    typeCount: fqns.length,
    namesLength: names.length,
    sizes: Object.fromEntries(Object.entries(data).map(([name, bytes]) => [name, bytes.length])),
  };
  // Without a manifest, a reader ignores the data files while they are replaced.
  const dir = cacheDir(projectRoot);
  await fs.promises.mkdir(dir, { recursive: true });
  await fs.promises.rm(path.join(dir, MANIFEST), { force: true });
  for (const [name, bytes] of Object.entries(data)) {
    await writeFileAtomic(path.join(dir, name), bytes);
  }
  await writeFileAtomic(path.join(dir, MANIFEST), Buffer.from(JSON.stringify(manifest), 'utf8'));
  return true;
}

async function writeFileAtomic(file: string, bytes: Buffer): Promise<void> {
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    await fs.promises.writeFile(temporary, bytes);
    await fs.promises.rename(temporary, file);
  } finally {
    await fs.promises.rm(temporary, { force: true });
  }
}

/** Let the event loop answer what came in, and tell whether the work should stop. */
async function pausedAndStopped(stopped: () => boolean): Promise<boolean> {
  await new Promise((resolve) => setImmediate(resolve));
  return stopped();
}

/**
 * The hash of the text of each of `files` that can be read, computed in a worker thread, so that the check process
 * can open the project meanwhile. A worker that fails gives no hashes, and the files count as changed.
 */
export function hashFiles(files: readonly string[]): Promise<Map<string, string>> {
  return new Promise((resolve) => {
    try {
      const worker = new Worker(HASH_FILES_WORKER, { eval: true, workerData: files });
      worker.once('message', (hashes: Array<[string, string]>) => resolve(new Map(hashes)));
      worker.once('error', () => resolve(new Map()));
      worker.once('exit', () => resolve(new Map()));
    } catch {
      resolve(new Map());
    }
  });
}

/** The code of the worker of {@link hashFiles}. It hashes the way {@link hashText} does. */
const HASH_FILES_WORKER = `
const crypto = require('node:crypto');
const fs = require('node:fs');
const { parentPort, workerData } = require('node:worker_threads');
const hashes = [];
for (const file of workerData) {
  try {
    hashes.push([file, crypto.hash('sha1', fs.readFileSync(file), 'base64')]);
  } catch {}
}
parentPort.postMessage(hashes);
`;
