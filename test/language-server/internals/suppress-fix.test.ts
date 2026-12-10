import { applyContentChanges, LspDiagnostic, positionAt } from '../../../src/language-server/lsp-protocol';
import { suppressionEdit, suppressionQuickFixes } from '../../../src/language-server/suppress-fix';

// The quick fix that writes `@jsii suppress` in the doc comment of a declaration.

/** `text` with the directive added for the declaration that starts at `marker`. */
function fixed(text: string, marker: string): string {
  const edit = suppressionEdit(text, positionAt(text, text.indexOf(marker)), 'JSII5018');
  return applyContentChanges(text, [{ range: edit.range, text: edit.newText }]);
}

test.each([
  [
    'an existing doc comment gets a line before its end',
    'export class A {\n  /**\n   * The name.\n   */\n  public readonly default = 1;\n}\n',
    'export class A {\n  /**\n   * The name.\n   * @jsii suppress JSII5018 reason\n   */\n  public readonly default = 1;\n}\n',
  ],
  [
    'a declaration without docs gets a comment on a line of its own, with its indent',
    'export class A {\n  public readonly default = 1;\n}\n',
    'export class A {\n  /** @jsii suppress JSII5018 reason */\n  public readonly default = 1;\n}\n',
  ],
  [
    'a one-line doc comment keeps its text and ends on a new line',
    'export class A {\n  /** The name. */\n  public readonly default = 1;\n}\n',
    'export class A {\n  /** The name.\n   * @jsii suppress JSII5018 reason\n   */\n  public readonly default = 1;\n}\n',
  ],
  [
    'a nested member uses the indent of its line',
    'export namespace N {\n  export interface I {\n    /**\n     * Docs.\n     * @default 1\n     */\n    readonly default?: number;\n  }\n}\n',
    'export namespace N {\n  export interface I {\n    /**\n     * Docs.\n     * @default 1\n     * @jsii suppress JSII5018 reason\n     */\n    readonly default?: number;\n  }\n}\n',
  ],
  [
    'a declaration that does not start its line gets the comment before it',
    'export interface I { readonly default: number }\n',
    'export interface I { /** @jsii suppress JSII5018 reason */ readonly default: number }\n',
  ],
  [
    'a plain block comment is not a doc comment',
    'export class A {\n  /* note */\n  public readonly default = 1;\n}\n',
    'export class A {\n  /* note */\n  /** @jsii suppress JSII5018 reason */\n  public readonly default = 1;\n}\n',
  ],
])('%s', (_, text, expected) => {
  // The declaration is the member `default`, with its modifiers.
  expect(fixed(text, /(public )?readonly default/.exec(text)![0])).toBe(expected);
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

  const snippets = suppressionQuickFixes(uri, text, items, cursor, true) as any[];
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
                range: { start: { line: 1, character: 0 }, end: { line: 1, character: 0 } },
                snippet: { kind: 'snippet', value: '  /** @jsii suppress JSII5018 ${1:reason} */\n' },
              },
            ],
          },
        ],
      },
    },
  ]);
  const plain = suppressionQuickFixes(uri, text, items, cursor, false) as any[];
  expect(plain[0].edit).toEqual({
    changes: {
      [uri]: [
        {
          range: { start: { line: 1, character: 0 }, end: { line: 1, character: 0 } },
          newText: '  /** @jsii suppress JSII5018 reason */\n',
        },
      ],
    },
  });
});
