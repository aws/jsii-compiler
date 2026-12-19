import { sourceToAssemblyHelper } from '../src';
import { compileJsiiForDiagnostics } from './compiler-helpers';

test('export { Foo } from "./foo"', async () => {
  const assembly = await sourceToAssemblyHelper({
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
  ])('is in the assembly: %s', async (source, fqns) => {
    expect(Object.keys((await sourceToAssemblyHelper(source)).types ?? {}).sort()).toEqual(fqns);
  });

  test('has a symbol id', async () => {
    const assembly = await sourceToAssemblyHelper('class X { public m(): void {} } export { X };');

    expect(assembly.types?.['testpkg.X']).toMatchObject({
      fqn: 'testpkg.X',
      symbolId: 'index:X',
      methods: [{ name: 'm' }],
    });
  });

  test('can be used by other exported types', async () => {
    const assembly = await sourceToAssemblyHelper(
      'class X {} export { X }; export class Y { public readonly x?: X; public make(): X { return new X(); } }',
    );

    expect(assembly.types?.['testpkg.Y']).toMatchObject({
      methods: [{ name: 'make', returns: { type: { fqn: 'testpkg.X' } } }],
      properties: [{ name: 'x', type: { fqn: 'testpkg.X' } }],
    });
  });

  test('is named after its submodule', async () => {
    const assembly = await sourceToAssemblyHelper({
      'index.ts':
        'export * as sub from "./sub"; import * as sub from "./sub"; export class R { public readonly s?: sub.S; }',
      'sub.ts': 'class S {} export { S };',
    });

    expect(assembly.types?.['testpkg.sub.S']).toMatchObject({ namespace: 'sub', symbolId: 'sub:S' });
    expect(assembly.types?.['testpkg.R']).toMatchObject({ properties: [{ type: { fqn: 'testpkg.sub.S' } }] });
  });

  test('is named after its export when it is exported under another name', async () => {
    // https://github.com/aws/jsii-compiler/issues/3033
    expect(Object.keys((await sourceToAssemblyHelper('class X {} export { X as Z };')).types ?? {})).toEqual([
      'testpkg.Z',
    ]);
  });

  test('does not make a static method of a class merged with a namespace a declaration of its own', async () => {
    const source = [
      'export class P { public static m(): boolean { return false; } private constructor() {} }',
      'export namespace P { export interface S { readonly f: number } }',
    ].join('\n');

    expect((await compileJsiiForDiagnostics(source)).map((d) => d.jsiiCode)).not.toContain(9998);
  });
});
