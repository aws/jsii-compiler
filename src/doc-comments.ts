import * as fs from 'node:fs';

import {
  DocBlock,
  DocComment as TSDocComment,
  DocExcerpt,
  DocInlineTagBase,
  DocNode,
  DocParamCollection,
  DocPlainText,
  DocSoftBreak,
  TextRange,
  TSDocConfiguration,
  TSDocMessageId,
  TSDocParser,
  TSDocTagDefinition,
  TSDocTagSyntaxKind,
} from '@microsoft/tsdoc';

/** A tag of a doc comment, like `@default 5`. */
export interface DocTag {
  /** The name of the tag as written, without its `@`. */
  readonly name: string;
  /** What follows the name of the tag, up to the next tag, trimmed. */
  readonly text: string;
  /** Where the tag starts (at its `@`) and ends in the source file. */
  readonly pos: number;
  readonly end: number;
}

/** An inline `{@inheritDoc}` tag. `path` is the declaration it names, like `['Base', 'foo']`, empty when it names none. */
export interface InheritDocTag {
  readonly path: readonly string[];
  /** The package the reference starts with, as in `{@inheritDoc package#Base.foo}`. */
  readonly packageName?: string;
  /** What was written between the braces, for messages. */
  readonly reference: string;
  /** Where the tag starts (at its `{`) and ends in the source file. */
  readonly pos: number;
  readonly end: number;
}

/** A doc comment: the text before its first tag, and its tags in the order they are written. */
export interface DocComment {
  readonly text: string;
  readonly tags: readonly DocTag[];
  /** The first inline `{@inheritDoc}` tag in the text of the comment. The block tag `@inheritDoc` is one of `tags`. */
  readonly inheritDoc?: InheritDocTag;
}

/** The tags jsii gives a meaning to. A tag after an `@example` that is not one of these is part of the example. */
const KNOWN_TAGS = [
  'default',
  'defaultValue',
  'deprecated',
  'example',
  'experimental',
  'inheritDoc',
  'internal',
  'jsii',
  'param',
  'return',
  'returns',
  'see',
  'stability',
  'stable',
  'struct',
  'subclassable',
];

// shortcut: tags are added to the parser's configuration when they are first met, and kept for the whole process.
const CONFIGURATION = new TSDocConfiguration();
CONFIGURATION.clear(true);
for (const name of KNOWN_TAGS) {
  defineTag(name);
}
const PARSER = new TSDocParser(CONFIGURATION);

// The main parser reads `@inheritDoc` as a block tag and drops the inline form, so comments with the inline form are
// read once more by a parser that knows `{@inheritDoc}`.
const INHERIT_DOC_CONFIGURATION = new TSDocConfiguration();
INHERIT_DOC_CONFIGURATION.clear(true);
INHERIT_DOC_CONFIGURATION.addTagDefinition(
  new TSDocTagDefinition({ tagName: '@inheritDoc', syntaxKind: TSDocTagSyntaxKind.InlineTag }),
);
const INHERIT_DOC_PARSER = new TSDocParser(INHERIT_DOC_CONFIGURATION);
const INHERIT_DOC_PATTERN = /\{@inheritdoc/i;

/** Every tag is a block tag: jsii reads the text after any tag, and tags of any name can come twice. */
function defineTag(name: string): void {
  const syntaxKind = TSDocTagSyntaxKind.BlockTag;
  CONFIGURATION.addTagDefinition(new TSDocTagDefinition({ tagName: `@${name}`, syntaxKind, allowMultiple: true }));
}

/** Parses the doc comment written in `source` from `pos` to `end` (a `/** ... *\/` block). */
export function parseDocComment(source: string, pos: number, end: number): DocComment {
  const range = TextRange.fromStringRange(source, pos, end);
  let context = PARSER.parseRange(range);
  // jsii accepts any tag name, TSDoc only the ones it is told about, so it is told about each new one and reads again.
  const unknown = context.log.messages.filter((m) => m.messageId === TSDocMessageId.UndefinedTag);
  if (unknown.length > 0) {
    for (const message of unknown) {
      const name = message.textRange.toString().slice(1);
      if (CONFIGURATION.tryGetTagDefinition(message.textRange.toString()) == null) {
        defineTag(name);
      }
    }
    context = PARSER.parseRange(range);
  }
  const blocks = blocksOf(context.docComment)
    .map((block) => ({ block, pos: startOf(block) }))
    .sort((a, b) => a.pos - b.pos);
  const tags: DocTag[] = [];
  for (const { block, pos: tagPos } of blocks) {
    const tagName = block.blockTag.tagName;
    const name = tagName.slice(1);
    const previous = tags[tags.length - 1];
    if (previous?.name === 'example' && !KNOWN_TAGS.includes(name)) {
      // Code in an example can hold `@decorator`s: such a tag is part of the example.
      const text = [previous.text, rawTextOf(block).trim()].filter((part) => part !== '').join('\n');
      tags[tags.length - 1] = { ...previous, text, end: endOf(block) };
    } else {
      const text = rawTextOf(block, name !== 'example')
        .slice(tagName.length)
        .trim();
      tags.push({ name, text, pos: tagPos, end: endOf(block) });
    }
  }
  const text = rawTextOf(context.docComment.summarySection).trim();
  const inheritDoc = INHERIT_DOC_PATTERN.test(source.slice(pos, end)) ? readInheritDocTag(range) : undefined;
  return inheritDoc == null ? { text, tags } : { text, tags, inheritDoc };
}

function readInheritDocTag(range: TextRange): InheritDocTag | undefined {
  const tag = INHERIT_DOC_PARSER.parseRange(range).docComment.inheritDocTag;
  if (tag == null) {
    return undefined;
  }
  const reference = tag.declarationReference;
  const path = (reference?.memberReferences ?? []).flatMap((m) => m.memberIdentifier?.identifier ?? []);
  const packageName = reference?.packageName ?? reference?.importPath;
  return {
    path,
    ...(packageName == null ? {} : { packageName }),
    reference: reference == null ? '' : rawTextOf(reference).trim(),
    pos: startOf(tag),
    end: endOf(tag),
  };
}

/**
 * The doc comment right before a declaration: the last `/** ... *\/` block in the text between the end of the
 * previous token and the start of the declaration. `undefined` when it has none.
 *
 * As in TypeScript, a comment on the line of the previous token belongs to that token, except for a parameter, which
 * is documented in place: `(/** the name *\/ name: string)`.
 */
export function leadingDocComment(node: any, isParameter = false): DocComment | undefined {
  const sourceFile = node.getSourceFile();
  let inFile = LEADING.get(sourceFile);
  if (inFile === undefined) {
    inFile = new Map();
    LEADING.set(sourceFile, inFile);
  }
  const key = node.pos * 2 + (isParameter ? 1 : 0);
  if (inFile.has(key)) {
    return inFile.get(key);
  }
  const source = sourceTextOf(sourceFile);
  const leading = source.slice(node.pos, node.getStart(sourceFile));
  const ownLines = isParameter || node.pos === 0 ? 0 : leading.indexOf('\n') + 1 || leading.length;
  const last = [...leading.slice(ownLines).matchAll(DOC_BLOCK)].pop();
  const pos = node.pos + ownLines + (last?.index ?? 0);
  const end = pos + (last?.[0].length ?? 0);
  const comment =
    last == null ? undefined : preparsedComment(sourceFile, source, pos, end) ?? parseDocComment(source, pos, end);
  inFile.set(key, comment);
  return comment;
}

/** The doc comments read so far, by source file and then by the position of the declaration. */
const LEADING = new WeakMap<object, Map<number, DocComment | undefined>>();

/** A `/** ... *\/` block. */
const DOC_BLOCK = /\/\*\*[\s\S]*?\*\//g;

/** The doc comments of one source file, parsed ahead of time, by the position where each starts. */
export type PreparsedDocComments = Map<number, { readonly end: number; readonly comment: DocComment }>;

/** Parses every doc comment block in `source`, for `leadingDocComment` to find later. */
export function parseAllDocComments(source: string): PreparsedDocComments {
  const all: PreparsedDocComments = new Map();
  for (const block of source.matchAll(DOC_BLOCK)) {
    const pos = block.index!;
    const end = pos + block[0].length;
    all.set(pos, { end, comment: parseDocComment(source, pos, end) });
  }
  return all;
}

/**
 * Where doc comments parsed ahead of time come from (the background check parses them on its own thread). It is given
 * a file name and the length of the text it is to match, and returns `undefined` when it has nothing for that file.
 */
let preparsedSource: ((fileName: string, textLength: number) => PreparsedDocComments | undefined) | undefined;

export function setPreparsedDocCommentsSource(source: typeof preparsedSource): void {
  preparsedSource = source;
}

/** The comment parsed ahead of time at `pos` to `end`. Until the source has a file's comments, it asks again each time. */
function preparsedComment(sourceFile: any, source: string, pos: number, end: number): DocComment | undefined {
  let inFile = PREPARSED.get(sourceFile);
  if (inFile === undefined) {
    inFile = preparsedSource?.(sourceFile.fileName, source.length);
    if (inFile !== undefined) {
      PREPARSED.set(sourceFile, inFile);
    }
  }
  const found = inFile?.get(pos);
  return found?.end === end ? found.comment : undefined;
}

const PREPARSED = new WeakMap<object, PreparsedDocComments>();

/** The text of a source file: the one the compiler holds, or else the one on disk. Read once per file. */
export function sourceTextOf(sourceFile: any): string {
  let text = TEXTS.get(sourceFile);
  if (text === undefined) {
    text = typeof sourceFile.text === 'string' ? sourceFile.text : readFile(sourceFile.fileName);
    TEXTS.set(sourceFile, text!);
  }
  return text!;
}

const TEXTS = new WeakMap<object, string>();

function readFile(fileName: string): string {
  try {
    return fs.readFileSync(fileName, 'utf8');
  } catch {
    return '';
  }
}

/**
 * The name and the text of a `@param` tag, as `@param name text`, `@param [name=default] text` or `@param {T} name`.
 * The hyphen TSDoc puts between the name and the text (`@param name - text`) is not part of the text. A `-` that is not
 * followed by a space, like in `-1` or `--flag`, is.
 */
export function parseParamTag(tag: DocTag): { name?: string; text: string } {
  const m = /^(?:\{[^}]*\}\s*)?(?:\[([\w$]+)(?:=[^\]]*)?\]|([\w$]+))\s*(?:-(?:\s+|$))?([\s\S]*)$/.exec(tag.text);
  return m ? { name: m[1] ?? m[2], text: m[3] } : { text: tag.text };
}

/** A text that is one ``` fence, with an optional language tag, and nothing else. */
const WHOLE_FENCE = /^```[^\s`]*[ \t]*\n(?:((?:(?!```)[\s\S])*)\n)?```$/;

/**
 * The code inside `text` when `text` is one fenced code block, as TSDoc asks for in an `@example`. Any other text
 * is returned as written, including a title before the fence.
 */
export function withoutWholeFence(text: string): string {
  const match = WHOLE_FENCE.exec(text.trim());
  return match == null ? text : match[1] ?? '';
}

/** The blocks of a comment. TSDoc keeps some of them apart (`@param`, `@see`, `@deprecated`), so they are collected. */
function blocksOf(comment: TSDocComment): DocBlock[] {
  const blocks: DocBlock[] = [];
  for (const child of comment.getChildNodes()) {
    if (child instanceof DocBlock) {
      blocks.push(child);
    } else if (child instanceof DocParamCollection) {
      blocks.push(...child.blocks);
    }
  }
  return blocks;
}

/** The text of a node as written in the comment, without the margin of the comment lines. */
function rawTextOf(root: DocNode, stripIndent = false): string {
  let text = '';
  let afterLineBreak = false;
  const visit = (node: DocNode): void => {
    if (node instanceof DocExcerpt) {
      text += node.content.toString();
    } else if (node instanceof DocInlineTagBase && node !== root) {
      // An inline tag such as `{@link Foo | a label\n that goes on}` is one unit: its line breaks are plain spaces.
      text += rawTextOf(node).replace(/\s*\n\s*/g, ' ');
      afterLineBreak = false;
    } else if (stripIndent && afterLineBreak && node instanceof DocPlainText) {
      // The text of a tag is aligned by its author, under the text of the first line.
      text += rawTextOf(node).trimStart();
      afterLineBreak = false;
    } else {
      afterLineBreak = node instanceof DocSoftBreak;
      for (const child of node.getChildNodes()) {
        visit(child);
      }
    }
  };
  visit(root);
  return text;
}

/** Where the first text of a node is in the source file. */
function startOf(node: DocNode): number {
  return node instanceof DocExcerpt ? node.content.getContainingTextRange().pos : startOf(node.getChildNodes()[0]);
}

/** Where the last text of a node ends in the source file, or `-1` when it has none (a line break has none). */
function endOf(node: DocNode): number {
  if (node instanceof DocExcerpt) {
    const { pos, end } = node.content.getContainingTextRange();
    return pos < end ? end : -1;
  }
  const children = node.getChildNodes();
  for (let i = children.length - 1; i >= 0; i--) {
    const end = endOf(children[i]);
    if (end >= 0) {
      return end;
    }
  }
  return -1;
}
