import { EnumType } from '@jsii/spec';
import * as ts from 'typescript';

import { compileJsiiForTest, sourceToAssemblyHelper } from '../src';
import { compileJsiiForErrors } from './compiler-helpers';

// ----------------------------------------------------------------------
test('test parsing enum with two members and no values', async () => {
  const assembly = await sourceToAssemblyHelper(`
    export enum Foo {
      BAR,
      BAZ
    }
  `);

  expect(assembly.types!['testpkg.Foo']).toEqual({
    assembly: 'testpkg',
    fqn: 'testpkg.Foo',
    kind: 'enum',
    members: [{ name: 'BAR' }, { name: 'BAZ' }],
    locationInModule: { filename: 'index.ts', line: 2 },
    name: 'Foo',
    symbolId: 'index:Foo',
  });
});

// ----------------------------------------------------------------------
test('test parsing enum with two members and assigned values', async () => {
  const assembly = await sourceToAssemblyHelper(`
    export enum Foo {
      BAR = 'Bar',
      BAZ = 'Baz'
    }
  `);

  expect(assembly.types!['testpkg.Foo']).toEqual({
    assembly: 'testpkg',
    fqn: 'testpkg.Foo',
    kind: 'enum',
    members: [{ name: 'BAR' }, { name: 'BAZ' }],
    locationInModule: { filename: 'index.ts', line: 2 },
    name: 'Foo',
    symbolId: 'index:Foo',
  });
});

// ----------------------------------------------------------------------

test('enums can have a mix of letters and number', async () => {
  const assembly = await sourceToAssemblyHelper(`
    export enum Foo {
      Q5X,
      IB3M,
    }
  `);

  expect((assembly.types!['testpkg.Foo'] as EnumType).members).toEqual([{ name: 'Q5X' }, { name: 'IB3M' }]);
});

test('enums with the same assigned value should fail', async () => {
  expect(
    await compileJsiiForErrors(`
    export enum Foo {
      BAR = 'Bar',
      BAR_DUPE = 'Bar',
      BAZ = 'Baz',
      BAZ_DUPE = 'Baz',
    }
  `),
  ).toContainEqual(expect.stringMatching(/Value 'Bar' is used for multiple enum values: BAR, BAR_DUPE/));
});

// ----------------------------------------------------------------------
test.each([
  ['written differently', 'ON = 1, LEGACY_ON = 0x1, OFF = 2', '1', ['ON', 'LEGACY_ON']],
  ['implicit and explicit', 'OFF, ON, LEGACY_OFF = 0', '0', ['OFF', 'LEGACY_OFF']],
  ['implicit after explicit', 'A = 1, B, C = 2', '2', ['B', 'C']],
  ['an alias', 'ON = 1, LEGACY_ON = ON, OFF = 2', '1', ['ON', 'LEGACY_ON']],
  ['string with other quotes', 'ON = "on", LEGACY_ON = \'on\'', "'on'", ['ON', 'LEGACY_ON']],
])('warn about enum values that are the same as another (%s)', async (_, members, value, names) => {
  const result = await compileJsiiForTest(`export enum State { ${members} }`);
  const message = `Value ${value} is used for multiple enum values: ${names.join(', ')}. Only ${
    names[0]
  } is included in the assembly`;

  expect(result.diagnostics).toContainEqual(
    expect.objectContaining({ jsiiCode: 1013, category: ts.DiagnosticCategory.Warning, messageText: message }),
  );
  // TypeScript merges members with the same value, so the assembly lists only the first one (as before)
  expect((result.assembly.types!['testpkg.State'] as EnumType).members.map((m) => m.name)).not.toContain(names[1]);
});

// ----------------------------------------------------------------------
test('accept a number and a string with the same text as enum values', async () => {
  const assembly = await sourceToAssemblyHelper(`
    export enum State {
      ONE = 1,
      ONE_STRING = '1',
    }
  `);

  expect((assembly.types!['testpkg.State'] as EnumType).members).toEqual([{ name: 'ONE' }, { name: 'ONE_STRING' }]);
});
