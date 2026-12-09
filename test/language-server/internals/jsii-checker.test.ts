import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

import { isJsiiProject, JsiiChecker } from '../../../src/language-server/jsii-checker';
import { silencedWarnings } from '../../../src/warnings';

let projectRoot: string;
let file: string;

beforeEach(() => {
  projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jsii-checker-')));
  fs.writeFileSync(
    path.join(projectRoot, 'package.json'),
    JSON.stringify({
      name: 'checker-pkg',
      version: '0.0.1',
      license: 'Apache-2.0',
      author: { name: 'John Doe' },
      repository: { type: 'git', url: 'https://github.com/aws/jsii.git' },
      main: 'index.js',
      types: 'index.d.ts',
      jsii: {},
    }),
  );
  fs.writeFileSync(
    path.join(projectRoot, 'tsconfig.json'),
    JSON.stringify({
      _generated_by_jsii_: 'test',
      compilerOptions: { target: 'es2022', module: 'node20', strict: true, lib: ['es2022'], declaration: true },
      include: ['**/*.ts'],
      exclude: ['node_modules'],
    }),
  );
  file = path.join(projectRoot, 'index.ts');
  fs.writeFileSync(file, 'export class Greeter {\n  public readonly name = "x";\n}\n');
});

afterEach(() => {
  silencedWarnings.clear();
  fs.rmSync(projectRoot, { recursive: true, force: true });
});

test('checks the text of open files, and the disk again once they are closed', () => {
  const checker = JsiiChecker.open(projectRoot);
  try {
    expect(checker.check({}, []).size).toBe(0);

    const edited = checker.check({ [file]: 'export class Greeter {\n  public readonly default = "x";\n}\n' }, [file]);
    expect([...edited.keys()]).toEqual([pathToFileURL(file).href]);
    expect(edited.get(pathToFileURL(file).href)).toEqual([
      expect.objectContaining({ code: 'JSII5018', source: 'jsii', range: expect.anything() }),
    ]);

    expect(checker.check({}, [file]).size).toBe(0);
  } finally {
    checker.close();
  }
});

test('leaves out silenced warnings, and gives nothing without an entry point', () => {
  silencedWarnings.add(5018);
  const checker = JsiiChecker.open(projectRoot);
  try {
    const edited = checker.check({ [file]: 'export class Greeter {\n  public readonly default = "x";\n}\n' }, [file]);
    expect(edited.size).toBe(0);
  } finally {
    checker.close();
  }
  fs.renameSync(file, path.join(projectRoot, 'other.ts'));
  const noEntry = JsiiChecker.open(projectRoot);
  try {
    expect(noEntry.check({}, []).size).toBe(0);
  } finally {
    noEntry.close();
  }
});

test('isJsiiProject needs a package.json with a jsii field', () => {
  expect(isJsiiProject(projectRoot)).toBe(true);
  expect(isJsiiProject(path.join(projectRoot, 'missing'))).toBe(false);
  fs.writeFileSync(path.join(projectRoot, 'package.json'), '{"name":"x"}');
  expect(isJsiiProject(projectRoot)).toBe(false);
});

test('the range of a doc tag ends right after the tag, not on the next line', () => {
  const checker = JsiiChecker.open(projectRoot);
  try {
    const text =
      'export interface Props { readonly a: string; }\n/**\n * Docs.\n * @struct\n */\nexport class Greeter {}\n';
    const items = checker.check({ [file]: text }, [file]).get(pathToFileURL(file).href);
    expect(items).toEqual([
      expect.objectContaining({
        code: 'JSII7001',
        range: { start: { line: 3, character: 3 }, end: { line: 3, character: 10 } },
      }),
    ]);
  } finally {
    checker.close();
  }
});
