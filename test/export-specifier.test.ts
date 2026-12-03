import { DiagnosticCategory } from 'typescript';
import { sourceToAssemblyHelper } from '../lib';
<<<<<<< HEAD
import { compileJsiiForTest } from '../src';

/** The errors, as "TS2307: message" or "JSII9997: message". */
function errorsOf(source: string): string[] {
  return compileJsiiForTest(source, { captureDiagnostics: true })
    .diagnostics.filter((d) => d.category === DiagnosticCategory.Error)
    .map((d) => `${'jsiiCode' in d ? `JSII${(d as any).jsiiCode}` : `TS${d.code}`}: ${d.messageText}`);
}

// https://github.com/aws/jsii-compiler/issues/2952
test('"export * as ns from" a missing module only reports the TypeScript error', () => {
  const errors = errorsOf("export * as ns from './missing';");
  expect(errors).toContain("TS2307: Cannot find module './missing' or its corresponding type declarations.");
  expect(errors).not.toContainEqual(expect.stringMatching(/^JSII9997/));
});

// https://github.com/aws/jsii-compiler/issues/2952
test('"export * as ns from" a module specifier that is not a string only reports the TypeScript error', () => {
  const errors = errorsOf('export * as ns from specifier;');
  expect(errors).toContain('TS1141: String literal expected.');
  expect(errors).not.toContainEqual(expect.stringMatching(/^JSII9997/));
});
=======
import { compileJsiiForDiagnostics } from './compiler-helpers';
>>>>>>> a7f22e32 (fix: include types exported with "export { X }" and no export modifier (#3299))

test('export { Foo } from "./foo"', () => {
  const assembly = sourceToAssemblyHelper({
    'index.ts': 'export { Foo } from "./foo";',
    'foo.ts': 'export class Foo { private constructor() {} }',
  });

  expect(assembly.types?.['testpkg.Foo']).toEqual({
    assembly: 'testpkg',
    fqn: 'testpkg.Foo',
    kind: 'class',
    locationInModule: { filename: 'foo.ts', line: 1 },
    name: 'Foo',
    symbolId: 'foo:Foo',
  });
});

// https://github.com/aws/jsii-compiler/issues/3157
describe('a type exported with "export { X }", without an export modifier', () => {
  test.each([
    ['class X {} export { X };', ['testpkg.X']],
    ['declare class X {} export { X };', ['testpkg.X']],
    ['interface I { readonly a: string } enum E { A } export { I, E };', ['testpkg.E', 'testpkg.I']],
    ['declare namespace ns { class A {} } export = ns;', ['testpkg.A']],
    ['export declare namespace ns { class A {} export class B {} }', ['testpkg.ns.A', 'testpkg.ns.B']],
  ])('is in the assembly: %s', (source, fqns) => {
    expect(Object.keys(sourceToAssemblyHelper(source).types ?? {}).sort()).toEqual(fqns);
  });

  test('has a symbol id', () => {
    const assembly = sourceToAssemblyHelper('class X { public m(): void {} } export { X };');

    expect(assembly.types?.['testpkg.X']).toMatchObject({
      fqn: 'testpkg.X',
      symbolId: 'index:X',
      methods: [{ name: 'm' }],
    });
  });

  test('can be used by other exported types', () => {
    const assembly = sourceToAssemblyHelper(
      'class X {} export { X }; export class Y { public readonly x?: X; public make(): X { return new X(); } }',
    );

    expect(assembly.types?.['testpkg.Y']).toMatchObject({
      methods: [{ name: 'make', returns: { type: { fqn: 'testpkg.X' } } }],
      properties: [{ name: 'x', type: { fqn: 'testpkg.X' } }],
    });
  });

  test('is named after its submodule', () => {
    const assembly = sourceToAssemblyHelper({
      'index.ts':
        'export * as sub from "./sub"; import * as sub from "./sub"; export class R { public readonly s?: sub.S; }',
      'sub.ts': 'class S {} export { S };',
    });

    expect(assembly.types?.['testpkg.sub.S']).toMatchObject({ namespace: 'sub', symbolId: 'sub:S' });
    expect(assembly.types?.['testpkg.R']).toMatchObject({ properties: [{ type: { fqn: 'testpkg.sub.S' } }] });
  });

  test('is still left out when it is exported only under another name', () => {
    // "export { X as Z }" names the type after its declaration, see https://github.com/aws/jsii-compiler/issues/3033
    expect(sourceToAssemblyHelper('class X {} export { X as Z };').types ?? {}).toEqual({});
  });

  test('does not make a static method of a class merged with a namespace a declaration of its own', () => {
    const source = [
      'export class P { public static m(): boolean { return false; } private constructor() {} }',
      'export namespace P { export interface S { readonly f: number } }',
    ].join('\n');

    expect(compileJsiiForDiagnostics(source).map((d) => d.jsiiCode)).not.toContain(9998);
  });
});
