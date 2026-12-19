import * as fs from 'node:fs';
import * as path from 'node:path';
import { SPEC_FILE_NAME } from '@jsii/spec';
import { DiagnosticCategory } from 'typescript';
import { compileForDiagnostics } from './helpers';
import { compileJsiiForTest } from '../../src';
import { TestWorkspace } from '../../src/helpers';
import { JsiiDiagnostic } from '../../src/jsii-diagnostic';

describe('JSII3005 type-model/type-used-as-interface', () => {
  test('is reported when an interface extends a collection type', async () => {
    // The order in which the two are reported is not specified.
    expect(
      (
        await compileForDiagnostics(`
        export interface IStrings extends Array<string> {
          readonly extra: string;
        }
      `)
      ).sort(),
    ).toEqual([
      'JSII3004: Illegal extends clause for an exported API: VariableDeclaration',
      'JSII3005: Type "array<string>" cannot be used as an interface',
    ]);
  });

  test('is reported when a behavioral interface extends a class', async () => {
    expect(
      await compileForDiagnostics(`
        export class Klass {
          public method(): void {}
        }
        export interface IExtendsClass extends Klass {
          other(): void;
        }
      `),
    ).toEqual(['JSII3005: Type "testpkg.Klass" cannot be used as an interface']);
  });

  test('is reported when a struct extends a class', async () => {
    expect(
      await compileForDiagnostics(`
        export class Klass {
          public readonly prop: string = 'value';
        }
        export interface ExtendsClass extends Klass {
          readonly other: string;
        }
      `),
    ).toEqual(['JSII3005: Type "testpkg.Klass" cannot be used as an interface']);
  });
});

describe('unresolvable heritage clauses', () => {
  test('a class implementing an unknown type reports only the TypeScript error', async () => {
    expect(await compileForDiagnostics('export class Klass implements Unknown {}')).toEqual([
      "TS2304: Cannot find name 'Unknown'.",
    ]);
  });

  test('a class extending an unknown type reports only the TypeScript error', async () => {
    expect(await compileForDiagnostics('export class Klass extends Unknown {}')).toEqual([
      "TS2304: Cannot find name 'Unknown'.",
    ]);
  });

  test('an interface extending an unknown type reports only the TypeScript error', async () => {
    expect(await compileForDiagnostics('export interface IKlass extends Unknown { readonly value: string; }')).toEqual([
      "TS2304: Cannot find name 'Unknown'.",
    ]);
  });

  test.each(['null', '(null)'])('a class extending %s compiles without a base', async (base) => {
    const result = await compileJsiiForTest(`export class Klass extends ${base} {}`);

    expect(result.assembly.types!['testpkg.Klass']).not.toHaveProperty('base');
  });

  test.each([
    ['a class', 'export class Klass extends Foo {}'],
    ['an interface', 'export interface IKlass extends Foo { readonly value: string; }'],
  ])('%s extending a type from a missing module reports only the TypeScript error', async (_kind, declaration) => {
    expect(await compileForDiagnostics(`import { Foo } from 'not-installed-pkg';\n${declaration}`)).toEqual([
      "TS2307: Cannot find module 'not-installed-pkg' or its corresponding type declarations.",
    ]);
  });

  describe('that TypeScript does not report', () => {
    /**
     * Asserts that the build fails with a jsii error and writes no assembly.
     *
     * This deliberately does not pin the diagnostic code or message.
     */
    async function expectBuildFailure(
      source: { 'index.ts': string; [name: string]: string },
      declarations: Record<string, string> = {},
    ) {
      await TestWorkspace.withWorkspace(async (ws) => {
        // Written next to the sources instead of passed as sources, so a passing build does not look for their .js
        for (const [name, content] of Object.entries(declarations)) {
          fs.writeFileSync(path.join(ws.rootDirectory, name), content);
        }
        const result = await compileJsiiForTest(source, {
          captureDiagnostics: true,
          compilationDirectory: ws.rootDirectory,
        });

        expect(result.type).toBe('failure');
        expect(
          result.diagnostics.some((d) => JsiiDiagnostic.isJsiiDiagnostic(d) && d.category === DiagnosticCategory.Error),
        ).toBe(true);
        expect(fs.existsSync(path.join(ws.rootDirectory, SPEC_FILE_NAME))).toBe(false);
      });
    }

    test.each(['@ts-expect-error', '@ts-ignore'])(
      'a class implementing a type with a suppressed error (%s)',
      async (directive) => {
        await expectBuildFailure({
          'index.ts': `
          export interface IKnown { readonly value: string; }
          export class Klass implements
            // ${directive}
            Unknown, IKnown {
            public readonly value = 'value';
          }
        `,
        });
      },
    );

    test('a class implementing a type that is unresolved in a declaration file (skipLibCheck)', async () => {
      await expectBuildFailure({
        'dep.d.ts': "export { IFoo } from 'not-installed-pkg';",
        'index.ts': `
          import { IFoo } from './dep';
          export interface IKnown { readonly value: string; }
          export class Klass implements IFoo, IKnown { public readonly value = 'value'; }
        `,
      });
    });

    test('reports an unresolved implements type at its location and keeps checking other types', async () => {
      const result = await compileJsiiForTest(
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

    test.each(['@ts-expect-error', '@ts-ignore'])(
      'a class extending a type with a suppressed error (%s)',
      async (directive) => {
        await expectBuildFailure({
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
      async (directive) => {
        await expectBuildFailure({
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

    test('a class extending a type that is unresolved in a declaration file (skipLibCheck)', async () => {
      await expectBuildFailure(
        {
          'index.ts': `
          import { Foo } from './dep';
          export class Klass extends Foo { public readonly value = 'value'; }
        `,
        },
        { 'dep.d.ts': "export { Foo } from 'not-installed-pkg';" },
      );
    });

    test('reports the unresolved type at its location and keeps checking other types', async () => {
      const result = await compileJsiiForTest(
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

    test('an interface extending a type that is unresolved in a declaration file (skipLibCheck)', async () => {
      await expectBuildFailure(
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

describe('a class merged with an interface', () => {
  test('keeps the base class of the class, and ignores a class that the interface extends', async () => {
    const result = await compileJsiiForTest(`
      export class A {}
      export class B {}
      export class K extends A {}
      export interface K extends B {}
    `);

    expect(result.assembly.types!['testpkg.K']).toMatchObject({ kind: 'class', base: 'testpkg.A' });
    expect(result.assembly.types!['testpkg.K']).not.toHaveProperty('interfaces');
  });
});
