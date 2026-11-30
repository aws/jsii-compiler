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
