import { compileJsiiForTest } from '../../src';
import { compileJsiiForDiagnostics } from '../compiler-helpers';

describe('JSII2100 jsii-directive/struct-on-non-interface', () => {
  // https://github.com/aws/jsii-compiler/issues/2942
  test.each([
    ['a class', '/** @jsii struct */ export class Klass {}'],
    ['an enum', '/** @jsii struct */ export enum Enm { A }'],
    ['a property', 'export class Klass {\n  /** @jsii struct */\n  public readonly a?: string;\n}'],
  ])('is reported for "@jsii struct" on %s', (_, source) => {
    const diagnostics = compileJsiiForDiagnostics(source);

    expect(diagnostics.map((d) => d.jsiiCode)).toContain(2100);
    expect(diagnostics.map((d) => d.jsiiCode)).not.toContain(2999);
  });

  // A constructor has no name, so the related note covers the whole declaration. A parameter property has one.
  test.each([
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
  ])('is reported for "@jsii struct" on %s', (_, source, annotated) => {
    const diagnostics = compileJsiiForDiagnostics(source).filter((d) => d.jsiiCode === 2100);

    expect(diagnostics).toHaveLength(1);
    const [diag] = diagnostics;
    expect(diag.messageText).toBe('The "@jsii struct" directive is only applicable to interface declarations.');
    expect(diag.file?.text.slice(diag.start, diag.start! + diag.length!).trim()).toBe('@jsii struct');
    expect(diag.relatedInformation).toHaveLength(1);
    const [related] = diag.relatedInformation!;
    expect(related.messageText).toBe('The annotated declaration is here');
    expect(related.file?.text.slice(related.start, related.start! + related.length!)).toBe(annotated);
  });

  test('is not reported for the @struct hint, which reports JSII7001', () => {
    const codes = compileJsiiForDiagnostics('/** @struct */ export class Klass {}').map((d) => d.jsiiCode);

    expect(codes).toContain(7001);
    expect(codes).not.toContain(2100);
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

  test('on an interface with a method reports JSII7001 at the directive', () => {
    const [diag] = compileJsiiForDiagnostics('/** @jsii struct */ export interface IConfig { method(): void }').filter(
      (d) => d.jsiiCode === 7001,
    );

    expect(diag).toBeDefined();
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
    expect(compileWithDirective('/** @jsii ignore {@link Foo} */')).toEqual([
      expect.stringContaining('Unknown @jsii directive: "Foo:"'),
    ]);
  });

  test('a link with a name is reported as an unknown directive, including the link text', () => {
    expect(compileWithDirective('/** @jsii {@link Foo some text} */')).toEqual([
      expect.stringContaining('Unknown @jsii directive: "Foo: some text"'),
    ]);
  });

  test.each(['{@linkcode Foo some text}', '{@linkplain Foo some text}'])('%s is handled like {@link}', (link) => {
    expect(compileWithDirective(`/** @jsii ${link} */`)).toEqual([
      expect.stringContaining('Unknown @jsii directive: "Foo: some text"'),
    ]);
  });

  test('an empty link and blank text are ignored', () => {
    expect(compileWithDirective('/** @jsii {@link } ignore */')).toEqual([]);
  });
});

describe('directives on overloads', () => {
  // https://github.com/aws/jsii-compiler/issues/3359
  // Directives and hints are read from the first overload only. This pins today's behavior.
  // Once the issue is fixed, every overload should report its own directive, located where it was written:
  // update the "later overload" expectations below (and the missing location of "@struct").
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

  function diagnosticsFor(kind: keyof typeof overloads, comment: string, code: number, overload: 0 | 1) {
    const source = overloads[kind]((n) => (n === overload ? `  /** ${comment} */\n` : ''));
    return compileJsiiForDiagnostics(source)
      .filter((d) => d.jsiiCode === code)
      .map((d) => ({
        text: d.file?.text.slice(d.start, d.start! + d.length!).trim(),
        line: d.file && d.file.getLineAndCharacterOfPosition(d.start!).line + 1,
      }));
  }

  describe.each(['constructor', 'method'] as const)('on a %s', (kind) => {
    test.each([
      ['@jsii struct', 2100],
      ['@jsii bogus', 2999],
      ['@struct', 7001],
    ])('%s on the first overload is reported at the comment', (comment, code) => {
      expect(diagnosticsFor(kind, comment, code, 0)).toEqual([{ text: comment, line: 2 }]);
    });

    test.each([
      ['@jsii struct', 2100],
      ['@jsii bogus', 2999],
    ])('%s on a later overload is not reported', (comment, code) => {
      expect(diagnosticsFor(kind, comment, code, 1)).toEqual([]);
    });

    test('@struct on a later overload is reported without a source location', () => {
      expect(diagnosticsFor(kind, '@struct', 7001, 1)).toEqual([{ text: undefined, line: undefined }]);
    });
  });
});
