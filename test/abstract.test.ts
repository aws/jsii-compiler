import { PrimitiveType, Type, TypeKind } from '@jsii/spec';
import { sourceToAssemblyHelper } from '../src';
import { compileJsiiForErrors } from './compiler-helpers';

// ----------------------------------------------------------------------
test('Abstract member cant be marked async', async () => {
  expect(
    await compileJsiiForErrors(`
      export abstract class AbstractClass {
        public abstract async abstractMethod(): Promise<void>;
    }
    `),
  ).toContainEqual(expect.stringMatching(/'async' modifier cannot be used with 'abstract' modifier/));
});

test('Abstract member can have a Promise<void> return type', async () => {
  const assembly = await sourceToAssemblyHelper(`
    export abstract class AbstractClass {
        public abstract abstractMethod(): Promise<void>;
    }
  `);

  expect(assembly.types!['testpkg.AbstractClass']).toEqual({
    assembly: 'testpkg',
    fqn: 'testpkg.AbstractClass',
    kind: TypeKind.Class,
    abstract: true,
    initializer: {},
    methods: [
      {
        abstract: true,
        async: true,
        locationInModule: { filename: 'index.ts', line: 3 },
        name: 'abstractMethod',
      },
    ],
    locationInModule: { filename: 'index.ts', line: 2 },
    name: 'AbstractClass',
    symbolId: 'index:AbstractClass',
  } satisfies Type);
});

test('Abstract member can have a Promise<String> return type', async () => {
  const assembly = await sourceToAssemblyHelper(`
    export abstract class AbstractClass {
        public abstract abstractMethod(): Promise<String>;
    }
  `);

  expect(assembly.types!['testpkg.AbstractClass']).toEqual({
    assembly: 'testpkg',
    fqn: 'testpkg.AbstractClass',
    kind: TypeKind.Class,
    abstract: true,
    initializer: {},
    methods: [
      {
        abstract: true,
        async: true,
        locationInModule: { filename: 'index.ts', line: 3 },
        name: 'abstractMethod',
        returns: { type: { primitive: PrimitiveType.String } },
      },
    ],
    locationInModule: { filename: 'index.ts', line: 2 },
    name: 'AbstractClass',
    symbolId: 'index:AbstractClass',
  } satisfies Type);
});
