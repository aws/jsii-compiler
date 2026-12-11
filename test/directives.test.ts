import * as ts from 'typescript';
import { sourceToAssemblyHelper } from '../lib';
import { JsiiDiagnostic, compileJsiiForTest } from '../src';
import { compileJsiiForErrors } from './compiler-helpers';
import { Directives } from '../src/directives';
import { formatDiagnostic, stripAnsi } from '../src/utils';

test('non-directive tags', () => {
  // Given
  const sourceFile = ts.createSourceFile(
    'test.ts',
    `export class Internal { /** @param param some parameter */ public constructor(public readonly param: unknown) {} }`,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const classDecl = sourceFile.statements[0] as ts.ClassDeclaration;
  const ctorDecl = classDecl.members[0];

  // When
  const directives = Directives.of(ctorDecl, unexpectedDiagnostic);

  // Then
  expect(directives.tsInternal).toBeFalsy();
  expect(directives.ignore).toBeFalsy();
});

describe('@internal', () => {
  test('set on declaration', () => {
    // Given
    const sourceFile = ts.createSourceFile(
      'test.ts',
      `/** @internal */ export class Internal { public constructor() {} }`,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    const classDecl = sourceFile.statements[0];

    // When
    const directives = Directives.of(classDecl, unexpectedDiagnostic);

    // Then
    expect(directives.tsInternal).toBeTruthy();
    expect(directives.ignore).toBeFalsy();
  });

  test('set on parent declaration', () => {
    // Given
    const sourceFile = ts.createSourceFile(
      'test.ts',
      `/** @internal */ export class Internal { public constructor() {} }`,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    const classDecl = sourceFile.statements[0] as ts.ClassDeclaration;
    const ctorDecl = classDecl.members[0];

    // When
    const directives = Directives.of(ctorDecl, unexpectedDiagnostic);

    // Then
    expect(directives.tsInternal).toBeFalsy();
    expect(directives.ignore).toBeFalsy();
  });
});

describe('@jsii', () => {
  test('without content', () => {
    // Given
    const sourceFile = ts.createSourceFile(
      'test.ts',
      `/** @jsii */ export class Internal { public constructor() {} }`,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    const classDecl = sourceFile.statements[0];
    let hadDiagnostic = false;
    const onDiagnostic = (diag: JsiiDiagnostic) => {
      expect(hadDiagnostic).toBeFalsy();
      const formatted = formatDiagnostic(diag, __dirname);
      expect(stripAnsi(formatted)).toMatchInlineSnapshot(`
        "test.ts:1:5 - warning JSII2000: Missing argument to @jsii directive. Refer to the jsii compiler documentation for more information. [jsii-directive/missing-argument]

        1 /** @jsii */ export class Internal { public constructor() {} }
              ~~~~~~

        "
      `);
      hadDiagnostic = true;
    };

    // When
    const directives = Directives.of(classDecl, onDiagnostic);

    // Then
    expect(hadDiagnostic).toBeTruthy();
    expect(directives.tsInternal).toBeFalsy();
    expect(directives.ignore).toBeFalsy();
  });

  test('with unknown directive', () => {
    // Given
    const sourceFile = ts.createSourceFile(
      'test.ts',
      `/** @jsii absolutely-not-a-directive */ export class Internal { public constructor() {} }`,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    const classDecl = sourceFile.statements[0];
    let hadDiagnostic = false;
    const onDiagnostic = (diag: JsiiDiagnostic) => {
      expect(hadDiagnostic).toBeFalsy();
      const formatted = formatDiagnostic(diag, __dirname);
      expect(stripAnsi(formatted)).toMatchInlineSnapshot(`
        "test.ts:1:5 - warning JSII2999: Unknown @jsii directive: "absolutely-not-a-directive". Refer to the jsii compiler documentation for more information. [jsii-directive/unknown]

        1 /** @jsii absolutely-not-a-directive */ export class Internal { public constructor() {} }
              ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

        "
      `);
      hadDiagnostic = true;
    };

    // When
    const directives = Directives.of(classDecl, onDiagnostic);

    // Then
    expect(hadDiagnostic).toBeTruthy();
    expect(directives.tsInternal).toBeFalsy();
    expect(directives.ignore).toBeFalsy();
  });

  test('one known, one unknown directive', () => {
    // Given
    const sourceFile = ts.createSourceFile(
      'test.ts',
      `/**
       * @jsii absolutely-not-a-directive
       * @jsii ignore
       */
      export class Ignored { public constructor() {} }`,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    const classDecl = sourceFile.statements[0];
    let hadDiagnostic = false;
    const onDiagnostic = (diag: JsiiDiagnostic) => {
      expect(hadDiagnostic).toBeFalsy();
      const formatted = formatDiagnostic(diag, __dirname);
      expect(stripAnsi(formatted)).toMatchInlineSnapshot(`
        "test.ts:2:10 - warning JSII2999: Unknown @jsii directive: "absolutely-not-a-directive". Refer to the jsii compiler documentation for more information. [jsii-directive/unknown]

        2        * @jsii absolutely-not-a-directive
                   ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
        3        * @jsii ignore
          ~~~~~~~~~

        "
      `);
      hadDiagnostic = true;
    };

    // When
    const directives = Directives.of(classDecl, onDiagnostic);

    // Then
    expect(hadDiagnostic).toBeTruthy();
    expect(directives.tsInternal).toBeFalsy();
    expect(directives.ignore).toBeTruthy();
  });

  test('one known, one unknown directive in multi-line style', () => {
    // Given
    const sourceFile = ts.createSourceFile(
      'test.ts',
      `/**
       * @jsii absolutely-not-a-directive
       *       ignore
       */
      export class Ignored { public constructor() {} }`,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    const classDecl = sourceFile.statements[0];
    let hadDiagnostic = false;
    const onDiagnostic = (diag: JsiiDiagnostic) => {
      expect(hadDiagnostic).toBeFalsy();
      const formatted = formatDiagnostic(diag, __dirname);
      expect(stripAnsi(formatted)).toMatchInlineSnapshot(`
        "test.ts:2:10 - warning JSII2999: Unknown @jsii directive: "absolutely-not-a-directive". Refer to the jsii compiler documentation for more information. [jsii-directive/unknown]

        2        * @jsii absolutely-not-a-directive
                   ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
        3        *       ignore
          ~~~~~~~~~~~~~~~~~~~~~
        4        */
          ~~~~~~~

        "
      `);
      hadDiagnostic = true;
    };

    // When
    const directives = Directives.of(classDecl, onDiagnostic);

    // Then
    expect(hadDiagnostic).toBeTruthy();
    expect(directives.tsInternal).toBeFalsy();
    expect(directives.ignore).toBeTruthy();
  });

  test('ignore declaration', () => {
    // Given
    const sourceFile = ts.createSourceFile(
      'test.ts',
      `/** @jsii ignore */ export class Ignored { public constructor() {} }`,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    const classDecl = sourceFile.statements[0];

    // When
    const directives = Directives.of(classDecl, unexpectedDiagnostic);

    // Then
    expect(directives.tsInternal).toBeFalsy();
    expect(directives.ignore).toBeTruthy();
  });

  test('ignore declaration on index signature', () => {
    // Given
    const sourceFile = ts.createSourceFile(
      'test.ts',
      `export class Ignored {
        public constructor() {}
        /** @jsii ignore */
        [key: string]: unknown;
      }`,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    const classDecl = sourceFile.statements[0] as ts.ClassDeclaration;
    const indexSignature = classDecl.members[1];

    // When
    const directives = Directives.of(indexSignature, unexpectedDiagnostic);

    // Then
    expect(directives.tsInternal).toBeFalsy();
    expect(directives.ignore).toBeTruthy();
  });

  test('suppress directive', () => {
    // Given
    const sourceFile = ts.createSourceFile(
      'test.ts',
      `export class Foo {
        public constructor() {}
        /** @jsii suppress JSII5019 this name is intentional */
        public foo(): void {}
      }`,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    const classDecl = sourceFile.statements[0] as ts.ClassDeclaration;
    const methodDecl = classDecl.members[1];

    // When
    const directives = Directives.of(methodDecl, unexpectedDiagnostic);

    // Then
    expect(directives.suppressions).toEqual(['JSII5019']);
  });

  test('multiple suppress directives', () => {
    // Given
    const sourceFile = ts.createSourceFile(
      'test.ts',
      `export class Foo {
        public constructor() {}
        /**
         * @jsii suppress JSII5018
         * @jsii suppress JSII5019
         */
        public foo(): void {}
      }`,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    const classDecl = sourceFile.statements[0] as ts.ClassDeclaration;
    const methodDecl = classDecl.members[1];

    // When
    const directives = Directives.of(methodDecl, unexpectedDiagnostic);

    // Then
    expect(directives.suppressions).toEqual(['JSII5018', 'JSII5019']);
  });
});

describe('@jsii ignore', () => {
  test('without an ignore directive, extending a mapped type emits JSII3004', () => {
    const errors = compileJsiiForErrors(`
      export interface Base {
        readonly foo: string;
      }
      export interface Derived extends Partial<Base> {
        readonly baz: number;
      }
    `);
    expect(errors).toEqual([expect.stringMatching(/Illegal extends clause.*MappedType/)]);
  });

  test('an interface extending a mapped type does not emit an error when ignored', () => {
    const errors = compileJsiiForErrors(`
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

  test('a class extending a mapped type does not emit an error when ignored', () => {
    const errors = compileJsiiForErrors(`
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

  test('an ignored interface is excluded from the assembly', () => {
    const assembly = sourceToAssemblyHelper(`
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

  test('an ignored class is excluded from the assembly', () => {
    const assembly = sourceToAssemblyHelper(`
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

  test('an ignored member is excluded from its type', () => {
    const assembly = sourceToAssemblyHelper(`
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

  test('an ignored type is effectively private and cannot be exposed on the public API', () => {
    const errors = compileJsiiForErrors(`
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
  test('an ignored enum is excluded from the assembly', () => {
    const assembly = sourceToAssemblyHelper(`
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
  test('an ignored namespace excludes all of its nested declarations', () => {
    const assembly = sourceToAssemblyHelper(`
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
  test('a merged declaration is kept when only some declarations are ignored', () => {
    const assembly = sourceToAssemblyHelper(`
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

  test('a merged declaration is excluded only when every declaration is ignored', () => {
    const assembly = sourceToAssemblyHelper(`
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

const STRUCT_DIRECTIVE_MESSAGE =
  'Illegal use of "@jsii struct" directive. It is only valid on interfaces with only readonly properties.';
const STRUCT_HINT_MESSAGE =
  'Illegal use of "@struct" hint. It is only valid on interfaces with only readonly properties.';

describe('JSII7001 "@jsii struct" on a non-interface', () => {
  // https://github.com/aws/jsii-compiler/issues/2942
  // https://github.com/aws/jsii-compiler/issues/3494: it is an error, like the "@struct" hint
  test.each([
    ['a class', '/** @jsii struct */ export class Klass {}', 'Klass'],
    ['an enum', '/** @jsii struct */ export enum Enm { A }', 'Enm'],
    ['a property', 'export class Klass {\n  /** @jsii struct */\n  public readonly a?: string;\n}', 'a'],
  ])('is reported as an error for "@jsii struct" on %s', (_, source, annotated) => {
    const all = jsiiDiagnostics(source);
    const codes = all.map((d) => d.jsiiCode);
    expect(codes).not.toContain(2100);
    expect(codes).not.toContain(2999);

    const diagnostics = all.filter((d) => d.jsiiCode === 7001);
    expect(diagnostics).toHaveLength(1);
    const [diag] = diagnostics;
    expect(diag.category).toBe(ts.DiagnosticCategory.Error);
    expect(diag.messageText).toBe(STRUCT_DIRECTIVE_MESSAGE);
    expect(diag.file?.text.slice(diag.start, diag.start! + diag.length!).trim()).toBe('@jsii struct');
    expect(diag.relatedInformation).toHaveLength(1);
    const [related] = diag.relatedInformation!;
    expect(related.messageText).toBe('The annotated declaration is here');
    expect(related.file?.text.slice(related.start, related.start! + related.length!)).toBe(annotated);
  });

  test('is reported with the same code and category as the "@struct" hint on a class', () => {
    const report = (tag: string) =>
      jsiiDiagnostics(`/** ${tag} */ export class Klass {}`)
        .filter((d) => d.jsiiCode === 2100 || d.jsiiCode === 7001)
        .map((d) => ({ code: d.jsiiCode, category: d.category, message: d.messageText }));

    expect(report('@struct')).toEqual([
      { code: 7001, category: ts.DiagnosticCategory.Error, message: STRUCT_HINT_MESSAGE },
    ]);
    expect(report('@jsii struct')).toEqual([
      { code: 7001, category: ts.DiagnosticCategory.Error, message: STRUCT_DIRECTIVE_MESSAGE },
    ]);
  });
});

describe('@jsii struct', () => {
  test('on an interface works like the @struct hint', () => {
    // Without the hint, an interface whose name starts with "I" is not a struct.
    const compile = (tag: string) => {
      const result = compileJsiiForTest(`/** ${tag} */ export interface IConfig { readonly a: string }`, {
        captureDiagnostics: true,
      });
      if (result.type !== 'success') {
        throw new Error(`Compilation with ${tag} failed`);
      }
      return result;
    };
    const hint = compile('@struct');
    const directive = compile('@jsii struct');

    expect(directive.assembly.types?.['testpkg.IConfig']).toMatchObject({ datatype: true });
    expect(directive.assembly.types).toEqual(hint.assembly.types);
    expect(directive.diagnostics.map((d) => d.code)).toEqual(hint.diagnostics.map((d) => d.code));
  });

  // The message names what was written: the "@jsii struct" directive or the "@struct" hint.
  test.each([
    ['@jsii struct', STRUCT_DIRECTIVE_MESSAGE],
    ['@struct', STRUCT_HINT_MESSAGE],
  ])('%s on an interface with a method reports JSII7001 at the tag', (tag, message) => {
    const diagnostics = jsiiDiagnostics(`/** ${tag} */ export interface IConfig { method(): void }`).filter(
      (d) => d.jsiiCode === 7001,
    );

    expect(diagnostics).toHaveLength(1);
    const [diag] = diagnostics;
    expect(diag.category).toBe(ts.DiagnosticCategory.Error);
    expect(diag.messageText).toBe(message);
    expect(diag.file?.text.slice(diag.start, diag.start! + diag.length!)).toContain(tag);
  });

  test('on a later declaration of a merged interface with a method reports JSII7001 at the directive', () => {
    const diagnostics = jsiiDiagnostics(
      'export interface IConfig { readonly a: string }\n/** @jsii struct */\nexport interface IConfig { method(): void }',
    ).filter((d) => d.jsiiCode === 7001);

    expect(diagnostics).toHaveLength(1);
    const [diag] = diagnostics;
    expect(diag.messageText).toBe(STRUCT_DIRECTIVE_MESSAGE);
    expect(diag.file?.text.slice(diag.start, diag.start! + diag.length!)).toContain('@jsii struct');
  });
});

describe('directives on overloads', () => {
  // https://github.com/aws/jsii-compiler/issues/3359
  // Each overload has its own doc comment: a directive or hint is reported where it was written, on any overload.
  const overloads = {
    constructor: (tag: (n: number) => string) =>
      `export class Klass {\n${tag(0)}  public constructor();\n${tag(
        1,
      )}  public constructor(a: string);\n  public constructor(_a?: string) {}\n}`,
    method: (tag: (n: number) => string) =>
      `export class Klass {\n${tag(0)}  public m(): void;\n${tag(
        1,
      )}  public m(a: string): void;\n  public m(_a?: string): void {}\n}`,
  };

  function diagnosticsFor(kind: keyof typeof overloads, comment: string, code: number, annotated: readonly number[]) {
    const source = overloads[kind]((n) => (annotated.includes(n) ? `  /** ${comment} */\n` : ''));
    return jsiiDiagnostics(source)
      .filter((d) => d.jsiiCode === code)
      .map((d) => ({
        text: d.file?.text.slice(d.start, d.start! + d.length!).trim(),
        line: d.file && d.file.getLineAndCharacterOfPosition(d.start!).line + 1,
        related: d.relatedInformation?.map((r) => r.file?.text.slice(r.start, r.start! + r.length!)),
      }));
  }

  describe.each(['constructor', 'method'] as const)('on a %s', (kind) => {
    const first = kind === 'constructor' ? 'public constructor();' : 'm';
    const later = kind === 'constructor' ? 'public constructor(a: string);' : 'm';

    test.each([
      ['@jsii struct', 7001],
      ['@jsii bogus', 2999],
      ['@struct', 7001],
    ])('%s on the first overload is reported at the comment', (comment, code) => {
      expect(diagnosticsFor(kind, comment, code, [0])).toEqual([expect.objectContaining({ text: comment, line: 2 })]);
    });

    test.each([
      ['@jsii struct', 7001],
      ['@jsii bogus', 2999],
      ['@struct', 7001],
    ])('%s on a later overload is reported at the comment', (comment, code) => {
      expect(diagnosticsFor(kind, comment, code, [1])).toEqual([expect.objectContaining({ text: comment, line: 3 })]);
    });

    test.each([
      ['@jsii struct', 7001],
      ['@struct', 7001],
    ])('%s points at the overload it annotates', (comment, code) => {
      expect(diagnosticsFor(kind, comment, code, [1])).toEqual([expect.objectContaining({ related: [later] })]);
      expect(diagnosticsFor(kind, comment, code, [0])).toEqual([expect.objectContaining({ related: [first] })]);
    });

    test.each([
      ['@jsii struct', 7001],
      ['@jsii bogus', 2999],
      ['@struct', 7001],
    ])('%s on two overloads is reported once for each', (comment, code) => {
      expect(diagnosticsFor(kind, comment, code, [0, 1])).toEqual([
        expect.objectContaining({ text: comment, line: 2 }),
        expect.objectContaining({ text: comment, line: 4 }),
      ]);
    });
  });
});

function jsiiDiagnostics(source: string): JsiiDiagnostic[] {
  return compileJsiiForTest(source, { captureDiagnostics: true }).diagnostics.filter(JsiiDiagnostic.isJsiiDiagnostic);
}

function unexpectedDiagnostic(diag: JsiiDiagnostic) {
  const formatted = formatDiagnostic(diag, __dirname);
  // Always causes an assertion error
  expect(stripAnsi(formatted)).toBeUndefined();
}
