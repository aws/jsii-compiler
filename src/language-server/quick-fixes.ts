/*
 * ---------------------------------------------------------------------------
 * The quick fixes of jsii items, as code actions. A warning can be suppressed:
 * the fix writes `@jsii suppress JSIIxxxx <reason>` in the doc comment of the
 * declaration around it, which the checks read the directive from. An error
 * whose code has fixes gets the ones the checks put in its data
 * (`quick-fix-data.ts`). A rename is resolved by TypeScript's server, when the
 * client picks it. Doc comments are edited on the text the editor has, saved
 * or not.
 * ---------------------------------------------------------------------------
 */
import { FixData, JsiiItemData, LspDiagnostic, LspPosition, LspRange, offsetAt, positionAt } from './lsp-protocol';

/** The `severity` of a warning in the protocol. */
const SEVERITY_WARNING = 2;

/** The words the quick fix and the completion write as the reason of `@jsii suppress`, for the user to replace. */
export const SUPPRESSION_REASON = 'TODO: why is this OK?';
/** Where the reason goes in the text of an edit, until it becomes the reason or a snippet placeholder. */
const REASON_MARK = '\u0000';

/** An edit of a doc comment, as plain text and as a snippet whose reason, if any, is a placeholder. */
export interface DocEdit {
  readonly range: LspRange;
  readonly newText: string;
  readonly snippet: string;
}

/** The edit that adds `@jsii suppress <code> <reason>` to the doc comment of the declaration at `declarationStart`. */
export function suppressionEdit(text: string, declarationStart: LspPosition, code: string): DocEdit {
  return docTagEdit(text, declarationStart, `@jsii suppress ${code} ${REASON_MARK}`);
}

/**
 * The edit that adds the line `tag` to the doc comment of the declaration that starts at `declarationStart`, as a
 * block of ` * ` lines with the indent of the line of `/**`:
 *
 * - a multi-line comment gets a line before its closing line, with the indent of its ` * ` lines;
 * - a one-line comment is rewritten as a block, with its text on a line of its own;
 * - a declaration without a comment gets a new block, or a one-line comment when it does not start its line.
 */
export function docTagEdit(text: string, declarationStart: LspPosition, directive: string): DocEdit {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const start = offsetAt(text, declarationStart);
  const comment = docCommentBefore(text, start);
  if (comment == null) {
    const indent = indentOfLineAt(text, start);
    return indent == null
      ? replacement(text, start, start, `/** ${directive} */ `)
      : replacement(text, start, start, ['/**', `${indent} * ${directive}`, `${indent} */`, indent].join(eol));
  }
  const indent = leadingWhitespaceOfLine(text, comment.start);
  const body = text.slice(comment.start + 3, comment.end - 2);
  if (!/[\r\n]/.test(body)) {
    const docs = body.trim();
    const lines = ['/**', ...(docs !== '' ? [`${indent} * ${docs}`] : []), `${indent} * ${directive}`, `${indent} */`];
    return replacement(text, comment.start, comment.end, lines.join(eol));
  }
  const star = starIndentOf(body) ?? `${indent} `;
  const closing = comment.end - 2;
  const closingLineStart = text.lastIndexOf('\n', closing - 1) + 1;
  const beforeClosing = text.slice(closingLineStart, closing);
  if (beforeClosing.trim() === '') {
    return replacement(text, closingLineStart, closingLineStart, `${star}* ${directive}${eol}`);
  }
  // The comment ends on a line with text: its end goes on a line of its own.
  const textEnd = closingLineStart + beforeClosing.trimEnd().length;
  return replacement(text, textEnd, comment.end, ['', `${star}* ${directive}`, `${star}*/`].join(eol));
}

/** The data of a code action whose edit is a rename, which the middleman resolves with TypeScript's server. */
export interface RenameActionData {
  readonly jsiiRename: { readonly uri: string; readonly position: LspPosition; readonly newName: string };
}

/**
 * The quick fixes for the jsii items that overlap `range`: the fixes of the items whose code has some, and the
 * suppression of each warning, once for each code and declaration. With `snippets`, the suppression is a snippet edit
 * whose reason is a placeholder. Renames are listed only when the client can resolve a code action (`resolves`).
 */
export function jsiiQuickFixes(
  uri: string,
  text: string,
  items: readonly LspDiagnostic[],
  range: LspRange,
  client: { readonly snippets: boolean; readonly resolves: boolean },
): unknown[] {
  const atCursor = items.filter((item) => overlaps(item.range, range));
  const fixes = atCursor.flatMap((item) =>
    ((item.data as JsiiItemData | undefined)?.fixes ?? []).flatMap((fix) =>
      fix.rename != null && !client.resolves ? [] : [codeActionOf(uri, text, item, fix)],
    ),
  );
  const seen = new Set<string>();
  const suppressions = atCursor.flatMap((item) => {
    const declarationStart = (item.data as JsiiItemData | undefined)?.declarationStart;
    const key = `${item.code}@${declarationStart?.line}:${declarationStart?.character}`;
    if (declarationStart == null || item.severity !== SEVERITY_WARNING || seen.has(key)) {
      return [];
    }
    seen.add(key);
    const edit = documentEdit(uri, suppressionEdit(text, declarationStart, String(item.code)), client.snippets);
    return [{ title: `Suppress ${item.code} with @jsii suppress`, kind: 'quickfix', diagnostics: [item], edit }];
  });
  return [...fixes, ...suppressions];
}

/** The code action of a fix of `item`. */
function codeActionOf(uri: string, text: string, item: LspDiagnostic, fix: FixData) {
  const action = {
    title: fix.title,
    kind: 'quickfix',
    diagnostics: [item],
    ...(fix.isPreferred ? { isPreferred: true } : {}),
  };
  if (fix.rename != null) {
    const data: RenameActionData = { jsiiRename: { uri, ...fix.rename } };
    return { ...action, data };
  }
  const changes: Record<string, unknown[]> = {};
  if (fix.edits != null) {
    changes[uri] = [...fix.edits];
  }
  if (fix.docTag != null) {
    const { range, newText } = docTagEdit(text, fix.docTag.declarationStart, fix.docTag.tag);
    changes[uri] = [...(changes[uri] ?? []), { range, newText }];
  }
  if (fix.external != null) {
    changes[fix.external.uri] = [...(changes[fix.external.uri] ?? []), ...fix.external.edits];
  }
  return { ...action, edit: { changes } };
}

/** A workspace edit of one doc comment of `uri`, as a snippet edit when the client takes them. */
function documentEdit(uri: string, { range, newText, snippet }: DocEdit, snippets: boolean) {
  return snippets
    ? {
        documentChanges: [
          { textDocument: { uri, version: null }, edits: [{ range, snippet: { kind: 'snippet', value: snippet } }] },
        ],
      }
    : { changes: { [uri]: [{ range, newText }] } };
}

/** The doc comment (`/** ... *\/`) that ends right before `offset`, with only whitespace in between. */
export function docCommentBefore(text: string, offset: number): { start: number; end: number } | undefined {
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

/** The leading whitespace of the line of `offset`, tabs kept. */
function leadingWhitespaceOfLine(text: string, offset: number): string {
  return /^[ \t]*/.exec(text.slice(text.lastIndexOf('\n', offset - 1) + 1))![0];
}

/** The whitespace before the `*` of the ` * ` lines of a comment's body, if it has one. */
function starIndentOf(body: string): string | undefined {
  for (const line of body.split(/\r?\n/).slice(1)) {
    const star = /^([ \t]*)\*(?!\/)/.exec(line);
    if (star != null) {
      return star[1];
    }
  }
  return undefined;
}

/**
 * An edit that replaces the text from `start` to `end` with `newText`, whose reason is at `REASON_MARK`. A client
 * that inserts a snippet indents each of its lines after the first with the whitespace before `start` on its line, as
 * VS Code does. So the snippet has the same lines without that whitespace, which the client puts back once.
 */
function replacement(text: string, start: number, end: number, newText: string): DocEdit {
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  const clientIndent = /^[ \t]*/.exec(text.slice(lineStart, start))![0];
  const [first, ...rest] = newText.split(/(?<=\n)/);
  const snippetText = [
    first,
    ...rest.map((line) => (line.startsWith(clientIndent) ? line.slice(clientIndent.length) : line)),
  ];
  return {
    range: { start: positionAt(text, start), end: positionAt(text, end) },
    newText: newText.replace(REASON_MARK, SUPPRESSION_REASON),
    snippet: escapeSnippet(snippetText.join('')).replace(REASON_MARK, `\${1:${SUPPRESSION_REASON}}`),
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
