import { DiagnosticCategory } from 'typescript';
import { compileJsiiForTest } from '../../src';
import { compileJsiiForDiagnostics } from '../compiler-helpers';

const STRUCT_DIRECTIVE_MESSAGE =
  'Illegal use of "@jsii struct" directive. It is only valid on interfaces with only readonly properties.';
const STRUCT_HINT_MESSAGE =
  'Illegal use of "@struct" hint. It is only valid on interfaces with only readonly properties.';

describe('JSII7001 "@jsii struct" on a non-interface', () => {
  // https://github.com/aws/jsii-compiler/issues/2942
  // https://github.com/aws/jsii-compiler/issues/3494: it is an error, like the "@struct" hint
  // A constructor has no name, so the related note covers the whole declaration. A parameter property has one.
  test.each([
    ['a class', '/** @jsii struct */ export class Klass {}', 'Klass'],
    ['an enum', '/** @jsii struct */ export enum Enm { A }', 'Enm'],
    ['a property', 'export class Klass {\n  /** @jsii struct */\n  public readonly a?: string;\n}', 'a'],
    [
      'a constructor',
      'export class Klass {\n  /** @jsii struct */\n  public constructor() {}\n}',
      'public constructor() {}',
    ],
    [
      'a constructor overload',
      'export class Klass {\n  /** @jsii struct */\n  public constructor();\n  public constructor(a: string);\n  public constructor(_a?: string) {}\n}',
      'public constructor();',
    ],
    [
      'a parameter property',
      'export class Klass {\n  public constructor(\n    /** @jsii struct */\n    public readonly a: string,\n  ) {}\n}',
      'a',
    ],
  ])('is reported as an error for "@jsii struct" on %s', (_, source, annotated) => {
    const all = compileJsiiForDiagnostics(source);
    const codes = all.map((d) => d.jsiiCode);
    expect(codes).not.toContain(2100);
    expect(codes).not.toContain(2999);

    const diagnostics = all.filter((d) => d.jsiiCode === 7001);
    expect(diagnostics).toHaveLength(1);
    const [diag] = diagnostics;
    expect(diag.category).toBe(DiagnosticCategory.Error);
    expect(diag.messageText).toBe(STRUCT_DIRECTIVE_MESSAGE);
    expect(diag.file?.text.slice(diag.start, diag.start! + diag.length!).trim()).toBe('@jsii struct');
    expect(diag.relatedInformation).toHaveLength(1);
    const [related] = diag.relatedInformation!;
    expect(related.messageText).toBe('The annotated declaration is here');
    expect(related.file?.text.slice(related.start, related.start! + related.length!)).toBe(annotated);
  });

  test('is reported with the same code and category as the "@struct" hint on a class', () => {
    const report = (tag: string) =>
      compileJsiiForDiagnostics(`/** ${tag} */ export class Klass {}`)
        .filter((d) => d.jsiiCode === 2100 || d.jsiiCode === 7001)
        .map((d) => ({ code: d.jsiiCode, category: d.category, message: d.messageText }));

    expect(report('@struct')).toEqual([
      { code: 7001, category: DiagnosticCategory.Error, message: STRUCT_HINT_MESSAGE },
    ]);
    expect(report('@jsii struct')).toEqual([
      { code: 7001, category: DiagnosticCategory.Error, message: STRUCT_DIRECTIVE_MESSAGE },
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
    const diagnostics = compileJsiiForDiagnostics(`/** ${tag} */ export interface IConfig { method(): void }`).filter(
      (d) => d.jsiiCode === 7001,
    );

    expect(diagnostics).toHaveLength(1);
    const [diag] = diagnostics;
    expect(diag.category).toBe(DiagnosticCategory.Error);
    expect(diag.messageText).toBe(message);
    expect(diag.file?.text.slice(diag.start, diag.start! + diag.length!)).toContain(tag);
  });

  test('on a later declaration of a merged interface with a method reports JSII7001 at the directive', () => {
    const diagnostics = compileJsiiForDiagnostics(
      'export interface IConfig { readonly a: string }\n/** @jsii struct */\nexport interface IConfig { method(): void }',
    ).filter((d) => d.jsiiCode === 7001);

    expect(diagnostics).toHaveLength(1);
    const [diag] = diagnostics;
    expect(diag.messageText).toBe(STRUCT_DIRECTIVE_MESSAGE);
    expect(diag.file?.text.slice(diag.start, diag.start! + diag.length!)).toContain('@jsii struct');
  });
});

describe('@jsii with a list of directives', () => {
  // Several directives can be given in one tag, separated by commas or new lines.
  test('empty entries in the list are skipped', () => {
    const source = '/** @jsii ignore,, */ export class Klass {}';

    expect(compileJsiiForTest(source).assembly.types ?? {}).toEqual({});
    const codes = compileJsiiForDiagnostics(source).map((d) => d.jsiiCode);
    expect(codes).not.toContain(2000);
    expect(codes).not.toContain(2999);
  });

  test('JSII2000 is reported when the list only has empty entries', () => {
    const codes = compileJsiiForDiagnostics('/** @jsii , */ export class Klass {}').map((d) => d.jsiiCode);

    expect(codes).toContain(2000);
  });
});

describe('@jsii suppress with a reason', () => {
  // The reason runs on to the next directive, so it can contain commas and wrap onto more lines.
  test.each([
    ['a comma', '/** @jsii suppress JSII5019 the name is intentional, see the docs */'],
    ['more lines', '/**\n   * @jsii suppress JSII5019 the name is intentional\n   * because it mirrors the API\n   */'],
  ])('a reason with %s is not read as another directive', (_, directive) => {
    const source = `export class Foo {\n  ${directive}\n  public foo(): void {}\n}`;

    expect(compileJsiiForDiagnostics(source).map((d) => d.jsiiCode)).not.toContain(2999);
  });

  test('a directive after the reason is still read', () => {
    const source = '/**\n * @jsii suppress JSII5019 the name is intentional\n * ignore\n */\nexport class Foo {}';

    expect(compileJsiiForTest(source).assembly.types ?? {}).toEqual({});
    expect(compileJsiiForDiagnostics(source).map((d) => d.jsiiCode)).not.toContain(2999);
  });
});

describe('@jsii with inline {@link} tags in the comment', () => {
  function compileWithDirective(directive: string) {
    const diagnostics = compileJsiiForDiagnostics(`
      ${directive}
      export class Klass {}
    `);
    return diagnostics.filter((d) => d.jsiiCode === 2999).map((d) => `${d.messageText}`);
  }

  test('the text parts are still interpreted as directives', () => {
    // The class is ignored, the link itself is not a valid directive
    const result = compileJsiiForTest('/** @jsii ignore {@link Foo} */ export class Klass {}');
    expect(result.assembly.types ?? {}).toEqual({});
    expect(compileWithDirective('/** @jsii ignore {@link Foo} */')).toEqual([]);
  });

  test('a link with a name is reported as an unknown directive, including the link text', () => {
    expect(compileWithDirective('/** @jsii {@link Foo some text} */')).toEqual([
      expect.stringContaining('Unknown @jsii directive: "{@link Foo some text}"'),
    ]);
  });

  test.each(['{@linkcode Foo some text}', '{@linkplain Foo some text}'])('%s is handled like {@link}', (link) => {
    expect(compileWithDirective(`/** @jsii ${link} */`)).toEqual([
      expect.stringContaining(`Unknown @jsii directive: "${link}"`),
    ]);
  });

  test('an empty link is part of the text of the directive', () => {
    expect(compileWithDirective('/** @jsii {@link } ignore */')).toEqual([
      expect.stringContaining('Unknown @jsii directive: "{@link } ignore"'),
    ]);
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
    return compileJsiiForDiagnostics(source)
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
