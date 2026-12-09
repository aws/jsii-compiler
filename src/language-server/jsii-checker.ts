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

import { Assembler, ReusedTypes } from '../assembler';
import { loadReadme, outputLayout } from '../compiler';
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
  RunResult,
  sameTypeFiles,
  typesInFiles,
} from './reuse';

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
    configureCategories(projectInfo.diagnostics ?? {});
    const tsconfigFileName = 'tsconfig.json';
    const generatedTsconfig = fs
      .readFileSync(path.join(projectRoot, tsconfigFileName), 'utf8')
      .includes('_generated_by_jsii_');
    return new JsiiChecker(
      projectRoot,
      projectInfo,
      CompilerHost.open(projectRoot, tsconfigFileName),
      generatedTsconfig,
    );
  }

  /** What the last run found, when it assembled the whole project. The next run keeps what an edit cannot change. */
  private last: Run | undefined;

  private constructor(
    private readonly projectRoot: string,
    private readonly projectInfo: ProjectInfo,
    private readonly host: CompilerHost,
    private readonly generatedTsconfig: boolean,
  ) {}

  /**
   * Check the project as it is with `overlay` (the text of the open files, by file name) on top of the disk, and give
   * the diagnostics of jsii by the URI of their files. `changed` are the files whose text changed since the last run.
   * After an edit, only the files the edit can change are checked again, and the result is the same as a full pass.
   */
  public check(overlay: Readonly<Record<string, string>>, changed: readonly string[]): JsiiDiagnosticsByUri {
    const last = this.last;
    if (last != null && changed.length === 0) {
      return byUri(last.diagnostics);
    }
    const textBefore = last != null ? this.textOutsideTypes(last, changed) : [];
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
      (last != null ? this.partialRun(project, layout, last, changed, textBefore) : undefined) ??
      this.run(project, layout);
    this.last = run.assembled ? run : undefined;
    return byUri(run.diagnostics);
  }

  /**
   * Check again only the files that the edit of `changed` can change, and keep the rest of `last`. Gives `undefined`
   * when that is not the same as a full pass: when the edit changed more than the jsii types of the edited files (their
   * list, or the text around them), or when this run validates the assembly and the last one did not.
   */
  private partialRun(
    project: TypeScriptProject,
    layout: ReturnType<typeof outputLayout>,
    last: Run,
    changed: readonly string[],
    textBefore: readonly string[],
  ): Run | undefined {
    const revisitFiles = filesToRevisit(last, changed);
    if (revisitFiles == null) {
      return undefined;
    }
    const partial = this.run(project, layout, {
      types: last.types,
      revisit: new Set(typesInFiles(last, revisitFiles)),
      errorsElsewhere: hasErrorsOutside(last, revisitFiles),
    });
    const sameAsFullPass =
      partial.assembled &&
      (last.validated || !partial.validated) &&
      sameTypeFiles(partial, last) &&
      JSON.stringify(textBefore) === JSON.stringify(this.textOutsideTypes(partial, changed));
    return sameAsFullPass ? { ...partial, diagnostics: mergeDiagnostics(last, partial, revisitFiles) } : undefined;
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
      stripDeprecated: !!(this.projectInfo.packageJson as any)['cdk-build']?.stripDeprecated,
      tscRootDir: layout.tscRootDir,
      tscOutDir: layout.tscOutDir,
      readme: loadReadme(this.projectRoot),
      // TypeScript reports its own errors in the editor, so the assembler does not repeat the ones it can see.
      hasTypeScriptErrors: () => true,
      reuse,
    });
    let types: spec.Assembly['types'];
    try {
      types = assembler.assemble().types;
    } catch {
      // A failure of the assembler is not a diagnostic for a file. The ones it reported before are still given.
    }
    const { fileOfType, typeStarts } = typeLocations(assembler.typeDeclarations());
    return {
      assembled: types != null,
      validated: !assembler.typeModelFailed,
      types: types ?? {},
      fileOfType,
      typeStarts,
      diagnostics: assembler.diagnostics
        .filter((d) => !isSilenced(d))
        .map((d) => checkedDiagnostic(assembler, d, fileOfType)),
    };
  }

  /**
   * The text of each of `files` outside the declarations of its jsii types and its imports. Another file can depend
   * on that text (a type alias, a base class that is not exported), so a partial run is only right when it is the same.
   */
  private textOutsideTypes(run: Run, files: readonly string[]): string[] {
    const { SyntaxKind } = this.host.ts;
    const program = this.host.getProject().program;
    return files.map((file) => {
      const sourceFile = program.getSourceFile(file);
      const typeStarts = run.typeStarts.get(file);
      return (sourceFile?.statements ?? [])
        .filter((s: any) => s.kind !== SyntaxKind.ImportDeclaration && !typeStarts?.has(s.pos))
        .map((s: any) => sourceFile.text.slice(s.pos, s.end))
        .join('\n');
    });
  }

  public close(): void {
    this.host.close();
  }
}

interface Run extends RunResult {
  /** Whether the assembler finished. */
  readonly assembled: boolean;
  /** Where the declarations of the jsii types start in each file. */
  readonly typeStarts: ReadonlyMap<string, ReadonlySet<number>>;
}

/** The file of each type, and where the declarations of the types start in each file. */
function typeLocations(declarations: ReadonlyMap<string, any>) {
  const fileOfType = new Map<string, string>();
  const typeStarts = new Map<string, Set<number>>();
  for (const [fqn, decl] of declarations) {
    const file: string = decl.getSourceFile().fileName;
    fileOfType.set(fqn, file);
    typeStarts.set(file, (typeStarts.get(file) ?? new Set()).add(decl.pos));
  }
  return { fileOfType, typeStarts };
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
