import { leadingDocComment, parseAllDocComments, setPreparsedDocCommentsSource } from '../../../src/doc-comments';

// `leadingDocComment` takes the comment a background thread parsed ahead of time, and parses it itself otherwise.

const SOURCE = 'export class A {}\n/** Hello */\nexport class B {}\n';
const BLOCK_POS = SOURCE.indexOf('/**');

/** The declaration `export class B`, as far as `leadingDocComment` looks at it. */
function declaration(fileName: string) {
  const pos = SOURCE.indexOf('\n/**');
  const sourceFile = { fileName, text: SOURCE };
  return { pos, getStart: () => SOURCE.indexOf('export class B'), getSourceFile: () => sourceFile };
}

afterEach(() => setPreparsedDocCommentsSource(undefined));

test('parseAllDocComments finds each block by where it starts and ends', () => {
  const all = parseAllDocComments(SOURCE);

  expect([...all.keys()]).toEqual([BLOCK_POS]);
  expect(all.get(BLOCK_POS)).toEqual({ end: BLOCK_POS + '/** Hello */'.length, comment: { text: 'Hello', tags: [] } });
});

test('uses the comment that was parsed ahead of time', () => {
  const planted = new Map([
    [BLOCK_POS, { end: BLOCK_POS + '/** Hello */'.length, comment: { text: 'Planted', tags: [] } }],
  ]);
  setPreparsedDocCommentsSource((fileName, length) =>
    fileName === 'a.ts' && length === SOURCE.length ? planted : undefined,
  );

  expect(leadingDocComment(declaration('a.ts'))?.text).toBe('Planted');
});

test('parses the comment itself when nothing was parsed ahead of time for it', () => {
  setPreparsedDocCommentsSource(() => undefined);

  expect(leadingDocComment(declaration('b.ts'))?.text).toBe('Hello');
});

test('parses the comment itself when the one parsed ahead of time ends elsewhere', () => {
  const stale = new Map([[BLOCK_POS, { end: BLOCK_POS + 1, comment: { text: 'Stale', tags: [] } }]]);
  setPreparsedDocCommentsSource(() => stale);

  expect(leadingDocComment(declaration('c.ts'))?.text).toBe('Hello');
});
