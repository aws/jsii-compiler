import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { TypeScriptConfig, TypeScriptConfigValidationRuleSet } from '.';
import { getLineAndCharacterOfPosition } from '../diagnostic';
import { convertForJson } from './compiler-options';
import { readTypeScriptConfigFile, TsconfigReadError } from './read';
import generated from './rulesets/generated.public';
import minimal from './rulesets/minimal.public';
import strict from './rulesets/strict.public';
import { Match, ObjectValidator, RuleDescription, RuleSet, RuleType, ValidationError, Violation } from './validator';
import { JsiiError } from '../utils';

const RuleSets: {
  [name in TypeScriptConfigValidationRuleSet]: RuleSet;
} = {
  generated,
  strict,
  minimal,
  off: new RuleSet(),
};

export class TypeScriptConfigValidator {
  private readonly validator: ObjectValidator;
  private readonly compilerOptions: ObjectValidator;

  public constructor(public ruleSet: TypeScriptConfigValidationRuleSet) {
    const topLevelRules = new RuleSet({
      unexpectedFields: RuleType.PASS,
    });
    topLevelRules.shouldPass('files', Match.ANY);
    topLevelRules.shouldPass('extends', Match.ANY);
    topLevelRules.shouldPass('include', Match.ANY);
    topLevelRules.shouldPass('exclude', Match.ANY);
    topLevelRules.shouldPass('references', Match.ANY);
    topLevelRules.shouldPass('watchOptions', Match.ANY);
    topLevelRules.shouldPass('typeAcquisition', Match.MISSING);

    this.compilerOptions = new ObjectValidator(RuleSets[ruleSet], 'compilerOptions');
    topLevelRules.shouldPass('compilerOptions', (compilerOptions) => {
      this.compilerOptions.validate(compilerOptions);
      return true;
    });

    this.validator = new ObjectValidator(topLevelRules, 'tsconfig');
  }

  /**
   * Validated the provided config against the set of rules.
   *
   * @throws when the config is invalid
   *
   * @param tsconfig the tsconfig to be validated, this MUST be a tsconfig as a user would have written it in tsconfig.
   */
  public validate(tsconfig: TypeScriptConfig) {
    this.validator.validate(tsconfig);
  }
}

/**
 * Returns the `compilerOptions` rule set that backs the given validation setting.
 *
 * These are the substantive, set-specific rules (the top-level rules such as
 * `files`/`include`/`exclude` are identical across all sets). The `off` rule set
 * is empty, as it disables validation.
 *
 * @param ruleSet the validation setting to look up
 * @returns the `RuleSet` applied to `compilerOptions`
 */
export function getCompilerOptionsRuleSet(ruleSet: TypeScriptConfigValidationRuleSet): RuleSet {
  return RuleSets[ruleSet];
}

/**
 * Produces a human-readable description of every `compilerOptions` rule in a rule set.
 *
 * @param ruleSet the validation setting to describe
 * @returns a description for every rule in the set
 */
export function describeRuleSet(ruleSet: TypeScriptConfigValidationRuleSet): RuleDescription[] {
  return getCompilerOptionsRuleSet(ruleSet).describe();
}

/**
 * Reads and parses a `tsconfig.json` file from disk into the format expected by
 * the validator. This resolves `extends` and normalizes the options the same way
 * the compiler does, so validation behaves identically to a real compilation.
 *
 * @param configPath the path to the tsconfig file to read
 * @throws {@link JsiiError} if the file cannot be read or parsed, or if TypeScript reports errors for it (such as an
 *         unknown option or a broken `extends`)
 * @returns the parsed TypeScript configuration
 */
export function readTypeScriptConfig(configPath: string): TypeScriptConfig {
  let result;
  try {
    result = readTypeScriptConfigFile(configPath);
  } catch (e) {
    if (e instanceof TsconfigReadError) {
      // The classic wording names the path as given.
      throw new JsiiError(
        `Failed to read tsconfig at "${configPath}": ${e.diagnostic.text ?? e.diagnostic.messageText}`,
      );
    }
    throw e;
  }
  if (result.errors.length > 0) {
    throw new JsiiError(
      `Failed to read tsconfig at "${configPath}":\n${formatDiagnostics(
        result.errors,
        path.dirname(path.resolve(configPath)),
      )}`,
    );
  }
  return result.config;
}

/**
 * Diagnostics of the TypeScript 7 API as TypeScript 6's `ts.formatDiagnostics` prints them, without color:
 * `file(line,column): error TS1005: '}' expected.`, one per line, with the file relative to `basePath`.
 */
function formatDiagnostics(diagnostics: readonly any[], basePath: string): string {
  const categories = ['warning', 'error', 'suggestion', 'message'];
  return diagnostics
    .map((d) => {
      let where = '';
      if (typeof d.fileName === 'string') {
        const { line, character } = getLineAndCharacterOfPosition(readText(d.fileName), d.pos ?? 0);
        where = `${path.relative(basePath, d.fileName)}(${line + 1},${character + 1}): `;
      }
      return `${where}${categories[d.category] ?? 'error'} TS${d.code}: ${d.text}${os.EOL}`;
    })
    .join('');
}

/** The text of a file, or an empty text when it cannot be read. */
function readText(fileName: string): string {
  try {
    return fs.readFileSync(fileName, 'utf8');
  } catch {
    return '';
  }
}

/**
 * Reads a `tsconfig.json` file from disk and validates its `compilerOptions`
 * against the given rule set, without running a compilation.
 *
 * @param configPath the path to the tsconfig file to validate
 * @param ruleSet the rule set to validate against
 * @throws {@link JsiiError} if the file cannot be read or parsed
 * @returns the list of rule violations (empty if the config is valid)
 */
export function validateTypeScriptConfigFile(
  configPath: string,
  ruleSet: TypeScriptConfigValidationRuleSet,
): Violation[] {
  const config = readTypeScriptConfig(configPath);
  const validator = new TypeScriptConfigValidator(ruleSet);
  try {
    validator.validate({
      ...config,
      // convert the internal format to the user format which is what the validator operates on
      compilerOptions: convertForJson(config.compilerOptions),
    });
    return [];
  } catch (error: unknown) {
    if (error instanceof ValidationError) {
      return error.violations;
    }
    throw error;
  }
}
