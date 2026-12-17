import { compileJsiiForTest } from '../../../src';

function compileExample(example: string) {
  const body = example.split('\n').map((line) => ` * ${line}`);
  const source = `/**\n * @example\n${body.join('\n')}\n */\nexport class Foo {}`;
  const { assembly, diagnostics } = compileJsiiForTest(source, { captureDiagnostics: true });
  const errors = diagnostics
    .filter((d) => (d as { jsiiCode?: number }).jsiiCode === 7999)
    .map((d) => `${d.messageText}`);
  return { example: assembly?.types?.['testpkg.Foo']?.docs?.example, errors };
}

const FENCE_ERROR = '@example must be code only, no code block fences allowed.';

test.each([
  ['a fence with a language tag', '```ts\nnew Foo();\n```', 'new Foo();'],
  ['a fence with no language tag', '```\nnew Foo();\n```', 'new Foo();'],
  ['a fence around several lines', '```typescript\nconst a = 1;\n\n  a + 1;\n```', 'const a = 1;\n\n  a + 1;'],
  ['an empty fence', '```ts\n```', ''],
])('%s is read as its code', (_name, example, expected) => {
  expect(compileExample(example)).toEqual({ example: expected, errors: [] });
});

test.each([
  ['text before the fence', 'Create one:\n```ts\nnew Foo();\n```'],
  ['text after the fence', '```ts\nnew Foo();\n```\nThat is all.'],
  ['two fences', '```ts\nnew Foo();\n```\n```ts\nnew Foo();\n```'],
  ['a fence on one line', '```ts new Foo(); ```'],
  ['a fence that is not closed', '```ts\nnew Foo();'],
])('%s keeps the error', (_name, example) => {
  expect(compileExample(example).errors).toEqual([FENCE_ERROR]);
});

test('a plain example is unchanged', () => {
  expect(compileExample('new Foo();')).toEqual({ example: 'new Foo();', errors: [] });
});
