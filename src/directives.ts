import { DocTag, leadingDocComment, sourceTextOf } from './doc-comments';
import { DiagnosticLocation, DiagnosticLocationFile, JsiiDiagnostic } from './jsii-diagnostic';

/**
 * The part of a TypeScript AST node that directives are read from. Both the
 * nodes of the TypeScript 7 API and the nodes of the in-process TypeScript 6
 * API (used by the tests) have this shape, so this module does not depend on
 * either of them.
 */
export interface DirectiveNode {
  getSourceFile(): { readonly fileName: string; readonly text?: string };
}

/** The directives of `@jsii <directive>` that `Directives` reads, with a line on what each does. */
export const JSII_DIRECTIVES = {
  ignore: 'Leave this declaration out of the jsii assembly.',
  struct: 'Make this interface a struct (a data type), also when its name looks like a behavioral interface.',
  suppress: 'Suppress a jsii warning on this declaration: `@jsii suppress <code or name> [reason]`.',
} as const;

/**
 * TSDoc-style directives that can be attached to a symbol.
 */
export class Directives {
  /**
   * Obtains the `Directives` for a given TypeScript AST node.
   *
   * @param node         the node for which directives are requested.
   * @param onDiagnostic a callback invoked whenever a diagnostic message is
   *                     emitted when parsing directives.
   */
  public static of(node: DirectiveNode, onDiagnostic: (diag: JsiiDiagnostic) => void): Directives {
    const found = Directives.#CACHE.get(node);
    if (found != null) {
      return found;
    }

    const directives = new Directives(node, onDiagnostic);
    Directives.#CACHE.set(node, directives);
    return directives;
  }

  static readonly #CACHE = new WeakMap<DirectiveNode, Directives>();

  /** Whether the node has the `@internal` JSDoc tag. */
  public readonly tsInternal?: DocTag;
  /** Whether the node has the `@jsii ignore` directive set. */
  public readonly ignore?: DocTag;
  /** Whether the node has the `@jsii struct` directive set. */
  public readonly struct?: DocTag;
  /** Suppression codes from `@jsii suppress <code>` directives. */
  public readonly suppressions: readonly string[] = [];
  /** The `@jsii suppress <code> [reason]` directives, with where they are written. */
  public readonly suppressionDirectives: readonly SuppressionDirective[] = [];

  private constructor(node: DirectiveNode, onDiagnostic: (diag: JsiiDiagnostic) => void) {
    const suppressions: string[] = [];
    const suppressionDirectives: SuppressionDirective[] = [];
    for (const tag of leadingDocComment(node)?.tags ?? []) {
      switch (tag.name) {
        case 'internal':
          this.tsInternal ??= tag;
          break;
        case 'jsii': {
          const lines = directiveLines(tag.text);
          if (lines.length === 0) {
            onDiagnostic(JsiiDiagnostic.JSII_2000_MISSING_DIRECTIVE_ARGUMENT.create(locationOf(node, tag)));
            continue;
          }
          for (const text of lines) {
            const [subcommand, ...rest] = text.split(/\s+/);
            switch (subcommand as keyof typeof JSII_DIRECTIVES) {
              case 'ignore':
                this.ignore ??= tag;
                break;
              case 'struct':
                this.struct ??= tag;
                break;
              case 'suppress': {
                const [code, ...reason] = rest;
                if (code) {
                  suppressions.push(code);
                  suppressionDirectives.push({
                    code,
                    reason: reason.length > 0 ? reason.join(' ') : undefined,
                    location: locationOf(node, tag),
                  });
                }
                break;
              }
              default:
                onDiagnostic(JsiiDiagnostic.JSII_2999_UNKNOWN_DIRECTIVE.create(locationOf(node, tag), text));
                break;
            }
          }
          break;
        }
        default: // Ignore
      }
    }
    this.suppressions = suppressions;
    this.suppressionDirectives = suppressionDirectives;
  }
}

/** A `@jsii suppress <code> [reason]` directive. */
export interface SuppressionDirective {
  /** The code or name of the warnings it suppresses, as written. */
  readonly code: string;
  readonly reason?: string;
  readonly location: DiagnosticLocation;
}

/**
 * Splits the text of a `@jsii` tag into its directives, one per comma or line.
 *
 * The reason of a `@jsii suppress` runs on to the next directive, so a reason
 * that contains a comma or wraps onto more lines stays one directive.
 */
function directiveLines(text: string): string[] {
  const lines: string[] = [];
  let previousEnd = 0;
  for (const match of text.matchAll(/[^\n,]+/g)) {
    const line = match[0].trim();
    if (!line) {
      continue;
    }
    const last = lines.length - 1;
    const continuesReason =
      last >= 0 && firstWord(lines[last]) === 'suppress' && !Object.hasOwn(JSII_DIRECTIVES, firstWord(line));
    if (continuesReason) {
      const separator = text.slice(previousEnd, match.index).includes(',') ? ', ' : ' ';
      lines[last] = `${lines[last]}${separator}${line}`;
    } else {
      lines.push(line);
    }
    previousEnd = match.index + match[0].length;
  }
  return lines;
}

function firstWord(text: string): string {
  return text.split(/\s+/)[0];
}

function locationOf(node: DirectiveNode, tag: DocTag): DiagnosticLocation {
  const sourceFile = node.getSourceFile();
  return {
    file: new DiagnosticLocationFile(sourceFile.fileName, sourceTextOf(sourceFile)),
    start: tag.pos,
    length: tag.end - tag.pos,
  };
}
