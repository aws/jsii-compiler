import * as spec from '@jsii/spec';

import { compileJsiiForTest, JsiiDiagnostic } from '../../src';
import { parseParamTag } from '../../src/doc-comments';

// How jsii reads a doc comment, as the docs of a type in the assembly show it.

/** The docs of a class that has this doc comment, and the jsii diagnostics of the build about the source. */
async function docsOf(comment: string) {
  const source = `${comment}\nexport class Foo {}`;
  const result = await compileJsiiForTest(source, { captureDiagnostics: true });
  // JSII0001 to JSII0003 are about the package.json and README.md of the test package.
  const diagnostics = result.diagnostics.filter(JsiiDiagnostic.isJsiiDiagnostic).filter((d) => d.jsiiCode > 3);
  const docs = result.type === 'success' ? (result.assembly.types!['testpkg.Foo'] as spec.ClassType).docs : undefined;
  return { source, docs, diagnostics };
}

/** The text of the source that a diagnostic points to. */
function textAt(source: string, diagnostic: JsiiDiagnostic): string {
  return source.slice(diagnostic.start, diagnostic.start! + diagnostic.length!);
}

test('splits the text from the tags, and gives every tag its text', async () => {
  const { docs } = await docsOf(
    '/**\n * Summary.\n *\n * More.\n * @default - 5\n * @stability experimental\n * @subclassable\n */',
  );

  expect(docs).toEqual({
    summary: 'Summary.',
    remarks: 'More.',
    default: '- 5',
    stability: 'experimental',
    subclassable: true,
  });
});

test('reads tags that TSDoc does not know, in any case', async () => {
  const { docs } = await docsOf('/**\n * @Custom one\n * @other-tag two\n * @aws-cdk three\n */');

  // A name with a hyphen is no tag name, so it stays in the text of the tag before it.
  expect(docs).toEqual({ custom: { Custom: 'one\n@other-tag two\n@aws-cdk three' } });
});

test('a lone @ and an @ in a word are text (#3444)', async () => {
  const { docs } = await docsOf('/**\n * Mail me@amazon.com or use @ alone.\n * @returns the value @ the end\n */');

  expect(docs).toEqual({ summary: 'Mail me@amazon.com or use @ alone.', returns: 'the value @ the end' });
});

test('an @ in a code span is text (#3459)', async () => {
  const { docs } = await docsOf('/**\n * Install `@scope/pkg`\n * and `@param x` too.\n * @returns `@tag` stays\n */');

  expect(docs).toEqual({ summary: 'Install `@scope/pkg` and `@param x` too.', returns: '`@tag` stays' });
});

test('the margin of a multiline link is not part of its label (#3465)', async () => {
  const { docs } = await docsOf(
    '/**\n * See {@link https://aws.amazon.com | a label\n * that goes on\n * and on} for more.\n */',
  );

  expect(docs?.summary).toBe('See {@link https://aws.amazon.com | a label that goes on and on} for more.');
});

test('a link that is never closed in a tag stays as written', async () => {
  const { docs } = await docsOf('/**\n * @see {@link Foo\n * @deprecated use {@link Bar\n */');

  expect(docs).toMatchObject({ see: '{@link Foo', deprecated: 'use {@link Bar' });
});

test('an example keeps its indentation and its decorators', async () => {
  const { docs } = await docsOf(
    '/**\n * @example\n * ```ts\n * @Component({})\n * class A {\n *   b = 1;\n * }\n * ```\n */',
  );

  expect(docs?.example).toBe('@Component({})\nclass A {\n  b = 1;\n}');
});

test('an unknown tag after an example is part of the example', async () => {
  const { docs } = await docsOf('/**\n * @example\n * @decorator\n * class A {}\n * @default 1\n */');

  expect(docs).toEqual({ example: '@decorator\nclass A {}', default: '1' });
});

test('the text of a tag has no indentation, and a tag starts mid-line', async () => {
  const { docs } = await docsOf('/**\n * @default - one\n *            two. @see x\n */');

  expect(docs).toEqual({ default: '- one\ntwo.', see: 'x' });
});

test('says where a tag is in the source', async () => {
  const { source, diagnostics } = await docsOf('/**\n * Text.\n * @jsii not-a-directive because\n */');

  expect(diagnostics.map((d) => d.jsiiCode)).toEqual([2999]);
  expect(textAt(source, diagnostics[0])).toBe('@jsii not-a-directive because');
});

// shortcut: TSDoc reads the name of a tag up to the first character that is not a letter or a digit. The tag
// is lost for `@default: x`. Teach the parser about it, or read `:` as the end of a name, if this is common.
test('a colon after the name of a tag makes it text', async () => {
  const { docs } = await docsOf('/**\n * @default: x\n */');

  expect(docs).toEqual({ summary: '@default: x.' });
});

async function compileExample(example: string) {
  const body = example.split('\n').map((line) => ` * ${line}`);
  const source = `/**\n * @example\n${body.join('\n')}\n */\nexport class Foo {}`;
  const result = await compileJsiiForTest(source, { captureDiagnostics: true });
  const errors = result.diagnostics
    .filter((d) => (d as { jsiiCode?: number }).jsiiCode === 7999)
    .map((d) => `${d.messageText}`);
  const assembly = result.type === 'success' ? result.assembly : undefined;
  return { example: assembly?.types?.['testpkg.Foo']?.docs?.example, errors };
}

const FENCE_ERROR = '@example must be code only, no code block fences allowed.';

test.each([
  ['a fence with a language tag', '```ts\nnew Foo();\n```', 'new Foo();'],
  ['a fence with no language tag', '```\nnew Foo();\n```', 'new Foo();'],
  ['a fence around several lines', '```typescript\nconst a = 1;\n\n  a + 1;\n```', 'const a = 1;\n\n  a + 1;'],
  ['an empty fence', '```ts\n```', ''],
])('an @example that is %s is read as its code', async (_name, example, expected) => {
  expect(await compileExample(example)).toEqual({ example: expected, errors: [] });
});

test.each([
  ['text before the fence', 'Create one:\n```ts\nnew Foo();\n```'],
  ['text after the fence', '```ts\nnew Foo();\n```\nThat is all.'],
  ['two fences', '```ts\nnew Foo();\n```\n```ts\nnew Foo();\n```'],
  ['a fence on one line', '```ts new Foo(); ```'],
  ['a fence that is not closed', '```ts\nnew Foo();'],
])('an @example with %s keeps the error', async (_name, example) => {
  expect((await compileExample(example)).errors).toEqual([FENCE_ERROR]);
});

test('a plain @example is unchanged', async () => {
  expect(await compileExample('new Foo();')).toEqual({ example: 'new Foo();', errors: [] });
});

test.each([
  ['x - the text', 'x', 'the text'],
  ['x the text', 'x', 'the text'],
  ['x -the text', 'x', '-the text'],
  ['x --flag', 'x', '--flag'],
  ['x - first\nsecond', 'x', 'first\nsecond'],
  ['x -', 'x', ''],
  ['[x=5] - the text', 'x', 'the text'],
  ['{string} x - the text', 'x', 'the text'],
])('the text of the @param tag %j has no hyphen after the name', (text, name, expected) => {
  expect(parseParamTag({ name: 'param', text, pos: 0, end: text.length })).toEqual({ name, text: expected });
});

// How the docs are inherited from another declaration is in test/assembler/internals/assembler.test.ts.
describe('the inline {@inheritDoc} tag', () => {
  test('is not part of the text, and is reported where it is written when its name is not found', async () => {
    const { source, docs, diagnostics } = await docsOf('/**\n * Own.\n * {@inheritDoc Base.foo}\n * @default 1\n */');

    expect(docs).toEqual({ summary: 'Own.', default: '1' });
    expect(diagnostics.map((d) => d.jsiiCode)).toEqual([7002]);
    expect(textAt(source, diagnostics[0])).toBe('{@inheritDoc Base.foo}');
  });

  test('without a reference, takes nothing when there is nothing to inherit', async () => {
    const { docs, diagnostics } = await docsOf('/** Own. {@inheritDoc} */');

    expect(docs).toEqual({ summary: 'Own.' });
    expect(diagnostics).toEqual([]);
  });

  test('with the name of a package, is not followed', async () => {
    const { docs, diagnostics } = await docsOf('/** Own. {@inheritDoc pkg#Base.foo} */');

    expect(docs).toEqual({ summary: 'Own.' });
    expect(diagnostics.map((d) => d.jsiiCode)).toEqual([7002]);
    expect(diagnostics[0].messageText).toContain('"pkg#Base.foo"');
  });

  test('is a custom tag as a block tag', async () => {
    expect((await docsOf('/** @inheritDoc */')).docs).toEqual({ custom: { inheritDoc: 'true' } });
  });
});
