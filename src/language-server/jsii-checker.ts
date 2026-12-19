/*
 * ---------------------------------------------------------------------------
 * Runs the checks of jsii for one project, as the language server needs them:
 * the assembler and the validator, with no emit and no file written. One
 * TypeScript 7 process and its snapshot stay open between the runs, and the
 * unsaved text of the editor is given to them as an overlay over the disk.
 * After an edit, a run visits only the types the edit can change (`reuse.ts`).
 * ---------------------------------------------------------------------------
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

import * as spec from '@jsii/spec';

import { Assembler, ReusedTypes } from '../assembler';
import { loadReadme, outputLayout, stripDeprecatedSettings } from '../compiler';
import { CompilerHost, TypeScriptApi, TypeScriptProject } from '../compiler-host';
import { DiagnosticCategory } from '../diagnostic';
import { SuppressionDirective } from '../directives';
import { configureCategories, JsiiDiagnostic } from '../jsii-diagnostic';
import { loadProjectInfo, ProjectInfo } from '../project-info';
import { posixPath } from '../utils';
import { VERSION } from '../version';
import { isSilenced } from '../warnings';
import { Cache, CacheContents } from './check-cache';
import { hashText } from './hash-files';
import {
  JSII_SOURCE,
  JsiiDiagnosticsByUri,
  LspDiagnostic,
  LspRange,
  rangeOf,
  SEVERITY_HINT,
  SEVERITY_INFORMATION,
  TAG_UNNECESSARY,
  toLspDiagnostic,
} from './lsp-protocol';
import { FixContext, quickFixData } from './quick-fix-data';
import {
  CheckedDiagnostic,
  FileShape,
  filesToRevisit,
  hasErrorsOutside,
  mergeDiagnostics,
  mergeSuppressions,
  ReadSuppression,
  PackageJsonChange,
  packageJsonChange,
  RunResult as Run,
  sameJson,
  typeModelFields,
  typeNamesIn,
  typesInFiles,
} from './reuse';
import { filterInOrder, flatMapInOrder, mapInOrder, someInOrder } from '../async-iteration';

/**
 * The options the CLI gives for `jsii` run without flags. The editor starts the language server with none, so its
 * checks are those of such a run: `--strip-deprecated` is off.
 */
const JSII_WITHOUT_FLAGS = { stripDeprecated: false };

/** Whether `projectRoot` holds a jsii project, which is a package whose `package.json` has a `jsii` field. */
export function isJsiiProject(projectRoot: string): boolean {
  try {
    const packageJson = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'));
    return packageJson?.jsii != null;
  } catch {
    return false;
  }
}

export class JsiiChecker {
  /** Open the project. The `tsconfig.json` is the one on disk: jsii writes it, and the editor needs it as well. */
  public static async open(projectRoot: string): Promise<JsiiChecker> {
    const projectInfo = loadProjectInfo(projectRoot);
    const categoriesBefore = configureCategories(projectInfo.diagnostics ?? {});
    const tsconfigFileName = 'tsconfig.json';
    const generatedTsconfig = fs
      .readFileSync(path.join(projectRoot, tsconfigFileName), 'utf8')
      .includes('_generated_by_jsii_');
    return new JsiiChecker(
      projectRoot,
      projectInfo,
      categoriesBefore,
      await CompilerHost.open(projectRoot, tsconfigFileName),
      generatedTsconfig,
    );
  }

  /** What the last run found, when it assembled the whole project. The next run keeps what an edit cannot change. */
  private last: Run | undefined;
  /** The hash of the text of each source file, as the checks last read it, for the cache. */
  private readonly fileHashes = new Map<string, string>();

  private constructor(
    private readonly projectRoot: string,
    private projectInfo: ProjectInfo,
    /** The categories the diagnostic codes had before `projectInfo` set them, to set them back. */
    private categoriesBefore: Record<string, DiagnosticCategory>,
    private readonly host: CompilerHost,
    private readonly generatedTsconfig: boolean,
  ) {}

  /**
   * Check the project as it is with `overlay` (the text of the open files, by file name) on top of the disk, and give
   * the diagnostics of jsii by the URI of their files. `changed` are the files whose text changed since the last run.
   * After an edit, only the files the edit can change are checked again, and the result is the same as a full pass.
   */
  public async check(
    overlay: Readonly<Record<string, string>>,
    changed: readonly string[],
  ): Promise<JsiiDiagnosticsByUri> {
    // The file names from the editor are native paths. The program's have `/` separators, also on Windows.
    overlay = Object.fromEntries(Object.entries(overlay).map(([file, text]) => [posixPath(file), text]));
    changed = changed.map(posixPath);
    const packageChange = this.reloadPackageJson();
    if (packageChange === 'full') {
      this.last = undefined;
    }
    const last = this.last;
    if (last != null && changed.length === 0 && packageChange === 'none') {
      return itemsOf(last, this.projectRoot);
    }
    const edited = changed.filter((file) => !this.isExternal(file));
    const shapesBefore = last != null ? await mapInOrder(edited, async (file) => this.shapeBefore(last, file)) : [];
    this.hashTexts(overlay, changed);
    if (changed.length > 0) {
      await this.host.update(overlay, changed);
    }
    const project = this.host.getProject();
    const layout = outputLayout(
      { projectRoot: this.projectRoot, projectInfo: this.projectInfo, generatedTsconfig: this.generatedTsconfig },
      project,
    );
    if (!(await project.program.getSourceFile(layout.entry))) {
      // TypeScript reports the missing entry point itself. The next run is a full pass.
      this.last = undefined;
      return new Map();
    }
    // Files outside the project (the declarations of dependencies) count only when the program uses them.
    const programFiles = new Set(await this.programFiles());
    const externals = changed.filter((file) => this.isExternal(file) && programFiles.has(file));
    if (last != null && edited.length === 0 && externals.length === 0 && packageChange === 'none') {
      return itemsOf(last, this.projectRoot);
    }
    const dependents = last != null && externals.length > 0 ? await this.filesDependingOn(last, externals) : [];
    const run =
      (last != null && dependents != null
        ? await this.partialRun(project, layout, last, edited, shapesBefore, [...externals, ...dependents])
        : undefined) ?? (await this.run(project, layout));
    this.last = run.assembled ? run : undefined;
    return itemsOf(run, this.projectRoot);
  }

  /**
   * Whether a file is outside the sources of the project, such as a declaration file of a dependency. `file` is a file
   * name of the program, with `/` separators.
   */
  private isExternal(file: string): boolean {
    return file.includes('/node_modules/') || !file.startsWith(`${posixPath(this.projectRoot)}/`);
  }

  /**
   * The source files whose types can depend on the files `externals`, which are outside the project: the files that
   * import one of them, or a file of their package, and then the files that import from those files. A name that
   * resolves to a jsii type there does not count, because the types that use a jsii type are visited again anyway,
   * and a function or a variable does not count either (see `functionsAndConstants`). Gives `undefined` when one of
   * `externals` declares global names, which any file can use.
   */
  private async filesDependingOn(last: Run, externals: readonly string[]): Promise<string[] | undefined> {
    const { program, api } = this.host.getProject();
    if (
      await someInOrder(externals, async (file) => (await program.getSourceFile(file))?.externalModuleIndicator == null)
    ) {
      return undefined;
    }
    const scopes = externals.map((file) => api.getCanonicalFileName(packageDirOf(file) ?? file));
    const inScope = (target: string) => scopes.some((scope) => target === scope || target.startsWith(`${scope}/`));
    const imports = await this.imports();
    // The imports of each source file's declarations.
    const importsFrom = new Map<string, SourceImport[]>();
    for (const i of imports) {
      for (const file of new Set(i.declarations.flatMap((d) => (d.file != null ? [d.file] : [])))) {
        importsFrom.set(file, [...(importsFrom.get(file) ?? []), i]);
      }
    }
    // A name that resolves to a jsii type, or to a function or variable, of a file that depends on the externals
    // does not make its importer depend on them.
    const values = new Map<string, Set<string>>();
    const valuesOf = async (file: string) =>
      values.get(file) ?? values.set(file, new Set(await this.functionsAndConstants(file))).get(file)!;
    const follows = async (i: SourceImport, from: string) =>
      someInOrder(
        i.declarations,
        async ({ file, name }) =>
          file === from && !typeNamesIn(last, file).has(name) && !(await valuesOf(file)).has(name),
      );
    const reached = new Set<string>();
    const pending = imports.filter((i) => inScope(i.target) || i.declarations.some((d) => inScope(d.path)));
    for (let i = pending.pop(); i != null; i = pending.pop()) {
      if (!reached.has(i.file)) {
        reached.add(i.file);
        pending.push(...(await filterInOrder(importsFrom.get(i.file) ?? [], async (j) => follows(j, i.file))));
      }
    }
    return [...reached];
  }

  /**
   * The names of the functions and the variables declared at the top level of a file.
   *
   * shortcut: a file that imports only these from a file that depends on a changed dependency is not checked again.
   * Its items stay out of date if a jsii type there infers a type from them, as in `readonly x = make()`.
   */
  private async functionsAndConstants(file: string): Promise<string[]> {
    const { SyntaxKind } = this.host.ts;
    return ((await this.host.getProject().program.getSourceFile(file))?.statements ?? []).flatMap(
      (s: any): string[] => {
        if (s.kind === SyntaxKind.FunctionDeclaration) {
          return s.name != null ? [s.name.text] : [];
        }
        if (s.kind === SyntaxKind.VariableStatement) {
          return s.declarationList.declarations.map((d: any) => d.name?.text).filter((n: unknown) => n != null);
        }
        return [];
      },
    );
  }

  /** The imports and re-exports of the source files, with the declarations that the names they import resolve to. */
  private async imports(): Promise<SourceImport[]> {
    const { SyntaxKind, SymbolFlags } = this.host.ts;
    const { program, checker, api } = this.host.getProject();
    const found: Array<{ file: string; specifier: any; names?: any[] }> = [];
    for (const file of this.sourceFiles()) {
      for (const s of (await program.getSourceFile(file))?.statements ?? []) {
        const specifier =
          s.kind === SyntaxKind.ImportEqualsDeclaration ? s.moduleReference?.expression : s.moduleSpecifier;
        if (specifier != null) {
          found.push({ file, specifier, names: importedNames(s, SyntaxKind) });
        }
      }
    }
    const names = found.flatMap((f) => f.names ?? []);
    await checker.getSymbolAtLocation.readAhead([
      ...found.map(({ specifier }) => [specifier]),
      ...names.map((n) => [n]),
    ]);
    // An import of a whole module imports each of its exports.
    const modules = [
      ...new Set(
        await mapInOrder(
          found.filter((f) => f.names == null),
          async (f) => await checker.getSymbolAtLocation(f.specifier),
        ),
      ),
    ].filter((m) => m != null);
    const moduleExports: any[][] = await Promise.all(modules.map(async (m) => checker.getExportsOfModule(m)));
    const exportsOf = new Map(modules.map((m, i) => [m, moduleExports[i]]));
    const symbols = [
      ...(await mapInOrder(names, async (n) => await checker.getSymbolAtLocation(n))),
      ...moduleExports.flat(),
    ];
    const aliases = [...new Set(symbols.filter((s) => s != null && (s.flags & SymbolFlags.Alias) !== 0))];
    const targets = await Promise.all(aliases.map(async (s) => checker.getAliasedSymbol(s)));
    const aliasedOf = new Map(aliases.map((s, i) => [s, targets[i]]));
    const fileNameOf = new Map(this.sourceFiles().map((f) => [api.getCanonicalFileName(f), f]));
    const declarationOf = (symbol: any): ImportedDeclaration[] => {
      const resolved = aliasedOf.get(symbol) ?? symbol;
      const declarationPath: string | undefined = resolved?.declarations?.[0]?.path;
      return declarationPath != null
        ? [{ path: declarationPath, file: fileNameOf.get(declarationPath), name: resolved.name }]
        : [];
    };
    return flatMapInOrder(found, async ({ file, specifier, names: imported }) => {
      const module = await checker.getSymbolAtLocation(specifier);
      const target: string | undefined = module?.declarations?.[0]?.path;
      const imports =
        imported != null
          ? await mapInOrder(imported, async (n) => await checker.getSymbolAtLocation(n))
          : exportsOf.get(module) ?? [];
      return target != null ? [{ file, target, declarations: imports.flatMap(declarationOf) }] : [];
    });
  }

  /**
   * Take the run of the cache as the last run, when the cache was made with the same compiler options. `hashes` are
   * the hashes of the files on disk now. Gives the files that changed since the cache was made, which the next check
   * must be told about, or `undefined` when the cache does not fit.
   */
  public async seed(cache: Cache, hashes: ReadonlyMap<string, string>): Promise<string[] | undefined> {
    const run = cache.compilerOptionsKey === this.compilerOptionsKey() ? cache.run() : undefined;
    if (run == null) {
      return undefined;
    }
    const changed = cache.files.filter((f) => hashes.get(f.file) !== f.hash).map((f) => f.file);
    const cachedFiles = new Set(cache.files.map((f) => f.file));
    changed.push(...(await this.programFiles()).filter((file) => !cachedFiles.has(file)));
    this.addFileHashes(hashes);
    this.last = run;
    return changed;
  }

  /** Remember the hashes of files on disk, for the files whose text no check has read yet. */
  public addFileHashes(hashes: ReadonlyMap<string, string>): void {
    for (const [file, hash] of hashes) {
      if (!this.fileHashes.has(file)) {
        this.fileHashes.set(file, hash);
      }
    }
  }

  /** What the cache needs of the last run, or `undefined` when there is no run to keep. */
  public cacheContents(): CacheContents | undefined {
    const run = this.last;
    return run == null
      ? undefined
      : {
          settingsKey: settingsKey(this.projectRoot, this.projectInfo),
          compilerOptionsKey: this.compilerOptionsKey(),
          run,
          fileHashes: new Map(this.fileHashes),
          shapeOf: async (file) => shapeOf(this.isExternal(file) ? [] : await this.statementsOf(file)),
        };
  }

  /** All files of the program: the sources, and the declaration files they use, such as those of dependencies. */
  public async programFiles(): Promise<readonly string[]> {
    return await this.host.getProject().program.getSourceFileNames();
  }

  /** The source files of the project. */
  public sourceFiles(): readonly string[] {
    return this.host.getProject().rootFileNames;
  }

  private compilerOptionsKey(): string {
    return hashText(JSON.stringify(this.host.getProject().parsedCommandLine.options));
  }

  /** The shape of a file before an edit: from the cache, or read from the program before it is updated. */
  private async shapeBefore(last: Run, file: string): Promise<FileShape> {
    return last.shapes != null ? last.shapes.get(file) ?? shapeOf([]) : shapeOf(await this.statementsOf(file));
  }

  /** Remember the hashes of the texts of `changed` files that the check reads: the open text, or the file on disk. */
  private hashTexts(overlay: Readonly<Record<string, string>>, changed: readonly string[]): void {
    for (const file of changed) {
      const text = overlay[file] ?? readFileIfAny(file);
      if (text == null) {
        this.fileHashes.delete(file);
      } else {
        this.fileHashes.set(file, hashText(text));
      }
    }
  }

  /** Read `package.json` again when it changed since the last run, and tell what the change needs. */
  private reloadPackageJson(): PackageJsonChange {
    const before = this.projectInfo.packageJson;
    if (sameJson(before, JSON.parse(fs.readFileSync(path.join(this.projectRoot, 'package.json'), 'utf8')))) {
      return 'none';
    }
    this.projectInfo = loadProjectInfo(this.projectRoot);
    configureCategories(this.categoriesBefore);
    this.categoriesBefore = configureCategories(this.projectInfo.diagnostics ?? {});
    return packageJsonChange(before, this.projectInfo.packageJson);
  }

  /**
   * Check again only the files that the edit of `changed` can change, and keep the rest of `last`. When that would be
   * most of the types, the run visits all of them, and is a full pass. Gives `undefined` when a partial run is not the
   * same as a full pass: when the edit changed the edited files outside their jsii types and their imports and exports,
   * when the submodules changed, or when this run validates the assembly and the last one did not.
   */
  private async partialRun(
    project: TypeScriptProject,
    layout: ReturnType<typeof outputLayout>,
    last: Run,
    changed: readonly string[],
    shapesBefore: readonly FileShape[],
    externalImpact: readonly string[],
  ): Promise<Run | undefined> {
    const statementsAfter = await mapInOrder(changed, async (file) => this.statementsOf(file));
    // A change outside the project can change what the walk over the exports finds, such as re-exported types.
    const keepWalk = externalImpact.length === 0 && keepsExportWalk(last, changed, shapesBefore, statementsAfter);
    let revisitFiles: Set<string> | undefined;
    const run = await this.run(project, layout, {
      types: last.types,
      exportWalk: keepWalk ? last.exportWalk : undefined,
      select: async (declarations) => {
        const { fileOfType } = typeLocations(declarations);
        revisitFiles = await filesToRevisit(last, [...changed, ...externalImpact], fileOfType, async (fqns) =>
          this.filesUsing(project, declarations, fqns),
        );
        return revisitFiles != null
          ? {
              revisit: new Set(typesInFiles(fileOfType, revisitFiles)),
              errorsElsewhere: hasErrorsOutside(last, revisitFiles),
            }
          : undefined;
      },
    });
    if (!run.assembled) {
      // The run failed, maybe on a broken cache. A full pass gives the items.
      return undefined;
    }
    if (revisitFiles == null) {
      return run;
    }
    // The statements before and after the edit leave out the types of both runs, so that a type the edit adds, or
    // exports, is no change: the type itself is visited as a newly exported one.
    const typeNames = (file: string) => new Set([...typeNamesIn(last, file), ...typeNamesIn(run, file)]);
    const sameAsFullPass =
      (last.validated || !run.validated) &&
      sameJson(run.submodules, last.submodules) &&
      changed.every((file, i) =>
        sameJson(outside(shapesBefore[i], typeNames(file)), outside(shapeOf(statementsAfter[i]), typeNames(file))),
      );
    return sameAsFullPass
      ? {
          ...run,
          diagnostics: mergeDiagnostics(last, run, revisitFiles),
          suppressions: mergeSuppressions(last, run, revisitFiles),
        }
      : undefined;
  }

  /**
   * The files that refer to the declarations of the types `fqns`, as TypeScript finds the references. TypeScript gives
   * their paths in canonical form (lower case on a case-insensitive file system), so they are mapped to file names.
   */
  private async filesUsing(
    project: TypeScriptProject,
    declarations: ReadonlyMap<string, any>,
    fqns: readonly string[],
  ) {
    const fileNameOf = new Map<string, string>();
    for (const decl of declarations.values()) {
      const fileName: string = decl.getSourceFile().fileName;
      fileNameOf.set(project.api.getCanonicalFileName(fileName), fileName);
    }
    const names = fqns.map((fqn) => declarations.get(fqn)?.name).filter((name) => name != null);
    return (await flatMapInOrder(names, async (name) => this.host.filesReferring(name))).map(
      (p) => fileNameOf.get(p) ?? p,
    );
  }

  /**
   * Assemble the project, and give the diagnostics, types and type files. With `reuse`, only the types it names are
   * visited again. `assembled` is false when the assembler failed, and then the types are not complete.
   */
  private async run(
    project: TypeScriptProject,
    layout: ReturnType<typeof outputLayout>,
    reuse?: ReusedTypes,
  ): Promise<Run> {
    const assembler = new Assembler(this.host.ts, project, {
      packageJson: this.projectInfo.packageJson,
      projectInfo: this.projectInfo,
      projectRoot: this.projectRoot,
      entry: layout.entry,
      assemblyName: this.projectInfo.name,
      defaultStability: this.projectInfo.stability,
      ...stripDeprecatedSettings(JSII_WITHOUT_FLAGS, this.projectInfo),
      tscRootDir: layout.tscRootDir,
      tscOutDir: layout.tscOutDir,
      readme: loadReadme(this.projectRoot),
      // TypeScript reports its own errors in the editor, so the assembler does not repeat the ones it can see.
      hasTypeScriptErrors: () => true,
      reuse,
    });
    let assembly: spec.Assembly | undefined;
    try {
      assembly = await assembler.assemble();
    } catch {
      // A failure of the assembler is not a diagnostic for a file. The ones it reported before are still given.
    }
    const { fileOfType, typeNames } = typeLocations(assembler.typeDeclarations());
    const fixContext = { ts: this.host.ts, project: this.host.getProject(), projectRoot: this.projectRoot };
    return {
      assembled: assembly != null,
      validated: !assembler.typeModelFailed,
      types: assembly?.types ?? {},
      submodules: Object.keys(assembly?.submodules ?? {}),
      exportWalk: assembler.exportWalk(),
      fileOfType,
      typeNames,
      diagnostics: await mapInOrder(assembler.diagnostics, async (d) =>
        checkedDiagnostic(assembler, d, fileOfType, fixContext),
      ),
      suppressions: readSuppressions(assembler),
    };
  }

  /**
   * The statements of a file, but its imports and exports. Another file can depend on them, such as on a type alias or
   * a base class that is not exported, so a partial run is only right when the statements are the same.
   */
  private async statementsOf(file: string): Promise<Statement[]> {
    const { SyntaxKind } = this.host.ts;
    const sourceFile = await this.host.getProject().program.getSourceFile(file);
    const importsAndExports = [
      SyntaxKind.ImportDeclaration,
      SyntaxKind.ImportEqualsDeclaration,
      SyntaxKind.ExportDeclaration,
    ];
    const typeKinds = [SyntaxKind.ClassDeclaration, SyntaxKind.InterfaceDeclaration, SyntaxKind.EnumDeclaration];
    return (sourceFile?.statements ?? []).map((s: any) => {
      const declaresType = typeKinds.includes(s.kind);
      return {
        typeName: declaresType ? s.name?.text : undefined,
        importOrExport: importsAndExports.includes(s.kind),
        text: sourceFile.text.slice(s.pos, s.end),
        head: sourceFile.text.slice(s.pos, declaresType ? s.members.pos : s.end),
      };
    });
  }

  public async close(): Promise<void> {
    await this.host.close();
  }
}

/** A statement at the top level of a file. */
interface Statement {
  /** The name of the class, interface or enum it declares, if any. */
  readonly typeName?: string;
  readonly importOrExport: boolean;
  readonly text: string;
  /** For a class, interface or enum, its text before its members (its docs, name and heritage); else all its text. */
  readonly head: string;
}

/**
 * Whether the walk over the exports of `last` is still right after the edit of `changed`. The walk reads only the
 * text around the members of the types, so it gives the same result when that text is the same. Its diagnostics in
 * the edited files can have moved, so it runs again then.
 */
function keepsExportWalk(
  last: Run,
  changed: readonly string[],
  shapesBefore: readonly FileShape[],
  statementsAfter: ReadonlyArray<readonly Statement[]>,
): boolean {
  const { exportWalk } = last;
  return (
    exportWalk != null &&
    changed.every((_, i) => shapesBefore[i].heads === headsHash(statementsAfter[i])) &&
    !exportWalk.diagnostics.some((d) => d.file != null && changed.includes(d.file.fileName))
  );
}

function shapeOf(statements: readonly Statement[]): FileShape {
  return {
    heads: headsHash(statements),
    statements: statements
      .filter((s) => !s.importOrExport)
      .map((s) => ({ ...(s.typeName != null ? { typeName: s.typeName } : {}), hash: hashText(s.text) })),
  };
}

function headsHash(statements: readonly Statement[]): string {
  return hashText(JSON.stringify(statements.map((s) => s.head)));
}

/** The hashes of the statements of a shape that do not declare one of the types `typeNames`. */
function outside(shape: FileShape, typeNames: ReadonlySet<string>): string[] {
  return shape.statements.filter((s) => s.typeName == null || !typeNames.has(s.typeName)).map((s) => s.hash);
}

/** An import (or re-export) of a source file: the canonical path of the file it imports, and what it imports. */
interface SourceImport {
  readonly file: string;
  readonly target: string;
  /** The declarations of the names it imports. An import of a whole module (`import * as`) imports all its exports. */
  readonly declarations: readonly ImportedDeclaration[];
}

interface ImportedDeclaration {
  /** The canonical path of the file that declares the name. */
  readonly path: string;
  /** That file, when it is a source file of the project. */
  readonly file?: string;
  readonly name: string;
}

/** The name nodes of a named import or re-export, or `undefined` when it imports a whole module. */
function importedNames(statement: any, SyntaxKind: TypeScriptApi['SyntaxKind']): any[] | undefined {
  const named = statement.kind === SyntaxKind.ExportDeclaration ? statement.exportClause : statement.importClause;
  const elements = statement.kind === SyntaxKind.ExportDeclaration ? named?.elements : named?.namedBindings?.elements;
  if (elements == null || named?.name != null) {
    // `import * as`, `export *`, `import x = require()`, or a default import.
    return undefined;
  }
  return elements.map((e: any) => e.name);
}

/** The directory of the package in `node_modules` that holds a file, such as `.../node_modules/@types/node`. */
function packageDirOf(file: string): string | undefined {
  const match = /^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(file);
  return match?.[1];
}

function readFileIfAny(file: string): Buffer | undefined {
  try {
    return fs.readFileSync(file);
  } catch {
    return undefined;
  }
}

/**
 * The hash of the settings that feed the checks and can be read without TypeScript. A cache made with other settings
 * is not used. The compiler options, as TypeScript resolves them, are compared once the project is open.
 */
export function settingsKey(projectRoot: string, projectInfo: ProjectInfo): string {
  return hashText(
    JSON.stringify({
      jsii: VERSION,
      projectRoot,
      strip: stripDeprecatedSettings(JSII_WITHOUT_FLAGS, projectInfo),
      packageJson: typeModelFields(projectInfo.packageJson as Record<string, unknown>),
      dependencies: projectInfo.dependencyClosure.map((a) => [a.name, a.version, a.fingerprint]),
      tsconfig: readFileIfAny(path.join(projectRoot, 'tsconfig.json'))?.toString('utf8'),
    }),
  );
}

/** The file of each type, and the names of the declarations of the types in each file. */
function typeLocations(declarations: ReadonlyMap<string, any>) {
  const fileOfType = new Map<string, string>();
  const typeNames = new Map<string, Set<string>>();
  for (const [fqn, decl] of declarations) {
    const sourceFile = decl.getSourceFile();
    const file: string = sourceFile.fileName;
    fileOfType.set(fqn, file);
    if (decl.parent === sourceFile) {
      typeNames.set(file, (typeNames.get(file) ?? new Set()).add(decl.name?.text));
    }
  }
  return { fileOfType, typeNames };
}

/**
 * A diagnostic of a run. A suppressed warning becomes a hint, which the editor shows faintly at its place and leaves
 * out of the problems, with why it is suppressed.
 */
async function checkedDiagnostic(
  assembler: Assembler,
  diagnostic: JsiiDiagnostic,
  fileOfType: ReadonlyMap<string, string>,
  fixContext: Pick<FixContext, 'ts' | 'project' | 'projectRoot'>,
): Promise<CheckedDiagnostic> {
  const owner = assembler.ownerOf(diagnostic);
  const directive = assembler.suppressionOf(diagnostic);
  const suppressed =
    directive != null
      ? { directive: keyOf(directive), ...(directive.reason != null ? { reason: directive.reason } : {}) }
      : isSilenced(diagnostic)
      ? {}
      : undefined;
  const lsp = toLspDiagnostic(diagnostic);
  const data =
    lsp != null && suppressed == null
      ? await quickFixData({ diagnostic, node: assembler.nodeOf(diagnostic), ...fixContext })
      : undefined;
  if (lsp != null && data != null) {
    lsp.diagnostic = { ...lsp.diagnostic, data };
  }
  const code = `JSII${String(diagnostic.jsiiCode).padStart(4, '0')}`;
  const why =
    directive != null
      ? `suppressed${directive.reason != null ? `: ${directive.reason}` : ' by @jsii suppress'}`
      : 'suppressed by --silence-warnings';
  return {
    ownerFile: owner != null ? fileOfType.get(owner) : undefined,
    file: diagnostic.file?.fileName,
    isError: diagnostic.category === DiagnosticCategory.Error,
    fromValidation: assembler.isFromValidation(diagnostic),
    lsp:
      lsp != null && suppressed != null
        ? {
            uri: lsp.uri,
            diagnostic: {
              ...lsp.diagnostic,
              severity: SEVERITY_HINT,
              message: `${lsp.diagnostic.message} (${code} ${why})`,
            },
          }
        : lsp,
    suppressed,
  };
}

/** The `@jsii suppress` directives that a run read, by file. */
function readSuppressions(assembler: Assembler): Map<string, ReadSuppression[]> {
  const result = new Map<string, ReadSuppression[]>();
  for (const directive of assembler.suppressionDirectives()) {
    const file = directive.location.file.fileName;
    const read = {
      key: keyOf(directive),
      code: directive.code,
      uri: pathToFileURL(file).href,
      range: rangeOf(directive.location),
    };
    result.set(file, [...(result.get(file) ?? []), read]);
  }
  return result;
}

function keyOf(directive: SuppressionDirective): string {
  return `${directive.location.file.fileName}:${directive.location.start}`;
}

/**
 * The items for the editor of a run, by the URI of their file and sorted by position: its diagnostics, a faded hint
 * at each `@jsii suppress` directive that suppresses nothing, and a note on `package.json` that counts the suppressed
 * warnings.
 */
export function itemsOf(run: Pick<Run, 'diagnostics' | 'suppressions'>, projectRoot: string): JsiiDiagnosticsByUri {
  const result = new Map<string, LspDiagnostic[]>();
  const add = (uri: string, item: LspDiagnostic) => result.set(uri, [...(result.get(uri) ?? []), item]);
  for (const { lsp } of run.diagnostics) {
    if (lsp != null) {
      add(lsp.uri, lsp.diagnostic);
    }
  }
  const used = new Set(run.diagnostics.map((d) => d.suppressed?.directive));
  for (const directive of [...run.suppressions.values()].flat()) {
    if (!used.has(directive.key)) {
      add(directive.uri, {
        range: directive.range,
        severity: SEVERITY_HINT,
        tags: [TAG_UNNECESSARY],
        code: directive.code,
        source: JSII_SOURCE,
        message: `@jsii suppress ${directive.code}: nothing to suppress`,
      });
    }
  }
  const note = suppressedWarningsNote(run.diagnostics, projectRoot);
  if (note != null) {
    add(note.uri, note.diagnostic);
  }
  for (const items of result.values()) {
    items.sort(comparePosition);
  }
  return result;
}

/** The most warnings suppressed in code that the note on `package.json` points at, one by one. */
const MAX_SUPPRESSED_LISTED = 200;

/**
 * A note on the `jsii` field of `package.json` with the number of suppressed warnings of each code, if any. Its
 * related information points at each warning suppressed in code, with its code and the reason of the directive, by
 * file and line. The editor lists them under the note.
 */
function suppressedWarningsNote(diagnostics: readonly CheckedDiagnostic[], projectRoot: string) {
  const counts = new Map<string | number, { inCode: number; bySettings: number }>();
  for (const { suppressed, lsp } of diagnostics) {
    if (suppressed != null && lsp != null) {
      const count = counts.get(lsp.diagnostic.code) ?? { inCode: 0, bySettings: 0 };
      count[suppressed.directive != null ? 'inCode' : 'bySettings']++;
      counts.set(lsp.diagnostic.code, count);
    }
  }
  if (counts.size === 0) {
    return undefined;
  }
  const lines = [...counts]
    .sort(([a], [b]) => String(a).localeCompare(String(b)))
    .map(([code, { inCode, bySettings }]) => `${code}: ${inCode} suppressed in code, ${bySettings} by settings`);
  const file = path.join(projectRoot, 'package.json');
  const text = readFileIfAny(file)?.toString('utf8') ?? '';
  const start = Math.max(text.indexOf('"jsii"'), 0);
  const uri = pathToFileURL(file).href;
  const range = rangeOf({ file: { text }, start, length: start > 0 ? '"jsii"'.length : 0 });
  const inCode = diagnostics
    .flatMap(({ suppressed, lsp }) =>
      suppressed?.directive != null && lsp != null
        ? [
            {
              location: { uri: lsp.uri, range: lsp.diagnostic.range },
              message: `${lsp.diagnostic.code}: ${suppressed.reason ?? 'no reason'}`,
            },
          ]
        : [],
    )
    .sort((a, b) => a.location.uri.localeCompare(b.location.uri) || compareRanges(a.location.range, b.location.range));
  const relatedInformation =
    inCode.length > MAX_SUPPRESSED_LISTED
      ? [
          ...inCode.slice(0, MAX_SUPPRESSED_LISTED),
          { location: { uri, range }, message: `... and ${inCode.length - MAX_SUPPRESSED_LISTED} more` },
        ]
      : inCode;
  return {
    uri,
    diagnostic: {
      range,
      severity: SEVERITY_INFORMATION,
      code: 'suppressed-warnings',
      source: JSII_SOURCE,
      message: `Suppressed jsii warnings:\n${lines.join('\n')}`,
      ...(relatedInformation.length > 0 ? { relatedInformation } : {}),
    },
  };
}

function compareRanges(a: LspRange, b: LspRange): number {
  return a.start.line - b.start.line || a.start.character - b.start.character;
}

function comparePosition(a: LspDiagnostic, b: LspDiagnostic): number {
  return compareRanges(a.range, b.range);
}
