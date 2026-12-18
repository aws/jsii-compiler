/*
 * ---------------------------------------------------------------------------
 * What a build in watch mode keeps from the build before it, and what an edit
 * of source files changes. TypeScript emits each file from its own text and
 * the declarations it imports. So after an edit, only the edited files, and
 * the files that import a file whose declarations changed, can get other
 * output or other diagnostics. The build checks and emits only these files.
 * ---------------------------------------------------------------------------
 */
import type { TypeContribution } from './assembler';
import { CompilerHost, TypeScriptProject } from './compiler-host';
import type { AssemblyFiles } from './fingerprint';
import { JsiiDiagnostic } from './jsii-diagnostic';
import { FileShape, ReusableRun, RunDiagnostic } from './language-server/reuse';
import { shapeOf, statementsOf } from './partial-assembly';

/** What watch mode keeps from one build to the next: the TypeScript 7 process, with the program of the last build. */
export interface WatchSession {
  host?: CompilerHost;
  /** What the last build found, when it had no error. The next build keeps from it what an edit cannot change. */
  last?: BuildRun;
  /** The imports of each source file of the project, once an edit needed them (see `importsOf`). */
  imports?: Map<string, FileImports>;
  /** What makes the compressed `.jsii` file after an edit, and knows the file it wrote last. */
  assemblyFiles?: AssemblyFiles;
}

/** What a build found, for the next build in watch mode (see `ReusableRun`). */
export interface BuildRun extends ReusableRun {
  readonly diagnostics: readonly BuildDiagnostic[];
  readonly contributions: ReadonlyMap<string, TypeContribution>;
  /** The diagnostics of TypeScript, in the shape of the API. */
  readonly tsDiagnostics: readonly any[];
}

/** A diagnostic of the assembler, with where it came from (see `RunDiagnostic`). */
export interface BuildDiagnostic extends RunDiagnostic {
  readonly diagnostic: JsiiDiagnostic;
}

/** An edit of source files since the last build, when nothing else changed. */
export interface Edit {
  /** The files whose jsii types can have changed: the edited files, and the files whose declarations changed. */
  readonly changedFiles: readonly string[];
  /** The shape of each of the `changedFiles` before the edit, for the partial run of the assembler. */
  readonly shapesBefore: readonly FileShape[];
  /** The files to type-check and emit again. The output and diagnostics of the other files stay as they are. */
  readonly affectedFiles: readonly string[];
  /** What the last build found, to keep from it what the edit cannot change. */
  readonly last: BuildRun;
}

/** The files a source file imports from, and whether it can also use another file in a way the imports do not show. */
interface FileImports {
  readonly targets: readonly string[];
  readonly usesOtherFiles: boolean;
}

/**
 * Update the project of `host` with the edited source files, and tell what the edit changes. Gives `undefined` when
 * that is not clear, because an edited file can change the declarations of other files: the build is then a full one.
 */
export function updateKeptProject(
  host: CompilerHost,
  editedOnDisk: readonly string[],
  session: WatchSession,
  last: BuildRun,
): Edit | undefined {
  const edited = programFileNames(host.getProject(), editedOnDisk);
  const editedShapes = edited.map((file) => shapeOf(statementsOf(host, file)));
  for (const file of edited) {
    session.imports?.delete(file);
  }
  const { before, release } = host.updateFromDisk(edited);
  try {
    const after = host.getProject();
    if (!edited.every((file) => isModuleOfItsOwn(after.program.getSourceFile(file)))) {
      return undefined;
    }
    const affected = new Set(edited);
    const declarationsChanged: string[] = [];
    let changed = filesWithOtherDeclarations(before, after, edited);
    while (changed.length > 0) {
      declarationsChanged.push(...changed.filter((file) => !edited.includes(file)));
      const importers = importersOf(host, after, session, changed).filter((file) => !affected.has(file));
      for (const file of importers) affected.add(file);
      changed = filesWithOtherDeclarations(before, after, importers);
    }
    return {
      changedFiles: [...edited, ...declarationsChanged],
      // A file whose declarations changed has the same text, so its shape is the same as before.
      shapesBefore: [...editedShapes, ...declarationsChanged.map((file) => shapeOf(statementsOf(host, file)))],
      affectedFiles: [...affected],
      last,
    };
  } finally {
    release();
  }
}

/**
 * The names TypeScript gives `files` in the program. The file watcher gives paths as the system writes them, with `\`
 * on Windows, while TypeScript writes `/`. Diagnostics and the last build's types name files the way TypeScript does.
 *
 * @internal exported for tests.
 */
export function programFileNames(project: TypeScriptProject, files: readonly string[]): string[] {
  return files.map((file) => project.program.getSourceFile(file)?.fileName ?? file);
}

/**
 * Whether a source file is a module that declares nothing for other files: no global names, no augmentation of
 * another module. Only the files that import it can then see what it declares.
 */
function isModuleOfItsOwn(sourceFile: any): boolean {
  return sourceFile?.externalModuleIndicator != null && !/\bdeclare\s+(global|module)\b/.test(sourceFile.text);
}

/** The files of `files` for which TypeScript emits other declarations in `after` than in `before`. */
function filesWithOtherDeclarations(
  before: TypeScriptProject,
  after: TypeScriptProject,
  files: readonly string[],
): string[] {
  const declarationsOf = (project: TypeScriptProject): string[] =>
    project.api
      .batch(...files.map((file) => project.program.getDeclarationEmit.gen([file])))
      .map((output: any) => JSON.stringify([output.emitSkipped, ...output.outputFiles]));
  const textsBefore = declarationsOf(before);
  const textsAfter = declarationsOf(after);
  return files.filter((_, i) => textsBefore[i] !== textsAfter[i]);
}

/**
 * The source files of the project that import one of `files`, or that can use another file in a way their imports
 * do not show, such as an `import()` type or a `/// <reference>`.
 */
function importersOf(
  host: CompilerHost,
  project: TypeScriptProject,
  session: WatchSession,
  files: readonly string[],
): string[] {
  const imports = importsOf(host, project, session);
  const targets = new Set(files);
  return [...imports]
    .filter(([, i]) => i.usesOtherFiles || i.targets.some((target) => targets.has(target)))
    .map(([file]) => file);
}

/**
 * The imports of each source file of the project. They are read once, and then again for the files that are edited.
 */
function importsOf(host: CompilerHost, project: TypeScriptProject, session: WatchSession): Map<string, FileImports> {
  const known = session.imports ?? new Map<string, FileImports>();
  const unread = project.rootFileNames.filter((file) => !known.has(file));
  for (const [file, imports] of readImports(host, project, unread)) {
    known.set(file, imports);
  }
  session.imports = known;
  return known;
}

/** Read the imports and re-exports of `files`, and resolve them to the files they import. */
function readImports(
  host: CompilerHost,
  project: TypeScriptProject,
  files: readonly string[],
): Map<string, FileImports> {
  const { SyntaxKind } = host.ts;
  const { program, api } = project;
  const specifiers: Array<{ file: string; specifier: any }> = [];
  const result = new Map<string, FileImports>();
  for (const file of files) {
    const sourceFile = program.getSourceFile(file);
    for (const statement of sourceFile?.statements ?? []) {
      const specifier =
        statement.kind === SyntaxKind.ImportEqualsDeclaration
          ? statement.moduleReference?.expression
          : statement.moduleSpecifier;
      if (specifier != null) {
        specifiers.push({ file, specifier });
      }
    }
    const usesOtherFiles = sourceFile == null || /\bimport\s*\(|\/\/\/\s*<reference/.test(sourceFile.text);
    result.set(file, { targets: [], usesOtherFiles });
  }
  const resolved: any[] = api.batch(
    ...specifiers.map(({ file, specifier }) => program.getResolvedModuleFromModuleSpecifier.gen(specifier, file)),
  );
  for (const [i, { file }] of specifiers.entries()) {
    const target: string | undefined = resolved[i]?.resolvedFileName;
    if (target != null) {
      (result.get(file)!.targets as string[]).push(target);
    }
  }
  return result;
}

/**
 * The diagnostics of the program after an edit: those of the last build for the files the edit cannot change, and
 * those of the affected files, checked again.
 */
export function diagnosticsAfterEdit(program: any, edit: Edit): any[] {
  const affected = new Set(edit.affectedFiles);
  const kept = edit.last.tsDiagnostics.filter((d) => !affected.has(d.fileName));
  const files = edit.affectedFiles;
  return [...kept, ...program.getSyntacticDiagnostics(files), ...program.getSemanticDiagnostics(files)];
}
