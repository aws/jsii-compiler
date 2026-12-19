import { Diagnostic, DiagnosticCategory } from 'typescript';
import { compileJsiiForTest, JsiiDiagnostic, TestCompilationOptions } from '../src';

type CompilerOptions = NonNullable<Parameters<typeof compileJsiiForTest>[2]>;

export async function compileJsiiForErrors<O extends Omit<TestCompilationOptions, 'captureDiagnostics'>>(
  source: string | { 'index.ts': string; [name: string]: string },
  options?: O,
  compilerOptions?: CompilerOptions,
): Promise<string[]> {
  const r = await compileJsiiForTest(source, { ...options, captureDiagnostics: true }, compilerOptions);
  return errors(r.diagnostics);
}

export function errors(xs: readonly Diagnostic[]) {
  return xs.filter((x) => x.category === DiagnosticCategory.Error).map((x) => `${x.messageText}`);
}

/**
 * Compiles the given source and returns the jsii diagnostics (as opposed to
 * plain TypeScript diagnostics) that were reported, regardless of category.
 */
export async function compileJsiiForDiagnostics(
  source: string | { 'index.ts': string; [name: string]: string },
  options?: Omit<TestCompilationOptions, 'captureDiagnostics'>,
  compilerOptions?: CompilerOptions,
): Promise<JsiiDiagnostic[]> {
  const r = await compileJsiiForTest(source, { ...options, captureDiagnostics: true }, compilerOptions);
  return r.diagnostics.filter(JsiiDiagnostic.isJsiiDiagnostic);
}
