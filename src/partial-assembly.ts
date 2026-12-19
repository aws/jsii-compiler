/*
 * ---------------------------------------------------------------------------
 * Assemble again only what an edit can change. After an edit, the types of the
 * edited files, and the types that extend or use them, are visited again. The
 * assembler takes every other type from the run before. The language server
 * and `jsii --watch` both do this; each keeps the result of its last run.
 * ---------------------------------------------------------------------------
 */
import type { ReusedTypes, TypeContribution } from './assembler';
import { CompilerHost, TypeScriptProject } from './compiler-host';
import { hashText } from './language-server/hash-files';
import {
  FileShape,
  filesToRevisit,
  hasErrorsOutside,
  ReusableRun,
  sameJson,
  typeNamesIn,
  typesInFiles,
} from './language-server/reuse';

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
 * The statements of a file, but its imports and exports. Another file can depend on them, such as on a type alias or
 * a base class that is not exported, so a partial run is only right when the statements are the same.
 */
export function statementsOf(host: CompilerHost, file: string): Statement[] {
  const { SyntaxKind } = host.ts;
  const sourceFile = host.getProject().program.getSourceFile(file);
  const importsAndExports = [
    SyntaxKind.ImportDeclaration,
    SyntaxKind.ImportEqualsDeclaration,
    SyntaxKind.ExportDeclaration,
  ];
  const typeKinds = [SyntaxKind.ClassDeclaration, SyntaxKind.InterfaceDeclaration, SyntaxKind.EnumDeclaration];
  return (sourceFile?.statements ?? []).map((s: any) => {
    const declaresType = typeKinds.includes(s.kind);
    // The comments before an import are no docs of anything, so the walk over the exports does not read them.
    const headStart = s.kind === SyntaxKind.ImportDeclaration ? s.getStart(sourceFile) : s.pos;
    return {
      typeName: declaresType ? s.name?.text : undefined,
      importOrExport: importsAndExports.includes(s.kind),
      text: sourceFile.text.slice(s.pos, s.end),
      head: sourceFile.text.slice(headStart, declaresType ? s.members.pos : s.end),
    };
  });
}

/** The shape of a file, from its statements: what a partial run compares before and after an edit. */
export function shapeOf(statements: readonly Statement[]): FileShape {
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

/**
 * Whether the walk over the exports of `last` is still right after the edit of `changed`. The walk reads only the
 * text around the members of the types, so it gives the same result when that text is the same.
 */
function keepsExportWalk(
  project: TypeScriptProject,
  last: ReusableRun,
  changed: readonly string[],
  shapesBefore: readonly FileShape[],
  statementsAfter: ReadonlyArray<readonly Statement[]>,
): boolean {
  const { exportWalk } = last;
  // The walk records where each submodule is declared, and the declarations of the stripped types. In the edited
  // files, these can have moved. The assembler moves the diagnostics of the walk itself.
  const editedPaths = new Set(changed.map((file) => project.api.getCanonicalFileName(file)));
  const inEditedFile = (declarations: readonly any[] | undefined) =>
    (declarations ?? []).some((d) => d != null && editedPaths.has(d.path));
  return (
    exportWalk != null &&
    ![...exportWalk.submoduleSymbols.values()].some((sym) => inEditedFile(sym.declarations)) &&
    !inEditedFile(exportWalk.strippedDeclarations) &&
    changed.every((_, i) => shapesBefore[i].heads === headsHash(statementsAfter[i]))
  );
}

/** The file of each type, and the names of the declarations of the types in each file. */
export function typeLocations(declarations: ReadonlyMap<string, any>) {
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
 * The files that refer to the declarations of the types `fqns`, as TypeScript finds the references. TypeScript gives
 * their paths in canonical form (lower case on a case-insensitive file system), so they are mapped to file names.
 */
function filesUsing(
  host: CompilerHost,
  project: TypeScriptProject,
  declarations: ReadonlyMap<string, any>,
  fqns: readonly string[],
): string[] {
  const fileNameOf = new Map<string, string>();
  for (const decl of declarations.values()) {
    const fileName: string = decl.getSourceFile().fileName;
    fileNameOf.set(project.api.getCanonicalFileName(fileName), fileName);
  }
  const names = fqns.map((fqn) => declarations.get(fqn)?.name).filter((name) => name != null);
  return names.flatMap((name) => host.filesReferring(name)).map((p) => fileNameOf.get(p) ?? p);
}

/** What `partialRun` gives: the run, and the files whose types it visited again (none: it visited them all). */
export interface PartialRun<R extends ReusableRun> {
  readonly run: R;
  readonly revisitFiles?: ReadonlySet<string>;
}

/**
 * Run `assemble` so that it visits only the types the edit of `changed` can change, and keep the rest of `last`. When
 * that would be most of the types, it visits all of them. Gives `undefined` when a partial run is not the same as a
 * full pass: when the edit changed the edited files outside their jsii types and their imports and exports, when the
 * submodules changed, or when this run validates the assembly and the last one did not.
 */
export function partialRun<R extends ReusableRun>(
  host: CompilerHost,
  project: TypeScriptProject,
  last: ReusableRun & { readonly contributions?: ReadonlyMap<string, TypeContribution> },
  changed: readonly string[],
  shapesBefore: readonly FileShape[],
  externalImpact: readonly string[],
  assemble: (reuse: ReusedTypes) => R,
): PartialRun<R> | undefined {
  const statementsAfter = changed.map((file) => statementsOf(host, file));
  // A change outside the project can change what the walk over the exports finds, such as re-exported types.
  const keepWalk =
    externalImpact.length === 0 && keepsExportWalk(project, last, changed, shapesBefore, statementsAfter);
  let revisitFiles: Set<string> | undefined;
  const run = assemble({
    types: last.types,
    exportWalk: keepWalk ? last.exportWalk : undefined,
    contributions: last.contributions,
    select: (declarations) => {
      const { fileOfType } = typeLocations(declarations);
      revisitFiles = filesToRevisit(last, [...changed, ...externalImpact], fileOfType, (fqns) =>
        filesUsing(host, project, declarations, fqns),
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
    // The run failed, maybe on a broken cache. A full pass gives the result.
    return undefined;
  }
  if (revisitFiles == null) {
    return { run };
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
  return sameAsFullPass ? { run, revisitFiles } : undefined;
}
