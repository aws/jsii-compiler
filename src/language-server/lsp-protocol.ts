/*
 * ---------------------------------------------------------------------------
 * The parts of the Language Server Protocol the jsii language server needs:
 * message framing, text edits, the conversion of a jsii diagnostic into an LSP
 * diagnostic, and the merge of jsii diagnostics into TypeScript's.
 * ---------------------------------------------------------------------------
 */
import { pathToFileURL } from 'node:url';

import { DiagnosticCategory } from '../diagnostic';
import { JsiiDiagnostic } from '../jsii-diagnostic';

export interface LspPosition {
  readonly line: number;
  readonly character: number;
}

export interface LspRange {
  readonly start: LspPosition;
  readonly end: LspPosition;
}

export interface LspDiagnostic {
  readonly range: LspRange;
  readonly severity: number;
  readonly code: string | number;
  readonly source: string;
  readonly message: string;
  readonly relatedInformation?: ReadonlyArray<{
    readonly location: { readonly uri: string; readonly range: LspRange };
    readonly message: string;
  }>;
  readonly [key: string]: unknown;
}

/** A JSON-RPC message of the protocol, as it is sent in a frame. */
export interface LspMessage {
  readonly jsonrpc?: '2.0';
  readonly id?: number | string | null;
  readonly method?: string;
  readonly params?: any;
  readonly result?: any;
  readonly error?: any;
}

/** The `source` of the diagnostics of jsii. TypeScript uses `ts`. */
export const JSII_SOURCE = 'jsii';

/** Turns the bytes of a stream into messages. A frame is `Content-Length: <bytes>`, an empty line, and the JSON. */
export class MessageReader {
  private buffer = Buffer.alloc(0);

  /** Add bytes, and return the messages they complete. */
  public push(chunk: Buffer): LspMessage[] {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const messages: LspMessage[] = [];
    for (;;) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n');
      if (headerEnd < 0) {
        return messages;
      }
      const length = /content-length:\s*(\d+)/i.exec(this.buffer.subarray(0, headerEnd).toString('ascii'))?.[1];
      if (length == null) {
        throw new Error('A message of the language server protocol has no Content-Length header');
      }
      const bodyEnd = headerEnd + 4 + Number(length);
      if (this.buffer.length < bodyEnd) {
        return messages;
      }
      messages.push(JSON.parse(this.buffer.subarray(headerEnd + 4, bodyEnd).toString('utf8')));
      this.buffer = this.buffer.subarray(bodyEnd);
    }
  }
}

/** The bytes of a message, with its frame. */
export function encodeMessage(message: LspMessage): Buffer {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }), 'utf8');
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body]);
}

/** The position of an offset of `text`. Characters are UTF-16 code units, as in the protocol. */
export function positionAt(text: string, offset: number): LspPosition {
  const end = Math.max(0, Math.min(offset, text.length));
  let line = 0;
  let lineStart = 0;
  for (let i = text.indexOf('\n'); i >= 0 && i < end; i = text.indexOf('\n', i + 1)) {
    line++;
    lineStart = i + 1;
  }
  return { line, character: end - lineStart };
}

/** The offset of a position of `text`, kept inside the text and inside the line. */
export function offsetAt(text: string, position: LspPosition): number {
  let lineStart = 0;
  for (let line = 0; line < position.line; line++) {
    const next = text.indexOf('\n', lineStart);
    if (next < 0) {
      return text.length;
    }
    lineStart = next + 1;
  }
  const lineEnd = text.indexOf('\n', lineStart);
  return Math.min(lineStart + position.character, lineEnd < 0 ? text.length : lineEnd);
}

/** The text after the `contentChanges` of a `textDocument/didChange` notification. */
export function applyContentChanges(
  text: string,
  changes: ReadonlyArray<{ readonly range?: LspRange; readonly text: string }>,
): string {
  let result = text;
  for (const change of changes) {
    result =
      change.range == null
        ? change.text
        : result.slice(0, offsetAt(result, change.range.start)) +
          change.text +
          result.slice(offsetAt(result, change.range.end));
  }
  return result;
}

/** A change of `textDocument/didChange`. Without a range, it replaces the whole text. */
export interface ContentChange {
  readonly range?: LspRange;
  readonly text: string;
}

/**
 * The items of a file after the `changes`, until a new check gives them again: an item after a change moves with
 * the text, an item that a change touches goes, and a change of the whole text takes all items.
 *
 * shortcut: the related information of an item keeps its range; map it as well if it points into edited files.
 */
export function mapThroughChanges(items: readonly LspDiagnostic[], changes: readonly ContentChange[]): LspDiagnostic[] {
  let result = [...items];
  for (const change of changes) {
    const range = change.range;
    if (range == null) {
      return [];
    }
    result = result.flatMap((item) => {
      if (comparePositions(item.range.end, range.start) <= 0) {
        return [item];
      }
      if (comparePositions(item.range.start, range.end) < 0) {
        return [];
      }
      const moved = (p: LspPosition) => positionAfterChange(p, range, change.text);
      const movedItem = { ...item, range: { start: moved(item.range.start), end: moved(item.range.end) } };
      return [withDataAfterChange(movedItem, range, change.text)];
    });
  }
  return result;
}

/** What the checks of jsii keep in the `data` of an item, for its quick fixes. */
export interface JsiiItemData {
  /** Of a warning that `@jsii suppress` can suppress: where the declaration whose docs would get the directive starts. */
  readonly declarationStart?: LspPosition;
  /** The fixes of an item whose code has some (`quick-fix-data.ts`). */
  readonly fixes?: readonly FixData[];
}

/** A quick fix of a jsii item. Its positions are in the file of the item, unless they are under `external`. */
export interface FixData {
  readonly title: string;
  readonly isPreferred?: boolean;
  readonly edits?: ReadonlyArray<{ readonly range: LspRange; readonly newText: string }>;
  /** Edits of another file. Their positions do not move with the edits of the file of the item. */
  readonly external?: { readonly uri: string; readonly edits: ReadonlyArray<{ range: LspRange; newText: string }> };
  /** A rename of the name at `position`, which TypeScript's server makes in every file. */
  readonly rename?: { readonly position: LspPosition; readonly newName: string };
  /** A tag line for the doc comment of the declaration that starts at `declarationStart`, such as `@internal`. */
  readonly docTag?: { readonly declarationStart: LspPosition; readonly tag: string };
}

/**
 * The data of an item that a change after its start moved: its positions move as well. A change over one of them drops
 * the data, and with it the quick fixes, until the next check.
 */
function withDataAfterChange(item: LspDiagnostic, range: LspRange, text: string): LspDiagnostic {
  if (item.data == null) {
    return item;
  }
  const { data, ...rest } = item;
  const moved = positionsAfterChange(data, range, text);
  return moved === undefined ? rest : { ...rest, data: moved };
}

/** `value` with each position in it moved by a change, or `undefined` when the change is over one of them. */
function positionsAfterChange(value: unknown, range: LspRange, text: string): unknown {
  if (value == null || typeof value !== 'object') {
    return value;
  }
  const { start, end } = value as Partial<LspRange>;
  if (
    start != null &&
    end != null &&
    isPosition(start) &&
    isPosition(end) &&
    comparePositions(start, range.end) < 0 &&
    comparePositions(range.start, end) < 0
  ) {
    // A range that the change is in.
    return undefined;
  }
  if (isPosition(value)) {
    if (comparePositions(value, range.start) <= 0) {
      return value;
    }
    return comparePositions(value, range.end) < 0 ? undefined : positionAfterChange(value, range, text);
  }
  const entries = Array.isArray(value) ? value.map((v, i) => [String(i), v] as const) : Object.entries(value);
  const result: Record<string, unknown> = {};
  for (const [key, v] of entries) {
    const moved = key === 'external' ? v : positionsAfterChange(v, range, text);
    if (moved === undefined && v !== undefined) {
      return undefined;
    }
    result[key] = moved;
  }
  return Array.isArray(value) ? Object.values(result) : result;
}

function isPosition(value: object): value is LspPosition {
  const keys = Object.keys(value);
  return keys.length === 2 && typeof (value as any).line === 'number' && typeof (value as any).character === 'number';
}

/** Where a position at or after the end of `range` is once `range` is replaced by `text`. */
function positionAfterChange(position: LspPosition, range: LspRange, text: string): LspPosition {
  const lines = text.split('\n');
  const lastLine = range.start.line + lines.length - 1;
  if (position.line !== range.end.line) {
    return { line: position.line - range.end.line + lastLine, character: position.character };
  }
  const lastLineStart = lines.length === 1 ? range.start.character : 0;
  return {
    line: lastLine,
    character: lastLineStart + lines[lines.length - 1].length + position.character - range.end.character,
  };
}

function comparePositions(a: LspPosition, b: LspPosition): number {
  return a.line - b.line || a.character - b.character;
}

/** `DiagnosticSeverity` values of the protocol. A hint is not listed among the problems. */
export const SEVERITY_INFORMATION = 3;
export const SEVERITY_HINT = 4;
/** `DiagnosticTag.Unnecessary`: the editor fades the range. */
export const TAG_UNNECESSARY = 1;

const SEVERITY: Record<number, number> = {
  [DiagnosticCategory.Error]: 1,
  [DiagnosticCategory.Warning]: 2,
  [DiagnosticCategory.Message]: 3,
  [DiagnosticCategory.Suggestion]: 4,
};

/** The code of a jsii diagnostic as users know it, such as `JSII5016`. */
function jsiiCodeName(diagnostic: JsiiDiagnostic): string {
  return `JSII${String(diagnostic.jsiiCode).padStart(4, '0')}`;
}

/**
 * The LSP range of a diagnostic. The end leaves out the whitespace after the last word: the node of a JSDoc tag
 * such as `@struct` ends after the line break that follows it, which would underline the next line as well.
 */
export function rangeOf(d: { file: { readonly text: string }; start?: number; length?: number }): LspRange {
  const text = d.file.text;
  const start = d.start ?? 0;
  let end = start + (d.length ?? 0);
  while (end > start && /\s/.test(text[end - 1] ?? '')) {
    end--;
  }
  return { start: positionAt(text, start), end: positionAt(text, end) };
}

/**
 * The LSP diagnostic of a jsii diagnostic that has a location, with the file it belongs to as a URI. A diagnostic
 * without a location (such as one about `package.json` as a whole) has none, and gives `undefined`.
 */
export function toLspDiagnostic(diagnostic: JsiiDiagnostic): { uri: string; diagnostic: LspDiagnostic } | undefined {
  const file = diagnostic.file;
  if (file == null) {
    return undefined;
  }
  const related = diagnostic.relatedInformation.flatMap((info) =>
    info.file == null
      ? []
      : [
          {
            location: { uri: pathToFileURL(info.file.fileName).href, range: rangeOf({ ...info, file: info.file }) },
            message: info.messageText,
          },
        ],
  );
  return {
    uri: pathToFileURL(file.fileName).href,
    diagnostic: {
      range: rangeOf({ ...diagnostic, file }),
      severity: SEVERITY[diagnostic.category] ?? 1,
      code: jsiiCodeName(diagnostic),
      source: JSII_SOURCE,
      message: diagnostic.messageText,
      ...(related.length > 0 ? { relatedInformation: related } : {}),
    },
  };
}

/** The diagnostics of jsii by the URI of their file. */
export type JsiiDiagnosticsByUri = ReadonlyMap<string, readonly LspDiagnostic[]>;

/** TypeScript's items for a file followed by jsii's. The ones of jsii are never added twice. */
function withJsiiItems(items: readonly LspDiagnostic[], jsii: readonly LspDiagnostic[] | undefined): LspDiagnostic[] {
  return [...items.filter((item) => item.source !== JSII_SOURCE), ...(jsii ?? [])];
}

/**
 * The answer to a `textDocument/diagnostic` request with jsii's items added to the document and to the related
 * documents. TypeScript's answer is a full report. A result id is dropped: it would stay the same while the items of
 * jsii change, and the client would then think nothing changed. An error answer, or one that is not a report, is
 * returned as it is.
 */
export function mergePullResponse(message: LspMessage, uri: string, jsii: JsiiDiagnosticsByUri): LspMessage {
  const report = message.result;
  if (message.error != null || report == null || report.kind !== 'full') {
    return message;
  }
  const { resultId: _resultId, ...rest } = report;
  const relatedDocuments = report.relatedDocuments == null ? undefined : mergeRelatedDocuments(report, jsii);
  return {
    ...message,
    result: {
      ...rest,
      items: withJsiiItems(report.items ?? [], jsii.get(uri)),
      ...(relatedDocuments == null ? {} : { relatedDocuments }),
    },
  };
}

function mergeRelatedDocuments(report: any, jsii: JsiiDiagnosticsByUri): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries<any>(report.relatedDocuments).map(([relatedUri, related]) => {
      if (related.kind !== 'full') {
        return [relatedUri, related];
      }
      const { resultId: _resultId, ...rest } = related;
      return [relatedUri, { ...rest, items: withJsiiItems(related.items ?? [], jsii.get(relatedUri)) }];
    }),
  );
}

/** The params of a `textDocument/publishDiagnostics` notification with jsii's items for the file added. */
export function mergePublishParams(params: any, jsii: JsiiDiagnosticsByUri): any {
  return { ...params, diagnostics: withJsiiItems(params.diagnostics ?? [], jsii.get(params.uri)) };
}

/** Whether two lists of diagnostics are the same, so that nothing has to be sent again. */
export function sameDiagnostics(a: readonly LspDiagnostic[] | undefined, b: readonly LspDiagnostic[] | undefined) {
  return JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
}
