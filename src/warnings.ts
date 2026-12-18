import { Diagnostic, DiagnosticCategory } from './diagnostic';

import { Code, JsiiDiagnostic } from './jsii-diagnostic';
import { JsiiError } from './utils';

/**
 * Set of silenced warning codes (numeric JSII codes).
 */
export const silencedWarnings = new Set<number>();

/**
 * Diagnostics that a `@jsii suppress` directive silences. A diagnostic carries no
 * syntax tree, so the assembler records them when it reports the diagnostic.
 */
const inlineSuppressed = new WeakSet<Diagnostic>();

/**
 * Marks a diagnostic as suppressed inline, via a `@jsii suppress` directive.
 */
export function suppressInline(diagnostic: Diagnostic): void {
  inlineSuppressed.add(diagnostic);
}

/**
 * Parse a user-provided warning identifier into numeric JSII codes.
 * Accepts: "JSII5019", "5019", or a diagnostic name / partial name.
 *
 * A name containing `/` must match a full diagnostic name exactly.
 * A name without `/` matches any diagnostic whose category or specific
 * name equals the input (e.g. "reserved-word" or "language-compatibility").
 */
export function parseWarningCodes(input: string): number[] {
  // JSII<number> format
  const jsiiMatch = /^JSII(\d+)$/i.exec(input);
  if (jsiiMatch) {
    return [parseInt(jsiiMatch[1], 10)];
  }

  // Plain number
  const num = parseInt(input, 10);
  if (String(num) === input) {
    return [num];
  }

  // Name-based lookup
  const matches = Code.lookupByPartialName(input);
  if (matches.length > 0) {
    return matches.map((c) => c.code);
  }

  // A user error, reported by the CLI as a message without a stack trace. Inline `@jsii suppress` directives catch it.
  throw new JsiiError(
    `Unknown warning "${input}". Expected a JSII code (e.g. JSII5018), a number (e.g. 5018), or a diagnostic name (e.g. reserved-word, language-compatibility/reserved-word, language-compatibility).`,
  );
}

/**
 * Check if a diagnostic is a silenced warning (globally or inline).
 */
export function isSilenced(diagnostic: Diagnostic): boolean {
  if (diagnostic.category !== DiagnosticCategory.Warning) {
    return false;
  }
  if (!JsiiDiagnostic.isJsiiDiagnostic(diagnostic)) {
    return false;
  }
  return silencedWarnings.has(diagnostic.jsiiCode) || inlineSuppressed.has(diagnostic);
}

/**
 * Whether any diagnostic should abort the build / prevent writing `.jsii`.
 * Errors always abort. Unsilenced warnings abort only when `failOnWarnings` is set.
 */
export function diagsHaveAbortableErrors(diags: readonly Diagnostic[], failOnWarnings?: boolean): boolean {
  return diags.some(
    (d) =>
      d.category === DiagnosticCategory.Error ||
      (!!failOnWarnings && d.category === DiagnosticCategory.Warning && !isSilenced(d)),
  );
}
