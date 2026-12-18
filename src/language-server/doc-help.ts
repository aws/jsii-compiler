/*
 * ---------------------------------------------------------------------------
 * Completion and hover for `@jsii` directives in doc comments. It reads the
 * text the editor has, saved or not, and adds to TypeScript's answers:
 * `jsii` after `@`, the directives after `@jsii `, and after
 * `@jsii suppress ` the codes of the warnings that jsii reports on the
 * declaration of the comment and that the comment does not suppress yet.
 * ---------------------------------------------------------------------------
 */
import { JSII_DIRECTIVES } from '../directives';
import { Code } from '../jsii-diagnostic';
import { parseWarningCodes } from '../warnings';
import { JsiiItemData, LspDiagnostic, LspPosition, offsetAt, positionAt } from './lsp-protocol';
import { SUPPRESSION_REASON } from './quick-fixes';

/** `CompletionItemKind` values of the protocol. */
const KIND_KEYWORD = 14;
const KIND_CONSTANT = 21;
/** `InsertTextFormat.Snippet` of the protocol. */
const INSERT_AS_SNIPPET = 2;

/** The `severity` of a warning in the protocol. */
const SEVERITY_WARNING = 2;

type Directive = keyof typeof JSII_DIRECTIVES;

/** The doc comment around an offset, and the text of its line from the comment's text start up to the offset. */
interface DocCommentAt {
  readonly start: number;
  /** The offset of `*\/`, unless the comment is not closed yet. */
  readonly close?: number;
  readonly lineStart: number;
  readonly lineBefore: string;
}

/** The completion items of jsii at `position`, given the items of jsii of the file. */
export function jsiiCompletions(
  text: string,
  position: LspPosition,
  items: readonly LspDiagnostic[],
  snippets = false,
): unknown[] {
  const comment = docCommentAt(text, offsetAt(text, position));
  if (comment == null) {
    return [];
  }
  const tag = /^@(\w*)$/.exec(comment.lineBefore);
  if (tag != null) {
    return 'jsii'.startsWith(tag[1])
      ? [{ label: 'jsii', kind: KIND_KEYWORD, detail: 'A directive of jsii', documentation: directivesDocs() }]
      : [];
  }
  if (/^@jsii\s+\w*$/.test(comment.lineBefore)) {
    return (Object.keys(JSII_DIRECTIVES) as Directive[]).map((directive) => ({
      label: directive,
      kind: KIND_KEYWORD,
      detail: JSII_DIRECTIVES[directive],
      documentation: directiveDocs(directive),
    }));
  }
  if (/^@jsii\s+suppress\s+[\w/-]*$/.test(comment.lineBefore)) {
    return suppressibleCodes(text, comment, items).flatMap(({ code, name, message }) => {
      const documentation = { kind: 'markdown', value: `${codeDocs(code)}\n\nHere: ${message}` };
      // The code, and the last part of its name, which `@jsii suppress` reads as well.
      const shortName = name?.split('/').pop();
      const onlyThisCode = shortName != null && codeDocs(shortName) === codeDocs(code);
      return [
        { label: code, detail: name, written: code },
        ...(onlyThisCode ? [{ label: shortName, detail: code, written: shortName }] : []),
      ].map(({ label, detail, written }) => ({
        label,
        kind: KIND_CONSTANT,
        detail,
        documentation,
        // The reason follows, as a selected placeholder when the client takes snippets.
        ...(snippets
          ? { insertText: `${written} \${1:${SUPPRESSION_REASON}}`, insertTextFormat: INSERT_AS_SNIPPET }
          : { insertText: `${written} ${SUPPRESSION_REASON}` }),
      }));
    });
  }
  return [];
}

/** The hover of jsii at `position`: the docs of the directive or of the code of `@jsii suppress` under it. */
export function jsiiHover(text: string, position: LspPosition): unknown {
  const offset = offsetAt(text, position);
  const comment = docCommentAt(text, offset);
  if (comment == null) {
    return undefined;
  }
  const lineEnd = text.indexOf('\n', offset);
  const line = text.slice(comment.lineStart, Math.min(lineEnd < 0 ? text.length : lineEnd, comment.close ?? Infinity));
  const match = /@jsii\s+(\w+)(?:\s+(\S+))?/.exec(line);
  if (match == null || !(match[1] in JSII_DIRECTIVES)) {
    return undefined;
  }
  const [whole, name, code] = match;
  const directive = name as Directive;
  const at = offset - comment.lineStart;
  // `@jsii <directive>`, and the code or name of `@jsii suppress` after it.
  const directiveEnd = match.index + whole.indexOf(name) + name.length;
  const codeStart = code != null ? match.index + whole.length - code.length : undefined;
  const hover = (start: number, end: number, value: string) => ({
    contents: { kind: 'markdown', value },
    range: { start: positionAt(text, comment.lineStart + start), end: positionAt(text, comment.lineStart + end) },
  });
  if (directive === 'suppress' && codeStart != null && codeStart <= at && at <= codeStart + code.length) {
    return hover(codeStart, codeStart + code.length, codeDocs(code));
  }
  return match.index <= at && at <= directiveEnd
    ? hover(match.index, directiveEnd, directiveDocs(directive).value)
    : undefined;
}

/** TypeScript's completion answer (a list, an array of items, or nothing) with the items of jsii after its own. */
export function mergeCompletions(fromTypeScript: any, jsii: readonly unknown[]): any {
  if (fromTypeScript == null) {
    return { isIncomplete: false, items: jsii };
  }
  if (Array.isArray(fromTypeScript)) {
    return [...fromTypeScript, ...jsii];
  }
  return { ...fromTypeScript, items: [...(fromTypeScript.items ?? []), ...jsii] };
}

/** TypeScript's hover with the docs of jsii added below its own. */
export function mergeHover(fromTypeScript: any, jsii: any): any {
  const contents = fromTypeScript?.contents;
  if (contents == null) {
    return jsii;
  }
  const value = typeof contents === 'string' ? contents : contents.value;
  return typeof value === 'string'
    ? { ...fromTypeScript, contents: { kind: 'markdown', value: `${value}\n\n---\n\n${jsii.contents.value}` } }
    : fromTypeScript;
}

/**
 * The doc comment (`/** ... *\/`) that `offset` is in, after its `/**`, with the text before `offset` on its line,
 * without the leading `*`.
 */
function docCommentAt(text: string, offset: number): DocCommentAt | undefined {
  const start = text.lastIndexOf('/**', offset - 3);
  if (start < 0) {
    return undefined;
  }
  const close = text.indexOf('*/', start + 3);
  if (close >= 0 && close < offset) {
    return undefined;
  }
  const lineStart = Math.max(text.lastIndexOf('\n', offset - 1) + 1, start + 3);
  const lineBefore = text.slice(lineStart, offset).replace(/^\s*(\*(?!\/))?\s*/, '');
  return { start, close: close >= 0 ? close : undefined, lineStart, lineBefore };
}

/**
 * The codes of the warnings that jsii reports on the declaration after the comment, as the quick fix would suppress
 * them, without those that a `@jsii suppress` of the comment names already.
 */
function suppressibleCodes(text: string, comment: DocCommentAt, items: readonly LspDiagnostic[]) {
  if (comment.close == null) {
    return [];
  }
  const afterComment = text.slice(comment.close + 2);
  const declarationStart = positionAt(text, comment.close + 2 + afterComment.length - afterComment.trimStart().length);
  const suppressed = suppressedCodes(text.slice(comment.start, comment.close));
  const found = new Map<string, { code: string; name?: string; message: string }>();
  for (const item of items) {
    const start = (item.data as JsiiItemData | undefined)?.declarationStart;
    const number = Number(/^JSII(\d+)$/.exec(String(item.code))?.[1]);
    if (
      item.severity === SEVERITY_WARNING &&
      start?.line === declarationStart.line &&
      start.character === declarationStart.character &&
      !suppressed.has(number) &&
      !found.has(String(item.code))
    ) {
      found.set(String(item.code), { code: String(item.code), name: Code.lookup(number)?.name, message: item.message });
    }
  }
  return [...found.values()];
}

/** The numbers of the codes that the `@jsii suppress` directives of a comment name. */
function suppressedCodes(comment: string): Set<number> {
  const codes = new Set<number>();
  for (const [, written] of comment.matchAll(/@jsii\s+suppress\s+(\S+)/g)) {
    try {
      for (const code of parseWarningCodes(written)) codes.add(code);
    } catch {
      // An unknown code or name suppresses nothing.
    }
  }
  return codes;
}

function directivesDocs() {
  const lines = (Object.keys(JSII_DIRECTIVES) as Directive[]).map((d) => `- \`@jsii ${d}\`: ${JSII_DIRECTIVES[d]}`);
  return { kind: 'markdown', value: lines.join('\n') };
}

function directiveDocs(directive: Directive) {
  return { kind: 'markdown', value: `**@jsii ${directive}**\n\n${JSII_DIRECTIVES[directive]}` };
}

/** The docs of a code or name of warnings, as `@jsii suppress` reads it. */
function codeDocs(written: string): string {
  let codes: number[] = [];
  try {
    codes = parseWarningCodes(written);
  } catch {
    return `\`${written}\` is no code or name of a jsii warning: it suppresses nothing.`;
  }
  return codes
    .map((code) => `**JSII${String(code).padStart(4, '0')}** \`${Code.lookup(code)?.name ?? 'unknown'}\``)
    .join('\n\n');
}
