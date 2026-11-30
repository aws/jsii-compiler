import * as fs from 'node:fs';
import * as path from 'node:path';

import { TestWorkspace, compileJsiiForTest } from '../../src/helpers';
import { compileJsiiForDiagnostics } from '../compiler-helpers';

describe('JSII3002 type-model/unexported-foreign-type', () => {
  test('is reported when a type from a dependency is not part of its assembly', () =>
    TestWorkspace.withWorkspace((ws) => {
      ws.addDependency(compileJsiiForTest('export class Exported {}', { packageJson: { name: 'dependency' } }));

      // Add a type to the dependency's declarations that is absent from its jsii assembly.
      const dependencyDir = ws.dependencyDir('dependency');
      fs.appendFileSync(path.join(dependencyDir, 'index.d.ts'), '\nexport declare class Hidden {}\n');
      fs.appendFileSync(path.join(dependencyDir, 'index.js'), '\nexports.Hidden = class Hidden {};\n');

      const diagnostics = compileJsiiForDiagnostics(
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

describe('JSII3006 type-model/type-used-as-class', () => {
  test('is reported when a class extends a non-class type', () => {
    const diagnostics = compileJsiiForDiagnostics('export class Klass extends Array<string> {}');

    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        jsiiCode: 3006,
        messageText: 'Type "array<string>" cannot be used as a class',
      }),
    );
  });

  // https://github.com/aws/jsii-compiler/issues/2943
  test('is reported, instead of an unknown error, when a class extends a constructor-typed interface value', () => {
    const diagnostics = compileJsiiForDiagnostics(`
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

  // https://github.com/aws/jsii-compiler/issues/3265
  test('does not crash when a class extends a constructor-typed non-exported interface value', () => {
    const diagnostics = compileJsiiForDiagnostics(`
      interface IHidden { readonly x: string }
      declare const Base: { new (): IHidden };
      export class Klass extends Base {}
    `);

    expect(diagnostics).not.toContainEqual(expect.objectContaining({ jsiiCode: 9997 }));
  });

  // https://github.com/aws/jsii-compiler/issues/2943
  test('is reported, instead of an unknown error, when other types are checked before the class', () => {
    // The unrelated interface changes the order in which the compiler checks the types.
    const diagnostics = compileJsiiForDiagnostics(`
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
