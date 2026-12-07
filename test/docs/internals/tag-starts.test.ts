import * as spec from '@jsii/spec';

import { compileJsiiForTest } from '../../../src/helpers';

// TypeScript 6 starts a JSDoc tag at more `@` signs than TypeScript 7 (https://github.com/aws/jsii-compiler/issues/3444).
// The expected docs are the ones main produces.

function docsOf(comment: string) {
  const lines = comment.split('\n').map((line) => `   * ${line}`);
  const result = compileJsiiForTest(
    `export class Foo {\n  /**\n   * Summary.\n   *\n${lines.join(
      '\n',
    )}\n   */\n  public m(x: string): string { return x; }\n}\n`,
  );
  return (result.assembly.types!['testpkg.Foo'] as spec.ClassType).methods![0];
}

test.each([
  [
    'an "@" before a character that cannot start a name',
    'chars: + - = . _ : / @.\n- next line',
    { custom: { '': '.\n- next line' }, remarks: 'chars: + - = . _ : /', summary: 'Summary.' },
  ],
  ['the last of two such tags', 'a @. b @. c', { custom: { '': '. c' }, remarks: 'a', summary: 'Summary.' }],
  ['an "@" right after another', 'a @@ b', { custom: { '': 'b' }, remarks: 'a', summary: 'Summary.' }],
  [
    'an "@" between backticks in the comment',
    'Install: `npm i @scope/pkg`\n- done',
    { custom: { scope: '/pkg`\n- done' }, remarks: 'Install: `npm i', summary: 'Summary.' },
  ],
  [
    'an "@" in the text of a tag',
    '@deprecated use y @. z',
    { custom: { '': '. z' }, deprecated: 'use y', stability: 'deprecated', summary: 'Summary.' },
  ],
  ['an "@" between backticks in the text of a tag', '@returns `a @. b`', { returns: '`a @. b`', summary: 'Summary.' }],
  ['an "@" before a space', 'a @ b', { remarks: 'a @ b', summary: 'Summary.' }],
  ['an "@" after a character', 'a@. b (@.)', { remarks: 'a@. b (@.)', summary: 'Summary.' }],
])('%s', (_, comment, docs) => {
  expect(docsOf(comment).docs).toEqual(docs);
});

test.each([
  ['an "@" before a character that cannot start a name', 'a @. b', 'a.'],
  ['an "@" between backticks', 'see `npm i @scope/pkg` now', 'see `npm i @scope/pkg` now.'],
])('@param text with %s', (_, text, summary) => {
  expect(docsOf(`@param x ${text}`).parameters![0].docs).toEqual({ summary });
});
