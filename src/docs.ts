/**
 * Doc Comment parsing
 *
 * I tried using TSDoc here.
 *
 * Pro:
 * - Future standard.
 * - Does validating parsing and complains on failure.
 * - Has a more flexible interpretation of the @example tag (starts in text mode).
 *
 * Con:
 * - Different tags from JSDoc (@defaultValue instead of @default, "@param name
 *   description" instead "@param name description".
 * - @example tag has a different interpretation than VSCode and JSDoc
 *   (VSCode/JSDoc starts in code mode), which is confusing for syntax
 *   highlighting in the editor.
 * - Allows no unknown tags.
 * - Wants to be in charge of parsing TypeScript, integrating into other build is
 *   possible but harder.
 * - Parse to a DOM with no easy way to roundtrip back to equivalent MarkDown.
 *
 * Especially the last point: while parsing to and storing the parsed docs DOM
 * in the jsii assembly is superior in the long term (for example for
 * converting to different output formats, JavaDoc, C# docs, refdocs which all
 * accept slightly different syntaxes), right now we can get 80% of the bang
 * for 10% of the buck by just reading, storing and reproducing MarkDown, which
 * is Readable Enough(tm).
 *
 * If we ever want to attempt TSDoc again, this would be a good place to look at:
 *
 * https://github.com/Microsoft/tsdoc/blob/master/api-demo/src/advancedDemo.ts
 */
import * as spec from '@jsii/spec';
import * as ts from 'typescript';

/**
 * Tags that we recognize
 */
enum DocTag {
  PARAM = 'param',
  DEFAULT = 'default',
  DEFAULT_VALUE = 'defaultValue',
  DEPRECATED = 'deprecated',
  RETURNS = 'returns',
  RETURN = 'return',
  STABLE = 'stable',
  EXPERIMENTAL = 'experimental',
  SEE = 'see',
  SUBCLASSABLE = 'subclassable',
  EXAMPLE = 'example',
  STABILITY = 'stability',
  STRUCT = 'struct',

  // Not forwarded, this is compiler-internal.
  JSII = 'jsii',
}

const RECOGNIZED_TAGS: ReadonlySet<String> = new Set(Object.values(DocTag));

/**
 * Parse all doc comments that apply to a symbol into JSIIDocs format
 */
export function parseSymbolDocumentation(sym: ts.Symbol, typeChecker: ts.TypeChecker): DocsParsingResult {
  const allTags = sym.getJsDocTags();
  const separators = loneAtSeparators(sym, allTags);
  const { comment, tags } = rejoinDocTags(
    sym,
    allTags,
    documentationDisplayPartsToString(sym.getDocumentationComment(typeChecker)),
  );

  // Right here we'll just guess that the first declaration site is the most important one.
  return parseDocParts(
    ...rejoinLoneAts(rejoinMultilineInlineLinks(comment.trim(), sym) + loneAtsAfterParamTag(sym), tags, separators),
  );
}

/**
 * Return the list of parameter names that are referenced in the docstring for this symbol
 */
export function getReferencedDocParams(sym: ts.Symbol): string[] {
  const ret = new Array<string>();
  for (const tag of rejoinDocTags(sym, sym.getJsDocTags()).tags) {
    if (tag.name === DocTag.PARAM) {
      const parts = ts.displayPartsToString(tag.text).split(' ');
      ret.push(parts[0]);
    }
  }
  return ret;
}

/**
 * Render JSDoc `SymbolDisplayPart`s while keeping `{@link}` targets and labels separate.
 *
 * `ts.displayPartsToString` concatenates with no separator. A resolved `{@link Foo | b}` is a
 * `linkName` (`Foo`) followed by a `linkText` (`b`) whose `|` was already stripped, which
 * becomes `{@link Foob}`. Unresolved names and URLs are a single `linkText` with a space
 * between target and label. Labeled links are emitted as `{@link target | label}`; unlabeled
 * links are left as TypeScript rendered them.
 */
function documentationDisplayPartsToString(parts: readonly ts.SymbolDisplayPart[] | undefined): string {
  if (!parts?.length) {
    return '';
  }

  let result = '';
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const next = parts[i + 1];

    if (part.kind === 'linkName' && next?.kind === 'linkText' && next.text.trim() !== '') {
      result += `${part.text} | `;
      continue;
    }

    if (part.kind === 'linkText') {
      result += parts[i - 1]?.kind === 'linkName' ? part.text : formatCombinedLinkText(part.text);
      continue;
    }

    result += part.text;
  }

  return result;
}

function formatCombinedLinkText(text: string): string {
  const space = text.indexOf(' ');
  if (space <= 0) {
    return text;
  }
  const label = text.slice(space + 1).trim();
  if (label === '') {
    return text;
  }
  return `${text.slice(0, space)} | ${label}`;
}

/**
 * Give a lone `@` back to whatever it was cut from, with the whitespace it had in the source.
 *
 * TypeScript starts a JSDoc tag at an `@` that is not followed by a letter, so ordinary prose such as
 * `- Allowed characters: + - = . _ : / @.` ends the text it is written in: everything after that `@`
 * becomes the text of a tag with an empty name, named `""` in the assembly. TypeScript 7 keeps such an
 * `@` as text, so read it the same way here and only real tags are left.
 *
 * The lone `@` is returned to the tag it was written in (TypeScript keeps it out of that tag's text),
 * or to the leading comment when there is no tag before it, with the whitespace from the source —
 * line breaks included — so a paragraph break does not collapse into a space. A parameter's own
 * comment is repaired by `loneAtsAfterParamTag` before it gets here.
 */
function rejoinLoneAts(
  comments: string,
  tags: ts.JSDocTagInfo[],
  separators: Map<ts.JSDocTagInfo, string | undefined>,
): [string, ts.JSDocTagInfo[]] {
  const result: ts.JSDocTagInfo[] = [];
  for (const tag of tags) {
    const separator = separators.has(tag) ? separators.get(tag) : ' ';
    // TypeScript 7 still starts a tag at an '@' followed by whitespace, so leave that one a tag.
    if (tag.name !== '' || separator === undefined) {
      result.push(tag);
      continue;
    }
    const at = `${separator}@`;
    const previous = result.at(-1);
    if (previous) {
      result[result.length - 1] = {
        ...previous,
        text: [...(previous.text ?? []), { kind: 'text', text: at }, ...(tag.text ?? [])],
      };
    } else {
      const text = at + documentationDisplayPartsToString(tag.text);
      comments = comments === '' ? text.trimStart() : comments + text;
    }
  }
  return [comments, result];
}

/**
 * The whitespace a lone `@` had before it in the source, keyed by the tag TypeScript made of it.
 *
 * TypeScript's tag display parts lose the whitespace in front of the `@` (a line break becomes
 * nothing), so read it from the source: the run of line starts between the previous tag and this
 * one, as the newlines it contains (a blank line stays a blank line), or a single space when the
 * `@` was written inline. Only available when the declarations' tags and the symbol's tags line up.
 */
function loneAtSeparators(symbol: ts.Symbol, tags: ts.JSDocTagInfo[]): Map<ts.JSDocTagInfo, string | undefined> {
  const separators = new Map<ts.JSDocTagInfo, string | undefined>();
  const sourceTags = symbol.getDeclarations()?.flatMap((d) => ts.getJSDocTags(d)) ?? [];
  if (sourceTags.length === tags.length) {
    for (const [i, tag] of tags.entries()) {
      if (tag.name === '') {
        separators.set(tag, startsTag(sourceTags[i]) ? undefined : separatorBefore(sourceTags[i]));
      }
    }
  }
  return separators;
}

/** Whether the `@` of an empty-named tag is followed by whitespace or ends the comment. */
function startsTag(tag: ts.JSDocTag): boolean {
  return /^(?:\s|\*\/|$)/.test(tag.getSourceFile().text.slice(tag.getStart() + 1, tag.getStart() + 3));
}

function separatorBefore(tag: ts.JSDocTag): string {
  const text = tag.getSourceFile().text.slice(tag.parent.getStart(), tag.getStart());
  const lineStarts = /(?:\r?\n[ \t]*\*?[ \t]*)+$/.exec(text);
  return lineStarts ? lineStarts[0].match(/\r?\n/g)!.join('') : ' ';
}

/**
 * The lone `@`s written after a `@param` tag, as text: they belong to the parameter's comment, but
 * TypeScript cuts the parameter's documentation at the first one, so the rest has to be read from
 * the source and handed back.
 *
 * Runs until the next real tag: a lone `@` after that belongs to whatever the comment says there.
 */
function loneAtsAfterParamTag(symbol: ts.Symbol): string {
  const declaration = symbol.valueDeclaration;
  if (!declaration || !ts.isParameter(declaration)) {
    return '';
  }
  let text = '';
  for (const paramTag of ts.getJSDocParameterTags(declaration)) {
    const siblings: readonly ts.JSDocTag[] = ts.isJSDoc(paramTag.parent) ? paramTag.parent.tags ?? [] : [];
    for (const next of siblings.slice(siblings.indexOf(paramTag) + 1)) {
      if (next.tagName.text !== '' || startsTag(next)) {
        break;
      }
      text += `${separatorBefore(next)}@${ts.getTextOfJSDocComment(next.comment) ?? ''}`;
    }
  }
  return text;
}

function parseDocParts(comments: string | undefined, tags: ts.JSDocTagInfo[]): DocsParsingResult {
  const diagnostics = new Array<string>();
  const docs: spec.Docs = {};
  const hints: TypeSystemHints = {};

  [docs.summary, docs.remarks] = splitSummary(comments);

  const tagNames = new Map<string, string | undefined>();
  for (const tag of tags) {
    // 'param' gets parsed as a tag and as a comment for a method
    // 'jsii' is internal-only and shouldn't surface in the API doc
    if (tag.name !== DocTag.PARAM && tag.name !== DocTag.JSII) {
      tagNames.set(tag.name, tag.text && documentationDisplayPartsToString(tag.text));
    }
  }

  function eatTag(...names: string[]): string | undefined {
    for (const name of names) {
      if (tagNames.has(name)) {
        const ret = tagNames.get(name);
        tagNames.delete(name);
        return ret ?? '';
      }
    }
    return undefined;
  }

  if (eatTag(DocTag.STRUCT) != null) {
    hints.struct = true;
  }

  docs.default = eatTag(DocTag.DEFAULT, DocTag.DEFAULT_VALUE);
  docs.deprecated = eatTag(DocTag.DEPRECATED);
  docs.example = eatTag(DocTag.EXAMPLE);
  docs.returns = eatTag(DocTag.RETURNS, DocTag.RETURN);
  docs.see = eatTag(DocTag.SEE);
  docs.subclassable = eatTag(DocTag.SUBCLASSABLE) !== undefined ? true : undefined;

  docs.stability = parseStability(eatTag(DocTag.STABILITY), diagnostics);
  //  @experimental is a shorthand for '@stability experimental', same for '@stable'
  const experimental = eatTag(DocTag.EXPERIMENTAL) !== undefined;
  const stable = eatTag(DocTag.STABLE) !== undefined;
  // Can't combine them
  if (countBools(docs.stability !== undefined, experimental, stable) > 1) {
    diagnostics.push('Use only one of @stability, @experimental or @stable');
  }
  if (experimental) {
    docs.stability = spec.Stability.Experimental;
  }
  if (stable) {
    docs.stability = spec.Stability.Stable;
  }

  // Can combine '@stability deprecated' with '@deprecated <reason>'
  if (docs.deprecated !== undefined) {
    if (docs.stability !== undefined && docs.stability !== spec.Stability.Deprecated) {
      diagnostics.push("@deprecated tag requires '@stability deprecated' or no @stability at all.");
    }
    docs.stability = spec.Stability.Deprecated;
  }

  if (docs.example?.includes('```')) {
    // This is currently what the JSDoc standard expects, and VSCode highlights it in
    // this way as well. TSDoc disagrees and says that examples start in text mode
    // which I tend to agree with, but that hasn't become a widely used standard yet.
    //
    // So we conform to existing reality.
    diagnostics.push('@example must be code only, no code block fences allowed.');
  }

  if (docs.deprecated?.trim() === '') {
    diagnostics.push('@deprecated tag needs a reason and/or suggested alternatives.');
  }

  if (tagNames.size > 0) {
    docs.custom = {};
    for (const [key, value] of tagNames.entries()) {
      docs.custom[key] = value ?? 'true'; // Key must have a value or it will be stripped from the assembly
    }
  }

  return { docs, diagnostics, hints };
}

export interface DocsParsingResult {
  docs: spec.Docs;
  hints: TypeSystemHints;
  diagnostics?: string[];
}

export interface TypeSystemHints {
  /**
   * Only present on interfaces. This indicates that interface must be handled as a struct/data type
   * even through it's name starts with a capital letter `I`.
   */
  struct?: boolean;
}

/**
 * Split the doc comment into summary and remarks
 *
 * Normally, we'd expect people to split into a summary line and detail lines using paragraph
 * markers. However, a LOT of people do not do this, and just paste a giant comment block into
 * the docstring. If we detect that situation, we will try and extract the first sentence (using
 * a period) as the summary.
 */
export function splitSummary(docBlock: string | undefined): [string | undefined, string | undefined] {
  if (!docBlock) {
    return [undefined, undefined];
  }
  const summary = summaryLine(docBlock);
  const remarks = uberTrim(docBlock.slice(summary.length));
  return [endWithPeriod(noNewlines(summary.trim())), remarks];
}

/**
 * Replace newlines with spaces for use in tables
 */
function noNewlines(s: string) {
  return s.replace(/\r?\n/g, ' ');
}

function endWithPeriod(s: string) {
  return ENDS_WITH_PUNCTUATION_REGEX.test(s) ? s : `${s}.`;
}

/**
 * Trims a string and turns it into `undefined` if the result would have been an
 * empty string.
 */
function uberTrim(str: string): string | undefined {
  str = str.trim();
  return str === '' ? undefined : str;
}

const SUMMARY_MAX_WORDS = 20;

/**
 * Find the summary line for a doc comment
 *
 * In principle we'll take the first paragraph, but if there are no paragraphs
 * (because people don't put in paragraph breaks) or the first paragraph is too
 * long, we'll take the first sentence (terminated by a punctuation).
 */
function summaryLine(str: string) {
  const paras = str.split(/(\r?\n){2}/);
  if (paras.length > 1 && paras[0].split(' ').length < SUMMARY_MAX_WORDS) {
    return paras[0];
  }

  const m = FIRST_SENTENCE_REGEX.exec(str);
  if (m) {
    return m[1];
  }

  return paras[0];
}

const PUNCTUATION = ['!', '?', '.', ';'].map((s) => `\\${s}`).join('');
const ENDS_WITH_PUNCTUATION_REGEX = new RegExp(`[${PUNCTUATION}]$`);
const FIRST_SENTENCE_REGEX = new RegExp(`^([^${PUNCTUATION}]+[${PUNCTUATION}][ \n\r])`); // Needs a whitespace after the punctuation.

function intBool(x: boolean): number {
  return x ? 1 : 0;
}

function countBools(...x: boolean[]) {
  return x.map(intBool).reduce((a, b) => a + b, 0);
}

function parseStability(s: string | undefined, diagnostics: string[]): spec.Stability | undefined {
  if (s === undefined) {
    return undefined;
  }

  switch (s) {
    case 'stable':
      return spec.Stability.Stable;
    case 'experimental':
      return spec.Stability.Experimental;
    case 'external':
      return spec.Stability.External;
    case 'deprecated':
      return spec.Stability.Deprecated;
  }
  diagnostics.push(`Unrecognized @stability: '${s}'`);
  return undefined;
}

/**
 * TypeScript's JSDoc parser terminates `{@link}` / `{@linkcode}` / `{@linkplain}` at a newline
 * (`parseJSDocLink` stops on `NewLineTrivia`). It still emits a closing `}` for the truncated
 * tag, so a label continued on the next JSDoc line leaks as `} * rest}`.
 *
 * Rejoin those labels from source while leaving TypeScript's rendering of well-formed
 * single-line links unchanged.
 */
function rejoinMultilineInlineLinks(comment: string, symbol: ts.Symbol): string {
  if (!/\{@link(?:code|plain)?\b/.test(comment)) {
    return comment;
  }

  const jsdocs = (symbol.getDeclarations() ?? []).flatMap((declaration) =>
    ts
      .getJSDocCommentsAndTags(declaration)
      .filter(
        (jsdoc): jsdoc is ts.JSDoc & { comment: ts.NodeArray<ts.JSDocComment> } =>
          ts.isJSDoc(jsdoc) && Array.isArray(jsdoc.comment),
      ),
  );
  // Skip any inherited `@inheritDoc` prefix and earlier declarations (e.g. a getter
  // before its setter) so each pass repairs only the links rendered from `jsdoc.comment`.
  let from = 0;
  for (let i = 0; i < jsdocs.length; i++) {
    const parts = jsdocs[i].comment;
    from = findJsdocPartsStart(comment, jsdocs, i, from);
    [comment] = relabelLinksClosedOnLaterLineFromParts(comment, parts, from);
    [comment] = rejoinTruncatedLinksFromParts(comment, parts, from);
    [comment, from] = closeUnterminatedLinksFromParts(comment, parts, from);
  }

  return comment;
}

/** Find the closing `}` of a rendered `{@link}` starting at `start`, skipping any `}` inside `partText`. */
function findLinkEnd(comment: string, start: number, partText: string): number {
  let end = start;
  for (let n = partText.match(/\}/g)?.length ?? 0; end >= 0 && n >= 0; n--) {
    end = comment.indexOf('}', end + 1);
  }
  return end;
}

/** Whether a rendered `{@link ...}` slice matches the AST `part` modulo spacing, `*`, and `|`. */
function linkMatchesPart(rendered: string, part: ts.JSDocLink | ts.JSDocLinkCode | ts.JSDocLinkPlain): boolean {
  const tag =
    part.kind === ts.SyntaxKind.JSDocLinkCode
      ? 'linkcode'
      : part.kind === ts.SyntaxKind.JSDocLinkPlain
      ? 'linkplain'
      : 'link';
  const opener = new RegExp(`^\\{@${tag}(?=\\s|\\})`);
  if (!opener.test(rendered)) {
    return false;
  }
  const renderedBody = rendered
    .slice(0, -1)
    .replace(opener, '')
    .replace(/[\s*|]/g, '');
  const partBody = `${part.name ? part.name.getText() : ''}${part.text}`.replace(/[\s*|]/g, '');
  return renderedBody === partBody;
}

/** Match all `parts` of a JSDoc comment starting at `startPos` inside `comment`. */
function matchJsdocPartsAt(
  comment: string,
  parts: readonly ts.JSDocComment[],
  startPos: number,
): { start: number; end: number } | undefined {
  let cursor = startPos;
  for (const [i, part] of parts.entries()) {
    if (!ts.isJSDocLinkLike(part)) {
      const expected = i === 0 && cursor === 0 ? part.text.trimStart() : part.text;
      if (!comment.startsWith(expected, cursor)) {
        return undefined;
      }
      cursor += expected.length;
      continue;
    }

    const end = findLinkEnd(comment, cursor, part.text);
    if (end < 0 || !linkMatchesPart(comment.slice(cursor, end + 1), part)) {
      return undefined;
    }
    cursor = end + 1;
  }
  return { start: startPos, end: cursor };
}

/** Collect all candidate line-aligned matches for `parts` at or after `minFrom`. */
function findJsdocPartsMatches(
  comment: string,
  parts: readonly ts.JSDocComment[],
  minFrom: number,
): Array<{ start: number; end: number }> {
  const matches: Array<{ start: number; end: number }> = [];
  for (let pos = minFrom; pos >= 0 && pos <= comment.length; ) {
    const match = matchJsdocPartsAt(comment, parts, pos);
    if (match) {
      matches.push(match);
    }
    const nextNewline = comment.indexOf('\n', pos);
    if (nextNewline < 0) {
      break;
    }
    pos = nextNewline + 1;
  }
  return matches;
}

/** Whether remaining `jsdocs` from `index` onward can still match sequentially after `minFrom`. */
function canMatchRemainingJsdocs(
  comment: string,
  jsdocs: readonly (ts.JSDoc & { comment: ts.NodeArray<ts.JSDocComment> })[],
  index: number,
  minFrom: number,
): boolean {
  let cursor = minFrom;
  for (let i = index; i < jsdocs.length; i++) {
    const matches = findJsdocPartsMatches(comment, jsdocs[i].comment, cursor);
    if (!matches.length) {
      return false;
    }
    cursor = matches[0].end;
  }
  return true;
}

/**
 * Find the start offset in `comment` corresponding to `jsdocs[index]`.
 *
 * When `@inheritDoc` is present, TypeScript places the inherited documentation first, so we
 * select the last match that still leaves subsequent declarations able to match.
 */
function findJsdocPartsStart(
  comment: string,
  jsdocs: readonly (ts.JSDoc & { comment: ts.NodeArray<ts.JSDocComment> })[],
  index: number,
  minFrom: number,
): number {
  const jsdoc = jsdocs[index];
  const matches = findJsdocPartsMatches(comment, jsdoc.comment, minFrom);
  const hasInheritDoc = (jsdoc.tags ?? []).some((tag) => tag.tagName.text === 'inheritDoc');
  if (hasInheritDoc && matches.length > 1) {
    for (let i = matches.length - 1; i > 0; i--) {
      if (canMatchRemainingJsdocs(comment, jsdocs, index + 1, matches[i].end)) {
        return matches[i].start;
      }
    }
  }
  return matches[0]?.start ?? minFrom;
}

/**
 * An unlabeled `{@link Foo` whose `}` is on a later line is not cut at the line break: TypeScript
 * reads the next line as the label, including the `*` that starts it (`{@link Foo | * end}`).
 *
 * Rebuild such links from source without the leading `*` of each continuation line.
 */
function relabelLinksClosedOnLaterLineFromParts(
  comment: string,
  parts: readonly ts.JSDocComment[],
  from: number,
): [string, number] {
  const linkOpener = /\{@link(?:code|plain)?\b/g;
  let searchFrom = from;
  for (const part of parts) {
    if (!ts.isJSDocLinkLike(part)) {
      continue;
    }
    linkOpener.lastIndex = searchFrom;
    const start = linkOpener.exec(comment)?.index ?? -1;
    // The rendered link is `{@link target | text}`: skip the `}`s inside its text, not one per opener
    const end = findLinkEnd(comment, start, part.text);
    if (start < 0 || end < 0) {
      break;
    }
    searchFrom = end + 1;

    const source = part.getText();
    if (!source.includes('\n') || !source.trimEnd().endsWith('}') || countLinkOpeners(source) !== 1) {
      continue;
    }
    const replacement = labelInlineLink(joinJsdocLines(source));
    // Docs inherited with `@inheritDoc` come first in the comment: only replace the link
    // TypeScript rendered from this part, never another doc's link.
    const sameLink = (link: string) => link.replace(/[\s*|]/g, '');
    if (sameLink(comment.slice(start, end + 1)) !== sameLink(replacement)) {
      continue;
    }
    comment = comment.slice(0, start) + replacement + comment.slice(end + 1);
    searchFrom = start + replacement.length;
  }
  return [comment, searchFrom];
}

/**
 * Join JSDoc lines into one, dropping the `*` that starts each continuation line.
 */
function joinJsdocLines(text: string): string {
  return text
    .split('\n')
    .map((line, index) => {
      const trimmed = line.trim();
      return index > 0 && trimmed.startsWith('*') ? trimmed.slice(1).trim() : trimmed;
    })
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Format every `{@link target label}` in `text` as `{@link target | label}`, the way a link
 * written on one line is rendered. Links that already have a `|`, or no label, are kept.
 */
function labelInlineLink(text: string): string {
  return text.replace(/\{@(link|linkcode|linkplain)\s+([^\s|}]+)\s*([^}]*)\}/g, (link, tag, target, rest) => {
    const label = rest.trim();
    if (label === '') {
      return `{@${tag} ${target}}`;
    }
    return label.startsWith('|') ? normalizeInlineLink(link) : `{@${tag} ${target} | ${label}}`;
  });
}

/** The index of the last `{@link`, `{@linkcode` or `{@linkplain` that starts before `before`, or -1. */
function lastLinkOpenerBefore(text: string, before: number): number {
  let last = -1;
  for (const match of text.slice(0, before).matchAll(/\{@link(?:code|plain)?\b/g)) {
    last = match.index;
  }
  return last;
}

function countLinkOpeners(text: string): number {
  return text.match(/\{@link(?:code|plain)?\b/g)?.length ?? 0;
}

/**
 * A `{@link}` that is never closed is cut at the line break by TypeScript. The `*` that starts the
 * next JSDoc line then leaks into the text, and an unlabeled link takes the next line as its label.
 *
 * Close such links where TypeScript cut them and give the rest of the line back to the text.
 */
function closeUnterminatedLinksFromParts(
  comment: string,
  parts: readonly ts.JSDocComment[],
  from = 0,
): [string, number] {
  // Only link tags are link parts. `{@code}`, `{@inheritDoc}` and the like are plain text.
  const linkOpener = /\{@link(?:code|plain)?\b/g;
  let searchFrom = from;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!ts.isJSDocLinkLike(part)) {
      continue;
    }
    linkOpener.lastIndex = searchFrom;
    const start = linkOpener.exec(comment)?.index ?? -1;
    const end = start >= 0 ? comment.indexOf('}', start) : -1;
    if (end < 0) {
      break;
    }
    searchFrom = end + 1;

    const source = part.getText();
    const lineBreak = source.indexOf('\n');
    const next = parts[i + 1];
    const closedLater = next?.kind === ts.SyntaxKind.JSDocText && leakedCloseIndex(next.text) >= 0;
    if (closedLater) {
      // rejoinTruncatedLinksFromParts restored the links carried by this one; step over them
      for (let n = countLinkOpeners(source) - 1; n > 0 && searchFrom > 0; n--) {
        searchFrom = comment.indexOf('}', searchFrom) + 1;
      }
    }
    if (source.includes('}') || lineBreak < 0 || closedLater) {
      continue;
    }

    const link = normalizeInlineLink(`${source.slice(0, lineBreak).trim()}}`);
    // The carried text can itself hold a `{@link}` that TypeScript read as
    // this link's label (#3282). Close any such link on its own line, or it
    // stays open and swallows the text that follows it.
    const carried = source
      .slice(lineBreak + 1)
      .split('\n')
      .map((line) => closeUnterminatedLinkOnLine(line))
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    const after = comment.slice(end + 1).replace(/^\s*\*[ \t]?/, ' ');
    const replacement = carried ? `${link} ${carried}` : link;
    comment = comment.slice(0, start) + replacement + after;
    searchFrom = start + replacement.length;
  }
  return [comment, searchFrom];
}

/**
 * Close a `{@link ...}` opener that is never closed on its own line.
 *
 * The carried text of an unterminated link can itself hold such a link
 * (https://github.com/aws/jsii-compiler/issues/3282): TypeScript reads the
 * next line as the first link's label, so the second link is only visible
 * inside the carried text. A `}` only closes the link when no other inline
 * tag opens before it.
 */
function closeUnterminatedLinkOnLine(line: string): string {
  const text = line.trimStart();
  const withoutStar = text.startsWith('*') ? text.slice(1).trimStart() : text;
  const open = lastLinkOpener(withoutStar);
  if (open < 0) {
    return withoutStar;
  }
  const close = withoutStar.indexOf('}', open);
  const nextOpen = withoutStar.indexOf('{', open + 1);
  if (close >= 0 && (nextOpen < 0 || nextOpen > close)) {
    return withoutStar;
  }
  return withoutStar.trimEnd() + '}';
}

function lastLinkOpener(text: string): number {
  // '{@link', '{@linkcode' and '{@linkplain', each followed by a word boundary.
  const forms = ['{@linkcode', '{@linkplain', '{@link'];
  let last = -1;
  for (const form of forms) {
    let at = text.indexOf(form);
    while (at >= 0) {
      const after = text[at + form.length];
      if (after === undefined || after === ' ' || after === '\t') {
        last = Math.max(last, at);
      }
      at = text.indexOf(form, at + form.length);
    }
  }
  return last;
}

/**
 * The index of the `}` that closes a truncated link in the text that follows it, or -1.
 *
 * A `}` only closes the link when no other inline tag (such as `{@code x}`) opens before it.
 */
function leakedCloseIndex(text: string): number {
  const close = text.indexOf('}');
  const open = text.indexOf('{');
  return open >= 0 && open < close ? -1 : close;
}

function rejoinTruncatedLinksFromParts(comment: string, parts: readonly ts.JSDocComment[], from = 0): [string, number] {
  let searchFrom = from;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    const rest = parts[i + 1];
    if (!ts.isJSDocLinkLike(part) || rest.kind !== ts.SyntaxKind.JSDocText) {
      continue;
    }
    // A truncated tag's source does not include the closing `}`.
    if (part.getText().includes('}')) {
      continue;
    }
    const leakedClose = leakedCloseIndex(rest.text);
    if (leakedClose < 0) {
      continue;
    }
    const leaked = rest.text.slice(0, leakedClose + 1);
    const leakedAt = comment.indexOf(`}${leaked}`, searchFrom);
    if (leakedAt < 0) {
      continue;
    }
    // TypeScript can read a whole line holding another link opener as the label of an
    // unlabeled link (`{@link Foo` / `more {@link Bar` / `end}`). The leaked `}` then closes
    // that inner link, and the rendered text holds one more opener per carried link.
    const source = part.getText();
    const carriedLinks = countLinkOpeners(source) - 1;
    let linkStart = comment.lastIndexOf('{@', leakedAt);
    for (let n = carriedLinks; n > 0 && linkStart >= 0; n--) {
      linkStart = lastLinkOpenerBefore(comment, linkStart);
    }
    if (linkStart < searchFrom) {
      continue;
    }
    if (carriedLinks > 0) {
      // The outer link ends at its line break; the carried line and the leaked text follow it.
      const lineBreak = source.indexOf('\n');
      const outer = normalizeInlineLink(`${source.slice(0, lineBreak).trim()}}`);
      const carried = labelInlineLink(joinJsdocLines(`\n${source.slice(lineBreak + 1)}\n${leaked}`));
      const repaired = `${outer} ${carried}`;
      comment = comment.slice(0, linkStart) + repaired + comment.slice(leakedAt + 1 + leaked.length);
      searchFrom = linkStart + repaired.length;
      continue;
    }
    const repaired = formatInlineLinkFromSource(part);
    comment = comment.slice(0, linkStart) + repaired + comment.slice(leakedAt + 1 + leaked.length);
    searchFrom = linkStart + repaired.length;
  }
  return [comment, searchFrom];
}

function formatInlineLinkFromSource(link: ts.JSDocLink | ts.JSDocLinkCode | ts.JSDocLinkPlain): string {
  const source = link.getSourceFile().text;
  const open = source.indexOf('{@', link.pos);
  const close = open >= 0 ? source.indexOf('}', open) : -1;
  const raw = close >= 0 ? source.slice(open, close + 1) : link.getText();
  return labelInlineLink(joinJsdocLines(raw));
}

/**
 * Normalize `{@link URL|label}` and `{@link URL | label}` to `{@link URL | label}`.
 */
function normalizeInlineLink(link: string): string {
  return link.replace(/^\{@(link|linkcode|linkplain)\s+([^|]+?)\s*\|\s*/i, '{@$1 $2 | ').replace(/\s+}/, '}');
}

/**
 * Put text TypeScript read as a tag back into its code span or example.
 *
 * Unrecognized tags following @example belong to the example until a supported tag is encountered.
 */
function rejoinDocTags(
  symbol: ts.Symbol,
  tags: ts.JSDocTagInfo[],
  comment = '',
): { comment: string; tags: ts.JSDocTagInfo[] } {
  if (!tags.length) {
    return { comment, tags };
  }

  const result: ts.JSDocTagInfo[] = [];
  const sourceTags = symbol.getDeclarations()?.flatMap((declaration) => ts.getJSDocTags(declaration)) ?? [];
  let previousSource: ts.JSDocTag | undefined;

  for (const [index, tag] of tags.entries()) {
    const source =
      sourceTags.length === tags.length && sourceTags[index].tagName.text === tag.name ? sourceTags[index] : undefined;
    const previous = result.at(-1);
    const code = source && codeSpanTagText(source);
    if (code !== undefined) {
      if (previous && previousSource?.parent === source?.parent) {
        result[result.length - 1] = {
          ...previous,
          text: [...(previous.text ?? []), { text: code, kind: 'text' }],
        };
      } else {
        comment += code;
      }
      continue;
    }

    if (previous?.name !== DocTag.EXAMPLE || RECOGNIZED_TAGS.has(tag.name)) {
      result.push(tag);
      previousSource = source;
      continue;
    }

    // The display parts have lost the whitespace between the tag name and its body.
    const body = ts.displayPartsToString(tag.text);
    const text = source
      ? source
          .getText()
          .replace(/\r?\n[ \t]*\* ?/g, '\n')
          .trimEnd()
      : `@${tag.name}${body && !body.startsWith('(') ? '\n' : ''}${body}`;
    const example = previous.text ?? [];
    result[result.length - 1] = {
      ...previous,
      text: [...example, { text: `${example.length ? '\n' : ''}${text}`, kind: '' }],
    };
  }

  return { comment, tags: result };
}

function codeSpanTagText(tag: ts.JSDocTag): string | undefined {
  const doc = tag.parent;
  if (!tag.tagName.text || !ts.isJSDoc(doc)) {
    return undefined;
  }

  const source = doc.getText();
  const offset = tag.getStart() - doc.getStart();
  // A code fence (three or more backticks) may span lines within a paragraph. A shorter code span ends
  // at the end of its line, as in TypeScript 7, so a stray backtick cannot hide a tag on a later line.
  const spans =
    /(?<![\\`])(`{3,})(?!`)(?:(?!\r?\n[ \t]*\*[ \t]*\r?\n)[\s\S])*?(?<!`)\1(?!`)|(?<![\\`])(`{1,2})(?!`)[^\r\n]*?(?<!`)\2(?!`)/g;
  for (const span of source.matchAll(spans)) {
    if (span.index < offset && offset < span.index + span[0].length) {
      const before = source.slice(0, offset).replace(/\r?\n[ \t]*\* ?/g, '\n');
      const whitespace = before.slice(before.trimEnd().length);
      return (
        whitespace +
        tag
          .getText()
          .replace(/\r?\n[ \t]*\* ?/g, '\n')
          .trimEnd()
      );
    }
  }
  return undefined;
}
