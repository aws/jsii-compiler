/**
 * Helper routines for use with the jsii compiler
 *
 * These are mostly used for testing, but all projects that need to exercise
 * the JSII compiler to test something need to share this code, so might as
 * well put it in one reusable place.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PackageJson, loadAssemblyFromPath, writeAssembly } from '@jsii/spec';
import * as spec from '@jsii/spec';
import { Compiler, CompilerOptions } from './compiler';
import { Diagnostic, DiagnosticCategory } from './diagnostic';

import { loadProjectInfo, ProjectInfo } from './project-info';
import { formatDiagnostic, JsiiError, posixPath } from './utils';

/**
 * A set of source files for `sourceToAssemblyHelper`, at least containing 'index.ts'
 */
export type MultipleSourceFiles = {
  'index.ts': string;
  [name: string]: string;
};

/**
 * A diagnostic as returned by the helpers. Same as `Diagnostic`, except `file`
 * is typed loosely so results stay assignable to TypeScript 6's `ts.Diagnostic`
 * that callers of these helpers used before TypeScript 7.
 */
export interface HelperDiagnostic extends Diagnostic {
  readonly file: any;
  /** The related information of a jsii diagnostic, typed loosely for the same reason as `file`. */
  readonly relatedInformation?: any[];
}

/**
 * Assembly features supported by this compiler
 */
export const ASSEMBLY_FEATURES_SUPPORTED: spec.JsiiFeature[] = [
  'intersection-types',
  'class-covariant-overrides',
  'interface-member-doc-overrides',
];

/**
 * Compile a piece of source and return the JSII assembly for it
 *
 * Only usable for trivial cases and tests.
 *
 * @param source can either be a single `string` (the content of `index.ts`), or
 *               a map of fileName to content, which *must* include `index.ts`.
 * @param options accepts a callback for historical reasons but really expects to
 *                take an options object.
 */
export async function sourceToAssemblyHelper(
  source: string | MultipleSourceFiles,
  options?: TestCompilationOptions | ((obj: PackageJson) => void),
): Promise<spec.Assembly> {
  const result = await compileJsiiForTest(source, options);
  if (result.type !== 'success') {
    throw new Error('Compilation failed');
  }
  return result.assembly;
}

export type HelperCompilationOut = HelperCompilationResult | HelperCompilationFailure;

/**
 * Successful output of a compilation command (for testing)
 *
 * A better name would have been `HelperCompilationSuccess`, but the name is part of
 * the public API surface, so we keep it like this.
 */
export interface HelperCompilationResult {
  readonly type: 'success';

  /**
   * The generated assembly
   */
  readonly assembly: spec.Assembly;

  /**
   * Generated .js/.d.ts file(s)
   */
  readonly files: Record<string, string>;

  /**
   * The packageInfo used
   */
  readonly packageJson: PackageJson;

  /**
   * Whether to compress the assembly file
   */
  readonly compressAssembly: boolean;

  /**
   * Diagnostics that occurred during compilation
   */
  readonly diagnostics: readonly HelperDiagnostic[];
}

export interface HelperCompilationFailure {
  readonly type: 'failure';

  /**
   * Diagnostics that occurred during compilation
   *
   * Contains at least one error.
   */
  readonly diagnostics: readonly HelperDiagnostic[];
}

/**
 * Compile a piece of source and return the assembly and compiled sources for it
 *
 * Only usable for trivial cases and tests.
 *
 * @param source can either be a single `string` (the content of `index.ts`), or
 *               a map of fileName to content, which *must* include `index.ts`.
 * @param options accepts a callback for historical reasons but really expects to
 *                take an options object.
 */
export async function compileJsiiForTest<O extends TestCompilationOptions>(
  source: string | { 'index.ts': string; [name: string]: string },
  options?: O | ((obj: PackageJson) => void),
  compilerOptions?: Omit<CompilerOptions, 'projectInfo' | 'watch'>,
): Promise<ResultOrSuccess<O>> {
  if (typeof source === 'string') {
    source = { 'index.ts': source };
  }

  // The files are written to a directory, and the compiler builds the project there. This doesn't change the current
  // directory: processes the compiler starts would inherit it, and Windows can't remove a directory that is the
  // current directory of a running process.
  const compilationDirectory = isOptionsObject(options) ? options.compilationDirectory : undefined;
  const dir = compilationDirectory ?? fs.mkdtempSync(path.join(os.tmpdir(), 'jsii'));
  try {
    // The real path, as TypeScript gives the paths of the files (no symlinks, and no 8.3 short names on Windows).
    return await compileInDirectory(fs.realpathSync.native(dir), source, options, compilerOptions);
  } finally {
    if (compilationDirectory == null) {
      fs.rmSync(dir, { force: true, recursive: true });
    }
  }
}

async function compileInDirectory<O extends TestCompilationOptions>(
  dir: string,
  source: { 'index.ts': string; [name: string]: string },
  options?: O | ((obj: PackageJson) => void),
  compilerOptions?: Omit<CompilerOptions, 'projectInfo' | 'watch'>,
): Promise<ResultOrSuccess<O>> {
  for (const [fileName, content] of Object.entries(source)) {
    fs.mkdirSync(path.join(dir, path.dirname(fileName)), { recursive: true });
    fs.writeFileSync(path.join(dir, fileName), content, { encoding: 'utf-8' });
  }
  const { projectInfo, packageJson } = makeProjectInfo(
    dir,
    'index.ts',
    typeof options === 'function'
      ? options
      : (pi) => {
          Object.assign(pi, options?.packageJson ?? options?.projectInfo ?? {});
        },
  );
  const compiler = new Compiler({
    projectInfo,
    ...compilerOptions,
  });
  const emitResult = await compiler.emit();

  const errors = emitResult.diagnostics.filter((d) => d.category === DiagnosticCategory.Error);

  if (typeof options !== 'object' || !options?.captureDiagnostics) {
    for (const error of errors) {
      console.error(formatDiagnostic(error, projectInfo.projectRoot));
      // logDiagnostic() doesn't work out of the box, so console.error() it is.
    }
  }

  if (errors.length > 0 || emitResult.emitSkipped) {
    if (typeof options === 'object' && options?.captureDiagnostics) {
      return {
        type: 'failure',
        diagnostics: emitResult.diagnostics,
      } satisfies HelperCompilationFailure as ResultOrSuccess<O>;
    }
    throw new JsiiError('There were compiler errors');
  }

  const assembly = loadAssemblyFromPath(dir, false, ASSEMBLY_FEATURES_SUPPORTED);
  const files: Record<string, string> = {};
  const read = (fileName: string) => fs.readFileSync(path.join(dir, fileName), { encoding: 'utf-8' });

  // The files are named with `/` separators, as in the source.
  for (const filename of Object.keys(source)) {
    if (filename.endsWith('.d.ts')) {
      // Declaration sources are not emitted. Return them as-is, next to the emitted
      // declarations that import them, so addDependency() installs them too.
      const declFile = projectInfo.tsc?.outDir ? path.posix.join(projectInfo.tsc.outDir, filename) : filename;
      files[declFile] = source[filename];
      continue;
    }

    let jsFile = filename.replace(/\.ts$/, '.js');
    let dtsFile = filename.replace(/\.ts$/, '.d.ts');
    if (projectInfo.tsc?.outDir && filename !== 'README.md') {
      jsFile = path.posix.join(projectInfo.tsc.outDir, jsFile);
      dtsFile = path.posix.join(projectInfo.tsc.outDir, dtsFile);
    }

    files[jsFile] = read(jsFile);
    files[dtsFile] = read(dtsFile);

    const warningsFileName = '.warnings.jsii.js';
    if (fs.existsSync(path.join(dir, warningsFileName))) {
      files[warningsFileName] = read(warningsFileName);
    }
  }

  return {
    type: 'success',
    assembly,
    files,
    packageJson,
    compressAssembly: isOptionsObject(options) && options.compressAssembly ? true : false,
    diagnostics: emitResult.diagnostics,
  } satisfies HelperCompilationResult as ResultOrSuccess<O>;
}

type ResultOrSuccess<O extends TestCompilationOptions> = O['captureDiagnostics'] extends true
  ? HelperCompilationOut
  : HelperCompilationResult;

/**
 * Obtain project info so we can call the compiler
 *
 * Creating this directly in-memory leads to slightly different behavior from calling
 * jsii from the command-line, and I don't want to figure out right now.
 *
 * Most consistent behavior seems to be to write a package.json to disk and
 * then calling the same functions as the CLI would.
 */
function makeProjectInfo(
  dir: string,
  types: string,
  cb?: (obj: PackageJson) => void,
): { projectInfo: ProjectInfo; packageJson: PackageJson } {
  const packageJson: PackageJson = {
    types,
    main: types.replace(/(?:\.d)?\.ts(x?)/, '.js$1'),
    name: 'testpkg', // That's what package.json would tell if we look up...
    version: '0.0.1',
    license: 'Apache-2.0',
    author: { name: 'John Doe' },
    repository: { type: 'git', url: 'https://github.com/aws/jsii.git' },
    jsii: {},
  };

  if (cb) {
    cb(packageJson);
  }

  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify(packageJson, (_: string, v: any) => v, 2),
    'utf-8',
  );

  const projectInfo = loadProjectInfo(path.resolve(dir));
  return { projectInfo, packageJson };
}

export interface TestCompilationOptions {
  /**
   * The directory in which we write and compile the files
   */
  readonly compilationDirectory?: string;

  /**
   * Parts of projectInfo to override (package name etc)
   *
   * @deprecated Prefer using `packageJson` instead.
   */
  readonly projectInfo?: Partial<PackageJson>;

  /**
   * Parts of projectInfo to override (package name etc)
   *
   * @default - Use some default values
   */
  readonly packageJson?: Partial<PackageJson>;

  /**
   * Whether to compress the assembly file.
   *
   * @default false
   */
  readonly compressAssembly?: boolean;

  /**
   * Whether or not to print the diagnostics
   *
   * @default false
   */
  readonly captureDiagnostics?: boolean;
}

function isOptionsObject(
  x: TestCompilationOptions | ((obj: PackageJson) => void) | undefined,
): x is TestCompilationOptions {
  return x ? typeof x === 'object' : false;
}

/**
 * An NPM-ready workspace where we can install test-compile dependencies and compile new assemblies
 */
export class TestWorkspace {
  /**
   * Create a new workspace.
   *
   * Creates a temporary directory, don't forget to call cleanUp
   */
  public static create(): TestWorkspace {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsii-testworkspace'));
    fs.mkdirSync(tmpDir, { recursive: true });
    return new TestWorkspace(tmpDir);
  }

  /**
   * Execute a block with a temporary workspace
   */
  public static async withWorkspace<A>(block: (ws: TestWorkspace) => A | Promise<A>): Promise<A> {
    const ws = TestWorkspace.create();
    try {
      return await block(ws);
    } finally {
      ws.cleanup();
    }
  }

  private readonly installed = new Set<string>();

  private constructor(public readonly rootDirectory: string) {}

  /**
   * Add a test-compiled jsii assembly as a dependency
   */
  public addDependency(dependencyAssembly: HelperCompilationOut) {
    if (dependencyAssembly.type !== 'success') {
      throw new JsiiError('Cannot add dependency: assembly compilation failed');
    }

    if (this.installed.has(dependencyAssembly.assembly.name)) {
      throw new JsiiError(
        `A dependency with name '${dependencyAssembly.assembly.name}' was already installed. Give one a different name.`,
      );
    }
    this.installed.add(dependencyAssembly.assembly.name);

    // The following is silly, however: the helper has compiled the given source to
    // an assembly, and output files, and then removed their traces from disk.
    // We need those files back on disk, so write them back out again.
    //
    // We will drop them in 'node_modules/<name>' so they can be imported
    // as if they were installed.
    const modDir = path.join(this.rootDirectory, 'node_modules', dependencyAssembly.assembly.name);
    fs.mkdirSync(modDir, { recursive: true });

    writeAssembly(modDir, dependencyAssembly.assembly, {
      compress: dependencyAssembly.compressAssembly,
    });
    fs.writeFileSync(
      path.join(modDir, 'package.json'),
      JSON.stringify(dependencyAssembly.packageJson, null, 2),
      'utf-8',
    );

    for (const [fileName, fileContents] of Object.entries(dependencyAssembly.files)) {
      fs.mkdirSync(path.dirname(path.join(modDir, fileName)), {
        recursive: true,
      });
      fs.writeFileSync(path.join(modDir, fileName), fileContents);
    }
  }

  public dependencyDir(name: string) {
    if (!this.installed.has(name)) {
      throw new JsiiError(`No dependency with name '${name}' has been installed`);
    }
    return path.join(this.rootDirectory, 'node_modules', name);
  }

  public cleanup() {
    fs.rmSync(this.rootDirectory, { force: true, recursive: true });
  }
}

// Alias for backwards compatibility
export type PackageInfo = PackageJson;

/**
 * TSConfig paths can either be relative to the project or absolute.
 * This function normalizes paths to be relative to the provided root.
 * After normalization, code using these paths can be much simpler.
 *
 * @param root the project root
 * @param pathToNormalize the path to normalize, might be empty
 */
export function normalizeConfigPath(root: string, pathToNormalize?: string): string | undefined {
  if (pathToNormalize == null || !path.isAbsolute(pathToNormalize)) {
    return pathToNormalize;
  }
  return posixPath(path.relative(root, pathToNormalize));
}
