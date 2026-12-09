/*
 * ---------------------------------------------------------------------------
 * Runs the checks of jsii for one project, as the language server needs them:
 * the assembler and the validator, with no emit and no file written. One
 * TypeScript 7 process and its snapshot stay open between the runs, and the
 * unsaved text of the editor is given to them as an overlay over the disk.
 * ---------------------------------------------------------------------------
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import { Assembler } from '../assembler';
import { loadReadme, outputLayout } from '../compiler';
import { CompilerHost } from '../compiler-host';
import { configureCategories } from '../jsii-diagnostic';
import { loadProjectInfo, ProjectInfo } from '../project-info';
import { isSilenced } from '../warnings';
import { JsiiDiagnosticsByUri, LspDiagnostic, toLspDiagnostic } from './lsp-protocol';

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

  private constructor(
    private readonly projectRoot: string,
    private readonly projectInfo: ProjectInfo,
    private readonly host: CompilerHost,
    private readonly generatedTsconfig: boolean,
  ) {}

  /**
   * Check the project as it is with `overlay` (the text of the open files, by file name) on top of the disk, and give
   * the diagnostics of jsii by the URI of their files. `changed` are the files whose text changed since the last run.
   */
  public check(overlay: Readonly<Record<string, string>>, changed: readonly string[]): JsiiDiagnosticsByUri {
    if (changed.length > 0) {
      this.host.update(overlay, changed);
    }
    const project = this.host.getProject();
    const layout = outputLayout(
      { projectRoot: this.projectRoot, projectInfo: this.projectInfo, generatedTsconfig: this.generatedTsconfig },
      project,
    );
    if (!project.program.getSourceFile(layout.entry)) {
      // TypeScript reports the missing entry point itself.
      return new Map();
    }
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
    });
    try {
      assembler.assemble();
    } catch {
      // A failure of the assembler is not a diagnostic for a file. The ones it reported before are still given.
    }
    const byUri = new Map<string, LspDiagnostic[]>();
    for (const diagnostic of assembler.diagnostics.filter((d) => !isSilenced(d))) {
      const converted = toLspDiagnostic(diagnostic);
      if (converted != null) {
        byUri.set(converted.uri, [...(byUri.get(converted.uri) ?? []), converted.diagnostic]);
      }
    }
    return byUri;
  }

  public close(): void {
    this.host.close();
  }
}
