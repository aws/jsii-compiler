import { jsiiCompletions, jsiiHover, mergeCompletions, mergeHover } from '../../../src/language-server/doc-help';
import { LspDiagnostic, positionAt } from '../../../src/language-server/lsp-protocol';

// Completion and hover of `@jsii` directives in doc comments. `|` marks the cursor.

/** The text without the cursor mark, and the position of the mark. */
function at(textWithCursor: string) {
  const offset = textWithCursor.indexOf('|');
  const text = textWithCursor.replace('|', '');
  return { text, position: positionAt(text, offset) };
}

/** The labels of the completion items of jsii at the cursor. */
function labels(textWithCursor: string, items: readonly LspDiagnostic[] = []): string[] {
  const { text, position } = at(textWithCursor);
  return (jsiiCompletions(text, position, items) as Array<{ label: string }>).map((i) => i.label);
}

/** A warning of jsii on the declaration that starts at `declaration`. */
function warning(text: string, code: string, declaration: string, message = 'a warning'): LspDiagnostic {
  const start = positionAt(text, text.indexOf(declaration));
  return {
    range: { start, end: start },
    severity: 2,
    code,
    source: 'jsii',
    message,
    data: { declarationStart: start },
  };
}

test('after @ at the start of a tag: jsii', () => {
  expect(labels('/** | */')).toEqual([]);
  expect(labels('/** @| */')).toEqual(['jsii']);
  expect(labels('/**\n * Docs.\n * @js|\n */')).toEqual(['jsii']);
  expect(labels('/**\n * @param| x\n */')).toEqual([]);
  // In the text of a line, `@` starts no tag.
  expect(labels('/** Docs @| */')).toEqual([]);
});

test('after @jsii: the directives', () => {
  expect(labels('/** @jsii | */')).toEqual(['ignore', 'struct', 'suppress']);
  expect(labels('/**\n * @jsii su|\n */')).toEqual(['ignore', 'struct', 'suppress']);
});

test('after @jsii suppress: only the codes jsii reports on the declaration, minus those suppressed there', () => {
  const source = [
    'export class A {',
    '  /**',
    '   * @jsii suppress reserved-word',
    '   * @jsii suppress |',
    '   */',
    '  public readonly default = 1;',
    '  public other = 2;',
    '}',
    '',
  ].join('\n');
  const text = source.replace('|', '');
  const items = [
    warning(text, 'JSII5018', 'public readonly default'),
    warning(text, 'JSII5019', 'public readonly default', 'a name clash'),
    warning(text, 'JSII5019', 'public readonly default', 'again'),
    warning(text, 'JSII0005', 'public other'),
    { ...warning(text, 'JSII9998', 'public readonly default'), severity: 3 },
  ];
  const { position } = at(source);
  const documentation = {
    kind: 'markdown',
    value: '**JSII5019** `language-compatibility/member-name-conflicts-with-type-name`\n\nHere: a name clash',
  };
  // Without snippets, the reason is plain text after the code or name.
  expect(jsiiCompletions(text, position, items)).toEqual([
    {
      label: 'JSII5019',
      kind: 21,
      detail: 'language-compatibility/member-name-conflicts-with-type-name',
      documentation,
      insertText: 'JSII5019 TODO: why is this OK?',
    },
    {
      label: 'member-name-conflicts-with-type-name',
      kind: 21,
      detail: 'JSII5019',
      documentation,
      insertText: 'member-name-conflicts-with-type-name TODO: why is this OK?',
    },
  ]);
  // With snippets, the reason is a placeholder, selected after the code or name is picked.
  expect(
    (jsiiCompletions(text, position, items, true) as any[]).map(({ insertText, insertTextFormat }) => ({
      insertText,
      insertTextFormat,
    })),
  ).toEqual([
    { insertText: 'JSII5019 ${1:TODO: why is this OK?}', insertTextFormat: 2 },
    { insertText: 'member-name-conflicts-with-type-name ${1:TODO: why is this OK?}', insertTextFormat: 2 },
  ]);
  expect(labels(source.replace('reserved-word', 'JSII5019'), items)).toEqual(['JSII5018', 'reserved-word']);
  expect(labels(source, [])).toEqual([]);
  // The class has no warnings of its own: its members' warnings are not offered on it.
  const onClass = `/** @jsii suppress | */\n${text}`;
  const shifted = onClass.replace('|', '');
  const itemsAfterShift = [warning(shifted, 'JSII5018', 'public readonly default')];
  expect(labels(onClass, itemsAfterShift)).toEqual([]);
});

test('nothing outside doc comments', () => {
  expect(labels('/** @jsii ignore */\nexport class A { @| }')).toEqual([]);
  expect(labels('// @|')).toEqual([]);
  expect(labels('/* @| */')).toEqual([]);
  expect(jsiiHover('export class A {}', { line: 0, character: 3 })).toBeUndefined();
});

test('hover on a directive and on a code of @jsii suppress', () => {
  const text = '/**\n * @jsii suppress JSII5018 a reason\n * @jsii struct\n */\nexport interface IA {}\n';
  const hoverAt = (word: string, extra = 1) => jsiiHover(text, positionAt(text, text.indexOf(word) + extra)) as any;

  expect(hoverAt('suppress')).toEqual({
    contents: {
      kind: 'markdown',
      value:
        '**@jsii suppress**\n\nSuppress a jsii warning on this declaration: `@jsii suppress <code or name> [reason]`.',
    },
    range: { start: { line: 1, character: 3 }, end: { line: 1, character: 17 } },
  });
  expect(hoverAt('JSII5018').contents.value).toBe('**JSII5018** `language-compatibility/reserved-word`');
  expect(hoverAt('@jsii struct', 2).contents.value).toMatch(/^\*\*@jsii struct\*\*/);
  expect(hoverAt('a reason', 1)).toBeUndefined();
});

test('the items of jsii come after the ones of TypeScript, which keep their list and isIncomplete', () => {
  const ours = [{ label: 'jsii' }];
  expect(mergeCompletions(null, ours)).toEqual({ isIncomplete: false, items: ours });
  expect(mergeCompletions([{ label: 'ts' }], ours)).toEqual([{ label: 'ts' }, ...ours]);
  expect(mergeCompletions({ isIncomplete: true, items: [{ label: 'ts' }] }, ours)).toEqual({
    isIncomplete: true,
    items: [{ label: 'ts' }, ...ours],
  });

  const hover = { contents: { kind: 'markdown', value: 'jsii' } };
  expect(mergeHover(null, hover)).toBe(hover);
  expect(mergeHover({ contents: { kind: 'markdown', value: 'ts' } }, hover).contents.value).toBe('ts\n\n---\n\njsii');
});
