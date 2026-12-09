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

import * as spec from '@jsii/spec';

import { Assembler, ReusedTypes, WalkedExports } from '../assembler';
import { loadReadme, outputLayout, stripDeprecatedSettings } from '../compiler';
import { CompilerHost, TypeScriptProject } from '../compiler-host';
import { DiagnosticCategory } from '../diagnostic';
import { configureCategories, JsiiDiagnostic } from '../jsii-diagnostic';
import { loadProjectInfo, ProjectInfo } from '../project-info';
import { isSilenced } from '../warnings';
import { JsiiDiagnosticsByUri, LspDiagnostic, toLspDiagnostic } from './lsp-protocol';
import {
  CheckedDiagnostic,
  filesToRevisit,
  hasErrorsOutside,
  mergeDiagnostics,
  PackageJsonChange,
  packageJsonChange,
  RunResult,
  sameJson,
  typesInFiles,
} from './reuse';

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
  public static open(projectRoot: string): JsiiChecker {
    const { projectInfo } = loadProjectInfo(projectRoot);
    const categoriesBefore = configureCategories(projectInfo.diagnostics ?? {});
    const tsconfigFileName = 'tsconfig.json';
    const generatedTsconfig = fs
      .readFileSync(path.join(projectRoot, tsconfigFileName), 'utf8')
      .includes('_generated_by_jsii_');
    return new JsiiChecker(
      projectRoot,
      projectInfo,
      categoriesBefore,
      CompilerHost.open(projectRoot, tsconfigFileName),
      generatedTsconfig,
    );
  }

  /** What the last run found, when it assembled the whole project. The next run keeps what an edit cannot change. */
  private last: Run | undefined;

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
  public check(overlay: Readonly<Record<string, string>>, changed: readonly string[]): JsiiDiagnosticsByUri {
    const packageChange = this.reloadPackageJson();
    if (packageChange === 'full') {
      this.last = undefined;
    }
    const last = this.last;
    if (last != null && changed.length === 0 && packageChange === 'none') {
      return byUri(last.diagnostics);
    }
    const statementsBefore = last != null ? changed.map((file) => this.statementsOf(file)) : [];
    if (changed.length > 0) {
      this.host.update(overlay, changed);
    }
    const project = this.host.getProject();
    const layout = outputLayout(
      { projectRoot: this.projectRoot, projectInfo: this.projectInfo, generatedTsconfig: this.generatedTsconfig },
      project,
    );
    if (!project.program.getSourceFile(layout.entry)) {
      // TypeScript reports the missing entry point itself. The next run is a full pass.
      this.last = undefined;
      return new Map();
    }
    const run =
      (last != null ? this.partialRun(project, layout, last, changed, statementsBefore) : undefined) ??
      this.run(project, layout);
    this.last = run.assembled ? run : undefined;
    return byUri(run.diagnostics);
  }

  /** Read `package.json` again when it changed since the last run, and tell what the change needs. */
  private reloadPackageJson(): PackageJsonChange {
    const before = this.projectInfo.packageJson;
    if (sameJson(before, JSON.parse(fs.readFileSync(path.join(this.projectRoot, 'package.json'), 'utf8')))) {
      return 'none';
    }
    this.projectInfo = loadProjectInfo(this.projectRoot).projectInfo;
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
  private partialRun(
    project: TypeScriptProject,
    layout: ReturnType<typeof outputLayout>,
    last: Run,
    changed: readonly string[],
    statementsBefore: ReadonlyArray<readonly Statement[]>,
  ): Run | undefined {
    const statementsAfter = changed.map((file) => this.statementsOf(file));
    let revisitFiles: Set<string> | undefined;
    const run = this.run(project, layout, {
      types: last.types,
      exportWalk: keepsExportWalk(last, changed, statementsBefore, statementsAfter) ? last.exportWalk : undefined,
      select: (declarations) => {
        const { fileOfType } = typeLocations(declarations);
        revisitFiles = filesToRevisit(last, changed, fileOfType, (fqns) =>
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
    if (revisitFiles == null) {
      return run;
    }
    const typeNames = (file: string) => new Set([...typeNamesIn(last, file), ...typeNamesIn(run, file)]);
    const sameAsFullPass =
      run.assembled &&
      (last.validated || !run.validated) &&
      sameJson(run.submodules, last.submodules) &&
      changed.every((file, i) =>
        sameJson(withoutTypes(statementsBefore[i], typeNames(file)), withoutTypes(statementsAfter[i], typeNames(file))),
      );
    return sameAsFullPass ? { ...run, diagnostics: mergeDiagnostics(last, run, revisitFiles) } : undefined;
  }

  /**
   * The files that refer to the declarations of the types `fqns`, as TypeScript finds the references. TypeScript gives
   * their paths in canonical form (lower case on a case-insensitive file system), so they are mapped to file names.
   */
  private filesUsing(project: TypeScriptProject, declarations: ReadonlyMap<string, any>, fqns: readonly string[]) {
    const fileNameOf = new Map<string, string>();
    for (const decl of declarations.values()) {
      const fileName: string = decl.getSourceFile().fileName;
      fileNameOf.set(project.api.getCanonicalFileName(fileName), fileName);
    }
    const names = fqns.map((fqn) => declarations.get(fqn)?.name).filter((name) => name != null);
    return names.flatMap((name) => this.host.filesReferring(name)).map((p) => fileNameOf.get(p) ?? p);
  }

  /**
   * Assemble the project, and give the diagnostics, types and type files. With `reuse`, only the types it names are
   * visited again. `assembled` is false when the assembler failed, and then the types are not complete.
   */
  private run(project: TypeScriptProject, layout: ReturnType<typeof outputLayout>, reuse?: ReusedTypes): Run {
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
      assembly = assembler.assemble();
    } catch {
      // A failure of the assembler is not a diagnostic for a file. The ones it reported before are still given.
    }
    const { fileOfType, typeNames } = typeLocations(assembler.typeDeclarations());
    return {
      assembled: assembly != null,
      validated: !assembler.typeModelFailed,
      types: assembly?.types ?? {},
      submodules: Object.keys(assembly?.submodules ?? {}),
      exportWalk: assembler.exportWalk(),
      fileOfType,
      typeNames,
      diagnostics: assembler.diagnostics
        .filter((d) => !isSilenced(d))
        .map((d) => checkedDiagnostic(assembler, d, fileOfType)),
    };
  }

  /**
   * The statements of a file, but its imports and exports. Another file can depend on them, such as on a type alias or
   * a base class that is not exported, so a partial run is only right when the statements are the same.
   */
  private statementsOf(file: string): Statement[] {
    const { SyntaxKind } = this.host.ts;
    const sourceFile = this.host.getProject().program.getSourceFile(file);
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

  public close(): void {
    this.host.close();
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
  statementsBefore: ReadonlyArray<readonly Statement[]>,
  statementsAfter: ReadonlyArray<readonly Statement[]>,
): boolean {
  const heads = (statements: readonly Statement[]) => statements.map((s) => s.head);
  return (
    sameJson(statementsBefore.map(heads), statementsAfter.map(heads)) &&
    !last.exportWalk.diagnostics.some((d) => d.file != null && changed.includes(d.file.fileName))
  );
}

/** The text of the statements that are no import or export and do not declare one of the types `typeNames`. */
function withoutTypes(statements: readonly Statement[], typeNames: ReadonlySet<string>): string[] {
  return statements
    .filter((s) => !s.importOrExport && (s.typeName == null || !typeNames.has(s.typeName)))
    .map((s) => s.text);
}

interface Run extends RunResult {
  /** Whether the assembler finished. */
  readonly assembled: boolean;
  /** The fqns of the submodules. */
  readonly submodules: readonly string[];
  /** What the walk over the exports found, for the next run. */
  readonly exportWalk: WalkedExports;
  /** The names of the declarations of the jsii types in each file. */
  readonly typeNames: ReadonlyMap<string, ReadonlySet<string>>;
}

function typeNamesIn(run: Run, file: string): ReadonlySet<string> {
  return run.typeNames.get(file) ?? new Set();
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

function checkedDiagnostic(
  assembler: Assembler,
  diagnostic: JsiiDiagnostic,
  fileOfType: ReadonlyMap<string, string>,
): CheckedDiagnostic {
  const owner = assembler.ownerOf(diagnostic);
  return {
    ownerFile: owner != null ? fileOfType.get(owner) : undefined,
    file: diagnostic.file?.fileName,
    isError: diagnostic.category === DiagnosticCategory.Error,
    fromValidation: assembler.isFromValidation(diagnostic),
    lsp: toLspDiagnostic(diagnostic),
  };
}

/** The diagnostics for the editor by the URI of their file, sorted by position. */
function byUri(diagnostics: readonly CheckedDiagnostic[]): JsiiDiagnosticsByUri {
  const result = new Map<string, LspDiagnostic[]>();
  for (const { lsp } of diagnostics) {
    if (lsp != null) {
      result.set(lsp.uri, [...(result.get(lsp.uri) ?? []), lsp.diagnostic]);
    }
  }
  for (const items of result.values()) {
    items.sort(comparePosition);
  }
  return result;
}

function comparePosition(a: LspDiagnostic, b: LspDiagnostic): number {
  const { start: x } = a.range;
  const { start: y } = b.range;
  return x.line - y.line || x.character - y.character;
}
