import { compileJsiiForTest, JsiiDiagnostic } from '../../src';

describe('@jsii suppress', () => {
  test('ignores an unknown identifier and does not suppress anything', async () => {
    const result = await compileJsiiForTest(
      {
        'index.ts': `
      export class Foo {
        /** @jsii suppress not-a-diagnostic */
        public foo(): void { /* noop */ }
      }
    `,
        // So that JSII0003 (no README.md) is not one of the warnings.
        'README.md': '# Test package',
      },
      { captureDiagnostics: true },
      { failOnWarnings: true },
    );
    expect(result.type).toBe('failure');
    expect(result.diagnostics.some((d) => JsiiDiagnostic.isJsiiDiagnostic(d) && d.jsiiCode === 5019)).toBe(true);
  });
});
