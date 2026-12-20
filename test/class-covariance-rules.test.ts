import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { compileJsiiForErrors } from './compiler-helpers';
import { compileJsiiForTest, TestWorkspace } from '../src';

/**
 * Which types an overriding member may use in place of the type of the member it overrides (JSII5003 for the return
 * type of methods, JSII5004 for properties). The rules are driven by what C# can express.
 */

const TYPES = `
  export interface IBase {}
  export interface IDerived extends IBase {}
  export class Sup {}
  export class Sub extends Sup implements IDerived {}
  export class Other {}
`;

async function overrideReturning(superType: string, subType: string) {
  return compileJsiiForErrors(`
    ${TYPES}
    export class A { public m(): ${superType} { return undefined as any; } }
    export class B extends A { public m(): ${subType} { return undefined as any; } }
  `);
}

async function overrideProperty(superType: string, subType: string) {
  return compileJsiiForErrors(`
    ${TYPES}
    export class A { public readonly p: ${superType} = undefined as any; }
    export class B extends A { public readonly p: ${subType} = undefined as any; }
  `);
}

describe('allowed', () => {
  test.each([
    ['the same type', 'Sup', 'Sup'],
    ['a subclass', 'Sup', 'Sub'],
    ['an array of a subclass', 'Sup[]', 'Sub[]'],
    ['an interface that extends it', 'IBase', 'IDerived'],
    ['a class that implements the interface', 'IBase', 'Sub'],
  ])('overriding with %s', async (_, superType, subType) => {
    expect(await overrideReturning(superType, subType)).toEqual([]);
    expect(await overrideProperty(superType, subType)).toEqual([]);
  });

  test('overriding with a class that implements the interface through its base class', async () => {
    expect(
      await compileJsiiForErrors(`
        export interface IBase {}
        export class Mid implements IBase {}
        export class Leaf extends Mid {}
        export class A { public m(): IBase { return new Mid(); } }
        export class B extends A { public m(): Leaf { return new Leaf(); } }
      `),
    ).toEqual([]);
  });

  test('overriding with a class that implements an interface that extends the interface', async () => {
    expect(
      await compileJsiiForErrors(`
        export interface IA {}
        export interface IB extends IA {}
        export interface IC extends IB {}
        export class Impl implements IC {}
        export class A { public m(): IA { return new Impl(); } }
        export class B extends A { public m(): Impl { return new Impl(); } }
      `),
    ).toEqual([]);
  });
});

describe('allowed, with other differences', () => {
  test('overriding an optional return value with a required one of the same type', async () => {
    expect(
      await compileJsiiForErrors(`
        export class Sup {}
        export class A { public m(): Sup | undefined { return undefined; } }
        export class B extends A { public m(): Sup { return new Sup(); } }
      `),
    ).toEqual([]);
  });

  test('overriding an interface with a class that implements it directly', async () => {
    expect(
      await compileJsiiForErrors(`
        export interface IBase {}
        export class Impl implements IBase {}
        export class A { public m(): IBase { return new Impl(); } }
        export class B extends A { public m(): Impl { return new Impl(); } }
      `),
    ).toEqual([]);
  });

  test('overriding an interface with an interface that extends it through another interface', async () => {
    expect(
      await compileJsiiForErrors(`
        export interface IA {}
        export interface IB extends IA {}
        export interface IC extends IB {}
        export class Impl implements IC {}
        export class A { public m(): IA { return new Impl(); } }
        export class B extends A { public m(): IC { return new Impl(); } }
      `),
    ).toEqual([]);
  });
});

describe('not allowed, although TypeScript allows it (it compares the shape of types)', () => {
  test('a required property in place of an optional one', async () => {
    expect(
      await compileJsiiForErrors(`
        export class Sup {}
        export class A { public readonly p?: Sup; }
        export class B extends A { public readonly p: Sup = new Sup(); }
      `),
    ).toEqual(['"testpkg.B#p" turns required when overriding testpkg.A. Make it optional']);
  });

  test('an interface that does not extend the interface it is compared to', async () => {
    expect(
      await compileJsiiForErrors(`
        export interface IA {}
        export interface IB {}
        export class A { public m(): IA { return undefined as any; } }
        export class B extends A { public m(): IB { return undefined as any; } }
      `),
    ).toEqual([
      '"testpkg.B#m" changes the return type to "testpkg.IB" when overriding testpkg.A. Change it to "testpkg.IA"',
    ]);
  });

  test('an interface that extends another interface than the one it is compared to', async () => {
    expect(
      await compileJsiiForErrors(`
        export interface IX {}
        export interface IA {}
        export interface IB extends IX {}
        export class A { public m(): IA { return undefined as any; } }
        export class B extends A { public m(): IB { return undefined as any; } }
      `),
    ).toEqual([
      '"testpkg.B#m" changes the return type to "testpkg.IB" when overriding testpkg.A. Change it to "testpkg.IA"',
    ]);
  });

  test('an intersection in place of an interface, which is also not allowed as a return type', async () => {
    expect(
      await compileJsiiForErrors(`
        export interface IA { readonly a: string; }
        export interface IB { readonly b: string; }
        export class A { public m(): IA { return undefined as any; } }
        export class B extends A { public m(): IA & IB { return undefined as any; } }
      `),
    ).toEqual([
      expect.stringContaining('Intersection types may only be used as inputs, but return type of method B.m()'),
    ]);
  });

  test('an array in place of a class without members', async () => {
    expect(
      await compileJsiiForErrors(`
        export class Sup {}
        export class A { public m(): Sup { return undefined as any; } }
        export class B extends A { public m(): Sup[] { return undefined as any; } }
      `),
    ).toEqual([
      '"testpkg.B#m" changes the return type to "array<testpkg.Sup>" when overriding testpkg.A. Change it to "testpkg.Sup"',
    ]);
  });

  test('an interface instead of a class', async () => {
    expect(
      await compileJsiiForErrors(`
        export class Klass {}
        export interface IKlass {}
        export class A { public m(): Klass { return undefined as any; } }
        export class B extends A { public m(): IKlass { return undefined as any; } }
      `),
    ).toEqual([
      '"testpkg.B#m" changes the return type to "testpkg.IKlass" when overriding testpkg.A. Change it to "testpkg.Klass"',
    ]);
  });

  test('a class that implements an interface that does not extend the interface it is compared to', async () => {
    expect(
      await compileJsiiForErrors(`
        export interface IA {}
        export interface IB {}
        export class Impl implements IB {}
        export class A { public m(): IA { return undefined as any; } }
        export class B extends A { public m(): Impl { return undefined as any; } }
      `),
    ).toEqual([
      '"testpkg.B#m" changes the return type to "testpkg.Impl" when overriding testpkg.A. Change it to "testpkg.IA"',
    ]);
  });
});

describe('types from a dependency', () => {
  async function overrideWithForeignTypes(subType: string) {
    return TestWorkspace.withWorkspace(async (ws) => {
      ws.addDependency(
        await compileJsiiForTest('export class ForeignBase {} export class ForeignDerived extends ForeignBase {}', {
          packageJson: { name: 'dependency' },
        }),
      );
      return compileJsiiForErrors(
        `
          import { ForeignBase, ForeignDerived } from 'dependency';
          export class Other {}
          export class Uses { public readonly derived = new ForeignDerived(); }
          export class A { public m(): ForeignBase { return new ForeignBase(); } }
          export class B extends A { public m(): ${subType} { return undefined as any; } }
        `,
        {
          compilationDirectory: ws.rootDirectory,
          packageJson: { dependencies: { dependency: '*' }, peerDependencies: { dependency: '*' } },
        },
      );
    });
  }

  test('can be narrowed to a subclass', async () => {
    expect(await overrideWithForeignTypes('ForeignDerived')).toEqual([]);
  });

  test('cannot be changed to an unrelated class', async () => {
    expect(await overrideWithForeignTypes('Other')).toEqual([
      '"testpkg.B#m" changes the return type to "testpkg.Other" when overriding testpkg.A. Change it to "dependency.ForeignBase"',
    ]);
  });

  // The assembly of the dependency is edited so that a type is missing from it, as with a dependency that is installed
  // in another version than the one it was compiled against.
  async function withTypeMissingFromDependency(missing: string, source: string) {
    return TestWorkspace.withWorkspace(async (ws) => {
      ws.addDependency(
        await compileJsiiForTest(
          'export interface IA { readonly a?: string; }\nexport class ForeignBase {}\nexport class ForeignDerived extends ForeignBase {}',
          { packageJson: { name: 'dependency' } },
        ),
      );
      const file = join(ws.dependencyDir('dependency'), '.jsii');
      const assembly = JSON.parse(readFileSync(file, 'utf-8'));
      delete assembly.types[`dependency.${missing}`];
      writeFileSync(file, JSON.stringify(assembly));
      return compileJsiiForErrors(source, {
        compilationDirectory: ws.rootDirectory,
        packageJson: { dependencies: { dependency: '*' }, peerDependencies: { dependency: '*' } },
      });
    });
  }

  test('that the assembly of the dependency does not have are reported, not compared', async () => {
    const errors = await withTypeMissingFromDependency(
      'IA',
      `
        import { IA } from 'dependency';
        export interface IB extends IA { readonly b?: string; }
        export class A { public m(): IA { return {}; } }
        export class B extends A { public m(): IB { return {}; } }
      `,
    );

    expect(errors).toContainEqual(expect.stringContaining('"dependency.IA"'));
    expect(errors).not.toContainEqual(expect.stringContaining('changes the return type'));
  });

  test('cannot be changed to a class whose bases the assembly of the dependency does not have', async () => {
    expect(
      await withTypeMissingFromDependency(
        'ForeignBase',
        `
          import { ForeignDerived } from 'dependency';
          export class Other {}
          export class A { public m(): Other { return new Other(); } }
          export class B extends A { public m(): ForeignDerived { return undefined as any; } }
        `,
      ),
    ).toEqual([
      '"testpkg.B#m" changes the return type to "dependency.ForeignDerived" when overriding testpkg.A. Change it to "testpkg.Other"',
    ]);
  });
});

describe('not allowed', () => {
  test('returning a value where the overridden method returns nothing', async () => {
    expect(await overrideReturning('void', 'string')).toEqual([
      '"testpkg.B#m" changes the return type to "string" when overriding testpkg.A. Change it to "void"',
    ]);
  });

  test('an array of an unrelated class', async () => {
    expect(await overrideReturning('Sup[]', 'Other[]')).toEqual([
      '"testpkg.B#m" changes the return type to "array<testpkg.Other>" when overriding testpkg.A. Change it to "array<testpkg.Sup>"',
    ]);
  });

  test('a map of a subclass', async () => {
    expect(await overrideReturning('Record<string, Sup>', 'Record<string, Sub>')).toEqual([
      '"testpkg.B#m" changes the return type to "map<testpkg.Sub>" when overriding testpkg.A. Change it to "map<testpkg.Sup>"',
    ]);
  });

  test('a narrower union', async () => {
    expect(await overrideReturning('Sup | string', 'Sup')).toEqual([
      '"testpkg.B#m" changes the return type to "testpkg.Sup" when overriding testpkg.A. Change it to "string | testpkg.Sup"',
    ]);
    expect(await overrideProperty('Sup | string', 'Sup')).toEqual([
      '"testpkg.B#p" changes the property type to "testpkg.Sup" when overriding testpkg.A. Change it to "string | testpkg.Sup"',
    ]);
  });

  test('a different primitive', async () => {
    expect(await overrideReturning('string | number', 'string')).toEqual([
      '"testpkg.B#m" changes the return type to "string" when overriding testpkg.A. Change it to "number | string"',
    ]);
  });

  test('an unrelated class instead of an interface', async () => {
    expect(await overrideReturning('IBase', 'Other')).toEqual([
      '"testpkg.B#m" changes the return type to "testpkg.Other" when overriding testpkg.A. Change it to "testpkg.IBase"',
    ]);
  });

  test('a class that does not extend the overridden class, even when it has the same shape', async () => {
    expect(
      await compileJsiiForErrors(`
        export class X {}
        export class Y {}
        export class A { public m(): X { return new X(); } }
        export class B extends A { public m(): Y { return new Y(); } }
      `),
    ).toEqual([
      '"testpkg.B#m" changes the return type to "testpkg.Y" when overriding testpkg.A. Change it to "testpkg.X"',
    ]);
  });
});

describe('re-declaring an interface member (JSII5015)', () => {
  const JSII5015 =
    'Interface "testpkg.IB" re-declares member "m" with a different type or signature. Re-declared members must match the inherited declaration exactly, as C# interfaces cannot narrow inherited members.';

  test.each([
    ['a narrower union', 'm(): string | number', 'm(): string'],
    ['a different return type', 'm(): string[]', 'm(): number[]'],
    ['a different parameter type', 'm(x: string): void', 'm(x: number): void'],
    ['a different map type', 'm(): Record<string, string>', 'm(): Record<string, number>'],
  ])('is reported for %s', async (_, inherited, redeclared) => {
    const errors = await compileJsiiForErrors(`
      export interface IA { ${inherited}; }
      export interface IB extends IA { ${redeclared}; }
    `);

    expect(errors).toContain(JSII5015);
  });
});

describe('static members and nested types', () => {
  test('an enum can share its name with a namespace of nested types', async () => {
    expect(
      await compileJsiiForErrors(`
        export enum Color { RED, GREEN }
        export namespace Color { export class Red {} }
      `),
    ).toEqual([]);
  });
});
