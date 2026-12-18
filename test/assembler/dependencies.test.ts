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
  test('lists the dependencies that have targets', () =>
    TestWorkspace.withWorkspace((ws) => {
      ws.addDependency(compileJsiiForTest(DEPENDENCY_SOURCE, { packageJson: { name: 'dependency' } }));

      const result = compileJsiiForTest(USES_FOREIGN, {
        compilationDirectory: ws.rootDirectory,
        packageJson: DEPENDS_ON_IT,
      });

      expect(result.assembly.dependencies).toEqual({ dependency: '*' });
      expect(result.assembly.dependencyClosure).toEqual({ dependency: { targets: { js: { npm: 'dependency' } } } });
    }));

  test('leaves out a dependency that has no targets', () =>
    TestWorkspace.withWorkspace((ws) => {
      ws.addDependency(compileJsiiForTest(DEPENDENCY_SOURCE, { packageJson: { name: 'dependency' } }));
      updateAssembly(ws.dependencyDir('dependency'), (assembly) => delete assembly.targets);

      const result = compileJsiiForTest(USES_FOREIGN, {
        compilationDirectory: ws.rootDirectory,
        packageJson: DEPENDS_ON_IT,
      });

      expect(result.assembly.dependencies).toEqual({ dependency: '*' });
      expect(result.assembly.dependencyClosure).toBeUndefined();
    }));
});

describe('re-exporting a dependency', () => {
  // https://github.com/aws/jsii-compiler/issues/2951
  test.each([
    "export * from 'dependency';",
    "export * as dep from 'dependency';",
    "export { Foreign } from 'dependency';",
  ])('"%s" leaves the dependency types in the dependency', (statement) =>
    TestWorkspace.withWorkspace((ws) => {
      ws.addDependency(compileJsiiForTest(DEPENDENCY_SOURCE, { packageJson: { name: 'dependency' } }));

      const result = compileJsiiForTest(`${statement}\n${USES_FOREIGN}`, {
        compilationDirectory: ws.rootDirectory,
        packageJson: DEPENDS_ON_IT,
      });

      const klass = result.assembly.types!['testpkg.Klass'] as spec.ClassType;
      expect(klass.methods).toEqual([
        expect.objectContaining({ name: 'foreign', returns: { type: { fqn: 'dependency.Foreign' } } }),
      ]);
      expect(Object.keys(result.assembly.types!)).toEqual(['testpkg.Klass']);
      expect(result.assembly.submodules).toBeUndefined();
    }),
  );

  test('"export * from" in a submodule leaves the dependency types in the dependency', () =>
    TestWorkspace.withWorkspace((ws) => {
      ws.addDependency(compileJsiiForTest(DEPENDENCY_SOURCE, { packageJson: { name: 'dependency' } }));

      const result = compileJsiiForTest(
        { 'index.ts': "export * as sub from './sub';", 'sub.ts': `export * from 'dependency';\n${USES_FOREIGN}` },
        { compilationDirectory: ws.rootDirectory, packageJson: DEPENDS_ON_IT },
      );

      const klass = result.assembly.types!['testpkg.sub.Klass'] as spec.ClassType;
      expect(klass.methods).toEqual([
        expect.objectContaining({ name: 'foreign', returns: { type: { fqn: 'dependency.Foreign' } } }),
      ]);
      expect(Object.keys(result.assembly.types!)).toEqual(['testpkg.sub.Klass']);
    }));

  // https://github.com/aws/jsii-compiler/issues/3446
  describe('JSII0010', () => {
    const reportsFor = (files: { 'index.ts': string; [file: string]: string }, packageJson: object) =>
      TestWorkspace.withWorkspace((ws) => {
        ws.addDependency(compileJsiiForTest(DEPENDENCY_SOURCE, { packageJson: { name: 'dependency' } }));
        const result = compileJsiiForTest(files, {
          compilationDirectory: ws.rootDirectory,
          packageJson,
          captureDiagnostics: true,
        });
        return (result.type === 'success' ? result.diagnostics : []).filter(
          (d) => (d as { jsiiCode?: number }).jsiiCode === 10,
        );
      });
    const SUB = "export * as sub from './sub';";

    test('is reported once for a submodule that re-exports a dependency with "export *"', () => {
      const reports = reportsFor({ 'index.ts': SUB, 'sub.ts': "export * from 'dependency';" }, DEPENDS_ON_IT);

      expect(reports).toHaveLength(1);
      expect(reports[0].messageText).toContain('"dependency"');
    });

    test.each([
      { name: 'a re-export with names', sub: "export { Foreign } from 'dependency';" },
      { name: 'a re-export as a namespace', sub: "export * as dep from 'dependency';" },
    ])('is not reported for $name', ({ sub }) => {
      expect(reportsFor({ 'index.ts': SUB, 'sub.ts': sub }, DEPENDS_ON_IT)).toEqual([]);
    });

    test('is not reported for the entry point', () => {
      expect(reportsFor({ 'index.ts': "export * from 'dependency';" }, DEPENDS_ON_IT)).toEqual([]);
    });

    test('is not reported for a bundled dependency', () => {
      const packageJson = { dependencies: { dependency: '*' }, bundleDependencies: ['dependency'] };
      expect(reportsFor({ 'index.ts': SUB, 'sub.ts': "export * from 'dependency';" }, packageJson)).toEqual([]);
    });
  });

  test('"export * from" of a bundled dependency keeps its types in the assembly', () =>
    TestWorkspace.withWorkspace((ws) => {
      ws.addDependency(compileJsiiForTest(DEPENDENCY_SOURCE, { packageJson: { name: 'dependency' } }));

      const result = compileJsiiForTest("export * from 'dependency';", {
        compilationDirectory: ws.rootDirectory,
        packageJson: { dependencies: { dependency: '*' }, bundleDependencies: ['dependency'] } as any,
      });

      expect(result.assembly.types!['testpkg.Foreign']).toMatchObject({ assembly: 'testpkg', name: 'Foreign' });
    }));
});

describe('dependency without typings', () => {
  test('a dependency that TypeScript cannot resolve is ignored', () =>
    TestWorkspace.withWorkspace((ws) => {
      ws.addDependency(compileJsiiForTest('export class Foreign {}', { packageJson: { name: 'dependency' } }));
      // Leave the dependency with an entry point that Node.js finds, but TypeScript does not understand, and no typings.
      const depDir = ws.dependencyDir('dependency');
      const packageJson = JSON.parse(fs.readFileSync(path.join(depDir, 'package.json'), 'utf-8'));
      delete packageJson.types;
      packageJson.main = 'entry.txt';
      fs.writeFileSync(path.join(depDir, 'package.json'), JSON.stringify(packageJson));
      fs.writeFileSync(path.join(depDir, 'entry.txt'), '');
      fs.rmSync(path.join(depDir, 'index.d.ts'));
      fs.rmSync(path.join(depDir, 'index.js'));

      const result = compileJsiiForTest('export class Klass {}', {
        compilationDirectory: ws.rootDirectory,
        packageJson: DEPENDS_ON_IT,
      });

      expect(Object.keys(result.assembly.types ?? {})).toEqual(['testpkg.Klass']);
      expect(result.assembly.dependencyClosure).toEqual({ dependency: { targets: { js: { npm: 'dependency' } } } });
    }));
});

describe('a dependency assembly without types', () => {
  test('using a class that its declarations still have is reported as a type that is not exported', () =>
    TestWorkspace.withWorkspace((ws) => {
      ws.addDependency(compileJsiiForTest(DEPENDENCY_SOURCE, { packageJson: { name: 'dependency' } }));
      // The "types" of an assembly are optional in the schema.
      updateAssembly(ws.dependencyDir('dependency'), (assembly) => delete assembly.types);

      const diagnostics = compileJsiiForDiagnostics(USES_FOREIGN, {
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
  ])('compiles when a base interface $reason', ({ base }) =>
    TestWorkspace.withWorkspace((ws) => {
      ws.addDependency(
        compileJsiiForTest(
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

      const diagnostics = compileJsiiForDiagnostics(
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
  const dependency = () =>
    compileJsiiForTest(
      {
        'index.ts': 'export * as sub from "./sub";\nclass X { public hello(): number { return 1; } }\nexport { X };',
        'sub.ts': 'class S {}\nexport { S };',
      },
      { packageJson: { name: 'dependency' } },
    );

  test('can be used by the consuming package', () =>
    TestWorkspace.withWorkspace((ws) => {
      ws.addDependency(dependency());

      const result = compileJsiiForTest(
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
