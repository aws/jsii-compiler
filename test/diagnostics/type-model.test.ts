import * as fs from 'node:fs';
import * as path from 'node:path';

import { TestWorkspace, compileJsiiForTest } from '../../src/helpers';
import { compileJsiiForDiagnostics } from '../compiler-helpers';

describe('JSII3002 type-model/unexported-foreign-type', () => {
  test('is reported when a type from a dependency is not part of its assembly', async () =>
    TestWorkspace.withWorkspace(async (ws) => {
      ws.addDependency(await compileJsiiForTest('export class Exported {}', { packageJson: { name: 'dependency' } }));

      // Add a type to the dependency's declarations that is absent from its jsii assembly.
      const dependencyDir = ws.dependencyDir('dependency');
      fs.appendFileSync(path.join(dependencyDir, 'index.d.ts'), '\nexport declare class Hidden {}\n');
      fs.appendFileSync(path.join(dependencyDir, 'index.js'), '\nexports.Hidden = class Hidden {};\n');

      const diagnostics = await compileJsiiForDiagnostics(
        `
          import { Hidden } from 'dependency';
          export class Klass {
            public method(): Hidden {
              return new Hidden();
            }
          }
        `,
        {
          compilationDirectory: ws.rootDirectory,
          packageJson: { dependencies: { dependency: '*' }, peerDependencies: { dependency: '*' } },
        },
      );

      expect(diagnostics).toContainEqual(
        expect.objectContaining({
          jsiiCode: 3002,
          messageText:
            'Type "dependency.Hidden" cannot be used as a return type because it is not exported from dependency',
        }),
      );
    }));
});

describe('JSII3004 type-model/invalid-supertype', () => {
  // https://github.com/aws/jsii-compiler/issues/3265
  test.each([
    [
      'the interface has no constructor parameters',
      'interface IHidden { readonly x: string }\ndeclare const Base: { new (): IHidden };',
    ],
    [
      'the constructor has parameters',
      'interface IHidden { readonly x: string }\ndeclare const Base: { new (x: string): IHidden };',
    ],
    [
      'the interface extends an exported interface',
      'export interface IPub { readonly y: string }\ninterface IOther { readonly z: string }\n' +
        'interface IHidden extends IOther, IPub { readonly x: string }\ndeclare const Base: { new (): IHidden };',
    ],
  ])('is reported when a class extends a constructor-typed value of a non-exported interface (%s)', async (_, base) => {
    const diagnostics = await compileJsiiForDiagnostics(`${base}\nexport class Klass extends Base {}`);

    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        jsiiCode: 3004,
        messageText: 'Illegal extends clause for an exported API: InterfaceDeclaration',
      }),
    );
    expect(diagnostics).not.toContainEqual(expect.objectContaining({ jsiiCode: 9997 }));
  });

  test('is not reported for a non-exported base class, which is erased', async () => {
    const result = await compileJsiiForTest(`
      class Hidden<T> { public constructor(public readonly value: T) {} }
      export class Klass extends Hidden<string> {}
    `);

    expect(result.assembly.types!['testpkg.Klass']).toMatchObject({
      initializer: { parameters: [{ name: 'value' }] },
      properties: [{ name: 'value' }],
    });
  });
});

describe('JSII3006 type-model/type-used-as-class', () => {
  test('is reported when a class extends a non-class type', async () => {
    const diagnostics = await compileJsiiForDiagnostics('export class Klass extends Array<string> {}');

    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        jsiiCode: 3006,
        messageText: 'Type "array<string>" cannot be used as a class',
      }),
    );
  });

  // https://github.com/aws/jsii-compiler/issues/2943
  test('is reported, instead of an unknown error, when a class extends a constructor-typed interface value', async () => {
    const diagnostics = await compileJsiiForDiagnostics(`
      export interface IFoo { readonly x: string }
      declare const Base: { new (): IFoo };
      export class Klass extends Base {}
    `);

    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        jsiiCode: 3006,
        messageText: 'Type "testpkg.IFoo" cannot be used as a class',
        file: expect.anything(),
      }),
    );
    expect(diagnostics).not.toContainEqual(expect.objectContaining({ jsiiCode: 9997 }));
  });

  // https://github.com/aws/jsii-compiler/issues/2943
  test('is reported, instead of an unknown error, when other types are checked before the class', async () => {
    // The unrelated interface changes the order in which the compiler checks the types.
    const diagnostics = await compileJsiiForDiagnostics(`
      export interface I { readonly x: string }
      export interface IOther extends I { readonly y: string }
      declare const C: { new(): I };
      export class B extends C {}
    `);

    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        jsiiCode: 3006,
        messageText: 'Type "testpkg.I" cannot be used as a class',
        file: expect.anything(),
      }),
    );
    expect(diagnostics).not.toContainEqual(expect.objectContaining({ jsiiCode: 9997 }));
  });
});
