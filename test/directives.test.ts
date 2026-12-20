import { compileJsiiForTest, JsiiDiagnostic, sourceToAssemblyHelper } from '../src';
import { compileJsiiForErrors } from './compiler-helpers';

/** The types of the assembly of `source`, and its jsii diagnostics that are about the source. */
async function compile(source: string) {
  const result = await compileJsiiForTest(source, { captureDiagnostics: true });
  // JSII0001 to JSII0003 are about the package.json and README.md of the test package.
  const diagnostics = result.diagnostics.filter(JsiiDiagnostic.isJsiiDiagnostic).filter((d) => d.jsiiCode > 3);
  return { types: result.type === 'success' ? result.assembly.types ?? {} : undefined, diagnostics };
}

/** The text of `source` that a diagnostic points to. */
function textAt(source: string, diagnostic: JsiiDiagnostic): string {
  return source.slice(diagnostic.start, diagnostic.start! + diagnostic.length!);
}

test('non-directive tags', async () => {
  const { types, diagnostics } = await compile(
    'export class Internal { /** @param param some parameter */ public constructor(public readonly param: unknown) {} }',
  );

  expect(diagnostics).toEqual([]);
  expect(Object.keys(types!)).toEqual(['testpkg.Internal']);
});

describe('@internal', () => {
  test('set on declaration', async () => {
    const { types, diagnostics } = await compile('/** @internal */ export class Internal { public constructor() {} }');

    expect(diagnostics).toEqual([]);
    expect(types).toEqual({});
  });

  test('next to @jsii ignore', async () => {
    const { types, diagnostics } = await compile(
      'export class Foo {\n  /**\n   * @jsii ignore\n   * @internal\n   */\n  public x(): void {}\n}',
    );

    expect(diagnostics).toEqual([]);
    expect(types!['testpkg.Foo']).not.toHaveProperty('methods');
  });
});

describe('@jsii', () => {
  test('without content', async () => {
    const source = '/** @jsii */ export class Internal { public constructor() {} }';
    const { types, diagnostics } = await compile(source);

    expect(diagnostics.map((d) => [d.jsiiCode, d.messageText])).toEqual([
      [2000, 'Missing argument to @jsii directive. Refer to the jsii compiler documentation for more information.'],
    ]);
    expect(textAt(source, diagnostics[0])).toBe('@jsii');
    expect(Object.keys(types!)).toEqual(['testpkg.Internal']);
  });

  test('with unknown directive', async () => {
    const source = '/** @jsii absolutely-not-a-directive */ export class Internal { public constructor() {} }';
    const { types, diagnostics } = await compile(source);

    expect(diagnostics.map((d) => [d.jsiiCode, d.messageText])).toEqual([
      [
        2999,
        'Unknown @jsii directive: "absolutely-not-a-directive". Refer to the jsii compiler documentation for more information.',
      ],
    ]);
    expect(textAt(source, diagnostics[0])).toBe('@jsii absolutely-not-a-directive');
    expect(Object.keys(types!)).toEqual(['testpkg.Internal']);
  });

  test('one known, one unknown directive', async () => {
    const source = `/**
       * @jsii absolutely-not-a-directive
       * @jsii ignore
       */
      export class Ignored { public constructor() {} }`;
    const { types, diagnostics } = await compile(source);

    expect(diagnostics.map((d) => d.jsiiCode)).toEqual([2999]);
    expect(textAt(source, diagnostics[0])).toBe('@jsii absolutely-not-a-directive');
    expect(types).toEqual({});
  });

  test('one known, one unknown directive in multi-line style', async () => {
    const source = `/**
       * @jsii absolutely-not-a-directive
       *       ignore
       */
      export class Ignored { public constructor() {} }`;
    const { types, diagnostics } = await compile(source);

    expect(diagnostics.map((d) => d.jsiiCode)).toEqual([2999]);
    expect(textAt(source, diagnostics[0])).toBe('@jsii absolutely-not-a-directive\n       *       ignore');
    expect(types).toEqual({});
  });

  test('ignore declaration', async () => {
    const { types, diagnostics } = await compile(
      '/** @jsii ignore */ export class Ignored { public constructor() {} }',
    );

    expect(diagnostics).toEqual([]);
    expect(types).toEqual({});
  });

  test('ignore declaration on index signature', async () => {
    const source = (directive: string) => `export class Ignored {
        public constructor() {}
        ${directive}
        [key: string]: unknown;
      }`;

    expect((await compile(source(''))).diagnostics.map((d) => d.jsiiCode)).toEqual([1999]);
    const { types, diagnostics } = await compile(source('/** @jsii ignore */'));
    expect(diagnostics).toEqual([]);
    expect(Object.keys(types!)).toEqual(['testpkg.Ignored']);
  });

  // The suppress directive is in test/warnings.test.ts ("inline @jsii suppress").
});

describe('@jsii ignore', () => {
  test('without an ignore directive, extending a mapped type emits JSII3004', async () => {
    const errors = await compileJsiiForErrors(`
      export interface Base {
        readonly foo: string;
      }
      export interface Derived extends Partial<Base> {
        readonly baz: number;
      }
    `);
    expect(errors).toEqual([expect.stringMatching(/Illegal extends clause.*MappedType/)]);
  });

  test('an interface extending a mapped type does not emit an error when ignored', async () => {
    const errors = await compileJsiiForErrors(`
      export interface Base {
        readonly foo: string;
      }

      /** @jsii ignore */
      export interface Derived extends Partial<Base> {
        readonly baz: number;
      }
    `);
    expect(errors).toEqual([]);
  });

  test('a class extending a mapped type does not emit an error when ignored', async () => {
    const errors = await compileJsiiForErrors(`
      export interface Base {
        readonly foo: string;
        readonly bar: string;
      }

      /** @jsii ignore */
      export class Impl implements Partial<Base> {
        public readonly foo?: string;
      }
    `);
    expect(errors).toEqual([]);
  });

  test('an ignored interface is excluded from the assembly', async () => {
    const assembly = await sourceToAssemblyHelper(`
      export interface Base {
        readonly foo: string;
      }

      /** @jsii ignore */
      export interface Derived extends Partial<Base> {
        readonly baz: number;
      }
    `);

    // The ignored declaration is invisible to other languages...
    expect(assembly.types!['testpkg.Derived']).toBeUndefined();
    // ...while the rest of the API is still emitted.
    expect(assembly.types!['testpkg.Base']).toBeDefined();
  });

  test('an ignored class is excluded from the assembly', async () => {
    const assembly = await sourceToAssemblyHelper(`
      export interface Base {
        readonly foo: string;
        readonly bar: string;
      }

      /** @jsii ignore */
      export class Impl implements Partial<Base> {
        public readonly foo?: string;
      }
    `);

    expect(assembly.types!['testpkg.Impl']).toBeUndefined();
    expect(assembly.types!['testpkg.Base']).toBeDefined();
  });

  test('an ignored member is excluded from its type', async () => {
    const assembly = await sourceToAssemblyHelper(`
      export class Thing {
        public readonly visible: string = 'x';

        /** @jsii ignore */
        public readonly hidden: string = 'y';
      }
    `);

    const properties = (assembly.types!['testpkg.Thing'] as any).properties ?? [];
    const names = properties.map((p: any) => p.name);
    expect(names).toContain('visible');
    expect(names).not.toContain('hidden');
  });

  test('an ignored type is effectively private and cannot be exposed on the public API', async () => {
    const errors = await compileJsiiForErrors(`
      /** @jsii ignore */
      export interface Hidden {
        readonly foo: string;
      }

      export class Api {
        public give(): Hidden {
          return { foo: 'x' };
        }
      }
    `);

    expect(errors).toContainEqual(
      expect.stringContaining('cannot be used as the return type because it is private or @internal'),
    );
  });

  // The directive is honored on any exported declaration, not just classes and
  // interfaces. An ignored enum is dropped from the assembly entirely.
  test('an ignored enum is excluded from the assembly', async () => {
    const assembly = await sourceToAssemblyHelper(`
      /** @jsii ignore */
      export enum Hidden {
        A,
        B,
      }

      export enum Visible {
        A,
        B,
      }
    `);

    expect(assembly.types!['testpkg.Hidden']).toBeUndefined();
    expect(assembly.types!['testpkg.Visible']).toBeDefined();
  });

  // Ignoring a namespace (submodule) ignores everything nested within it, since
  // jsii never descends into an ignored declaration.
  test('an ignored namespace excludes all of its nested declarations', async () => {
    const assembly = await sourceToAssemblyHelper(`
      /** @jsii ignore */
      export namespace hidden {
        export interface Inner {
          readonly foo: string;
        }
      }

      export interface Top {
        readonly bar: string;
      }
    `);

    expect(assembly.types!['testpkg.hidden.Inner']).toBeUndefined();
    expect(assembly.types!['testpkg.Top']).toBeDefined();
  });

  // A symbol is only ignored when *every* one of its (merged) declarations is
  // marked. This keeps emission consistent with reference resolution: a type
  // with one un-ignored declaration is still part of the public API.
  test('a merged declaration is kept when only some declarations are ignored', async () => {
    const assembly = await sourceToAssemblyHelper(`
      /** @jsii ignore */
      export interface Merged {
        readonly a: string;
      }
      export interface Merged {
        readonly b: string;
      }
    `);

    expect(assembly.types!['testpkg.Merged']).toBeDefined();
  });

  test('a merged declaration is excluded only when every declaration is ignored', async () => {
    const assembly = await sourceToAssemblyHelper(`
      /** @jsii ignore */
      export interface Merged {
        readonly a: string;
      }
      /** @jsii ignore */
      export interface Merged {
        readonly b: string;
      }

      export interface Keep {
        readonly c: string;
      }
    `);

    expect(assembly.types!['testpkg.Merged']).toBeUndefined();
    expect(assembly.types!['testpkg.Keep']).toBeDefined();
  });
});
