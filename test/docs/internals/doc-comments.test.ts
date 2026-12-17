import { compileJsiiForTest } from '../../../src';
import { parseDocComment } from '../../../src/doc-comments';

const parse = (block: string) => parseDocComment(block, 0, block.length);

test('splits the text from the tags, and gives every tag its text', () => {
  const doc = parse(
    '/**\n * Summary.\n *\n * More.\n * @default - 5\n * @stability experimental\n * @subclassable\n */',
  );

  expect(doc.text).toBe('Summary.\n\nMore.');
  expect(doc.tags.map(({ name, text }) => [name, text])).toEqual([
    ['default', '- 5'],
    ['stability', 'experimental'],
    ['subclassable', ''],
  ]);
});

test('reads tags that TSDoc does not know, in any case', () => {
  const doc = parse('/**\n * @Custom one\n * @other-tag two\n * @aws-cdk three\n */');

  // A name with a hyphen is no tag name, so it stays in the text of the tag before it.
  expect(doc.tags.map(({ name, text }) => [name, text])).toEqual([['Custom', 'one\n@other-tag two\n@aws-cdk three']]);
});

test('a lone @ and an @ in a word are text (#3444)', () => {
  const doc = parse('/**\n * Mail me@example.com or use @ alone.\n * @returns the value @ the end\n */');

  expect(doc.text).toBe('Mail me@example.com or use @ alone.');
  expect(doc.tags).toEqual([expect.objectContaining({ name: 'returns', text: 'the value @ the end' })]);
});

test('an @ in a code span is text (#3459)', () => {
  const doc = parse('/**\n * Install `@scope/pkg`\n * and `@param x` too.\n * @returns `@tag` stays\n */');

  expect(doc.text).toBe('Install `@scope/pkg`\nand `@param x` too.');
  expect(doc.tags).toEqual([expect.objectContaining({ name: 'returns', text: '`@tag` stays' })]);
});

test('the margin of a multiline link is not part of its label (#3465)', () => {
  const doc = parse('/**\n * See {@link https://example.com | a label\n * that goes on\n * and on} for more.\n */');

  expect(doc.text).toBe('See {@link https://example.com | a label that goes on and on} for more.');
});

test('a link that is never closed in a tag stays as written', () => {
  const doc = parse('/**\n * @see {@link Foo\n * @deprecated use {@link Bar\n */');

  expect(doc.tags.map(({ name, text }) => [name, text])).toEqual([
    ['see', '{@link Foo'],
    ['deprecated', 'use {@link Bar'],
  ]);
});

test('an example keeps its fences, its indentation and its decorators', () => {
  const doc = parse('/**\n * @example\n * ```ts\n * @Component({})\n * class A {\n *   b = 1;\n * }\n * ```\n */');

  expect(doc.tags).toEqual([
    expect.objectContaining({ name: 'example', text: '```ts\n@Component({})\nclass A {\n  b = 1;\n}\n```' }),
  ]);
});

test('an unknown tag after an example is part of the example', () => {
  const doc = parse('/**\n * @example\n * @decorator\n * class A {}\n * @default 1\n */');

  expect(doc.tags.map(({ name, text }) => [name, text])).toEqual([
    ['example', '@decorator\nclass A {}'],
    ['default', '1'],
  ]);
});

test('the text of a tag has no indentation, and a tag starts mid-line', () => {
  const doc = parse('/**\n * @default - one\n *            two. @see x\n */');

  expect(doc.tags.map(({ name, text }) => [name, text])).toEqual([
    ['default', '- one\ntwo.'],
    ['see', 'x'],
  ]);
});

test('says where a tag is in the source', () => {
  const block = '/**\n * Text.\n * @jsii suppress JSII5018 because\n */';
  const [tag] = parse(block).tags;

  expect(block.slice(tag.pos, tag.end)).toBe('@jsii suppress JSII5018 because');
});

// shortcut: TSDoc reads the name of a tag up to the first character that is not a letter or a digit. The tag
// is lost for `@default: x`. Teach the parser about it, or read `:` as the end of a name, if this is common.
test('a colon after the name of a tag makes it text', () => {
  const doc = parse('/**\n * @default: x\n */');

  expect(doc.tags).toEqual([]);
  expect(doc.text).toBe('@default: x');
});

function compileExample(example: string) {
  const body = example.split('\n').map((line) => ` * ${line}`);
  const source = `/**\n * @example\n${body.join('\n')}\n */\nexport class Foo {}`;
  const result = compileJsiiForTest(source, { captureDiagnostics: true });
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
])('an @example that is %s is read as its code', (_name, example, expected) => {
  expect(compileExample(example)).toEqual({ example: expected, errors: [] });
});

test.each([
  ['text before the fence', 'Create one:\n```ts\nnew Foo();\n```'],
  ['text after the fence', '```ts\nnew Foo();\n```\nThat is all.'],
  ['two fences', '```ts\nnew Foo();\n```\n```ts\nnew Foo();\n```'],
  ['a fence on one line', '```ts new Foo(); ```'],
  ['a fence that is not closed', '```ts\nnew Foo();'],
])('an @example with %s keeps the error', (_name, example) => {
  expect(compileExample(example).errors).toEqual([FENCE_ERROR]);
});

test('a plain @example is unchanged', () => {
  expect(compileExample('new Foo();')).toEqual({ example: 'new Foo();', errors: [] });
});

describe('the inline {@inheritDoc} tag', () => {
  test('names the declaration it inherits from, and is not part of the text', () => {
    const block = '/**\n * Own.\n * {@inheritDoc Base.foo}\n * @default 1\n */';
    const doc = parse(block);

    expect(doc.text).toBe('Own.');
    expect(doc.inheritDoc).toMatchObject({ path: ['Base', 'foo'], reference: 'Base.foo' });
    expect(block.slice(doc.inheritDoc!.pos, doc.inheritDoc!.end)).toBe('{@inheritDoc Base.foo}');
  });

  test('names no declaration without a reference', () => {
    expect(parse('/** {@inheritDoc} */').inheritDoc).toMatchObject({ path: [], reference: '' });
  });

  test('names the package of a reference with one', () => {
    expect(parse('/** {@inheritDoc pkg#Base.foo} */').inheritDoc).toMatchObject({
      packageName: 'pkg',
      path: ['Base', 'foo'],
    });
  });

  test('is not there for the block tag', () => {
    const doc = parse('/** @inheritDoc */');

    expect(doc.inheritDoc).toBeUndefined();
    expect(doc.tags.map((t) => t.name)).toEqual(['inheritDoc']);
  });
});
