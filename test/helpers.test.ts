import * as fs from 'node:fs';
import * as path from 'node:path';

import { compileJsiiForTest, normalizeConfigPath, sourceToAssemblyHelper, TestWorkspace } from '../src';
import { captureOutput } from './output-helpers';

describe('sourceToAssemblyHelper', () => {
  test('returns the assembly of the compiled source', async () => {
    const assembly = await sourceToAssemblyHelper('export class Klass {}');

    expect(Object.keys(assembly.types ?? {})).toEqual(['testpkg.Klass']);
  });

  test('accepts a callback to modify the package.json', async () => {
    const assembly = await sourceToAssemblyHelper('export class Klass {}', (pkg) => {
      pkg.name = 'renamed';
    });

    expect(assembly.name).toBe('renamed');
    expect(Object.keys(assembly.types ?? {})).toEqual(['renamed.Klass']);
  });

  test('fails when compilation fails and diagnostics are captured', async () => {
    await expect(async () =>
      sourceToAssemblyHelper('export class Klass extends Missing {}', { captureDiagnostics: true }),
    ).rejects.toThrow('Compilation failed');
  });
});

describe('compileJsiiForTest', () => {
  test('logs errors to the console and throws when diagnostics are not captured', async () => {
    const { output } = await captureOutput(
      async () =>
        expect(async () => compileJsiiForTest('export class Klass extends Missing {}')).rejects.toThrow(
          'There were compiler errors',
        ),
      'error',
    );

    expect(output).toContain("Cannot find name 'Missing'");
  });

  test('returns a failure with the diagnostics when they are captured', async () => {
    const result = await compileJsiiForTest('export class Klass extends Missing {}', { captureDiagnostics: true });

    expect(result.type).toBe('failure');
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ messageText: "Cannot find name 'Missing'." }));
  });

  test('returns the generated files, including those under the configured outDir', async () => {
    const result = await compileJsiiForTest('export class Klass {}', {
      packageJson: {
        main: 'lib/index.js',
        types: 'lib/index.d.ts',
        jsii: { tsc: { outDir: 'lib', rootDir: '.' } },
      },
    });

    expect(Object.keys(result.files).sort()).toEqual(['lib/index.d.ts', 'lib/index.js']);
  });

  test('compiles in the requested directory and marks the assembly as compressed on request', async () => {
    await TestWorkspace.withWorkspace(async (workspace) => {
      const result = await compileJsiiForTest('export class Klass {}', {
        compilationDirectory: workspace.rootDirectory,
        compressAssembly: true,
      });

      expect(result.compressAssembly).toBe(true);
      expect(fs.existsSync(`${workspace.rootDirectory}/.jsii`)).toBe(true);
    });
  });

  test('skips declaration sources, which have no emitted files, in a passing build', async () => {
    await TestWorkspace.withWorkspace(async (workspace) => {
      const result = await compileJsiiForTest(
        {
          'dep.d.ts': 'export interface IDep { readonly value: string; }',
          'index.ts':
            "import type { IDep } from './dep';\nconst dep: IDep | undefined = undefined;\nexport class Klass { public readonly hasDep = dep !== undefined; }",
        },
        { compilationDirectory: workspace.rootDirectory },
      );

      expect(result.type).toBe('success');
      expect(result.assembly.types).toBeDefined();
      expect(result.files['dep.d.ts']).toBe('export interface IDep { readonly value: string; }');
    });
  });
});

describe('TestWorkspace', () => {
  test('refuses to add a dependency that failed to compile', async () =>
    TestWorkspace.withWorkspace(async (workspace) => {
      const failure = await compileJsiiForTest('export class Klass extends Missing {}', { captureDiagnostics: true });

      expect(() => workspace.addDependency(failure)).toThrow('Cannot add dependency: assembly compilation failed');
    }));

  test('refuses to add the same dependency twice', async () =>
    TestWorkspace.withWorkspace(async (workspace) => {
      const dependency = await compileJsiiForTest('export class Klass {}', { packageJson: { name: 'dependency' } });
      workspace.addDependency(dependency);

      expect(() => workspace.addDependency(dependency)).toThrow(
        "A dependency with name 'dependency' was already installed. Give one a different name.",
      );
    }));

  test('locates the directory of an installed dependency', async () =>
    TestWorkspace.withWorkspace(async (workspace) => {
      workspace.addDependency(
        await compileJsiiForTest('export class Klass {}', { packageJson: { name: 'dependency' } }),
      );

      expect(workspace.dependencyDir('dependency')).toBe(
        path.join(workspace.rootDirectory, 'node_modules', 'dependency'),
      );
    }));

  test('fails to locate a dependency that was not installed', async () =>
    TestWorkspace.withWorkspace((workspace) => {
      expect(() => workspace.dependencyDir('missing')).toThrow("No dependency with name 'missing' has been installed");
    }));

  test('cleans up its root directory', () => {
    const workspace = TestWorkspace.create();
    expect(fs.existsSync(workspace.rootDirectory)).toBe(true);

    workspace.cleanup();

    expect(fs.existsSync(workspace.rootDirectory)).toBe(false);
  });

  test('withWorkspace cleans up even when the block throws', async () => {
    let rootDirectory: string | undefined;

    await expect(async () =>
      TestWorkspace.withWorkspace((workspace) => {
        rootDirectory = workspace.rootDirectory;
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    expect(fs.existsSync(rootDirectory!)).toBe(false);
  });
});

describe('normalizeConfigPath', () => {
  test('keeps undefined and relative paths as they are', () => {
    expect(normalizeConfigPath('/project', undefined)).toBeUndefined();
    expect(normalizeConfigPath('/project', 'lib')).toBe('lib');
  });

  test('makes absolute paths relative to the root', () => {
    expect(normalizeConfigPath('/project', '/project/lib/sub')).toBe('lib/sub');
  });
});
