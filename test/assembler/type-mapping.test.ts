import * as spec from '@jsii/spec';

import { compileJsiiForTest } from '../../src/helpers';

/**
 * Compiles a class with one property of the given TypeScript type, and returns the type the assembly gives it.
 */
async function propertyType(typescript: string, declarations = ''): Promise<spec.OptionalValue> {
  const { assembly } = await compileJsiiForTest(`
    ${declarations}
    export interface IHolder { readonly value: ${typescript} }
  `);
  const holder = assembly.types?.['testpkg.IHolder'] as spec.InterfaceType;
  return holder.properties![0];
}

describe('primitive types', () => {
  test.each([
    ['string', 'string'],
    ['number', 'number'],
    ['boolean', 'boolean'],
    ['Date', 'date'],
    ['any', 'any'],
  ])('%s is the primitive "%s"', async (typescript, primitive) => {
    expect((await propertyType(typescript)).type).toEqual({ primitive });
  });

  test('"unknown" is mapped to "any"', async () => {
    expect((await propertyType('unknown')).type).toEqual({ primitive: 'any' });
  });

  test('a type alias of a primitive is the primitive', async () => {
    expect((await propertyType('Name', 'export type Name = string;')).type).toEqual({ primitive: 'string' });
  });
});

describe('optional values', () => {
  test('a question mark makes a property optional', async () => {
    const { assembly } = await compileJsiiForTest('export interface IHolder { readonly value?: string }');

    expect((assembly.types!['testpkg.IHolder'] as spec.InterfaceType).properties![0]).toMatchObject({
      optional: true,
      type: { primitive: 'string' },
    });
  });

  test('a union with undefined is an optional value of the other type', async () => {
    expect(await propertyType('string | undefined')).toEqual(
      expect.objectContaining({ optional: true, type: { primitive: 'string' } }),
    );
  });

  test('a property that is required is not optional', async () => {
    expect((await propertyType('string')).optional).toBeUndefined();
  });
});

describe('collections', () => {
  test.each([
    ['string[]', 'array', { primitive: 'string' }],
    ['Array<number>', 'array', { primitive: 'number' }],
    ['readonly string[]', 'array', { primitive: 'string' }],
    ['ReadonlyArray<boolean>', 'array', { primitive: 'boolean' }],
    ['Record<string, number>', 'map', { primitive: 'number' }],
    ['{ [key: string]: boolean }', 'map', { primitive: 'boolean' }],
  ])('%s is a %s of %j', async (typescript, kind, elementtype) => {
    expect((await propertyType(typescript)).type).toEqual({ collection: { kind, elementtype } });
  });

  test('collections can be nested', async () => {
    expect((await propertyType('Record<string, string[]>')).type).toEqual({
      collection: {
        kind: 'map',
        elementtype: { collection: { kind: 'array', elementtype: { primitive: 'string' } } },
      },
    });
  });

  test('the elements of a collection can be of a type of the package', async () => {
    expect((await propertyType('Item[]', 'export interface Item { readonly name: string }')).type).toEqual({
      collection: { kind: 'array', elementtype: { fqn: 'testpkg.Item' } },
    });
  });

  test('the elements of a collection can be a union', async () => {
    expect((await propertyType('Array<string | number>')).type).toEqual({
      collection: {
        kind: 'array',
        elementtype: { union: { types: [{ primitive: 'number' }, { primitive: 'string' }] } },
      },
    });
  });
});

describe('union types', () => {
  test('a union of primitives lists its members', async () => {
    expect((await propertyType('string | number')).type).toEqual({
      union: { types: [{ primitive: 'number' }, { primitive: 'string' }] },
    });
  });

  test('a union can contain types of the package', async () => {
    expect(
      (
        await propertyType(
          'Left | Right',
          'export interface Left { readonly l: string }\nexport interface Right { readonly r: string }',
        )
      ).type,
    ).toEqual({
      union: { types: [{ fqn: 'testpkg.Left' }, { fqn: 'testpkg.Right' }] },
    });
  });

  test('a union of string literals is a string', async () => {
    expect((await propertyType("'a' | 'b'")).type).toEqual({ primitive: 'string' });
  });

  test('a union of a type with itself is that type', async () => {
    expect((await propertyType('string | string')).type).toEqual({ primitive: 'string' });
  });
});

// `Array` is a collection only when it is the one of the standard library: a declaration in a `lib.*.d.ts` file.
describe('a class named Array', () => {
  async function diagnosticsWith(file: string, declaration: string): Promise<number[]> {
    const result = await compileJsiiForTest(
      {
        'index.ts': `import { Array } from './${file.replace(
          /(\.d)?\.ts$/,
          '',
        )}';\nexport interface IHolder { readonly a?: Array; }`,
        [file]: declaration,
      },
      { captureDiagnostics: true },
    );
    return result.diagnostics.map((d) => (d as { jsiiCode?: number }).jsiiCode ?? 0).filter((code) => code > 3);
  }

  // JSII3000: a type of the project that is not exported, so it is not taken for the standard Array.
  test.each([
    ['lib.foo.ts', 'export class Array {}'], // not a .d.ts
    ['mylib.es5.d.ts', 'export declare class Array {}'], // the name does not start with "lib."
    ['tag-lib.something.d.ts', 'export declare class Array {}'],
  ])('in %s is a class of the project', async (file, declaration) => {
    expect(await diagnosticsWith(file, declaration)).toEqual([3000]);
  });

  // JSII1003: taken for the standard Array, which needs a type argument.
  test('in a lib.*.d.ts file is the Array of the standard library', async () => {
    expect(await diagnosticsWith('lib.mine.d.ts', 'export declare class Array {}')).toEqual([1003]);
  });
});
