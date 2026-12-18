import fc from 'fast-check';
import { TypeScriptConfigValidationRuleSet } from '../../../src/tsconfig';
import rulesForGenerated from '../../../src/tsconfig/rulesets/generated.public';
import rulesForMinimal from '../../../src/tsconfig/rulesets/minimal.public';
import rulesForStrict from '../../../src/tsconfig/rulesets/strict.public';
import { TypeScriptConfigValidator } from '../../../src/tsconfig/tsconfig-validator';
import { fcTsconfig } from '../helpers';

// Property tests of the validator: any config that the generator makes from a rule set passes that rule set. The rules
// of each rule set as users see them are checked through the CLI in test/tsconfig/rule-sets.test.ts.
describe('rule sets', () => {
  test('minimal', () => {
    fc.assert(
      fc.property(
        fcTsconfig({
          compilerRuleSet: rulesForMinimal,
        }),
        (config) => {
          const validator = new TypeScriptConfigValidator(TypeScriptConfigValidationRuleSet.MINIMAL);
          validator.validate(config);
        },
      ),
    );
  });

  test('generated', () => {
    fc.assert(
      fc.property(
        fcTsconfig({
          compilerRuleSet: rulesForGenerated,
        }),
        (config) => {
          const validator = new TypeScriptConfigValidator(TypeScriptConfigValidationRuleSet.GENERATED);
          validator.validate(config);
        },
      ),
    );
  });

  test('strict', () => {
    fc.assert(
      fc.property(
        fcTsconfig({
          compilerRuleSet: rulesForStrict,
        }),
        (config) => {
          const validator = new TypeScriptConfigValidator(TypeScriptConfigValidationRuleSet.STRICT);
          validator.validate(config);
        },
      ),
    );
  });
});
