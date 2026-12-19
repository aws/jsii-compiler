import * as fs from 'node:fs';
import * as path from 'node:path';
import * as spec from '@jsii/spec';

import { compileJsiiForTest, TestWorkspace } from '../../src/helpers';
import { compileJsiiForDiagnostics } from '../compiler-helpers';

const DEPENDENCY_SOURCE = `
  export class Foreign {
    public hello(): number {
      return 1;
    }
  }
`;
const DEPENDS_ON_IT = { dependencies: { dependency: '*' }, peerDependencies: { dependency: '*' } };
const USES_FOREIGN = `
  import { Foreign } from 'dependency';
  export class Klass {
    public foreign(): Foreign {
      return new Foreign();
    }
  }
`;

describe('dependencyClosure', () => {
  test('lists the dependencies that have targets', async () =>
    TestWorkspace.withWorkspace(async (ws) => {
      ws.addDependency(await compileJsiiForTest(DEPENDENCY_SOURCE, { packageJson: { name: 'dependency' } }));

      const result = await compileJsiiForTest(USES_FOREIGN, {
        compilationDirectory: ws.rootDirectory,
        packageJson: DEPENDS_ON_IT,
      });

      expect(result.assembly.dependencies).toEqual({ dependency: '*' });
      expect(result.assembly.dependencyClosure).toEqual({ dependency: { targets: { js: { npm: 'dependency' } } } });
    }));

  test('leaves out a dependency that has no targets', async () =>
    TestWorkspace.withWorkspace(async (ws) => {
      ws.addDependency(await compileJsiiForTest(DEPENDENCY_SOURCE, { packageJson: { name: 'dependency' } }));
      updateAssembly(ws.dependencyDir('dependency'), (assembly) => delete assembly.targets);

      const result = await compileJsiiForTest(USES_FOREIGN, {
        compilationDirectory: ws.rootDirectory,
        packageJson: DEPENDS_ON_IT,
      });

      expect(result.assembly.dependencies).toEqual({ dependency: '*' });
      expect(result.assembly.dependencyClosure).toBeUndefined();
    }));
});

describe('re-exporting a dependency', () => {
  // This documents current behavior, see https://github.com/aws/jsii-compiler/issues/2951
  test.each([
    { statement: "export * from 'dependency';", copiedFqn: 'testpkg.Foreign' },
    { statement: "export * as dep from 'dependency';", copiedFqn: 'testpkg.dep.Foreign' },
  ])('"$statement" copies the dependency types into the assembly', async ({ statement, copiedFqn }) =>
    TestWorkspace.withWorkspace(async (ws) => {
      ws.addDependency(await compileJsiiForTest(DEPENDENCY_SOURCE, { packageJson: { name: 'dependency' } }));

      const result = await compileJsiiForTest(`${statement}\n${USES_FOREIGN}`, {
        compilationDirectory: ws.rootDirectory,
        packageJson: DEPENDS_ON_IT,
      });

      // References to the type still point at the dependency...
      const klass = result.assembly.types!['testpkg.Klass'] as spec.ClassType;
      expect(klass.methods).toEqual([
        expect.objectContaining({ name: 'foreign', returns: { type: { fqn: 'dependency.Foreign' } } }),
      ]);
      // ...but the dependency's type is also declared again, as part of this assembly.
      expect(Object.keys(result.assembly.types!).sort()).toEqual([copiedFqn, 'testpkg.Klass'].sort());
      expect(result.assembly.types![copiedFqn]).toMatchObject({
        assembly: 'testpkg',
        name: 'Foreign',
        locationInModule: { filename: 'node_modules/dependency/index.d.ts' },
      });
      // No submodule is declared for the namespace export.
      expect(result.assembly.submodules).toBeUndefined();
    }),
  );
});

describe('dependency without typings', () => {
  test('a dependency that TypeScript cannot resolve is ignored', async () =>
    TestWorkspace.withWorkspace(async (ws) => {
      ws.addDependency(await compileJsiiForTest('export class Foreign {}', { packageJson: { name: 'dependency' } }));
      // Leave the dependency with an entry point that Node.js finds, but TypeScript does not understand, and no typings.
      const depDir = ws.dependencyDir('dependency');
      const packageJson = JSON.parse(fs.readFileSync(path.join(depDir, 'package.json'), 'utf-8'));
      delete packageJson.types;
      packageJson.main = 'entry.txt';
      fs.writeFileSync(path.join(depDir, 'package.json'), JSON.stringify(packageJson));
      fs.writeFileSync(path.join(depDir, 'entry.txt'), '');
      fs.rmSync(path.join(depDir, 'index.d.ts'));
      fs.rmSync(path.join(depDir, 'index.js'));

      const result = await compileJsiiForTest('export class Klass {}', {
        compilationDirectory: ws.rootDirectory,
        packageJson: DEPENDS_ON_IT,
      });

      expect(Object.keys(result.assembly.types ?? {})).toEqual(['testpkg.Klass']);
      expect(result.assembly.dependencyClosure).toEqual({ dependency: { targets: { js: { npm: 'dependency' } } } });
    }));
});

describe('a dependency assembly without types', () => {
  test('using a class that its declarations still have is reported as a type that is not exported', async () =>
    TestWorkspace.withWorkspace(async (ws) => {
      ws.addDependency(await compileJsiiForTest(DEPENDENCY_SOURCE, { packageJson: { name: 'dependency' } }));
      // The "types" of an assembly are optional in the schema.
      updateAssembly(ws.dependencyDir('dependency'), (assembly) => delete assembly.types);

      const diagnostics = await compileJsiiForDiagnostics(USES_FOREIGN, {
        compilationDirectory: ws.rootDirectory,
        packageJson: DEPENDS_ON_IT,
      });

      expect(diagnostics.filter((d) => d.jsiiCode > 3).map((d) => `JSII${d.jsiiCode}: ${d.messageText}`)).toEqual([
        'JSII3002: Type "dependency.Foreign" cannot be used as a return type because it is not exported from dependency',
        expect.stringMatching(/^JSII9002: Type "dependency\.Foreign" is part of the public API but not exported/),
      ]);
    }));
});

describe('an intersection of dependency interfaces', () => {
  // The assembly of a dependency is trusted input. These tests give it an inheritance list that does not match its types.
  test.each([
    { reason: 'is not in the assembly', base: 'dependency.Gone' },
    { reason: 'is not an interface', base: 'dependency.Klass' },
  ])('compiles when a base interface $reason', async ({ base }) =>
    TestWorkspace.withWorkspace(async (ws) => {
      ws.addDependency(
        await compileJsiiForTest(
          `
          export interface IBase {}
          export interface IFirst extends IBase {}
          export interface ISecond {}
          export class Klass {}
          `,
          { packageJson: { name: 'dependency' } },
        ),
      );
      updateAssembly(ws.dependencyDir('dependency'), (assembly) => {
        (assembly.types!['dependency.IFirst'] as spec.InterfaceType).interfaces = [base];
      });

      const diagnostics = await compileJsiiForDiagnostics(
        `
        import { IFirst, ISecond } from 'dependency';
        export class Klass {
          public method(_arg: IFirst & ISecond): void {}
        }
        `,
        { compilationDirectory: ws.rootDirectory, packageJson: DEPENDS_ON_IT },
      );

      // Codes 1 to 3 are the package.json and README warnings every test package gets.
      expect(diagnostics.filter((d) => d.jsiiCode > 3).map((d) => `JSII${d.jsiiCode}: ${d.messageText}`)).toEqual([]);
    }),
  );
});

// https://github.com/aws/jsii-compiler/issues/3157
describe('a dependency type exported with "export { X }", without an export modifier', () => {
  // tsc emits these as `declare class X {} export { X };` into the dependency's .d.ts files
  const dependency = async () =>
    compileJsiiForTest(
      {
        'index.ts': 'export * as sub from "./sub";\nclass X { public hello(): number { return 1; } }\nexport { X };',
        'sub.ts': 'class S {}\nexport { S };',
      },
      { packageJson: { name: 'dependency' } },
    );

  test('can be used by the consuming package', async () =>
    TestWorkspace.withWorkspace(async (ws) => {
      ws.addDependency(await dependency());

      const result = await compileJsiiForTest(
        `
          import { X, sub } from 'dependency';
          export class Klass {
            public foreign(): X { return new X(); }
            public fromSubmodule(): sub.S { return new sub.S(); }
          }
          export class Derived extends X {}
        `,
        { compilationDirectory: ws.rootDirectory, packageJson: DEPENDS_ON_IT },
      );

      expect(result.assembly.types!['testpkg.Klass']).toMatchObject({
        methods: [
          { name: 'foreign', returns: { type: { fqn: 'dependency.X' } } },
          { name: 'fromSubmodule', returns: { type: { fqn: 'dependency.sub.S' } } },
        ],
      });
      expect(result.assembly.types!['testpkg.Derived']).toMatchObject({ base: 'dependency.X' });
    }));
});

function updateAssembly(packageDir: string, update: (assembly: spec.Assembly) => void) {
  const file = path.join(packageDir, spec.SPEC_FILE_NAME);
  const assembly: spec.Assembly = JSON.parse(fs.readFileSync(file, 'utf-8'));
  update(assembly);
  fs.writeFileSync(file, JSON.stringify(assembly), 'utf-8');
}
