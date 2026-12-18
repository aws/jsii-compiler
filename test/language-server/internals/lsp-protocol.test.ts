import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DiagnosticCategory } from '../../../src/diagnostic';
import { DiagnosticLocationFile, JsiiDiagnostic } from '../../../src/jsii-diagnostic';
import {
  applyContentChanges,
  encodeMessage,
  LspDiagnostic,
  mapThroughChanges,
  MessageReader,
  mergePublishParams,
  mergePullResponse,
  offsetAt,
  positionAt,
  sameDiagnostics,
  toLspDiagnostic,
} from '../../../src/language-server/lsp-protocol';

const URI = 'file:///project/index.ts';

function item(source: string, message: string): LspDiagnostic {
  return {
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
    severity: 1,
    code: source === 'jsii' ? 'JSII5016' : 2322,
    source,
    message,
  };
}

describe('MessageReader', () => {
  test('reads messages split over chunks and several in one chunk', () => {
    const reader = new MessageReader();
    const bytes = Buffer.concat([encodeMessage({ id: 1, method: 'a' }), encodeMessage({ method: 'b', params: 'ü' })]);
    expect(reader.push(bytes.subarray(0, 10))).toEqual([]);
    expect(reader.push(bytes.subarray(10, 40))).toEqual([]);
    expect(reader.push(bytes.subarray(40))).toEqual([
      { jsonrpc: '2.0', id: 1, method: 'a' },
      { jsonrpc: '2.0', method: 'b', params: 'ü' },
    ]);
  });

  test('a frame without a length is an error', () => {
    expect(() => new MessageReader().push(Buffer.from('Content-Type: x\r\n\r\n{}'))).toThrow(/Content-Length/);
  });
});

describe('positions', () => {
  const text = 'ab\ncd\n\nef';

  test.each([
    [0, { line: 0, character: 0 }],
    [2, { line: 0, character: 2 }],
    [3, { line: 1, character: 0 }],
    [7, { line: 3, character: 0 }],
    [9, { line: 3, character: 2 }],
    [99, { line: 3, character: 2 }],
  ])('offset %d is at %j and back', (offset, position) => {
    expect(positionAt(text, offset)).toEqual(position);
    expect(offsetAt(text, position)).toBe(Math.min(offset, text.length));
  });

  test('a position past the end of its line or of the text is kept inside', () => {
    expect(offsetAt(text, { line: 0, character: 10 })).toBe(2);
    expect(offsetAt(text, { line: 10, character: 0 })).toBe(text.length);
  });

  test('content changes replace a range, or the whole text without one', () => {
    expect(
      applyContentChanges(text, [
        { range: { start: { line: 1, character: 0 }, end: { line: 1, character: 2 } }, text: 'XY' },
        { range: { start: { line: 0, character: 1 }, end: { line: 0, character: 1 } }, text: '+' },
      ]),
    ).toBe('a+b\nXY\n\nef');
    expect(applyContentChanges(text, [{ text: 'new' }])).toBe('new');
  });
});

describe('toLspDiagnostic', () => {
  // An absolute path on every platform (with a drive letter on Windows), and its URI.
  const fileName = path.resolve('/project/index.ts');
  const fileUri = pathToFileURL(fileName).href;
  const file = new DiagnosticLocationFile(fileName, 'export class A {\n  public default = 1;\n}\n');

  test('has the range, the severity, the JSII code and the related information', () => {
    const diagnostic = JsiiDiagnostic.JSII_5018_RESERVED_WORD.create({ file, start: 26, length: 7 }, 'default', [
      'C#',
    ]).addRelatedInformation({ file, start: 13, length: 1 }, 'The class');
    expect(toLspDiagnostic(diagnostic)).toEqual({
      uri: fileUri,
      diagnostic: {
        range: { start: { line: 1, character: 9 }, end: { line: 1, character: 16 } },
        severity: 2,
        code: 'JSII5018',
        source: 'jsii',
        message: diagnostic.messageText,
        relatedInformation: [
          {
            location: {
              uri: fileUri,
              range: { start: { line: 0, character: 13 }, end: { line: 0, character: 14 } },
            },
            message: 'The class',
          },
        ],
      },
    });
  });

  test('maps every category to a severity, and leaves out a diagnostic without a file', () => {
    const at = { file, start: 0, length: 1 };
    const severities = [
      JsiiDiagnostic.JSII_0004_COULD_NOT_FIND_ENTRYPOINT.create(at, 'x'),
      JsiiDiagnostic.JSII_0003_MISSING_README.create(at),
      JsiiDiagnostic.JSII_0001_PKG_MISSING_DESCRIPTION.create(at),
    ].map((d) => toLspDiagnostic(d)?.diagnostic.severity);
    expect(severities).toEqual([1, 2, 4]);
    const message = new JsiiDiagnostic({ category: DiagnosticCategory.Message, code: 1 } as any, 'a message', at);
    expect(toLspDiagnostic(message)?.diagnostic.severity).toBe(3);
    expect(toLspDiagnostic(JsiiDiagnostic.JSII_0003_MISSING_README.createDetached())).toBeUndefined();
  });
});

describe('merging', () => {
  const jsii = new Map([
    [URI, [item('jsii', 'from jsii')]],
    ['file:///project/other.ts', [item('jsii', 'other')]],
  ]);

  test('a pull answer gets the items of jsii after those of TypeScript, and loses its result id', () => {
    const answer = {
      id: 3,
      result: {
        kind: 'full',
        resultId: 'r1',
        items: [item('ts', 'from ts'), item('jsii', 'stale')],
        relatedDocuments: {
          'file:///project/other.ts': { kind: 'full', resultId: 'r2', items: [] },
          'file:///project/same.ts': { kind: 'unchanged', resultId: 'r3' },
        },
      },
    };
    expect(mergePullResponse(answer, URI, jsii)).toEqual({
      id: 3,
      result: {
        kind: 'full',
        items: [item('ts', 'from ts'), item('jsii', 'from jsii')],
        relatedDocuments: {
          'file:///project/other.ts': { kind: 'full', items: [item('jsii', 'other')] },
          'file:///project/same.ts': { kind: 'unchanged', resultId: 'r3' },
        },
      },
    });
  });

  test('an error, an empty or an unchanged pull answer is passed on as it is', () => {
    for (const answer of [
      { id: 1, error: { code: -32603, message: 'x' } },
      { id: 1, result: null },
      { id: 1, result: { kind: 'unchanged', resultId: 'r' } },
    ]) {
      expect(mergePullResponse(answer, URI, jsii)).toBe(answer);
    }
    expect(mergePullResponse({ id: 1, result: { kind: 'full' } }, 'file:///none.ts', jsii).result).toEqual({
      kind: 'full',
      items: [],
    });
  });

  test('pushed diagnostics get the items of jsii for their file', () => {
    expect(mergePublishParams({ uri: URI, version: 2, diagnostics: [item('ts', 'a')] }, jsii)).toEqual({
      uri: URI,
      version: 2,
      diagnostics: [item('ts', 'a'), item('jsii', 'from jsii')],
    });
    expect(mergePublishParams({ uri: 'file:///none.ts' }, jsii).diagnostics).toEqual([]);
  });

  test('sameDiagnostics compares the contents', () => {
    expect(sameDiagnostics(undefined, [])).toBe(true);
    expect(sameDiagnostics([item('jsii', 'a')], [item('jsii', 'a')])).toBe(true);
    expect(sameDiagnostics([item('jsii', 'a')], [item('jsii', 'b')])).toBe(false);
  });
});

describe('mapThroughChanges', () => {
  // An item on `Box` in `export class Box<T> {}`, on line 2.
  const onBox = (startCharacter = 13, endCharacter = 16, line = 2): LspDiagnostic => ({
    range: { start: { line, character: startCharacter }, end: { line, character: endCharacter } },
    severity: 1,
    code: 'JSII1234',
    source: 'jsii',
    message: 'x',
  });
  const at = (line: number, character: number) => ({ line, character });
  const change = (start: [number, number], end: [number, number], text: string) => ({
    range: { start: at(...start), end: at(...end) },
    text,
  });
  const ranges = (items: LspDiagnostic[]) => items.map((d) => d.range);

  test('moves an item after a deletion or an insertion on its line', () => {
    // `export` becomes `expor`.
    expect(ranges(mapThroughChanges([onBox()], [change([2, 5], [2, 6], '')]))).toEqual([onBox(12, 15).range]);
    expect(ranges(mapThroughChanges([onBox()], [change([2, 0], [2, 0], '  ')]))).toEqual([onBox(15, 18).range]);
    // An insertion right at the start of the item moves it; one right at its end leaves it.
    expect(ranges(mapThroughChanges([onBox()], [change([2, 13], [2, 13], 'X')]))).toEqual([onBox(14, 17).range]);
    expect(ranges(mapThroughChanges([onBox()], [change([2, 16], [2, 16], 'X')]))).toEqual([onBox().range]);
  });

  test('leaves an item before a change, and drops one that a change touches', () => {
    expect(ranges(mapThroughChanges([onBox()], [change([3, 0], [5, 2], 'new\ntext')]))).toEqual([onBox().range]);
    expect(mapThroughChanges([onBox()], [change([2, 14], [2, 15], 'o')])).toEqual([]);
    expect(mapThroughChanges([onBox()], [change([2, 14], [2, 14], 'o')])).toEqual([]);
    expect(mapThroughChanges([onBox()], [change([1, 3], [2, 14], '')])).toEqual([]);
  });

  test('moves an item through changes of several lines, in order', () => {
    // Two lines inserted above the item.
    expect(ranges(mapThroughChanges([onBox()], [change([0, 0], [0, 0], 'a\nb\n')]))).toEqual([onBox(13, 16, 4).range]);
    // Lines 0 and 1 joined, and the item's line moved up.
    expect(ranges(mapThroughChanges([onBox()], [change([0, 3], [1, 0], '')]))).toEqual([onBox(13, 16, 1).range]);
    // A change that ends on the item's line, before it: the rest of the line follows the new text.
    expect(ranges(mapThroughChanges([onBox()], [change([1, 2], [2, 6], 'x\nyz')]))).toEqual([onBox(9, 12, 2).range]);
    // Changes apply one after the other.
    const steps = [change([2, 5], [2, 6], ''), change([0, 0], [0, 0], '\n')];
    expect(ranges(mapThroughChanges([onBox()], steps))).toEqual([onBox(12, 15, 3).range]);
  });

  test('drops all items on a change of the whole text', () => {
    expect(mapThroughChanges([onBox()], [{ text: 'export class Box {}' }])).toEqual([]);
  });

  test('moves the start of the declaration of an item with it, and drops it when a change touches it', () => {
    const withDeclaration = { ...onBox(), data: { declarationStart: at(2, 0) } };
    const declarationStart = (items: LspDiagnostic[]) => items.map((d) => (d.data as any)?.declarationStart);
    // Before the declaration, on the line above it.
    expect(declarationStart(mapThroughChanges([withDeclaration], [change([1, 0], [1, 0], 'a\n')]))).toEqual([at(3, 0)]);
    // After the start of the declaration, before the item: only the item moves.
    expect(declarationStart(mapThroughChanges([withDeclaration], [change([2, 5], [2, 6], '')]))).toEqual([at(2, 0)]);
    // Over the start of the declaration.
    expect(declarationStart(mapThroughChanges([withDeclaration], [change([1, 3], [2, 2], '')]))).toEqual([undefined]);
  });

  test('moves the positions of the fixes of an item, but not those in another file', () => {
    const external = {
      uri: 'file:///other.ts',
      edits: [{ range: { start: at(0, 0), end: at(0, 0) }, newText: 'export ' }],
    };
    const fix = {
      title: 'fix',
      edits: [{ range: { start: at(2, 0), end: at(2, 6) }, newText: '' }],
      rename: { position: at(2, 13), newName: 'B' },
      external,
    };
    const withFix = { ...onBox(), data: { fixes: [fix] } };
    const [moved] = mapThroughChanges([withFix], [change([0, 0], [0, 0], '\n')]);
    expect(moved.data).toEqual({
      fixes: [
        {
          title: 'fix',
          edits: [{ range: { start: at(3, 0), end: at(3, 6) }, newText: '' }],
          rename: { position: at(3, 13), newName: 'B' },
          external,
        },
      ],
    });
    // A change over the range of an edit drops the fixes.
    expect(mapThroughChanges([withFix], [change([2, 2], [2, 3], 'x')])[0].data).toBeUndefined();
  });
});
