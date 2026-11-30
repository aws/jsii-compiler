import { DiagnosticCategory } from 'typescript';
import { sourceToAssemblyHelper } from '../lib';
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
