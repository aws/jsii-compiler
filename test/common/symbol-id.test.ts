import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Checker, Symbol as TypeScriptSymbol } from '#typescript/sync';

import { compileJsiiForTest, normalizePath, symbolIdentifier } from '../../src';
import { mapInOrder } from '../../src/async-iteration';
import { loadTypeScriptApi } from '../../src/compiler-host';

let tmpDir: string;
let api: any;

beforeEach(() => {
  // realpath, because TypeScript reports canonical paths
  tmpDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jsii-symbol-id-')));
});

afterEach(async () => {
  await api?.close();
  api = undefined;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

interface Project {
  readonly checker: Checker;
  /** The source files, by their path relative to the project, with `/` separators. */
  readonly sources: Record<string, any>;
}

/**
 * Write the given files into the temporary directory and open a TypeScript 7 program for them.
 */
async function createProject(files: Record<string, string>): Promise<Project> {
  const names = Object.keys(files).map((name) => {
    const fullPath = path.join(tmpDir, name);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, files[name]);
    return name;
  });
  const tsconfig = path.join(tmpDir, 'tsconfig.json');
  fs.writeFileSync(
    tsconfig,
    JSON.stringify({
      compilerOptions: { target: 'es2022', module: 'node20', noLib: true, types: [] },
      include: ['**/*.ts'],
    }),
  );

  api = new (loadTypeScriptApi().API)({ cwd: tmpDir });
  const { program, checker } = (await api.createSnapshot({ openProjects: [tsconfig] })).getConfiguredProject(tsconfig);
  const sources = Object.fromEntries(
    await mapInOrder(
      names.filter((n) => n.endsWith('.ts')),
      async (n) => [n, await program.getSourceFile(path.join(tmpDir, n))],
    ),
  );
  return { checker, sources };
}

function symbolOf(project: Project, file: string, name: string): TypeScriptSymbol {
  const exports = project.checker.getExportsOfModule(project.checker.getSymbolAtLocation(project.sources[file])!);
  return exports.find((s) => s.name === name)!;
}

describe('symbolIdentifier', () => {
  test('returns undefined without a symbol', async () => {
    const project = await createProject({ 'package.json': '{}', 'index.ts': 'export class Foo {}' });

    expect(symbolIdentifier(project.checker, undefined)).toBeUndefined();
  });

  test('identifies a type by its source file and name', async () => {
    const project = await createProject({ 'package.json': '{}', 'lib/index.ts': 'export class Foo {}' });

    expect(symbolIdentifier(project.checker, symbolOf(project, 'lib/index.ts', 'Foo'))).toBe('lib/index:Foo');
  });

  test('is exported by the "jsii/common" entry point of the package', async () => {
    // package.json exports it there, so that tools can use it without loading the whole compiler.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const common: typeof import('../../src/common') = require('jsii/common');
    const project = await createProject({ 'package.json': '{}', 'lib/index.ts': 'export class Foo {}' });

    expect(common.symbolIdentifier(project.checker, symbolOf(project, 'lib/index.ts', 'Foo'))).toBe('lib/index:Foo');
  });

  test('identifies members with a # separator', async () => {
    const project = await createProject({
      'package.json': '{}',
      'index.ts': 'export class Foo { public bar(): void {} public baz = 1; }\nexport enum Color { Red }',
    });
    const foo = symbolOf(project, 'index.ts', 'Foo');
    const color = symbolOf(project, 'index.ts', 'Color');

    expect(symbolIdentifier(project.checker, foo.getMembers().get('bar' as any))).toBe('index:Foo#bar');
    expect(symbolIdentifier(project.checker, foo.getMembers().get('baz' as any))).toBe('index:Foo#baz');
    expect(symbolIdentifier(project.checker, color.getExports().get('Red' as any))).toBe('index:Color#Red');
  });

  test('resolves aliases to the symbol they refer to', async () => {
    const project = await createProject({
      'package.json': '{}',
      'original.ts': 'export class Original {}',
      'index.ts': 'export { Original as Renamed } from "./original";',
    });

    const alias = symbolOf(project, 'index.ts', 'Renamed');
    // eslint-disable-next-line no-bitwise
    expect(alias.flags & loadTypeScriptApi().SymbolFlags.Alias).not.toBe(0);
    expect(symbolIdentifier(project.checker, alias)).toBe('original:Original');
  });

  test('returns undefined when the symbol does not have a module-qualified name', async () => {
    const project = await createProject({
      'package.json': '{}',
      'index.ts': 'export function f() { class Local {} return Local; }',
    });
    const fn = project.sources['index.ts'].statements[0];
    const localClass = fn.body.statements[0];
    const sym = project.checker.getSymbolAtLocation(localClass.name)!;

    expect(symbolIdentifier(project.checker, sym)).toBeUndefined();
  });

  test('returns undefined when the file is not inside a package', async () => {
    // No package.json is written, and none exists above the OS temp directory.
    const project = await createProject({ 'index.ts': 'export class Foo {}' });

    expect(symbolIdentifier(project.checker, symbolOf(project, 'index.ts', 'Foo'))).toBeUndefined();
  });

  test('strips the jsii outdir prefix from the source path', async () => {
    const project = await createProject({
      'package.json': JSON.stringify({ jsii: { outdir: 'dist' } }),
      'dist/lib/index.ts': 'export class Foo {}',
    });

    expect(symbolIdentifier(project.checker, symbolOf(project, 'dist/lib/index.ts', 'Foo'))).toBe('lib/index:Foo');
  });

  test('maps compiled output paths back to the source directory using the assembly metadata', async () => {
    const project = await createProject({
      'package.json': '{}',
      'dist/lib/index.ts': 'export class Foo {}',
    });
    const assembly = await withMetadata({ tscRootDir: 'src', tscOutDir: 'dist' });

    expect(symbolIdentifier(project.checker, symbolOf(project, 'dist/lib/index.ts', 'Foo'), { assembly })).toBe(
      'src/lib/index:Foo',
    );
  });

  test('prefers the tsc configuration in package.json over assembly metadata', async () => {
    const project = await createProject({
      'package.json': JSON.stringify({ jsii: { tsc: { rootDir: 'ts', outDir: 'js' } } }),
      'js/index.ts': 'export class Foo {}',
    });
    const assembly = await withMetadata({ tscRootDir: 'src', tscOutDir: 'dist' });

    expect(symbolIdentifier(project.checker, symbolOf(project, 'js/index.ts', 'Foo'), { assembly })).toBe(
      'ts/index:Foo',
    );
  });

  test('strips the .d.ts extension', async () => {
    const project = await createProject({
      'package.json': '{}',
      'index.d.ts': 'export declare class Foo {}',
    });

    expect(symbolIdentifier(project.checker, symbolOf(project, 'index.d.ts', 'Foo'))).toBe('index:Foo');
  });
});

describe('normalizePath', () => {
  test('returns the path unchanged if rootDir or outDir is not provided', () => {
    expect(normalizePath('dist/lib/index', undefined, 'dist')).toBe('dist/lib/index');
    expect(normalizePath('dist/lib/index', 'src', undefined)).toBe('dist/lib/index');
  });

  test('replaces the outDir with the rootDir', () => {
    expect(normalizePath('dist/lib/index', 'src', 'dist')).toBe('src/lib/index');
  });

  test('handles multi-segment and trailing-slash directories', () => {
    expect(normalizePath('out/js/lib/index', 'ts/', 'out/js/')).toBe('ts/lib/index');
  });

  test('leaves paths that are not under the outDir alone', () => {
    expect(normalizePath('lib/index', 'src', 'dist')).toBe('lib/index');
  });

  test('prefixes the rootDir when the outDir is "."', () => {
    expect(normalizePath('lib/index', 'src', '.')).toBe('src/lib/index');
  });

  test('drops the rootDir prefix when the rootDir is "."', () => {
    expect(normalizePath('dist/lib/index', '.', 'dist')).toBe('lib/index');
  });
});

/** An assembly that was produced by the compiler, whose metadata is replaced. */
async function withMetadata(metadata: Record<string, unknown>) {
  return { ...(await compileJsiiForTest('export class Foo {}')).assembly, metadata };
}
