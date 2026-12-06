import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Assembly } from '@jsii/spec';

import { findUp } from './find-utils';

/**
 * Additional options that may be provided to the symbolIdentifier.
 */
export interface SymbolIdOptions {
  /**
   * The assembly that the symbol is found in.
   * This is used to provide the correct root directory
   * as specified in the assembly metadata. In turn,
   * the root directory is used to ensure that the
   * symbolId comes from source code and not compiled code.
   */
  readonly assembly?: Assembly;
}

/**
 * The part of a TypeScript symbol `symbolIdentifier` needs.
 *
 * This is a structural type so that both the TypeScript 6 `ts.Symbol`
 * (as used by jsii-rosetta) and the symbol handles of the TypeScript 7
 * programmatic API satisfy it.
 */
export interface SymbolIdSymbol {
  /** The `SymbolFlags` bit set of the symbol. */
  readonly flags: number;
}

/**
 * The part of a TypeScript type checker `symbolIdentifier` needs.
 *
 * Structurally satisfied by the TypeScript 6 `ts.TypeChecker` and by the TypeScript 7
 * `Checker`, so callers can keep passing whichever checker they drive.
 */
export interface SymbolIdChecker<S extends SymbolIdSymbol = SymbolIdSymbol> {
  getAliasedSymbol(symbol: S): S;
  getFullyQualifiedName(symbol: S): string;
}

/**
 * The `SymbolFlags` values `symbolIdentifier` tests for. They are identical in
 * TypeScript 6 and in the TypeScript 7 `typescript/ast` module, which
 * lets this function stay independent from either package.
 */
const SYMBOL_FLAGS = {
  Property: 4,
  EnumMember: 8,
  Method: 8192,
  Alias: 2097152,
} as const;

/**
 * Return a symbol identifier for the given symbol
 *
 * The symbol identifier identifies a TypeScript symbol in a source file inside
 * a package. We can use this to map between jsii entries in the manifest, and
 * entities in the TypeScript source code.
 *
 * Going via symbol id is the only way to identify symbols in submodules. Otherwise,
 * all the TypeScript compiler sees is:
 *
 * ```
 * /my/package/lib/source/directory/dist.js <containing> MyClass
 * ```
 *
 * And there's no way to figure out what submodule name
 * `lib/source/directory/dist` is exported as.
 *
 * The format of a symbol id is:
 *
 * ```
 * relative/source/file:Name.space.Class[#member]
 * ```
 *
 * We used to build this identifier ourselves. Turns out there was a built-in
 * way to get pretty much the same, by calling `typeChecker.getFullyQualifiedName()`.
 * Whoops ^_^ (this historical accident is why the format is similar to but
 * different from what the TS checker returns).
 */
export function symbolIdentifier<S extends SymbolIdSymbol>(
  typeChecker: SymbolIdChecker<S>,
  sym: S | undefined,
  options: SymbolIdOptions = {},
): string | undefined {
  if (!sym) {
    return undefined;
  }

  // If this symbol happens to be an alias, resolve it first
  // eslint-disable-next-line no-bitwise
  while ((sym.flags & SYMBOL_FLAGS.Alias) !== 0) {
    sym = typeChecker.getAliasedSymbol(sym);
  }

  const isMember =
    // eslint-disable-next-line no-bitwise
    (sym.flags & (SYMBOL_FLAGS.Method | SYMBOL_FLAGS.Property | SYMBOL_FLAGS.EnumMember)) !== 0;

  const tsName = typeChecker.getFullyQualifiedName(sym);

  // TypeScript fqn looks like "/path/to/file"[.name.in.file]
  const groups = /^"([^"]+)"(?:\.(.*))?$/.exec(tsName);
  if (!groups) {
    return undefined;
  }

  const [, fileName, inFileName] = groups; // inFileName may be absent

  const relFile = Helper.for(typeChecker).assemblyRelativeSourceFile(fileName, options?.assembly);
  if (!relFile) {
    return undefined;
  }

  // If this is a member symbol, replace the final '.' with a '#'
  const typeSymbol = isMember ? (inFileName ?? '').replace(/\.([^.]+)$/, '#$1') : inFileName ?? '';

  return `${relFile}:${typeSymbol}`;
}

class Helper {
  public static for(typeChecker: object) {
    const cached = this.INSTANCES.get(typeChecker);
    if (cached != null) {
      return cached;
    }
    const helper = new Helper();
    this.INSTANCES.set(typeChecker, helper);
    return helper;
  }

  private static readonly INSTANCES = new WeakMap<object, Helper>();

  private readonly packageInfo = new Map<string, PackageInfo | undefined>();

  private constructor() {}

  public assemblyRelativeSourceFile(sourceFileName: string, asm?: Assembly) {
    const packageInfo = this.findPackageInfo(path.dirname(sourceFileName));
    if (!packageInfo) {
      return undefined;
    }

    let sourcePath = removePrefix(packageInfo.outdir ?? '', path.relative(packageInfo.packageJsonDir, sourceFileName));

    // Modify the namespace if we send in the assembly.
    if (asm) {
      const tscRootDir = packageInfo.tscRootDir ?? asm.metadata?.tscRootDir;
      const tscOutDir = packageInfo.tscOutDir ?? asm.metadata?.tscOutDir;
      sourcePath = normalizePath(sourcePath, tscRootDir, tscOutDir);
    }

    return sourcePath.replace(/(\.d)?\.ts$/, '');

    function removePrefix(prefix: string, filePath: string) {
      const prefixParts = prefix.split(/[/\\]/g);
      const pathParts = filePath.split(/[/\\]/g);
      let i = 0;
      while (prefixParts[i] === pathParts[i]) {
        i++;
      }
      return pathParts.slice(i).join('/');
    }
  }

  private findPackageInfo(from: string): PackageInfo | undefined {
    if (this.packageInfo.has(from)) {
      return this.packageInfo.get(from);
    }

    const packageJsonDir = findUp(from, (dir) => fs.existsSync(path.join(dir, 'package.json')));

    if (!packageJsonDir) {
      this.packageInfo.set(from, undefined);
      return undefined;
    }

    if (this.packageInfo.has(packageJsonDir)) {
      const known = this.packageInfo.get(packageJsonDir);
      // Remember the start directory too, so the next file in it does not look for its `package.json` again.
      this.packageInfo.set(from, known);
      return known;
    }

    const { jsii } = JSON.parse(fs.readFileSync(path.join(packageJsonDir, 'package.json'), 'utf-8'));

    const result = {
      packageJsonDir,
      outdir: jsii?.outdir,
      tscRootDir: jsii?.tsc?.rootDir,
      tscOutDir: jsii?.tsc?.outDir,
    };
    this.packageInfo.set(from, result);
    this.packageInfo.set(packageJsonDir, result);
    return result;
  }
}

interface PackageInfo {
  readonly packageJsonDir: string;
  readonly outdir: string | undefined;
  readonly tscRootDir: string | undefined;
  readonly tscOutDir: string | undefined;
}

/**
 * Ensures that the sourcePath is pointing to the source code
 * and not compiled code. This can happen if the root directory
 * and/or out directory is set for the project. We check to see
 * if the out directory is present in the sourcePath, and if so,
 * we replace it with the root directory.
 */
export function normalizePath(sourcePath: string, rootDir?: string, outDir?: string): string {
  if (rootDir === undefined || outDir === undefined) {
    return sourcePath;
  }

  outDir = removeEndSlash(path.normalize(outDir));
  const outDirLength = outDir.split(path.sep).length;
  rootDir = removeEndSlash(path.normalize(rootDir));

  let paths = path.normalize(sourcePath).split(path.sep);
  const pathDir = paths.slice(0, outDirLength).join(path.sep);

  if (outDir === pathDir || outDir === '.') {
    // outDir === '.' is a special case where we do not want
    // to remove any paths from the list.
    if (outDir !== '.') {
      paths = paths.slice(outDirLength);
    }
    sourcePath = rootDir === '.' ? paths.join('/') : `${rootDir}/${paths.join('/')}`;
  }
  return unixize(sourcePath);

  function removeEndSlash(filePath: string) {
    return filePath.endsWith(path.sep) ? filePath.slice(0, filePath.length - 1) : filePath;
  }
}

/**
 * Turn backslashes in a path into forward slashes
 */
function unixize(p: string) {
  return p.replace(/\\/g, '/');
}
