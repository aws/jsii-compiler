/*
 * ---------------------------------------------------------------------------
 * Emit: produce the JS / d.ts artifacts via the TypeScript 7 `program.emit()`,
 * then add the jsii runtime type information (see transforms/runtime-info.ts)
 * and the --add-deprecation-warnings calls to the emitted `.js`. The previous
 * implementation did that with `CustomTransformer`s during emit; the
 * TypeScript 7 API has no transformer hook, so this is a post-emit text pass
 * that produces the same code.
 * ---------------------------------------------------------------------------
 */
/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as spec from '@jsii/spec';
import * as log4js from 'log4js';

import type { ParsedJs } from './background-check';
import { TypeScriptApi, TypeScriptProject } from './compiler-host';
import { DeclarationsStripper, DeclarationsStripping } from './transforms/deprecated-remover';
import { DeprecationWarningsInjector } from './transforms/deprecation-warnings';
import { EmittedFile, pairClasses, prependStatements, withoutSourceMapComment } from './transforms/emitted-js';
import { rttiInsertions } from './transforms/runtime-info';
import { insertIntoEmittedJs, Insertion } from './transforms/source-map';

const LOG = log4js.getLogger('jsii/emitter');

export interface EmitProjectOptions {
  readonly projectRoot: string;
  readonly assembly: spec.Assembly;
  /** tsc `outDir` from the jsii config (for mapping source -> emitted js path). */
  readonly outDir?: string;
  /** tsc `rootDir` from the jsii config. */
  readonly rootDir?: string;
  /** Adds the calls into `.warnings.jsii.js` (`--add-deprecation-warnings`). */
  readonly deprecationWarnings?: DeprecationWarningsInjector;
  /**
   * Classes removed from the assembly by --strip-deprecated. Their code is still emitted, and jsii on TypeScript 6
   * gives them rtti too.
   */
  readonly strippedClasses?: readonly spec.ClassType[];
  /** The result of `program.emit()` when it already ran (see `BackgroundCheck`). */
  readonly emitResult?: {
    emitSkipped?: boolean;
    emittedFiles?: string[];
    diagnostics: readonly any[];
    /** An emitted `.js` file the background check already parsed (see `BackgroundCheckResult`). */
    parsedJs?: (jsFile: string, text: string) => ParsedJs | undefined;
  };
  /** What --strip-deprecated removes from the `.d.ts` files. */
  readonly declarationsStripping?: DeclarationsStripping;
  /**
   * The source files to emit alone. The output files of the other source files are those of the build before, which
   * stay as they are. Without it, the whole project is emitted.
   */
  readonly onlyFiles?: readonly string[];
}

export interface EmitProjectResult {
  readonly emittedFiles: string[];
  /** The diagnostics of the emit (such as TS5033 when an output file cannot be written), in the API's shape. */
  readonly diagnostics: readonly any[];
}

/** The jsii runtime-type-information symbol key (see @jsii/runtime). */
const RTTI_SYMBOL = 'jsii.rtti';

/** A class of the assembly, with what the emit needs to find it in the emitted `.js`. */
interface EmittedClass {
  readonly name: string;
  readonly fqn: string;
  /** Its source file, relative to the project root. */
  readonly relSrc: string;
  /** Its name in the file (the part of its `symbolId` after the `:`). */
  readonly inFileName?: string;
}

/** The classes of the assembly by the emitted `.js` file that defines them. */
interface ClassIndex {
  /** By the path of the `.js` file, relative to the project root and with `/` separators. */
  readonly byJsRel: Map<string, EmittedClass[]>;
  /** The `.js` paths of `byJsRel` by their file name, for the files whose path does not match. */
  readonly jsRelsByBasename: Map<string, Set<string>>;
}

/**
 * Emit JS/d.ts for the whole project in one `program.emit()` call, then add the rtti and the deprecation warnings to
 * the `.js` files with classes, and strip the `.d.ts` files. The TypeScript 7 process writes every output file itself
 * and returns only the file names, so the emitted text (about 345 MB for aws-cdk-lib) is not sent back. One request per
 * source file destabilized that process at aws-cdk-lib scale (EPIPE, process exit).
 */
export function emitProject(
  ts: TypeScriptApi,
  project: TypeScriptProject,
  options: EmitProjectOptions,
): EmitProjectResult {
  const root = options.projectRoot;
  const classes = indexClasses(options);
  const stripper =
    options.declarationsStripping && new DeclarationsStripper(ts, project, options.declarationsStripping);
  const tsFileByDtsRel = stripper != null ? tsFilesByDtsRel(project, options) : new Map<string, string>();
  const result =
    options.onlyFiles != null ? emitFiles(project, options.onlyFiles) : emitOnce(project, options.emitResult);
  // The TypeScript 7 process may leave out `emittedFiles`. The `.js` files with classes are then enough for the rtti.
  const reported: string[] | undefined = result?.emittedFiles;
  const outputNames = reported !== undefined ? reported : [...classes.byJsRel.keys()];

  // The `.js` files of the whole project, also when only some are emitted: `classesOfJs` tells them apart by them.
  const emittedJsRels = new Set(
    (options.onlyFiles != null ? allJsFiles(project, options) : outputNames)
      .filter((n) => /\.js$/.test(n))
      .map((n) => normalizeRel(path.relative(root, path.resolve(root, n)))),
  );
  const emittedFiles: string[] = [];
  for (const name of outputNames) {
    const outPath = path.resolve(root, name);
    emittedFiles.push(outPath);
    if (!/\.js$/.test(name)) {
      const tsFile = tsFileByDtsRel.get(normalizeRel(path.relative(root, outPath)));
      if (tsFile != null) {
        stripper?.apply(outPath, tsFile);
      }
      continue;
    }
    const classesHere = classesOfJs(classes, normalizeRel(path.relative(root, outPath)), emittedJsRels);
    if (!classesHere || !classesHere.length) {
      continue; // a `.js` file without exported classes gets no rtti and no deprecation warnings
    }
    const js = fs.readFileSync(outPath, 'utf8');
    fs.writeFileSync(outPath, addToEmittedJs(ts, project, options, outPath, js, classesHere), { encoding: 'utf8' });
  }

  return { emittedFiles, diagnostics: result?.diagnostics ?? [] };
}

/**
 * Index the classes of the assembly, and those --strip-deprecated removed, by the `.js` file that defines them. That
 * path comes from the class's `locationInModule` and the tsc `outDir` and `rootDir`, so files of the same name in
 * different modules (many in aws-cdk-lib) are told apart.
 */
function indexClasses(options: EmitProjectOptions): ClassIndex {
  const byJsRel = new Map<string, EmittedClass[]>();
  const jsRelsByBasename = new Map<string, Set<string>>();
  for (const type of [...Object.values(options.assembly.types ?? {}), ...(options.strippedClasses ?? [])]) {
    if ((type as any).kind !== spec.TypeKind.Class) {
      continue;
    }
    const relSrc: string | undefined = (type as any).locationInModule?.filename;
    if (!relSrc) {
      continue;
    }
    const symbolId: string | undefined = type.symbolId;
    const inFileName = symbolId?.slice(symbolId.lastIndexOf(':') + 1);
    const jsRel = sourceRelToJsRel(relSrc, options.outDir, options.rootDir);
    if (!byJsRel.has(jsRel)) {
      byJsRel.set(jsRel, []);
    }
    byJsRel.get(jsRel)!.push({ name: type.name, fqn: type.fqn, relSrc, inFileName });
    const base = path.basename(jsRel);
    if (!jsRelsByBasename.has(base)) {
      jsRelsByBasename.set(base, new Set());
    }
    jsRelsByBasename.get(base)!.add(jsRel);
  }
  return { byJsRel, jsRelsByBasename };
}

/** The `.ts` file each `.d.ts` is emitted for, by the path of the `.d.ts` (relative to the root, `/` separators). */
function tsFilesByDtsRel(project: TypeScriptProject, options: EmitProjectOptions): Map<string, string> {
  return new Map(
    project.rootFileNames
      .filter((f) => !/\.d\.ts$/.test(f))
      .map((f) => [
        sourceRelToJsRel(normalizeRel(path.relative(options.projectRoot, f)), options.outDir, options.rootDir).replace(
          /\.js$/,
          '.d.ts',
        ),
        f,
      ]),
  );
}

/**
 * The result of the whole-project emit: the one the background check already made, or a new `program.emit()`. The
 * emit writes the files, and returns `{ emitSkipped, diagnostics, emittedFiles }` with absolute file names.
 */
function emitOnce(project: TypeScriptProject, emitResult: EmitProjectOptions['emitResult']): any {
  const result = emitResult ?? project.program.emit();
  if (result?.emitSkipped) {
    const reasons = (result.diagnostics ?? []).map((d: any) => d.text ?? d.messageText ?? String(d)).slice(0, 5);
    throw new Error(`TypeScript emit was skipped${reasons.length ? `: ${reasons.join('; ')}` : ''}`);
  }
  return result;
}

/**
 * Emit `files` alone. TypeScript gives the text of their `.js` and `.d.ts` files, and they are written here, as the
 * emit of the whole program writes them.
 */
function emitFiles(
  project: TypeScriptProject,
  files: readonly string[],
): { emittedFiles: string[]; diagnostics: any[] } {
  const outputs = [project.program.getJavaScriptEmit(files), project.program.getDeclarationEmit(files)];
  const emittedFiles: string[] = [];
  const diagnostics: any[] = [];
  for (const output of outputs) {
    if (output.emitSkipped) {
      throw new Error(`TypeScript emit was skipped for ${files.join(', ')}`);
    }
    diagnostics.push(...output.diagnostics);
    for (const [name, { text }] of output.outputFiles) {
      fs.writeFileSync(name, text, 'utf8');
      emittedFiles.push(name);
    }
  }
  return { emittedFiles, diagnostics };
}

/** The `.js` file of each source file of the project, which is what the emit of the whole project writes. */
function allJsFiles(project: TypeScriptProject, options: EmitProjectOptions): string[] {
  return project.rootFileNames
    .filter((f) => !/\.d\.ts$/.test(f))
    .map((f) => sourceRelToJsRel(normalizeRel(path.relative(options.projectRoot, f)), options.outDir, options.rootDir));
}

/**
 * The classes of an emitted `.js` file, found by its path, or else by its file name. The file name is used only when
 * one source file has it and that file was not emitted where its path maps to. Otherwise this is another file of the
 * same name, such as an `index.js` that only re-exports. This warns when a class can have been missed.
 */
function classesOfJs(classes: ClassIndex, jsRel: string, emittedJsRels: Set<string>): EmittedClass[] | undefined {
  const byPath = classes.byJsRel.get(jsRel);
  if (byPath) {
    return byPath;
  }
  const candidates = classes.jsRelsByBasename.get(path.basename(jsRel));
  if (candidates?.size === 1 && !emittedJsRels.has([...candidates][0])) {
    return classes.byJsRel.get([...candidates][0]);
  }
  if (candidates && candidates.size > 1 && [...candidates].some((c) => !emittedJsRels.has(c))) {
    LOG.warn(`ts backend: skipping rtti injection for ${jsRel} (ambiguous basename across ${candidates.size} files)`);
  }
  return undefined;
}

/**
 * The emitted `.js` of a file with jsii classes, with the rtti and (with
 * --add-deprecation-warnings) the deprecation warning calls added.
 */
function addToEmittedJs(
  ts: TypeScriptApi,
  project: TypeScriptProject,
  options: EmitProjectOptions,
  jsFile: string,
  jsText: string,
  classesHere: readonly EmittedClass[],
): string {
  const tsFile = path.resolve(options.projectRoot, classesHere[0].relSrc);
  const tsSource = project.program.getSourceFile(tsFile);
  const retained =
    tsSource != null ? parseEmittedJs(project, jsFile, jsText, tsSource, options.emitResult?.parsedJs) : undefined;
  try {
    const jsSource = retained?.sourceFile;
    const classes =
      jsSource != null ? pairClasses(tsSource, jsSource, ts.SyntaxKind, retained?.jsClassIndices) : undefined;
    if (classes == null) {
      LOG.warn(`ts backend: the classes of ${jsFile} do not match ${tsFile}; rtti appended, no deprecation warnings`);
      // @TODO(NEXT): fallback rtti form, different from the static member main emits; it only hides a pairing miss.
      // After 7.1's first release: make this the only rtti form, or fail the build instead of warning.
      return injectRtti(jsText, rttiSnippet(classesHere, options.assembly.version));
    }
    const file: EmittedFile = { jsFile, jsText, jsSource, tsFile, tsSource, k: ts.SyntaxKind, classes };

    const edits: Insertion[] = [];
    const prepend: string[] = [];
    const calls = options.deprecationWarnings?.callInsertions(file, options.assembly, options.projectRoot);
    const rtti = rttiInsertions(
      file,
      // A class exported under several fqns (re-exported from submodules) gets the one visited last, as with jsii on
      // TypeScript 6. The assembly lists the types in the order they are visited.
      new Map(classesHere.filter((c) => c.inFileName != null).map((c) => [c.inFileName!, c.fqn])),
      options.assembly.version,
      project.program.getCompilerOptions(),
    );
    for (const added of [calls, rtti]) {
      edits.push(...(added?.edits ?? []));
      if (added?.prepend != null) {
        prepend.push(added.prepend);
      }
    }
    if (prepend.length > 0) {
      edits.push(...prependStatements(jsText, jsSource, ts.SyntaxKind, prepend));
    }
    return insertIntoEmittedJs(jsFile, jsText, edits);
  } finally {
    retained?.dispose();
  }
}

/**
 * Parse an emitted `.js` file without its trailing `//# sourceMappingURL=` comment (see `withoutSourceMapComment`).
 * When the background check already parsed that text (`parsedJs`), its encoded result is decoded here instead, like
 * the API decodes the result of its own `createSourceFile` (`sourceFileOfProgram` is any source file of this API, for
 * the class to decode with). The JS AST only serves to read positions, so it needs no lease.
 */
function parseEmittedJs(
  project: TypeScriptProject,
  jsFile: string,
  jsText: string,
  sourceFileOfProgram: any,
  parsedJs?: (jsFile: string, text: string) => ParsedJs | undefined,
): { sourceFile: any; jsClassIndices?: readonly number[]; dispose(): void } {
  const text = withoutSourceMapComment(jsText);
  const parsed = parsedJs?.(jsFile, text);
  if (parsed != null) {
    const api: any = project.api;
    const RemoteSourceFile = sourceFileOfProgram.constructor;
    const sourceFile = new RemoteSourceFile(parsed.bytes, api.decoder, api.client.getTimingCollector(), api);
    return { sourceFile, jsClassIndices: parsed.jsClassIndices, dispose() {} };
  }
  return project.api.createSourceFile(jsFile, text);
}

/** Normalize a relative path for use as a map key (posix separators). */
function normalizeRel(p: string): string {
  return p.split(path.sep).join('/');
}

/**
 * Transform a source path (relative to root, e.g. `src/foo.ts`) into the emitted
 * JS path (relative to root, e.g. `lib/foo.js`) using the tsc outDir/rootDir.
 */
function sourceRelToJsRel(relSrc: string, outDir?: string, rootDir?: string): string {
  let p = relSrc.replace(/\.tsx?$/, '.js');
  if (rootDir != null && outDir != null) {
    const rootRel = normalizeRel(path.relative(rootDir, p));
    if (!rootRel.startsWith('..')) {
      p = path.join(outDir, rootRel);
    }
  }
  return normalizeRel(p);
}

/**
 * Fallback for a file whose classes cannot be paired with its `.ts` file (see
 * `addToEmittedJs`): the rtti is set after the classes are defined instead.
 *
 * Insert the rtti snippet into emitted JS. When the file ends with a
 * `//# sourceMappingURL=` comment, the snippet is inserted BEFORE it so the
 * marker comment stays the last line of the file (tooling convention).
 * Exported for unit tests.
 */
export function injectRtti(source: string, snippet: string): string {
  const m = /\n\/\/# sourceMappingURL=[^\n]*\s*$/.exec(source);
  if (m) {
    return source.slice(0, m.index) + snippet.replace(/\n$/, '') + source.slice(m.index);
  }
  return source + snippet;
}

/**
 * Build the post-emit rtti injection snippet for a set of classes, matching the
 * shape main's runtime-info transformer produces.
 * Exported for unit tests.
 */
export function rttiSnippet(classes: ReadonlyArray<{ name: string; fqn: string }>, version: string): string {
  let snippet = '\n// jsii runtime type information (injected after emit)\n';
  for (const c of classes) {
    snippet +=
      `try { Object.defineProperty(exports.${c.name}, Symbol.for("${RTTI_SYMBOL}"), ` +
      `{ value: { fqn: ${JSON.stringify(c.fqn)}, version: ${JSON.stringify(
        version,
      )} }, configurable: true }); } catch (e) { }\n`;
  }
  return snippet;
}
