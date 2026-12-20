import * as fs from 'node:fs';
import * as path from 'node:path';
import { compileJsiiForTest, TestWorkspace } from '../src';
import { captureOutput } from './output-helpers';

/**
 * The compiler reads the project's `package.json` before it compiles anything. These tests compile a small project
 * with a modified `package.json` and check what comes out (or the error the user gets).
 */

type Overrides = Record<string, unknown>;

/**
 * Compiles a trivial project in a fresh workspace, with `overrides` merged into the default `package.json`.
 * An override with the value `undefined` removes the attribute.
 */
async function compileWith(overrides: Overrides, prepare?: (ws: TestWorkspace) => void | Promise<void>) {
  return TestWorkspace.withWorkspace(async (ws) => {
    await prepare?.(ws);
    return compileJsiiForTest('export class Klass {}', {
      compilationDirectory: ws.rootDirectory,
      packageJson: overrides as any,
    });
  });
}

const DEPENDS_ON_IT = { dependencies: { dependency: '*' }, peerDependencies: { dependency: '*' } };

async function installDependency(ws: TestWorkspace) {
  ws.addDependency(await compileJsiiForTest('export class Foreign {}', { packageJson: { name: 'dependency' } }));
}

describe('package.json validation', () => {
  test.each(['name', 'version', 'author', 'repository', 'main', 'jsii'])(
    'rejects a missing "%s" attribute',
    async (attribute) => {
      await expect(async () => compileWith({ [attribute]: undefined })).rejects.toThrow(
        `The "package.json" file must specify the "${attribute}" attribute`,
      );
    },
  );

  test('rejects a missing license', async () => {
    await expect(async () => compileWith({ license: undefined })).rejects.toThrow(/No "license" was specified/);
  });

  test('accepts the license "UNLICENSED"', async () => {
    expect((await compileWith({ license: 'UNLICENSED' })).assembly.license).toBe('UNLICENSED');
  });

  test('rejects a "repository" without a URL', async () => {
    await expect(async () => compileWith({ repository: { type: 'git' } })).rejects.toThrow(
      'must specify the "repository.url" attribute',
    );
  });

  test('rejects an author without a name', async () => {
    await expect(async () => compileWith({ author: { url: 'https://aws.amazon.com' } })).rejects.toThrow(
      'must specify the "author.name" attribute',
    );
  });

  test('accepts "author" and "repository" in their string forms', async () => {
    const { assembly } = await compileWith({
      author: 'Jane Doe <jane@amazon.com> (https://aws.amazon.com)',
      repository: 'aws/jsii-compiler',
    });

    expect(assembly.author).toEqual({
      name: 'Jane Doe',
      email: 'jane@amazon.com',
      url: 'https://aws.amazon.com',
      roles: ['author'],
    });
    expect(assembly.repository).toEqual({ type: 'git', url: 'https://github.com/aws/jsii-compiler.git' });
  });

  test('rejects a malformed "author" string', async () => {
    await expect(async () => compileWith({ author: '' })).rejects.toThrow(/Invalid stringified "person" value/);
  });

  test('keeps contributors, with the role "contributor"', async () => {
    const { assembly } = await compileWith({ contributors: [{ name: 'foo', email: 'nobody@amazon.com' }] });

    expect(assembly.contributors).toEqual([{ name: 'foo', email: 'nobody@amazon.com', roles: ['contributor'] }]);
  });

  describe('repository type', () => {
    test('is guessed from the URL scheme when absent', async () => {
      expect((await compileWith({ repository: { url: 'svn://aws.amazon.com/repo' } })).assembly.repository?.type).toBe(
        'svn',
      );
    });

    test('is "git" when the URL ends in ".git"', async () => {
      expect(
        (await compileWith({ repository: { url: 'https://github.com/aws/jsii-compiler.git' } })).assembly.repository
          ?.type,
      ).toBe('git');
    });

    test.each(['http', 'https'])('cannot be guessed from a plain %s URL', async (scheme) => {
      await expect(async () =>
        compileWith({ repository: { url: `${scheme}://github.com/aws/jsii-compiler` } }),
      ).rejects.toThrow(/must specify the "repository.type" attribute/);
    });

    test('cannot be guessed from a URL without a scheme', async () => {
      await expect(async () => compileWith({ repository: { url: 'github.com/aws/jsii-compiler' } })).rejects.toThrow(
        /must specify the "repository.type" attribute \(could not guess from github\.com\/aws\/jsii-compiler\)/,
      );
    });
  });

  describe('stability', () => {
    test('is "deprecated" when only "deprecated" is set', async () => {
      expect((await compileWith({ deprecated: 'use something else' })).assembly.docs?.stability).toBe('deprecated');
    });

    test('warns when "deprecated" is set but the stability is not "deprecated"', async () => {
      const { result, output } = await captureOutput(
        async () => compileWith({ deprecated: 'use something else', stability: 'stable' }),
        'warn',
      );

      expect(result.assembly.docs?.stability).toBe('stable');
      expect(output).toContain('Package is deprecated (use something else)');
    });

    test('rejects an unknown stability', async () => {
      await expect(async () => compileWith({ stability: 'rock-solid' })).rejects.toThrow(
        /Invalid stability "rock-solid"/,
      );
    });

    test('is not set when neither "stability" nor "deprecated" is set', async () => {
      expect((await compileWith({})).assembly.docs?.stability).toBeUndefined();
    });
  });

  describe('jsii.versionFormat', () => {
    test('rejects an unknown format', async () => {
      await expect(async () => compileWith({ jsii: { versionFormat: 'long' } })).rejects.toThrow(
        /Invalid jsii.versionFormat "long"/,
      );
    });
  });

  test('rejects an invalid jsii.validateTsconfig rule set', async () => {
    await expect(async () => compileWith({ jsii: { validateTsconfig: 'paranoid' } })).rejects.toThrow(
      /Invalid validateTsconfig "paranoid"/,
    );
  });
});

describe('dependencies', () => {
  test('are recorded in the assembly, with their own dependencies', async () => {
    const { assembly } = await compileWith(DEPENDS_ON_IT, installDependency);

    expect(assembly.dependencies).toEqual({ dependency: '*' });
    expect(assembly.dependencyClosure).toEqual({ dependency: { targets: { js: { npm: 'dependency' } } } });
  });

  test.each(['bundleDependencies', 'bundledDependencies'])('can be bundled with "%s"', async (attribute) => {
    const { assembly } = await compileWith(
      { dependencies: { dependency: '*' }, [attribute]: ['dependency'] },
      installDependency,
    );

    expect(assembly.bundled).toEqual({ dependency: '*' });
  });

  test('rejects an un-declared dependency in bundleDependencies', async () => {
    await expect(async () => compileWith({ bundleDependencies: ['dependency'] }, installDependency)).rejects.toThrow(
      /not declared in "dependencies"/i,
    );
  });

  test('rejects a bundled dependency that is also a peer dependency', async () => {
    await expect(async () =>
      compileWith({ ...DEPENDS_ON_IT, bundleDependencies: ['dependency'] }, installDependency),
    ).rejects.toThrow('has "dependency" in "bundleDependencies", and also in "peerDependencies"');
  });

  test('rejects a dependency for which no jsii assembly can be found', async () => {
    await expect(async () =>
      compileWith({
        dependencies: { 'not-installed': '^1.0.0' },
        peerDependencies: { 'not-installed': '^1.0.0' },
      }),
    ).rejects.toThrow(/Unable to locate jsii assembly for "not-installed"/);
  });

  describe('local "file:" dependencies', () => {
    async function withLocalPackage(ws: TestWorkspace, assembly: boolean, assemblyVersion = '1.2.3') {
      const dependency = await compileJsiiForTest('export class Foreign {}', {
        packageJson: { name: 'jsii-test-local' },
      });
      const dir = path.join(ws.rootDirectory, 'local');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'jsii-test-local', version: '1.2.3' }));
      if (assembly) {
        fs.writeFileSync(path.join(dir, '.jsii'), JSON.stringify({ ...dependency.assembly, version: assemblyVersion }));
      }
    }
    const LOCAL = { 'jsii-test-local': 'file:./local' };

    // https://github.com/aws/jsii-compiler/issues/2946
    test('are found and pass the version check against the local package version', async () => {
      const { assembly } = await compileWith({ dependencies: LOCAL, peerDependencies: LOCAL }, async (ws) =>
        withLocalPackage(ws, true),
      );
      expect(assembly.dependencies).toEqual(LOCAL);
      expect(assembly.dependencyClosure).toHaveProperty(['jsii-test-local']);
    });

    test('fail the version check when the assembly does not match the local package version', async () => {
      await expect(async () =>
        compileWith({ dependencies: LOCAL, peerDependencies: LOCAL }, async (ws) =>
          withLocalPackage(ws, true, '2.0.0'),
        ),
      ).rejects.toThrow(
        /Declared dependency on version file:\.\/local of jsii-test-local, but version 2\.0\.0 was found/,
      );
    });

    test('are rejected when the local package has no assembly', async () => {
      await expect(async () =>
        compileWith({ dependencies: LOCAL, peerDependencies: LOCAL }, async (ws) => withLocalPackage(ws, false)),
      ).rejects.toThrow(/Expected to find .jsii file in .*local/);
    });
  });
});

describe('license', () => {
  test.each(['LicenseRef-Proprietary', 'LicenseRef-acme.license-1.0'])('accepts the license %s', async (license) => {
    expect((await compileWith({ license })).assembly.license).toBe(license);
  });

  test.each([
    'Not an SPDX licence ID',
    'SEE LICENSE IN LICENSE',
    'UNLICENCED',
    'unlicensed',
    'LicenseRef-',
    'LicenseRef-not valid',
    'licenseref-Proprietary',
    'DocumentRef-spdx:LicenseRef-Proprietary',
  ])('rejects the license %j', async (license) => {
    await expect(async () => compileWith({ license })).rejects.toThrow(/invalid license identifier/i);
  });
});

describe('versions of dependencies', () => {
  test('rejects a dependency whose installed version is not in the declared range', async () => {
    await expect(async () =>
      compileWith(
        { dependencies: { dependency: '^1.2.5' }, peerDependencies: { dependency: '^1.2.5' } },
        installDependency,
      ),
    ).rejects.toThrow(/Declared dependency on version \^1\.2\.5 of dependency, but version 0\.0\.1 was found/);
  });

  test('a dependency whose assembly is compressed is found', async () => {
    const { assembly } = await compileWith(DEPENDS_ON_IT, async (ws) =>
      ws.addDependency(
        await compileJsiiForTest('export class Foreign {}', {
          packageJson: { name: 'dependency' },
          compressAssembly: true,
        }),
      ),
    );

    expect(assembly.dependencies).toEqual({ dependency: '*' });
  });
});

describe('jsii.targets', () => {
  test.each([
    ['Go packageName', { go: { moduleName: 'asdf', packageName: 'as-df' } }],
    ['.NET namespace', { dotnet: { namespace: 'a-x', packageId: 'asdf' } }],
    ['Java package', { java: { package: 'as-df', maven: { artifactId: 'asdf', groupId: 'asdf' } } }],
    ['Python module', { python: { module: 'as-df', distName: 'as-df' } }],
  ])('rejects a %s that is not an identifier', async (_name, targets) => {
    await expect(async () => compileWith({ jsii: { targets } })).rejects.toThrow(/contains non-identifier characters/);
  });

  test.each(['com.amazonaws.class', 'com.amazonaws.1abc'])(
    'rejects a Java package with a component that is not a Java identifier (%s)',
    async (pkg) => {
      await expect(async () =>
        compileWith({
          jsii: { targets: { java: { package: pkg, maven: { artifactId: 'asdf', groupId: 'asdf' } } } },
        }),
      ).rejects.toThrow(/not a valid Java identifier/);
    },
  );
});

describe('jsii.validateTsconfig', () => {
  test.each(['', ' ', 'definitely-invalid1234'])('rejects the rule set "%s"', async (ruleSet) => {
    await expect(async () => compileWith({ jsii: { validateTsconfig: ruleSet } })).rejects.toThrow(
      /Invalid validateTsconfig/,
    );
  });
});
