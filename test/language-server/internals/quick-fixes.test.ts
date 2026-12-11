import {
  applyContentChanges,
  FixData,
  LspDiagnostic,
  LspRange,
  offsetAt,
  positionAt,
} from '../../../src/language-server/lsp-protocol';
import { fixAllAction, jsiiQuickFixes, suppressionEdit } from '../../../src/language-server/quick-fixes';

// The quick fix that writes `@jsii suppress` in the doc comment of a declaration.

/**
 * A snippet applied as VS Code applies it: each line after the first gets the whitespace before the start of the
 * edit on its line, and the placeholder becomes its default text.
 */
function applySnippet(text: string, range: LspRange, snippet: string): string {
  const start = offsetAt(text, range.start);
  const indent = /^[ \t]*/.exec(text.slice(text.lastIndexOf('\n', start - 1) + 1, start))![0];
  // Like VS Code, every line after a line break is indented, also an empty last one.
  const [first, ...rest] = snippet
    .replace(/\$\{1:([^}]*)\}/, '$1')
    .replace(/\\([$}\\])/g, '$1')
    .split('\n');
  return applyContentChanges(text, [{ range, text: [first, ...rest.map((line) => indent + line)].join('\n') }]);
}

/** The lines of a file, joined with `\n`. */
const lines = (...l: string[]) => l.join('\n');

test.each([
  [
    'a one-line doc comment becomes a block, with the indent of its line',
    lines('class A {', '  /** @param nope a missing param */', '  public greet(who: string) { return who; }', '}', ''),
    'public greet',
    lines(
      'class A {',
      '  /**',
      '   * @param nope a missing param',
      '   * @jsii suppress JSII5018 TODO: why is this OK?',
      '   */',
      '  public greet(who: string) { return who; }',
      '}',
      '',
    ),
  ],
  [
    'a declaration without docs gets a new block',
    lines('class A {', '  public lambda() {}', '}', ''),
    'public lambda',
    lines(
      'class A {',
      '  /**',
      '   * @jsii suppress JSII5018 TODO: why is this OK?',
      '   */',
      '  public lambda() {}',
      '}',
      '',
    ),
  ],
  [
    'a multi-line doc comment gets a line before its closing line, with the indent of its lines',
    lines('class A {', '  /**', '   * The name.', '   */', '  public readonly default = 1;', '}', ''),
    'public readonly',
    lines(
      'class A {',
      '  /**',
      '   * The name.',
      '   * @jsii suppress JSII5018 TODO: why is this OK?',
      '   */',
      '  public readonly default = 1;',
      '}',
      '',
    ),
  ],
  [
    'a multi-line doc comment that ends after text gets its end on a line of its own',
    lines('class A {', '  /**', '   * The name. */', '  public readonly default = 1;', '}', ''),
    'public readonly',
    lines(
      'class A {',
      '  /**',
      '   * The name.',
      '   * @jsii suppress JSII5018 TODO: why is this OK?',
      '   */',
      '  public readonly default = 1;',
      '}',
      '',
    ),
  ],
  [
    'an empty doc comment becomes a block with only the directive',
    lines('class A {', '  /** */', '  public readonly default = 1;', '}', ''),
    'public readonly',
    lines(
      'class A {',
      '  /**',
      '   * @jsii suppress JSII5018 TODO: why is this OK?',
      '   */',
      '  public readonly default = 1;',
      '}',
      '',
    ),
  ],
  [
    'tabs are kept',
    lines('class A {', '\t/** The name. */', '\tpublic readonly default = 1;', '}', ''),
    'public readonly',
    lines(
      'class A {',
      '\t/**',
      '\t * The name.',
      '\t * @jsii suppress JSII5018 TODO: why is this OK?',
      '\t */',
      '\tpublic readonly default = 1;',
      '}',
      '',
    ),
  ],
  [
    'a member nested deep keeps its indent',
    lines(
      'export namespace N {',
      '  export namespace M {',
      '    export interface I {',
      '      /**',
      '       * Docs.',
      '       * @default 1',
      '       */',
      '      readonly default?: number;',
      '    }',
      '  }',
      '}',
      '',
    ),
    'readonly default',
    lines(
      'export namespace N {',
      '  export namespace M {',
      '    export interface I {',
      '      /**',
      '       * Docs.',
      '       * @default 1',
      '       * @jsii suppress JSII5018 TODO: why is this OK?',
      '       */',
      '      readonly default?: number;',
      '    }',
      '  }',
      '}',
      '',
    ),
  ],
  [
    'a file with CRLF line ends gets CRLF',
    ['class A {', '  /** The name. */', '  public readonly default = 1;', '}', ''].join('\r\n'),
    'public readonly',
    [
      'class A {',
      '  /**',
      '   * The name.',
      '   * @jsii suppress JSII5018 TODO: why is this OK?',
      '   */',
      '  public readonly default = 1;',
      '}',
      '',
    ].join('\r\n'),
  ],
  [
    'a declaration that does not start its line gets a one-line comment before it',
    'export interface I { readonly default: number }\n',
    'readonly default',
    'export interface I { /** @jsii suppress JSII5018 TODO: why is this OK? */ readonly default: number }\n',
  ],
  [
    'a plain block comment is not a doc comment',
    lines('class A {', '  /* note */', '  public lambda() {}', '}', ''),
    'public lambda',
    lines(
      'class A {',
      '  /* note */',
      '  /**',
      '   * @jsii suppress JSII5018 TODO: why is this OK?',
      '   */',
      '  public lambda() {}',
      '}',
      '',
    ),
  ],
])('%s, as plain text and as a snippet', (_, text, declaration, expected) => {
  const edit = suppressionEdit(text, positionAt(text, text.indexOf(declaration)), 'JSII5018');
  expect(applyContentChanges(text, [{ range: edit.range, text: edit.newText }])).toBe(expected);
  expect(applySnippet(text, edit.range, edit.snippet)).toBe(expected);
});

test('the snippet escapes the text of the docs it rewrites', () => {
  const text = lines('class A {', '  /** Costs $1 {x} */', '  public lambda() {}', '}', '');
  const edit = suppressionEdit(text, positionAt(text, text.indexOf('public')), 'JSII5018');
  expect(edit.snippet).toBe(
    lines('/**', ' * Costs \\$1 {x\\}', ' * @jsii suppress JSII5018 ${1:TODO: why is this OK?}', ' */'),
  );
});

function warning(code: string, line: number, data?: unknown): LspDiagnostic {
  return {
    range: { start: { line, character: 18 }, end: { line, character: 25 } },
    severity: 2,
    code,
    source: 'jsii',
    message: 'm',
    ...(data != null ? { data } : {}),
  };
}

test('a quick fix for each warning at the cursor that can be suppressed, as a snippet edit or a plain one', () => {
  const uri = 'file:///p/index.ts';
  const text = 'export class A {\n  public readonly default = 1;\n}\n';
  const declarationStart = { line: 1, character: 2 };
  const items = [
    warning('JSII5018', 1, { declarationStart }),
    warning('JSII5018', 1, { declarationStart }),
    warning('JSII9999', 1),
    { ...warning('JSII1234', 1, { declarationStart }), severity: 1 },
    warning('JSII5019', 0, { declarationStart }),
  ];
  const cursor = { start: { line: 1, character: 20 }, end: { line: 1, character: 20 } };

  const snippets = jsiiQuickFixes(uri, text, items, cursor, { snippets: true, resolves: false }) as any[];
  expect(snippets).toEqual([
    {
      title: 'Suppress JSII5018 with @jsii suppress',
      kind: 'quickfix',
      diagnostics: [items[0]],
      edit: {
        documentChanges: [
          {
            textDocument: { uri, version: null },
            edits: [
              {
                range: { start: { line: 1, character: 2 }, end: { line: 1, character: 2 } },
                snippet: {
                  kind: 'snippet',
                  value: '/**\n * @jsii suppress JSII5018 ${1:TODO: why is this OK?}\n */\n',
                },
              },
            ],
          },
        ],
      },
    },
  ]);
  const plain = jsiiQuickFixes(uri, text, items, cursor, { snippets: false, resolves: false }) as any[];
  expect(plain[0].edit).toEqual({
    changes: {
      [uri]: [
        {
          range: { start: { line: 1, character: 2 }, end: { line: 1, character: 2 } },
          newText: '/**\n   * @jsii suppress JSII5018 TODO: why is this OK?\n   */\n  ',
        },
      ],
    },
  });
});

describe('fix all', () => {
  const uri = 'file:///p/index.ts';
  const text = lines('const enum E { A }', 'interface P { a: string; b: string }', 'class c {}', '');
  const at = (line: number, character: number) => ({ line, character });
  const insert = (line: number, character: number, newText: string) => ({
    range: { start: at(line, character), end: at(line, character) },
    newText,
  });
  const withFixes = (code: string, line: number, ...fixes: FixData[]): LspDiagnostic => ({
    range: { start: at(line, 0), end: at(line, 1) },
    severity: 1,
    code,
    source: 'jsii',
    message: 'm',
    data: { fixes },
  });
  const removeConst = {
    title: 'Remove "const"',
    isPreferred: true,
    edits: [{ range: { start: at(0, 0), end: at(0, 6) }, newText: '' }],
  };
  const readonlyA = { title: 'Make the property readonly', isPreferred: true, edits: [insert(1, 14, 'readonly ')] };
  const readonlyB = { title: 'Make the property readonly', isPreferred: true, edits: [insert(1, 25, 'readonly ')] };
  // A second fix at the same place as `readonlyA`, which is left for the next run.
  const clash = { title: 'Clash', isPreferred: true, edits: [insert(1, 14, 'x')] };
  const rename = { title: 'Rename to "C"', isPreferred: true, rename: { position: at(2, 6), newName: 'C' } };
  const notPreferred = {
    title: 'Remove @param "x"',
    edits: [{ range: { start: at(2, 0), end: at(2, 5) }, newText: '' }],
  };
  const items = [
    withFixes('JSII1000', 0, removeConst),
    withFixes('JSII3008', 1, readonlyA),
    withFixes('JSII3008', 1, readonlyB),
    withFixes('JSII9999', 1, clash),
    withFixes('JSII8000', 2, rename),
    withFixes('JSII7000', 2, notPreferred),
  ];

  test('applies every preferred fix of the file that does not rename, without overlapping edits', () => {
    const action = fixAllAction(uri, text, items) as any;
    expect(action).toMatchObject({ title: 'Fix all auto-fixable jsii problems', kind: 'source.fixAll.jsii' });
    expect(action.edit.changes[uri]).toEqual([...removeConst.edits, ...readonlyA.edits, ...readonlyB.edits]);
    expect(fixAllAction(uri, text, [withFixes('JSII8000', 2, rename)])).toBeUndefined();
  });

  test('a quick fix of a code with two or more fixable items in the file comes with the fix of all of them', () => {
    const cursor = { start: at(1, 0), end: at(1, 0) };
    const actions = jsiiQuickFixes(uri, text, items, cursor, { snippets: false, resolves: true }) as any[];
    expect(actions.map((a) => a.title)).toEqual([
      'Make the property readonly',
      'Fix all JSII3008 in this file',
      'Make the property readonly',
      'Clash',
      'Fix all auto-fixable jsii problems',
    ]);
    expect(actions[1].edit.changes[uri]).toEqual([...readonlyA.edits, ...readonlyB.edits]);
  });

  test('the fix of all problems of the file is a quick fix too, not preferred, at an item that it fixes', () => {
    const client = { snippets: false, resolves: true };
    const onConst = jsiiQuickFixes(uri, text, items, { start: at(0, 0), end: at(0, 0) }, client) as any[];
    // One fixable item of the code: no fix of all of the code, but of all of the file.
    expect(onConst.map((a) => a.title)).toEqual(['Remove "const"', 'Fix all auto-fixable jsii problems']);
    expect(onConst[1]).toEqual({ ...(fixAllAction(uri, text, items) as any), kind: 'quickfix' });
    expect(onConst[1].isPreferred).toBeUndefined();
    // At items that only a rename or a fix that is not preferred can fix: none.
    const onRename = jsiiQuickFixes(uri, text, items, { start: at(2, 0), end: at(2, 0) }, client) as any[];
    expect(onRename.map((a) => a.title)).toEqual(['Rename to "C"', 'Remove @param "x"']);
    // A file with one item it can fix: none.
    const alone = jsiiQuickFixes(uri, text, [items[0]], { start: at(0, 0), end: at(0, 0) }, client) as any[];
    expect(alone.map((a) => a.title)).toEqual(['Remove "const"']);
  });
});
