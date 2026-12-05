import { compileJsiiForErrors } from './compiler-helpers';
import { compileJsiiForTest } from '../src';

test('an unnamed base class produces a diagnostic instead of an internal error', () => {
  const errors = compileJsiiForErrors(`
    declare function make(): new () => object;
    export class Derived extends make() {}
  `);

  expect(errors).toEqual([expect.stringMatching(/Illegal extends clause.*unnamed base type/)]);
});

// https://github.com/aws/jsii-compiler/issues/2943
test('a class extending a constructor-typed interface value reports JSII3006 instead of an unknown error', () => {
  const { diagnostics } = compileJsiiForTest(
    `
      export interface IFoo { readonly x: string }
      declare const Base: { new (): IFoo };
      export class Klass extends Base {}
    `,
    { captureDiagnostics: true },
  );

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
test('JSII3006 is reported instead of an unknown error when other types are checked before the class', () => {
  // The unrelated interface changes the order in which the compiler checks the types.
  const { diagnostics } = compileJsiiForTest(
    `
      export interface I { readonly x: string }
      export interface IOther extends I { readonly y: string }
      declare const C: { new(): I };
      export class B extends C {}
    `,
    { captureDiagnostics: true },
  );

  expect(diagnostics).toContainEqual(
    expect.objectContaining({
      jsiiCode: 3006,
      messageText: 'Type "testpkg.I" cannot be used as a class',
      file: expect.anything(),
    }),
  );
  expect(diagnostics).not.toContainEqual(expect.objectContaining({ jsiiCode: 9997 }));
});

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
])('a class extending a constructor-typed value of a non-exported interface reports JSII3004 (%s)', (_, base) => {
  const { diagnostics } = compileJsiiForTest(`${base}\nexport class Klass extends Base {}`, {
    captureDiagnostics: true,
  });

  expect(diagnostics).toContainEqual(
    expect.objectContaining({
      jsiiCode: 3004,
      messageText: 'Illegal extends clause for an exported API: InterfaceDeclaration',
    }),
  );
  expect(diagnostics).not.toContainEqual(expect.objectContaining({ jsiiCode: 9997 }));
});

test('a non-exported base class is still erased', () => {
  const result = compileJsiiForTest(`
    class Hidden<T> { public constructor(public readonly value: T) {} }
    export class Klass extends Hidden<string> {}
  `);

  expect(result.assembly.types!['testpkg.Klass']).toMatchObject({
    initializer: { parameters: [{ name: 'value' }] },
    properties: [{ name: 'value' }],
  });
});
