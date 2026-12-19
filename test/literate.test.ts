import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { compileJsiiForTest } from '../src';

// A README.md can include a TypeScript file with a link to a `.lit.ts` file: the file is rendered as markdown in the
// readme of the assembly. Lines starting with `///` are markdown, `/// !show` and `/// !hide` switch the code on and off.

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsii-literate-'));
});
afterEach(() => {
  fs.rmSync(dir, { force: true, recursive: true });
});

/** The lines of the readme of the assembly, when the README.md is `readme` and `example.lit.ts` has `lines`. */
async function readmeWith(lines: string[], readme = ['[included here](example.lit.ts)']): Promise<string[]> {
  // The example is next to the project, and not part of the package.
  fs.writeFileSync(path.join(dir, 'example.lit.ts'), lines.join('\n'));
  const { assembly } = await compileJsiiForTest(
    { 'index.ts': 'export class Foo {}', 'README.md': readme.join('\n') },
    { compilationDirectory: dir, packageJson: { jsii: { excludeTypescript: ['example.lit.ts'] } } as any },
  );
  return assembly.readme!.markdown.split('\n');
}

const TS = '```ts lit=example.lit.ts';

test('a simple file is wrapped in fences', async () => {
  expect(await readmeWith(['const x = 1;', 'console.log(x);'])).toEqual([TS, 'const x = 1;', 'console.log(x);', '```']);
});

test('the code can be switched on and off', async () => {
  expect(
    await readmeWith(['const x = 1;', '/// !show', 'console.log(x);', '/// !hide', 'console.log("It worked")']),
  ).toEqual([TS, 'console.log(x);', '```']);
});

test('whitespace that the lines of a block share is stripped', async () => {
  expect(
    await readmeWith(['const x = 1;', 'if (x) {', '    /// !show', '    console.log(x);', '    /// !hide', '}']),
  ).toEqual([TS, 'console.log(x);', '```']);
});

test('indented markdown is rendered', async () => {
  expect(
    await readmeWith(['const x = 1;', 'if (x) {', '    /// This is how we render x', '    console.log(x);', '}']),
  ).toEqual([TS, 'const x = 1;', 'if (x) {', '```', 'This is how we render x', TS, '    console.log(x);', '}', '```']);
});

test('code blocks that follow each other are joined', async () => {
  expect(
    await readmeWith(['/// !show', 'let x = 1;', '/// !hide', 'x += 1;', '/// !show', 'console.log(x);', '/// !hide']),
  ).toEqual([TS, 'let x = 1;', 'console.log(x);', '```']);
});

test('markdown splits the code', async () => {
  expect(await readmeWith(['const x = 1;', '/// This is how we print x', 'console.log(x);'])).toEqual([
    TS,
    'const x = 1;',
    '```',
    'This is how we print x',
    TS,
    'console.log(x);',
    '```',
  ]);
});

test('the text around the link stays', async () => {
  expect(
    await readmeWith(
      ['const x = 1;', '/// This is how we print x', 'console.log(x);'],
      ['This is a preamble', '[included here](example.lit.ts)', 'This is a postamble'],
    ),
  ).toEqual([
    'This is a preamble',
    TS,
    'const x = 1;',
    '```',
    'This is how we print x',
    TS,
    'console.log(x);',
    '```',
    'This is a postamble',
  ]);
});
