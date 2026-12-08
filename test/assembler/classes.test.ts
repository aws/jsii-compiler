import * as fs from 'node:fs';
import * as path from 'node:path';
import * as spec from '@jsii/spec';
import { Diagnostic, DiagnosticCategory, flattenDiagnosticMessageText } from 'typescript';

import { compileJsiiForTest, TestWorkspace } from '../../src/helpers';
import { JsiiDiagnostic } from '../../src/jsii-diagnostic';

function classOf(source: string, name = 'Klass'): spec.ClassType {
  const type = compileJsiiForTest(source).assembly.types?.[`testpkg.${name}`];
  expect(type?.kind).toBe(spec.TypeKind.Class);
  return type as spec.ClassType;
}

describe('classes', () => {
  test('a class is registered under the package name, with its source location', () => {
    const klass = classOf('export class Klass {}');

    expect(klass).toMatchObject({
      assembly: 'testpkg',
      fqn: 'testpkg.Klass',
      name: 'Klass',
      locationInModule: { filename: 'index.ts', line: 1 },
    });
  });

  test('a class that is not exported is not part of the assembly', () => {
    const { assembly } = compileJsiiForTest('export class Klass {}\nclass Hidden {}\nvoid Hidden;');

    expect(Object.keys(assembly.types ?? {})).toEqual(['testpkg.Klass']);
  });

  test('the constructor becomes the initializer, with its parameters', () => {
    const klass = classOf(`
      export class Klass {
        public constructor(name: string, count?: number) { void name; void count; }
      }
    `);

    expect(klass.initializer?.parameters).toEqual([
      { name: 'name', type: { primitive: 'string' } },
      { name: 'count', optional: true, type: { primitive: 'number' } },
    ]);
  });

  test('a class without a constructor has no initializer parameters', () => {
    const klass = classOf('export class Klass {}');

    expect(klass.initializer?.parameters).toBeUndefined();
  });

  test('a protected constructor with parameters is a protected initializer', () => {
    const klass = classOf('export class Klass { protected constructor(_name: string) {} }');

    expect(klass.initializer?.protected).toBe(true);
  });

  test('a protected constructor without parameters is a protected initializer', () => {
    const klass = classOf('export class Klass { protected constructor() {} }');

    expect(klass.initializer).toBeDefined();
    expect(klass.initializer?.protected).toBe(true);
    expect(klass.initializer?.parameters).toBeUndefined();
  });

  test('a public constructor without parameters is not protected', () => {
    const klass = classOf('export class Klass { public constructor() {} }');

    expect(klass.initializer).toBeDefined();
    expect(klass.initializer?.protected).toBeUndefined();
  });

  test('a private constructor leaves the class without an initializer', () => {
    const klass = classOf(
      'export class Klass { private constructor() {} public static create(): Klass { return new Klass(); } }',
    );

    expect(klass.initializer).toBeUndefined();
    expect(klass.methods?.map((m) => m.name)).toEqual(['create']);
  });

  test('an abstract class is marked as abstract, and so are its abstract members', () => {
    const klass = classOf(`
      export abstract class Klass {
        public abstract readonly value: string;
        public abstract compute(): number;
        public concrete(): void {}
      }
    `);

    expect(klass.abstract).toBe(true);
    expect(klass.properties?.find((p) => p.name === 'value')).toMatchObject({ abstract: true, immutable: true });
    expect(klass.methods?.find((m) => m.name === 'compute')).toMatchObject({ abstract: true });
    expect(klass.methods?.find((m) => m.name === 'concrete')?.abstract).toBeUndefined();
  });

  test('a class that is not abstract is not marked as abstract', () => {
    expect(classOf('export class Klass {}').abstract).toBeUndefined();
  });
});

describe('class properties', () => {
  const klass = () =>
    classOf(`
      export class Klass {
        public readonly immutable: string = 'a';
        public mutable: number = 1;
        public optional?: boolean;
        public readonly optionalImmutable?: string;
        protected readonly guarded: string = 'g';
        private readonly hidden: string = 'h';
        public get computed(): string { return 'c'; }
        public get withSetter(): string { return 's'; }
        public set withSetter(_value: string) {}
        public constructor() { void this.hidden; }
      }
    `);
  const property = (name: string) => klass().properties?.find((p) => p.name === name);

  test('readonly properties are immutable', () => {
    expect(property('immutable')).toMatchObject({ immutable: true, type: { primitive: 'string' } });
  });

  test('properties that are not readonly are mutable', () => {
    expect(property('mutable')?.immutable).toBeUndefined();
    expect(property('mutable')?.type).toEqual({ primitive: 'number' });
  });

  test('a question mark makes a property optional', () => {
    expect(property('optional')).toMatchObject({ optional: true, type: { primitive: 'boolean' } });
    expect(property('optionalImmutable')).toMatchObject({ optional: true, immutable: true });
  });

  test('a getter without a setter is immutable', () => {
    expect(property('computed')).toMatchObject({ immutable: true });
  });

  test('a getter with a setter is mutable', () => {
    expect(property('withSetter')?.immutable).toBeUndefined();
  });

  test('protected properties are marked as protected', () => {
    expect(property('guarded')).toMatchObject({ protected: true });
  });

  test('private properties are not part of the assembly', () => {
    expect(property('hidden')).toBeUndefined();
  });
});

describe('class methods', () => {
  test('methods have their parameters and return type', () => {
    const klass = classOf(`
      export class Klass {
        public greet(name: string, times?: number): string { void name; void times; return ''; }
        public nothing(): void {}
      }
    `);

    const [greet, nothing] = klass.methods!;
    expect(greet).toMatchObject({
      name: 'greet',
      parameters: [
        { name: 'name', type: { primitive: 'string' } },
        { name: 'times', optional: true, type: { primitive: 'number' } },
      ],
      returns: { type: { primitive: 'string' } },
    });
    expect(nothing.name).toBe('nothing');
    expect(nothing.returns).toBeUndefined();
  });

  test('a method that may return undefined has an optional return value', () => {
    const klass = classOf('export class Klass { public find(): string | undefined { return undefined; } }');

    expect(klass.methods?.[0].returns).toEqual({ optional: true, type: { primitive: 'string' } });
  });

  test('a rest parameter makes the method variadic', () => {
    const klass = classOf(
      'export class Klass { public join(separator: string, ...parts: string[]): string { void parts; return separator; } }',
    );

    expect(klass.methods?.[0]).toMatchObject({
      variadic: true,
      parameters: [
        { name: 'separator', type: { primitive: 'string' } },
        { name: 'parts', variadic: true, type: { primitive: 'string' } },
      ],
    });
  });

  test('an async method that returns a Promise is marked async, and returns the promised type', () => {
    const klass = classOf('export class Klass { public async fetch(): Promise<number> { return 1; } }');

    expect(klass.methods?.[0]).toMatchObject({ async: true, returns: { type: { primitive: 'number' } } });
  });

  test('protected methods are marked as protected', () => {
    const klass = classOf('export class Klass { protected helper(): void {} }');

    expect(klass.methods?.[0]).toMatchObject({ name: 'helper', protected: true });
  });

  test('private methods are not part of the assembly', () => {
    const klass = classOf('export class Klass { private helper(): void {} public visible(): void { this.helper(); } }');

    expect(klass.methods?.map((m) => m.name)).toEqual(['visible']);
  });
});

describe('static members', () => {
  const klass = () =>
    classOf(`
      export class Klass {
        public static readonly CONSTANT = 42;
        public static readonly INSTANCE: Klass = new Klass();
        public static counter: number = 0;
        public static create(): Klass { return new Klass(); }
      }
    `);

  test('static readonly properties are constants', () => {
    expect(klass().properties?.find((p) => p.name === 'CONSTANT')).toMatchObject({
      static: true,
      const: true,
      immutable: true,
      type: { primitive: 'number' },
    });
  });

  test('static properties can have the type of their own class', () => {
    expect(klass().properties?.find((p) => p.name === 'INSTANCE')).toMatchObject({
      static: true,
      type: { fqn: 'testpkg.Klass' },
    });
  });

  test('static properties that are not readonly are mutable', () => {
    const counter = klass().properties?.find((p) => p.name === 'counter');

    expect(counter?.static).toBe(true);
    expect(counter?.immutable).toBeUndefined();
  });

  test('static methods are marked as static', () => {
    expect(klass().methods?.find((m) => m.name === 'create')).toMatchObject({
      static: true,
      returns: { type: { fqn: 'testpkg.Klass' } },
    });
  });
});

describe('inheritance', () => {
  const source = `
    export interface IFirst { first(): void }
    export interface ISecond { readonly second: string }
    export class Base { public inherited(): void {} public overridden(): string { return 'base'; } }
    export class Derived extends Base implements IFirst, ISecond {
      public readonly second = 's';
      public first(): void {}
      public overridden(): string { return 'derived'; }
    }
  `;
  const derived = () => classOf(source, 'Derived');

  test('the base class is recorded by name', () => {
    expect(derived().base).toBe('testpkg.Base');
  });

  test('the implemented interfaces are recorded, in declaration order', () => {
    expect(derived().interfaces).toEqual(['testpkg.IFirst', 'testpkg.ISecond']);
  });

  test('inherited members are not repeated in the derived class', () => {
    expect(derived().methods?.map((m) => m.name)).not.toContain('inherited');
  });

  test('a member that overrides one of the base class points to it', () => {
    expect(derived().methods?.find((m) => m.name === 'overridden')?.overrides).toBe('testpkg.Base');
  });

  test('a member that implements an interface points to it', () => {
    expect(derived().methods?.find((m) => m.name === 'first')?.overrides).toBe('testpkg.IFirst');
    expect(derived().properties?.find((p) => p.name === 'second')?.overrides).toBe('testpkg.ISecond');
  });

  test('a class without a base class does not have the "base" attribute', () => {
    expect(classOf(source, 'Base').base).toBeUndefined();
  });
});

describe('unresolvable extends clauses', () => {
  // https://github.com/aws/jsii-compiler/issues/3166
  test('a class implementing an unknown type reports only the TypeScript error', () => {
    expect(compileForDiagnostics('export class Klass implements Unknown {}')).toEqual([
      "TS2304: Cannot find name 'Unknown'.",
    ]);
  });

  test('reports a suppressed unresolved implements type at its location and keeps checking other types', () => {
    const result = compileJsiiForTest(
      {
        'index.ts': `
        export interface IKnown { readonly value: string; }
        export class Klass implements
          // @ts-expect-error
          Unknown, IKnown {
          public readonly value = 'value';
        }
        export * from './other';
      `,
        'other.ts': 'export class Generic<T> { public value?: T; }',
      },
      { captureDiagnostics: true },
    );

    const jsiiErrors = result.diagnostics.filter(JsiiDiagnostic.isJsiiDiagnostic).filter((d) => d.jsiiCode > 3);
    expect(jsiiErrors.map((d) => d.jsiiCode).sort()).toEqual([1006, 9997]);
    expect(jsiiErrors.find((d) => d.jsiiCode === 9997)?.file?.fileName).toMatch(/index\.ts$/);
  });
  test('a class extending an unknown type reports only the TypeScript error', () => {
    expect(compileForDiagnostics('export class Klass extends Unknown {}')).toEqual([
      "TS2304: Cannot find name 'Unknown'.",
    ]);
  });

  test('an interface extending an unknown type reports only the TypeScript error', () => {
    expect(compileForDiagnostics('export interface IKlass extends Unknown { readonly value: string; }')).toEqual([
      "TS2304: Cannot find name 'Unknown'.",
    ]);
  });

  test.each(['null', '(null)'])('a class extending %s compiles without a base', (base) => {
    const result = compileJsiiForTest(`export class Klass extends ${base} {}`);

    expect(result.assembly.types!['testpkg.Klass']).not.toHaveProperty('base');
  });

  test.each([
    ['a class', 'export class Klass extends Foo {}'],
    ['an interface', 'export interface IKlass extends Foo { readonly value: string; }'],
  ])('%s extending a type from a missing module reports only the TypeScript error', (_kind, declaration) => {
    expect(compileForDiagnostics(`import { Foo } from 'not-installed-pkg';\n${declaration}`)).toEqual([
      "TS2307: Cannot find module 'not-installed-pkg' or its corresponding type declarations.",
    ]);
  });

  describe('that TypeScript does not report', () => {
    /**
     * Asserts that the build fails with a jsii error and writes no assembly.
     *
     * This deliberately does not pin the diagnostic code or message.
     */
    function expectBuildFailure(
      source: { 'index.ts': string; [name: string]: string },
      declarations: Record<string, string> = {},
    ) {
      TestWorkspace.withWorkspace((ws) => {
        // Written next to the sources instead of passed as sources, so a passing build does not look for their .js
        for (const [name, content] of Object.entries(declarations)) {
          fs.writeFileSync(path.join(ws.rootDirectory, name), content);
        }
        const result = compileJsiiForTest(source, { captureDiagnostics: true, compilationDirectory: ws.rootDirectory });

        expect(result.type).toBe('failure');
        expect(
          result.diagnostics.some((d) => JsiiDiagnostic.isJsiiDiagnostic(d) && d.category === DiagnosticCategory.Error),
        ).toBe(true);
        expect(fs.existsSync(path.join(ws.rootDirectory, spec.SPEC_FILE_NAME))).toBe(false);
      });
    }

    test.each(['@ts-expect-error', '@ts-ignore'])(
      'a class extending a type with a suppressed error (%s)',
      (directive) => {
        expectBuildFailure({
          'index.ts': `
          export class Klass extends
            // ${directive}
            Unknown {
            public readonly value = 'value';
          }
        `,
        });
      },
    );

    test.each(['@ts-expect-error', '@ts-ignore'])(
      'an interface extending a type with a suppressed error (%s)',
      (directive) => {
        expectBuildFailure({
          'index.ts': `
          export interface IKnown { readonly other: string; }
          export interface IKlass extends
            // ${directive}
            Unknown, IKnown {
            readonly value: string;
          }
        `,
        });
      },
    );

    test('a class extending a type that is unresolved in a declaration file (skipLibCheck)', () => {
      expectBuildFailure(
        {
          'index.ts': `
          import { Foo } from './dep';
          export class Klass extends Foo { public readonly value = 'value'; }
        `,
        },
        { 'dep.d.ts': "export { Foo } from 'not-installed-pkg';" },
      );
    });

    test('reports the unresolved type at its location and keeps checking other types', () => {
      const result = compileJsiiForTest(
        {
          'index.ts': `
          export class Klass extends
            // @ts-expect-error
            Unknown {}
          export * from './other';
        `,
          'other.ts': 'export class Generic<T> { public value?: T; }',
        },
        { captureDiagnostics: true },
      );

      const jsiiErrors = result.diagnostics.filter(JsiiDiagnostic.isJsiiDiagnostic).filter((d) => d.jsiiCode > 3);
      expect(jsiiErrors.map((d) => d.jsiiCode).sort()).toEqual([1006, 9997]);
      expect(jsiiErrors.find((d) => d.jsiiCode === 9997)?.file?.fileName).toMatch(/index\.ts$/);
    });

    test('an interface extending a type that is unresolved in a declaration file (skipLibCheck)', () => {
      expectBuildFailure(
        {
          'index.ts': `
          import { IFoo } from './dep';
          export interface IKlass extends IFoo { readonly value: string; }
        `,
        },
        { 'dep.d.ts': "export { IFoo } from 'not-installed-pkg';" },
      );
    });
  });
});

/**
 * Compiles the given source and returns its diagnostics (of any category), as "<code>: <message>" strings.
 *
 * The warnings about missing package metadata (JSII0001 to JSII0003) that every test package gets are left out.
 */
function compileForDiagnostics(source: string | { 'index.ts': string; [name: string]: string }): string[] {
  const result = compileJsiiForTest(source, { captureDiagnostics: true });
  return result.diagnostics
    .filter((d) => !JsiiDiagnostic.isJsiiDiagnostic(d) || d.jsiiCode > 3)
    .map((d: Diagnostic) => {
      const code = JsiiDiagnostic.isJsiiDiagnostic(d) ? `JSII${d.jsiiCode}` : `TS${d.code}`;
      return `${code}: ${flattenDiagnosticMessageText(d.messageText, '\n')}`;
    });
}
