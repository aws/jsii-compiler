import { DiagnosticCategory } from '../../../src/diagnostic';
import { Code, configureCategories, JsiiDiagnostic } from '../../../src/jsii-diagnostic';

describe('Code registration', () => {
  test('rejects a duplicate code', () => {
    Code.error({ code: 987101, name: 'test-only/registry-duplicate-code', formatter: () => 'x' });

    expect(() => Code.error({ code: 987101, name: 'test-only/registry-other-name', formatter: () => 'x' })).toThrow(
      'Attempted to create two instances of Code with code 987101',
    );
  });

  test('accepts a code that is a property name of the registry', () => {
    // `in` used to look at the properties of the Map rather than at its entries, so this threw.
    expect(() =>
      Code.error({ code: 'size' as any, name: 'test-only/code-as-property', formatter: () => 'x' }),
    ).not.toThrow();
  });
});

test('configureCategories gives the categories it replaced, which set them back', () => {
  const code = JsiiDiagnostic.JSII_5018_RESERVED_WORD;
  const previous = configureCategories({ JSII5018: DiagnosticCategory.Error });
  try {
    expect(previous).toEqual({ JSII5018: DiagnosticCategory.Warning });
    expect(code.category).toBe(DiagnosticCategory.Error);
  } finally {
    configureCategories(previous);
  }
  expect(code.category).toBe(DiagnosticCategory.Warning);
});
