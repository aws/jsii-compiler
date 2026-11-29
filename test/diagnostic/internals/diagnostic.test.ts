import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  Diagnostic,
  DiagnosticMessageChain,
  DiagnosticCategory,
  flattenDiagnosticMessageText,
  formatDiagnosticWithColorAndContext,
  getLineAndCharacterOfPosition,
} from '../../../src/diagnostic';

const chain = (messageText: string, next?: DiagnosticMessageChain[]): DiagnosticMessageChain => ({
  category: DiagnosticCategory.Message,
  code: 0,
  messageText,
  next,
});

// eslint-disable-next-line no-control-regex
const plain = (text: string) => text.replace(/\u001b\[\d+m/g, '');

describe('flattenDiagnosticMessageText', () => {
  test('keeps a string', () => {
    expect(flattenDiagnosticMessageText('plain')).toBe('plain');
  });

  test('puts each nested message on its own line, indented two spaces per level', () => {
    expect(flattenDiagnosticMessageText(chain('top', [chain('one', [chain('deeper')]), chain('two')]))).toBe(
      'top\n  one\n    deeper\n  two',
    );
  });

  test('uses the given new line', () => {
    expect(flattenDiagnosticMessageText(chain('top', [chain('one')]), '\r\n')).toBe('top\r\n  one');
  });
});

describe('getLineAndCharacterOfPosition', () => {
  test.each([
    [0, { line: 0, character: 0 }],
    [3, { line: 0, character: 3 }],
    [4, { line: 1, character: 0 }],
    [9, { line: 2, character: 1 }],
  ])('offset %d', (offset, expected) => {
    expect(getLineAndCharacterOfPosition('abc\ndef\nghi', offset)).toEqual(expected);
  });
});

describe('formatDiagnosticWithColorAndContext', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsii-diagnostic-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const base = {
    code: 1234,
    messageText: 'something happened',
    file: undefined,
    start: undefined,
    length: undefined,
  };

  test.each([
    [DiagnosticCategory.Error, 'error', '\u001b[91m'],
    [DiagnosticCategory.Warning, 'warning', '\u001b[93m'],
    [DiagnosticCategory.Suggestion, 'suggestion', '\u001b[92m'],
    [DiagnosticCategory.Message, 'message', '\u001b[94m'],
  ])('category %d is %s, in its color', (category, name, color) => {
    const text = formatDiagnosticWithColorAndContext({ ...base, category }, dir);
    expect(text).toContain(`${color}${name}`);
    expect(plain(text)).toContain(`${name} TS1234: something happened\n`);
  });

  test('shows the lines of a range, with a squiggle, from the text of the diagnostic', () => {
    const file = path.join(dir, 'a.ts');
    const diagnostic: Diagnostic = {
      ...base,
      category: DiagnosticCategory.Error,
      file: { fileName: file, text: 'const a = 1;\nconst\tb = oops;\n' },
      start: 23,
      length: 4,
    };
    expect(plain(formatDiagnosticWithColorAndContext(diagnostic, dir))).toBe(
      ['a.ts:2:11 - error TS1234: something happened', '', '2 const b = oops;', '            ~~~~', ''].join('\n'),
    );
  });

  test('reads the text from disk when the diagnostic does not carry it', () => {
    const file = path.join(dir, 'a.ts');
    fs.writeFileSync(file, 'one\ntwo\n');
    const text = plain(
      formatDiagnosticWithColorAndContext(
        { ...base, category: DiagnosticCategory.Warning, file: { fileName: file }, start: 4, length: 3 },
        dir,
      ),
    );
    expect(text).toContain('a.ts:2:1 - warning TS1234');
    expect(text).toContain('2 two');
  });

  test('shows only the location when the file cannot be read', () => {
    const text = plain(
      formatDiagnosticWithColorAndContext(
        { ...base, category: DiagnosticCategory.Error, file: { fileName: path.join(dir, 'missing.ts') }, start: 0 },
        dir,
      ),
    );
    expect(text).toBe('missing.ts - error TS1234: something happened\n');
  });

  test('elides the middle of a range of more than five lines', () => {
    const source = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join('\n');
    const text = plain(
      formatDiagnosticWithColorAndContext(
        {
          ...base,
          category: DiagnosticCategory.Error,
          file: { fileName: path.join(dir, 'a.ts'), text: source },
          start: 0,
          length: source.length,
        },
        dir,
      ),
    );
    expect(text).toContain('...');
    expect(text).toContain('line 2');
    expect(text).not.toContain('line 5');
    expect(text).toContain('line 10');
  });

  test('keeps a file name that is not absolute, and has no message chain to show', () => {
    const text = plain(
      formatDiagnosticWithColorAndContext(
        {
          ...base,
          category: DiagnosticCategory.Message,
          messageText: chain('top', [chain('nested')]),
          file: { fileName: 'relative.ts', text: 'x' },
          start: 0,
          length: 1,
        },
        dir,
      ),
    );
    expect(text).toContain('relative.ts:1:1 - message TS1234: top\n  nested\n');
  });
});
