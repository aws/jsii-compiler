import * as ts from 'typescript';

/** Parse errors about the source file selection, rather than the validity of the configuration. */
export const NO_INPUT_ERROR_CODES = new Set([18002, 18003]);

export interface TypeScriptConfig {
  files?: string[];
  extends?: string | string[];
  include?: string[];
  exclude?: string[];
  references?: ts.ProjectReference[];
  compilerOptions: ts.CompilerOptions;
  watchOptions?: ts.WatchOptions;
  typeAcquisition?: ts.TypeAcquisition;
}

export enum TypeScriptConfigValidationRuleSet {
  STRICT = 'strict',
  GENERATED = 'generated',
  MINIMAL = 'minimal',
  NONE = 'off',
}
