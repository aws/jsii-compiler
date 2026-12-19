import * as spec from '@jsii/spec';

import { compileJsiiForTest, TestWorkspace } from '../../src/helpers';

// JSII0005 at the declaration of a dependency's class or enum, which the behavior tests do not reach.
describe('JSII0005 (missing peer dependency)', () => {
  const DEPENDENCY_SOURCE = `
    export class Foreign {
      public hello(): number {
        return 1;
      }
    }
    export enum Color { RED = 'red' }
  `;

  const locations = async (peerDependencies?: { [name: string]: string }) =>
    TestWorkspace.withWorkspace(async (ws) => {
      ws.addDependency(await compileJsiiForTest(DEPENDENCY_SOURCE, { packageJson: { name: 'dependency' } }));
      const result = await compileJsiiForTest(
        `
          import { Color, Foreign } from 'dependency';
          export class Klass {
            public readonly color: Color = Color.RED;
            public foreign(): Foreign {
              return new Foreign();
            }
          }
        `,
        {
          compilationDirectory: ws.rootDirectory,
          packageJson: { dependencies: { dependency: '*' }, peerDependencies },
          captureDiagnostics: true,
        },
      );
      return result.diagnostics
        .filter((d) => (d as { jsiiCode?: number }).jsiiCode === 5)
        .map((d) => `${d.file?.fileName.replace(/.*node_modules\//, '') ?? '<none>'} ${d.messageText}`);
    });

  test('is reported at the declaration in the dependency, and with no location', async () => {
    expect(await locations()).toEqual([
      expect.stringMatching(/^<none> The type "dependency.Color" is exposed/),
      expect.stringMatching(/^<none> The type "dependency.Foreign" is exposed/),
      expect.stringMatching(/^dependency\/index.d.ts The type "dependency.Foreign" is exposed/),
      expect.stringMatching(/^dependency\/index.d.ts The type "dependency.Color" is exposed/),
    ]);
  });

  test('is not reported for a peer dependency', async () => {
    expect(await locations({ dependency: '*' })).toEqual([]);
  });
});

// aws-cdk-lib re-exports a dependency in a submodule (`cloud_assembly_schema`), and does not declare it as a peer.
describe('a submodule that re-exports a dependency with "export *"', () => {
  const DEPENDENCY_SOURCE = `
    export class Other {}
    export class Foreign {
      public other(): Other {
        return new Other();
      }
    }
  `;

  const compile = async (subSource: string) =>
    TestWorkspace.withWorkspace(async (ws) => {
      ws.addDependency(await compileJsiiForTest(DEPENDENCY_SOURCE, { packageJson: { name: 'dependency' } }));
      const result = await compileJsiiForTest(
        {
          'index.ts': `
            import { Foreign } from 'dependency';
            export * as sub from './sub';
            export class Klass {
              public foreign(): Foreign {
                return new Foreign();
              }
            }
          `,
          'sub.ts': subSource,
        },
        {
          compilationDirectory: ws.rootDirectory,
          packageJson: { dependencies: { dependency: '*' } },
          captureDiagnostics: true,
        },
      );
      if (result.type !== 'success') {
        throw new Error('The compilation failed');
      }
      return result;
    });
  const returnFqn = (assembly: spec.Assembly, type: string, method: string) => {
    const klass = assembly.types![type] as spec.ClassType;
    const returns = klass.methods!.find((m) => m.name === method)!.returns!;
    return (returns.type as spec.NamedTypeReference).fqn;
  };
  const peerWarnings = (diagnostics: readonly object[]) =>
    diagnostics.filter((d) => (d as { jsiiCode?: number }).jsiiCode === 5);

  test('references to its types resolve to the submodule, so no JSII0005 is reported', async () => {
    const { assembly, diagnostics } = await compile("export * from 'dependency';");
    expect(peerWarnings(diagnostics)).toEqual([]);
    expect(returnFqn(assembly, 'testpkg.Klass', 'foreign')).toBe('testpkg.sub.Foreign');
    expect(returnFqn(assembly, 'testpkg.sub.Foreign', 'other')).toBe('testpkg.sub.Other');
  });

  test('"export { X } from" keeps references at the dependency', async () => {
    const { assembly, diagnostics } = await compile("export { Foreign } from 'dependency';");
    expect(peerWarnings(diagnostics)).not.toEqual([]);
    expect(returnFqn(assembly, 'testpkg.Klass', 'foreign')).toBe('dependency.Foreign');
  });
});
