/*
 * ---------------------------------------------------------------------------
 * The quick fix that suppresses a jsii warning: it writes
 * `@jsii suppress JSIIxxxx <reason>` in the doc comment of the declaration
 * around the warning, which the checks read the directive from. It works on
 * the text the editor has, saved or not.
 * ---------------------------------------------------------------------------
 */
import { JsiiItemData, LspDiagnostic, LspPosition, LspRange, offsetAt, positionAt } from './lsp-protocol';

/** The `severity` of a warning in the protocol. */
const SEVERITY_WARNING = 2;

/** The words the quick fix writes as the reason, for the user to replace. */
const REASON = 'reason';

/** An edit that adds the directive, as plain text and as a snippet whose reason is a placeholder. */
export interface SuppressionEdit {
  readonly range: LspRange;
  readonly newText: string;
  readonly snippet: string;
}

/**
 * The edit that adds `@jsii suppress <code> <reason>` to the doc comment of the declaration that starts at
 * `declarationStart`. A multi-line comment gets a line before its end; a comment that ends on a line with text gets
 * its end on a new line; a declaration without a comment gets a one-line comment, on a line of its own when it starts
 * its line.
 */
export function suppressionEdit(text: string, declarationStart: LspPosition, code: string): SuppressionEdit {
  const directive = `@jsii suppress ${code} `;
  const start = offsetAt(text, declarationStart);
  const comment = docCommentBefore(text, start);
  if (comment == null) {
    const indent = indentOfLineAt(text, start);
    return indent != null
      ? withReason(text, start - indent.length, start - indent.length, `${indent}/** ${directive}`, ' */\n')
      : withReason(text, start, start, `/** ${directive}`, ' */ ');
  }
  const closing = comment.end - 2;
  const lineStart = text.lastIndexOf('\n', closing - 1) + 1;
  const beforeClosing = text.slice(lineStart, closing);
  if (lineStart > comment.start && beforeClosing.trim() === '') {
    // `<indent> */` on a line of its own: a new line `<indent> * @jsii suppress ...` before it.
    return withReason(text, closing, closing, `* ${directive}`, `\n${beforeClosing}`);
  }
  const indent = indentOfLineAt(text, comment.start) ?? '';
  const textEnd = lineStart + beforeClosing.trimEnd().length;
  return withReason(text, textEnd, comment.end, `\n${indent} * ${directive}`, `\n${indent} */`);
}

/**
 * The quick fixes for the warnings among `items` that overlap `range`, one for each code and declaration. With
 * `snippets`, the edit is a snippet edit whose reason is a placeholder.
 */
export function suppressionQuickFixes(
  uri: string,
  text: string,
  items: readonly LspDiagnostic[],
  range: LspRange,
  snippets: boolean,
): unknown[] {
  const seen = new Set<string>();
  return items.flatMap((item) => {
    const declarationStart = (item.data as JsiiItemData | undefined)?.declarationStart;
    const key = `${item.code}@${declarationStart?.line}:${declarationStart?.character}`;
    if (
      declarationStart == null ||
      item.severity !== SEVERITY_WARNING ||
      !overlaps(item.range, range) ||
      seen.has(key)
    ) {
      return [];
    }
    seen.add(key);
    const { range: editRange, newText, snippet } = suppressionEdit(text, declarationStart, String(item.code));
    const edit = snippets
      ? {
          documentChanges: [
            {
              textDocument: { uri, version: null },
              edits: [{ range: editRange, snippet: { kind: 'snippet', value: snippet } }],
            },
          ],
        }
      : { changes: { [uri]: [{ range: editRange, newText }] } };
    return [{ title: `Suppress ${item.code} with @jsii suppress`, kind: 'quickfix', diagnostics: [item], edit }];
  });
}

/** The doc comment (`/** ... *\/`) that ends right before `offset`, with only whitespace in between. */
function docCommentBefore(text: string, offset: number): { start: number; end: number } | undefined {
  const preceding = text.slice(0, offset).trimEnd();
  if (!preceding.endsWith('*/')) {
    return undefined;
  }
  const start = preceding.lastIndexOf('/*', preceding.length - 3);
  return start >= 0 && preceding.startsWith('/**', start) && start + 3 < preceding.length - 1
    ? { start, end: preceding.length }
    : undefined;
}

/** The whitespace before `offset` on its line, if there is only whitespace. */
function indentOfLineAt(text: string, offset: number): string | undefined {
  const indent = text.slice(text.lastIndexOf('\n', offset - 1) + 1, offset);
  return indent.trim() === '' ? indent : undefined;
}

/** An edit that replaces the text from `start` to `end` with `head`, the reason, and `tail`. */
function withReason(text: string, start: number, end: number, head: string, tail: string): SuppressionEdit {
  return {
    range: { start: positionAt(text, start), end: positionAt(text, end) },
    newText: `${head}${REASON}${tail}`,
    snippet: `${escapeSnippet(head)}\${1:${REASON}}${escapeSnippet(tail)}`,
  };
}

/** Text for a snippet, where `$`, `}` and `\` have a meaning. */
function escapeSnippet(text: string): string {
  return text.replace(/[$}\\]/g, '\\$&');
}

function overlaps(a: LspRange, b: LspRange): boolean {
  return !isBefore(a.end, b.start) && !isBefore(b.end, a.start);
}

function isBefore(a: LspPosition, b: LspPosition): boolean {
  return a.line < b.line || (a.line === b.line && a.character < b.character);
}
