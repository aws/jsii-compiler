import chalk from 'chalk';
import { formatConstraint } from '../../../src/tsconfig/rule-set-format';
import { RuleDescription, RuleType } from '../../../src/tsconfig/validator';

// The phrases are checked without colors, which chalk adds when the tests run in a terminal.
const originalLevel = chalk.level;
beforeAll(() => {
  chalk.level = 0;
});
afterAll(() => {
  chalk.level = originalLevel;
});

// `jsii rules` prints every constraint of the built-in rule sets (test/tsconfig/rule-sets.test.ts). None of them has a
// FAIL rule with several values or without hinted values, nor a rule that only allows a missing value, so these
// phrases are checked here.
describe('formatConstraint()', () => {
  function rule(partial: Partial<RuleDescription>): RuleDescription {
    return { field: 'x', type: RuleType.PASS, required: false, ...partial };
  }

  test('FAIL with multiple values', () => {
    expect(formatConstraint(rule({ type: RuleType.FAIL, values: ['amd', 'umd'] }))).toBe(
      'must not be one of: amd, umd',
    );
  });

  test('FAIL without hinted values rejects what the rule matches', () => {
    expect(formatConstraint(rule({ type: RuleType.FAIL, values: undefined }))).toBe(
      'must not be set to the matched value',
    );
  });

  test('null/undefined hints mean the option is not allowed', () => {
    expect(formatConstraint(rule({ type: RuleType.PASS, values: [undefined, null] }))).toBe('not allowed');
  });
});
