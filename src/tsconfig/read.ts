import * as fs from 'node:fs';
import * as path from 'node:path';

import type { TypeScriptConfig } from './index';
import { loadTypeScriptApi } from '../compiler-host';
import { JsiiError } from '../utils';

/**
 * A requested tsconfig file that TypeScript cannot read or parse, with
 * TypeScript's error (a diagnostic of the TypeScript 7 API, such as TS1005 or
 * TS5083), as the classic compiler got it from `ts.readConfigFile`.
 */
export class TsconfigReadError extends JsiiError {
  public constructor(public readonly configPath: string, public readonly diagnostic: any) {
    super(`Failed to read tsconfig at "${configPath}": ${diagnostic.text ?? diagnostic.messageText}`);
    // JsiiError sets its own prototype; restore this one so `instanceof TsconfigReadError` works.
    Object.setPrototypeOf(this, TsconfigReadError.prototype);
  }
}

/**
 * Parses a `tsconfig.json` document for the files jsii only looks into (its own
 * generated file, the tsconfig of a monorepo peer). TypeScript accepts comments
 * and trailing commas in these files, so plain `JSON.parse` is not enough. This
 * runs in-process, so that these reads need no TypeScript 7 process.
 */
export function parseTsconfigJson(text: string, fileName: string): any {
  try {
    return JSON.parse(stripJsonComments(text));
  } catch (e: any) {
    throw new JsiiError(`Failed to parse "${fileName}": ${e.message}`);
  }
}

function stripJsonComments(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      // copy the string literal verbatim
      let j = i + 1;
      while (j < text.length && text[j] !== '"') {
        if (text[j] === '\\') {
          j++;
        }
        j++;
      }
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') {
        i++;
      }
    } else if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 2;
    } else {
      out += ch;
      i++;
    }
  }
  // trailing commas before a closing bracket/brace
  return out.replace(/,(\s*[}\]])/g, '$1');
}

/** A tsconfig as TypeScript's config parser reads it, with the errors it found. */
export interface TsconfigReadResult {
  readonly config: TypeScriptConfig;
  /**
   * TypeScript's errors for the tsconfig and the files it `extends`: unknown
   * options, bad values, a base that cannot be found, read or parsed, circular
   * `extends`. Not "no inputs" (TS18002, TS18003): those are about the source files.
   */
  readonly errors: readonly any[];
}

/** "The 'files' list in config file is empty" and "No inputs were found in config file". */
const NO_INPUTS_ERRORS = new Set([18002, 18003]);

/**
 * Reads a `tsconfig.json` file with TypeScript's own config parser, like `tsc`:
 * `extends` is resolved, path options are absolute (relative to the file's own
 * directory), and the compiler options are in TypeScript's form (enum values as
 * numbers; `convertForJson` gives the JSON form the rule sets validate).
 * TypeScript leaves rejected options and broken `extends` bases out of the
 * result, and reports them in `errors`.
 *
 * @throws {@link TsconfigReadError} when the file itself cannot be read or parsed
 */
export function readTypeScriptConfigFile(configPath: string): TsconfigReadResult {
  const absolutePath = path.resolve(configPath);
  const api = new (loadTypeScriptApi().API)({ cwd: path.dirname(absolutePath) });
  try {
    // `parseConfigFile` fails for a file it cannot read; `readConfigFile` reports why, like the classic compiler.
    const { error } = api.readConfigFile(absolutePath);
    if (error != null) {
      throw new TsconfigReadError(absolutePath, error);
    }
    // Parsed from the file, so that the errors point into it.
    const parsed = api.parseConfigFile(absolutePath);
    // the tsconfig parser adds this in, but it is not an expected compilerOption
    const { configFilePath: _configFilePath, ...options } = parsed.options;
    return {
      config: { compilerOptions: inFileOrder(options, parsed.raw?.compilerOptions), include: parsed.fileNames },
      errors: parsed.errors
        .filter((d: any) => !NO_INPUTS_ERRORS.has(d.code))
        .map((d: any) => withCircularityChain(d, absolutePath)),
    };
  } finally {
    api.close();
  }
}

/**
 * A TypeScript diagnostic for a tsconfig, with the chain of files in the text of a circular `extends` (TS18000). The
 * TypeScript 7 text ends in a literal `{0}`; TypeScript 6 names the files there, as `a.json -> b.json -> a.json`.
 */
// @TODO(NEXT): works around a TypeScript 7.1.0-beta bug. Remove it once TypeScript 7 fills in the chain itself.
export function withCircularityChain(diagnostic: any, configPath: string): any {
  if (diagnostic?.code !== 18000 || typeof diagnostic.text !== 'string' || !diagnostic.text.includes('{0}')) {
    return diagnostic;
  }
  const chain = circularExtendsChain(path.resolve(configPath), []);
  return chain != null ? { ...diagnostic, text: diagnostic.text.replace('{0}', chain.join(' -> ')) } : diagnostic;
}

/**
 * The files of a circular `extends`, from `configPath` to the file that is extended again, as TypeScript 6 lists
 * them. `stack` holds the files that extend `configPath`.
 *
 * shortcut: only relative and absolute `extends` paths are followed, not package names; follow those too if a
 * circular `extends` through a package comes up.
 */
function circularExtendsChain(configPath: string, stack: readonly string[]): string[] | undefined {
  const current = [...stack, configPath.split(path.sep).join('/')];
  let config: any;
  try {
    config = parseTsconfigJson(fs.readFileSync(configPath, 'utf8'), configPath);
  } catch {
    return undefined;
  }
  const bases: unknown[] = Array.isArray(config?.extends) ? config.extends : [config?.extends];
  for (const base of bases) {
    if (typeof base !== 'string' || !(base.startsWith('.') || path.isAbsolute(base))) {
      continue;
    }
    const resolved = path.resolve(path.dirname(configPath), base.endsWith('.json') ? base : `${base}.json`);
    if (current.includes(resolved.split(path.sep).join('/'))) {
      return [...current, resolved.split(path.sep).join('/')];
    }
    const chain = circularExtendsChain(resolved, current);
    if (chain != null) {
      return chain;
    }
  }
  return undefined;
}

/**
 * Puts the options in the order the requested file lists them. The options that
 * come from `extends`, or that the parser adds, follow in the order they arrive.
 * The TypeScript 7 parser returns the options sorted by name. The rule sets report
 * unexpected fields in the order of the options, and the classic compiler kept the
 * order of the file.
 */
// shortcut: TypeScript 6 put the options of an `extends` base first, in the base's order; here they come last. This
// only changes the order of several violations from different files. Upgrade if a user reports it.
function inFileOrder(options: { [name: string]: unknown }, own: unknown): { [name: string]: unknown } {
  const ownNames = own != null && typeof own === 'object' ? Object.keys(own) : [];
  return Object.fromEntries(
    [
      ...ownNames.filter((name) => name in options),
      ...Object.keys(options).filter((name) => !ownNames.includes(name)),
    ].map((name) => [name, options[name]]),
  );
}
