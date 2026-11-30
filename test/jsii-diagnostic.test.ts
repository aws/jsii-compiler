import { DiagnosticCategory } from 'typescript';

import { Code, configureCategories, JsiiDiagnostic } from '../src/jsii-diagnostic';
import { formatDiagnostic, stripAnsi } from '../src/utils';

describe('jsii diagnostics', () => {
  describe('configureCategories', () => {
    beforeEach(() => {
      const code = Code.lookup(1)!;
      code.category = DiagnosticCategory.Suggestion;
    });

    test('throws on __proto__ key', () => {
      expect(() => configureCategories(JSON.parse('{"__proto__":{"pollutedKey":123}}'))).toThrow(
        `Unrecognized diagnostic code '__proto__'`,
      );
    });

    test('diagnostic by name', () => {
      configureCategories({
        'metadata/package-json-missing-description': DiagnosticCategory.Error,
      });
      expect(Code.lookup(1)!.category).toEqual(DiagnosticCategory.Error);
    });

    test('diagnostic by code', () => {
      configureCategories({
        JSII1: DiagnosticCategory.Error,
      });
      expect(Code.lookup(1)!.category).toEqual(DiagnosticCategory.Error);
    });

    test('diagnostic by code zero prefixed', () => {
      configureCategories({
        JSII001: DiagnosticCategory.Error,
      });
      expect(Code.lookup(1)!.category).toEqual(DiagnosticCategory.Error);
    });

    test('invalid diagnostic code - NaN', () => {
      expect(() => {
        configureCategories({
          JSIIPP: DiagnosticCategory.Error,
        });
      }).toThrow(/number must follow code/);
    });

    test('invalid diagnostic code - number', () => {
      expect(() => {
        configureCategories({
          JSII77778888: DiagnosticCategory.Error,
        });
      }).toThrow(/Unrecognized diagnostic code/);
    });

    test('invalid diagnostic code - string', () => {
      expect(() => {
        configureCategories({
          'invalid/does-not-exist': DiagnosticCategory.Error,
        });
      }).toThrow(/Unrecognized diagnostic code/);
    });
  });

  // https://github.com/aws/jsii-compiler/issues/2947
  describe('registration of duplicates', () => {
    test('a duplicate code is rejected', () => {
      Code.error({ code: 987001, name: 'test-only/duplicate-code', formatter: () => 'first' });

      const duplicate = () => Code.error({ code: 987001, name: 'test-only/other-name', formatter: () => 'second' });
      expect(duplicate).toThrow('Attempted to create two instances of Code with code 987001');
      expect(Code.lookup('test-only/other-name')).toBeUndefined();
    });

    test('a duplicate name is rejected', () => {
      Code.error({ code: 987002, name: 'test-only/duplicate-name', formatter: () => 'first' });

      const duplicate = () => Code.error({ code: 987003, name: 'test-only/duplicate-name', formatter: () => 'second' });
      expect(duplicate).toThrow('Attempted to create two instances of Code with name test-only/duplicate-name');
      expect(Code.lookup(987003)).toBeUndefined();
    });

    test('a name that is a property of the registry is accepted', () => {
      // `in` used to check the properties of the Map instead of its entries, so this name was rejected.
      const code = Code.error({ code: 987004, name: 'size', formatter: () => 'x' });

      expect(Code.lookup('size')).toBe(code);
    });

    test('a code that is a property name of the registry is accepted', () => {
      expect(() =>
        Code.error({ code: 'size' as any, name: 'test-only/code-as-property', formatter: () => 'x' }),
      ).not.toThrow();
    });
  });

  test('formats a suggestion', () => {
    const suggestion = JsiiDiagnostic.JSII_0001_PKG_MISSING_DESCRIPTION.createDetached();
    expect(suggestion.category).toBe(DiagnosticCategory.Suggestion);

    expect(stripAnsi(formatDiagnostic(suggestion, process.cwd()))).toContain(
      'A "description" field should be specified in "package.json"',
    );
  });
});
