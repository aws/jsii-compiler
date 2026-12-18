import { DiagnosticCategory } from '../../../src/diagnostic';
import { isSilenced, silencedWarnings } from '../../../src/warnings';

afterEach(() => {
  silencedWarnings.clear();
});

// TypeScript reports no warnings, so every warning of a build is a jsii diagnostic. Only a direct call can ask about a
// warning that is not one. Silencing as users do it is in test/warnings.test.ts.
test('a warning that is not a jsii diagnostic is not silenced', () => {
  silencedWarnings.add(1234);
  const diagnostic = {
    category: DiagnosticCategory.Warning,
    code: 1234,
    file: undefined,
    start: undefined,
    length: undefined,
    messageText: 'test',
  };

  expect(isSilenced(diagnostic)).toBe(false);
});
