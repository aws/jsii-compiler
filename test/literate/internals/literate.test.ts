import { typescriptSourceToMarkdown } from '../../../src/literate';

// A build always renders a literate example with a `lit=<file>` annotation on its fences (test/literate.test.ts).
// Only a direct call renders fences without one.
test('a file is wrapped in fences without an annotation', () => {
  expect(typescriptSourceToMarkdown(['const x = 1;', 'console.log(x);'], [])).toEqual([
    '```ts',
    'const x = 1;',
    'console.log(x);',
    '```',
  ]);
});
