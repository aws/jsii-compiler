import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

import { Assembler } from '../../../src/assembler';
import { compileJsiiForTest } from '../../../src/helpers';
import { CACHE_VERSION, readCache, writeCache } from '../../../src/language-server/check-cache';
import { hashFiles, hashText } from '../../../src/language-server/hash-files';
import { isJsiiProject, itemsOf, JsiiChecker, settingsKey } from '../../../src/language-server/jsii-checker';
import {
  applyContentChanges,
  FixData,
  JsiiDiagnosticsByUri,
  JsiiItemData,
  LspRange,
  offsetAt,
} from '../../../src/language-server/lsp-protocol';
import { docTagEdit, fixAllAction, jsiiQuickFixes } from '../../../src/language-server/quick-fixes';
import { loadProjectInfo } from '../../../src/project-info';
import { posixPath } from '../../../src/utils';
import { silencedWarnings } from '../../../src/warnings';

let projectRoot: string;
let file: string;

beforeEach(() => {
  // The native real path, as TypeScript gives the files of dependencies (on Windows without 8.3 short names).
  projectRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jsii-checker-')));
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

test('checks the text of open files, and the disk again once they are closed', async () => {
  const checker = await JsiiChecker.open(projectRoot);
  try {
    expect((await checker.check({}, [])).size).toBe(0);

    const edited = await checker.check({ [file]: 'export class Greeter {\n  public readonly default = "x";\n}\n' }, [
      file,
    ]);
    expect([...edited.keys()]).toEqual([pathToFileURL(file).href]);
    expect(edited.get(pathToFileURL(file).href)).toEqual([
      expect.objectContaining({ code: 'JSII5018', source: 'jsii', range: expect.anything() }),
    ]);

    expect((await checker.check({}, [file])).size).toBe(0);
  } finally {
    await checker.close();
  }
});

test('gives silenced warnings as hints, and gives nothing without an entry point', async () => {
  silencedWarnings.add(5018);
  const checker = await JsiiChecker.open(projectRoot);
  try {
    const edited = await checker.check({ [file]: 'export class Greeter {\n  public readonly default = "x";\n}\n' }, [
      file,
    ]);
    expect(edited.get(pathToFileURL(file).href)).toEqual([
      expect.objectContaining({
        code: 'JSII5018',
        severity: 4,
        message: expect.stringMatching(/\(JSII5018 suppressed by --silence-warnings\)$/),
      }),
    ]);
    expect(edited.get(pathToFileURL(path.join(projectRoot, 'package.json')).href)).toEqual([
      expect.objectContaining({
        severity: 3,
        message: 'Suppressed jsii warnings:\nJSII5018: 0 suppressed in code, 1 by settings',
      }),
    ]);
  } finally {
    await checker.close();
  }
  fs.renameSync(file, path.join(projectRoot, 'other.ts'));
  const noEntry = await JsiiChecker.open(projectRoot);
  try {
    expect((await noEntry.check({}, [])).size).toBe(0);
  } finally {
    await noEntry.close();
  }
});

test('isJsiiProject needs a package.json with a jsii field', () => {
  expect(isJsiiProject(projectRoot)).toBe(true);
  expect(isJsiiProject(path.join(projectRoot, 'missing'))).toBe(false);
  fs.writeFileSync(path.join(projectRoot, 'package.json'), '{"name":"x"}');
  expect(isJsiiProject(projectRoot)).toBe(false);
});

test('the range of a doc tag ends right after the tag, not on the next line', async () => {
  const checker = await JsiiChecker.open(projectRoot);
  try {
    const text =
      'export interface Props { readonly a: string; }\n/**\n * Docs.\n * @struct\n */\nexport class Greeter {}\n';
    const items = (await checker.check({ [file]: text }, [file])).get(pathToFileURL(file).href);
    expect(items).toEqual([
      expect.objectContaining({
        code: 'JSII7001',
        range: { start: { line: 3, character: 3 }, end: { line: 3, character: 10 } },
      }),
    ]);
  } finally {
    await checker.close();
  }
});

describe('a check after an edit', () => {
  // `a.ts` declares the types that `b.ts` uses. `c.ts` is independent of both.
  const sources: Record<string, string> = {
    'index.ts': [
      "export { Base, IThing } from './a';",
      "export * from './b';",
      "export * from './c';",
      "export { FromHidden } from './d';",
      "export * from './e';",
      '',
    ].join('\n'),
    'a.ts': [
      'export type Name = string;',
      'export interface IThing { readonly name: string; }',
      'export class Base {',
      "  public readonly size: string = 'x';",
      '}',
      '',
    ].join('\n'),
    'b.ts': [
      "import { Base, IThing, Name } from './a';",
      'export class User {',
      '  public readonly thing?: IThing;',
      '  public readonly name?: Name;',
      '}',
      'export class Derived extends Base {',
      "  public readonly size: string = 'y';",
      '}',
      '',
    ].join('\n'),
    // `Helper` is not exported, so not checked.
    'c.ts':
      'export class Other {\n  public readonly default = 1;\n}\nclass Helper {\n  public readonly default = 2;\n}\n',
    // `Hidden` is not exported from the package, so `FromHidden` gets its members, and no base class.
    'd.ts': [
      'export class Hidden {',
      '  public readonly hidden?: number;',
      '}',
      'export class FromHidden extends Hidden {}',
      '',
    ].join('\n'),
    // Once `Hidden` is a jsii type, this class changes the optionality of the property it overrides (JSII5009).
    'e.ts': [
      "import { Hidden } from './d';",
      'export class AlsoFromHidden extends Hidden {',
      '  public readonly hidden: number = 2;',
      '}',
      '',
    ].join('\n'),
  };
  const fileOf = (name: string) => path.join(projectRoot, name);

  beforeEach(() => {
    for (const [name, text] of Object.entries(sources)) {
      fs.writeFileSync(fileOf(name), text);
    }
  });

  /**
   * Edit one file, one change after the other. After each change, the result must be the one of a fresh full pass.
   * Gives the last result, and the kinds of run the checker made.
   */
  async function checkAfterEdits(name: string, ...changes: Array<(text: string) => string>) {
    let text = sources[name];
    return checkAfterSteps(
      changes.map((change) => async (checker) => {
        text = change(text);
        return checker.check({ [fileOf(name)]: text }, [fileOf(name)]);
      }),
      () => ({ [fileOf(name)]: text }),
    );
  }

  /**
   * Make each step with a checker that ran a full pass first. After each step, the result must be the one of a fresh
   * full pass with the text of `overlay`. Gives the last result, and the kinds of run the checker made.
   */
  async function checkAfterSteps(
    steps: Array<(checker: JsiiChecker) => Promise<JsiiDiagnosticsByUri>>,
    overlay: () => Record<string, string> = () => ({}),
  ) {
    const runs: string[] = [];
    const run = (JsiiChecker.prototype as any).run;
    const checker = await JsiiChecker.open(projectRoot);
    const spy = jest.spyOn(JsiiChecker.prototype as any, 'run').mockImplementation(function (this: any, ...args) {
      if (this === checker) {
        runs.push(args[2] == null ? 'full' : 'partial');
      }
      return run.apply(this, args);
    });
    try {
      await checker.check({}, []);
      let result: JsiiDiagnosticsByUri = new Map();
      for (const step of steps) {
        result = await step(checker);
        const fresh = await JsiiChecker.open(projectRoot);
        try {
          expect(result).toEqual(await fresh.check(overlay(), Object.keys(overlay())));
        } finally {
          await fresh.close();
        }
      }
      return { result, runs };
    } finally {
      await checker.close();
      spy.mockRestore();
    }
  }
  const codesIn = (result: JsiiDiagnosticsByUri, name: string) =>
    (result.get(pathToFileURL(fileOf(name)).href) ?? []).map((d) => d.code);

  test('of a type visits only the files the edit can change', async () => {
    const { result, runs } = await checkAfterEdits(
      'a.ts',
      (text) => text.replace('readonly name', 'readonly default'),
      (text) => text.replace('IThing {', 'IThing {\n  /** Docs. */'),
    );
    expect(runs).toEqual(['full', 'partial', 'partial']);
    expect(codesIn(result, 'a.ts')).toEqual(['JSII5018']);
    expect(codesIn(result, 'c.ts')).toEqual(['JSII5018']);
  });

  test('of a base class reports what it breaks in the class that extends it', async () => {
    const { result, runs } = await checkAfterEdits('a.ts', (text) =>
      text.replace("size: string = 'x'", 'size: number = 1'),
    );
    expect(runs).toEqual(['full', 'partial']);
    expect(codesIn(result, 'b.ts')).toEqual(['JSII5004']);
  });

  test('that removes the export of a type used by another file reports it there', async () => {
    const removed = await checkAfterEdits('index.ts', (text) => text.replace('Base, IThing', 'Base'));
    expect(removed.runs).toEqual(['full', 'partial']);
    expect(codesIn(removed.result, 'b.ts')).toEqual(['JSII3000']);

    // Without `export`, the import fails in `b.ts`, which TypeScript reports.
    const unexported = await checkAfterEdits('a.ts', (text) =>
      text.replace('export interface IThing', 'interface IThing'),
    );
    expect(unexported.runs).toEqual(['full', 'partial']);
  });

  test('that exports a type checks again the types in other files that extend it', async () => {
    const exported = await checkAfterEdits('index.ts', (text) =>
      text.replace('{ FromHidden }', '{ FromHidden, Hidden }'),
    );
    expect(exported.runs).toEqual(['full', 'partial']);
    expect(codesIn(exported.result, 'e.ts')).toEqual(['JSII5009']);

    const exportedAndRemoved = await checkAfterEdits(
      'index.ts',
      (text) => text.replace('{ FromHidden }', '{ FromHidden, Hidden }'),
      (text) => text.replace('{ FromHidden, Hidden }', '{ FromHidden }'),
    );
    expect(exportedAndRemoved.runs).toEqual(['full', 'partial', 'partial']);
    expect(codesIn(exportedAndRemoved.result, 'e.ts')).toEqual([]);
  });

  test('outside the jsii types, such as a type alias another file uses, makes a full pass', async () => {
    const { runs } = await checkAfterEdits('a.ts', (text) => text.replace('type Name = string', 'type Name = number'));
    expect(runs).toEqual(['full', 'partial', 'full']);
  });

  test('that adds an error and then fixes it makes a full pass for the fix', async () => {
    const { result, runs } = await checkAfterEdits(
      'a.ts',
      (text) => text.replace('readonly size', 'readonly equals'),
      (text) => text.replace('readonly equals', 'readonly size'),
    );
    // With an error, the finished assembly is not validated. A partial run cannot validate it again.
    expect(runs).toEqual(['full', 'partial', 'partial', 'full']);
    expect(codesIn(result, 'c.ts')).toEqual(['JSII5018']);
  });

  test('inside the members of a type keeps the walk over the exports, and one of its docs walks them again', async () => {
    const takeWalk = jest.spyOn(Assembler.prototype as any, '_takeExportWalk');
    try {
      const { runs } = await checkAfterEdits(
        'b.ts',
        (text) => text.replace("size: string = 'y'", "size: string = 'z'"),
        (text) => text.replace('export class User', '/** @internal */\nexport class User'),
      );
      expect(runs).toEqual(['full', 'partial', 'partial']);
      expect(takeWalk).toHaveBeenCalledTimes(1);
    } finally {
      takeWalk.mockRestore();
    }
  });

  test('that exports an existing declaration checks it as a new type', async () => {
    const { result, runs } = await checkAfterEdits(
      'c.ts',
      (text) => text.replace('class Helper', 'export class Helper'),
      (text) => text.replace('export class Helper', 'class Helper'),
    );
    expect(runs).toEqual(['full', 'partial', 'partial']);
    expect(codesIn(result, 'c.ts')).toEqual(['JSII5018']);
  });

  test('that adds a submodule makes a full pass', async () => {
    const { runs } = await checkAfterEdits('index.ts', (text) => `${text}export * as other from './c';\n`);
    expect(runs).toEqual(['full', 'partial', 'full']);
  });

  test('of package.json makes a full pass only when a field the types depend on changes', async () => {
    const packageJsonFile = path.join(projectRoot, 'package.json');
    const original = JSON.parse(fs.readFileSync(packageJsonFile, 'utf8'));
    const writePackageJson = (json: object) => async (checker: JsiiChecker) => {
      fs.writeFileSync(packageJsonFile, JSON.stringify(json));
      return checker.check({}, []);
    };
    const { result, runs } = await checkAfterSteps([
      writePackageJson({ ...original, description: 'Changed.', keywords: ['x'] }),
      writePackageJson({ ...original, jsii: { diagnostics: { JSII5018: 'error' } } }),
      writePackageJson(original),
    ]);
    expect(runs).toEqual(['full', 'partial', 'full', 'full']);
    expect(result.get(pathToFileURL(fileOf('c.ts')).href)).toEqual([expect.objectContaining({ severity: 2 })]);
  });
});

test('strips deprecated APIs as jsii run without flags does, also when package.json has cdk-build.stripDeprecated', async () => {
  const source =
    '/** @deprecated use something else */\nexport interface IOld {}\nexport class User {\n  public readonly old?: IOld;\n}\n';
  const packageJson = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'));
  fs.writeFileSync(
    path.join(projectRoot, 'package.json'),
    JSON.stringify({ ...packageJson, 'cdk-build': { stripDeprecated: true } }),
  );
  const checker = await JsiiChecker.open(projectRoot);
  let codes: Array<string | number>;
  try {
    codes = [...(await checker.check({ [file]: source }, [file])).values()].flat().map((d) => d.code);
  } finally {
    await checker.close();
  }
  const cdkBuild = { packageJson: { 'cdk-build': { stripDeprecated: true } }, captureDiagnostics: true } as const;
  const jsiiCodes = async (stripDeprecated: boolean) =>
    (await compileJsiiForTest(source, cdkBuild, { stripDeprecated })).diagnostics.map(
      (d) => `JSII${(d as any).jsiiCode}`,
    );
  // `jsii` without flags gives `stripDeprecated: false`, and `jsii --strip-deprecated` gives true.
  expect(await jsiiCodes(true)).toContain('JSII3999');
  expect(await jsiiCodes(false)).not.toContain('JSII3999');
  expect(codes).not.toContain('JSII3999');
});

describe('the cache of the checks', () => {
  const fileOf = (name: string) => path.join(projectRoot, name);
  /** A class of `a.ts` that is not exported, so not checked. */
  const LOCAL = 'class Local {\n  public readonly default = 2;\n}\n';
  const cacheFile = (name: string) => path.join(projectRoot, 'node_modules/.cache/jsii/language-server', name);

  beforeEach(async () => {
    fs.writeFileSync(file, "export * from './a';\nexport * from './b';\n");
    fs.writeFileSync(fileOf('a.ts'), `export class Base {\n  public readonly size: string = "x";\n}\n${LOCAL}`);
    fs.writeFileSync(
      fileOf('b.ts'),
      [
        "import { Base } from './a';",
        'export class Derived extends Base {',
        '  public readonly default = 1;',
        "  public readonly size: string = 'y';",
        '}',
        '',
      ].join('\n'),
    );
    // A checker runs a full pass and writes the cache, as the check process does once it is idle.
    const checker = await JsiiChecker.open(projectRoot);
    try {
      await checker.check({}, []);
      checker.addFileHashes(await hashFiles(await checker.programFiles()));
      expect(await writeCache(projectRoot, checker.cacheContents()!, () => false)).toBe(true);
    } finally {
      await checker.close();
    }
  });

  const readTheCache = () => readCache(projectRoot, settingsKey(projectRoot, loadProjectInfo(projectRoot)));

  /**
   * A new checker takes the cache, and checks the files changed since it was written. Gives its result, with the
   * kinds of run it made, and checks that the result is the one of a fresh full pass. `seeded` is false when the
   * checker did not take the cache.
   */
  async function checkFromCache() {
    const cache = readTheCache();
    const checker = await JsiiChecker.open(projectRoot);
    const runs: string[] = [];
    const run = (JsiiChecker.prototype as any).run;
    const spy = jest.spyOn(JsiiChecker.prototype as any, 'run').mockImplementation(function (this: any, ...args) {
      runs.push(args[2] == null ? 'full' : 'partial');
      return run.apply(this, args);
    });
    try {
      const changed = cache && (await checker.seed(cache, await hashFiles(cache.files.map((f) => f.file))));
      const result = await checker.check({}, changed ?? []);
      spy.mockRestore();
      const fresh = await JsiiChecker.open(projectRoot);
      try {
        expect(result).toEqual(await fresh.check({}, []));
      } finally {
        await fresh.close();
      }
      return { result, runs, seeded: changed != null, changed };
    } finally {
      spy.mockRestore();
      await checker.close();
    }
  }

  test('gives the items of the last run, with no run when no file changed', async () => {
    const items = readTheCache()?.diagnostics.flatMap((d) => (d.lsp != null ? [d.lsp.diagnostic.code] : []));
    expect(items).toEqual(['JSII5018']);
    expect(await checkFromCache()).toEqual(expect.objectContaining({ runs: [], seeded: true, changed: [] }));
  });

  test('checks again the files edited while the server was down, and those that depend on them', async () => {
    fs.writeFileSync(fileOf('a.ts'), `export class Base {\n  public readonly size: number = 1;\n}\n${LOCAL}`);
    const { result, runs, changed } = await checkFromCache();
    expect(changed).toEqual([posixPath(fileOf('a.ts'))]);
    expect(runs).toEqual(['partial']);
    expect([...result.values()].flat().map((d) => d.code)).toEqual(['JSII5018', 'JSII5004']);
  });

  test('checks a declaration exported while the server was down as a new type', async () => {
    const text = fs.readFileSync(fileOf('a.ts'), 'utf8');
    fs.writeFileSync(fileOf('a.ts'), text.replace('class Local', 'export class Local'));
    const { result, runs } = await checkFromCache();
    expect(runs).toEqual(['partial']);
    expect(result.get(pathToFileURL(fileOf('a.ts')).href)?.map((d) => d.code)).toEqual(['JSII5018']);
  });

  test('is not used with other settings', async () => {
    // Settings that can be read without TypeScript are in the key of the cache.
    const packageJson = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'));
    fs.writeFileSync(
      path.join(projectRoot, 'package.json'),
      JSON.stringify({ ...packageJson, stability: 'experimental' }),
    );
    expect(readTheCache()).toBeUndefined();
    fs.writeFileSync(path.join(projectRoot, 'package.json'), JSON.stringify(packageJson));
    expect(readTheCache()).toBeDefined();

    // The compiler options are compared once TypeScript resolves them, here from a file the tsconfig extends.
    const tsconfig = JSON.parse(fs.readFileSync(path.join(projectRoot, 'tsconfig.json'), 'utf8'));
    fs.writeFileSync(path.join(projectRoot, 'base.json'), JSON.stringify({ compilerOptions: {} }));
    fs.writeFileSync(path.join(projectRoot, 'tsconfig.json'), JSON.stringify({ ...tsconfig, extends: './base.json' }));
    const extended = await checkFromCache();
    expect(extended.seeded).toBe(false);
  });

  test('is ignored when a file of it is cut or broken', () => {
    const types = fs.readFileSync(cacheFile(`types.v${CACHE_VERSION}.jsonl`), 'utf8');
    fs.writeFileSync(cacheFile(`types.v${CACHE_VERSION}.jsonl`), types.slice(0, -10));
    expect(readTheCache()).toBeUndefined();
    fs.writeFileSync(cacheFile(`types.v${CACHE_VERSION}.jsonl`), types);
    fs.writeFileSync(cacheFile(`manifest.v${CACHE_VERSION}.json`), '{');
    expect(readTheCache()).toBeUndefined();
  });

  test('with a broken type makes a full pass', async () => {
    // A line of the same length that holds another type: the run that reads it fails.
    const types = fs.readFileSync(cacheFile(`types.v${CACHE_VERSION}.jsonl`), 'utf8');
    fs.writeFileSync(
      cacheFile(`types.v${CACHE_VERSION}.jsonl`),
      types.replace('"fqn":"checker-pkg.Base"', '"fqn":"checker-pkg.Xase"'),
    );
    fs.writeFileSync(fileOf('b.ts'), `${fs.readFileSync(fileOf('b.ts'), 'utf8')}// A comment.\n`);
    const { runs } = await checkFromCache();
    expect(runs).toEqual(['partial', 'full']);
  });
});

describe('a change of a declaration file outside the project', () => {
  const fileOf = (name: string) => path.join(projectRoot, name);
  const depFile = () => fileOf('node_modules/dep/index.d.ts');
  const globalsFile = () => fileOf('node_modules/@types/globals/index.d.ts');
  const write = (name: string, text: string) => {
    fs.mkdirSync(path.dirname(fileOf(name)), { recursive: true });
    fs.writeFileSync(fileOf(name), text);
  };

  beforeEach(() => {
    write('node_modules/dep/package.json', JSON.stringify({ name: 'dep', version: '1.0.0', types: 'index.d.ts' }));
    write('node_modules/dep/index.d.ts', 'export type DepName = string;\n');
    write('node_modules/@types/globals/package.json', JSON.stringify({ name: '@types/globals', version: '1.0.0' }));
    write('node_modules/@types/globals/index.d.ts', 'declare type GlobalName = string;\n');
    write('index.ts', "export * from './a';\nexport * from './b';\nexport * from './c';\n");
    // `a.ts` uses the type of the dependency, `c.ts` through `local.ts`, and `b.ts` not at all.
    write('a.ts', "import { DepName } from 'dep';\nexport class User {\n  public readonly name?: DepName;\n}\n");
    write('local.ts', "import { DepName } from 'dep';\nexport type LocalName = DepName;\n");
    write(
      'c.ts',
      "import { LocalName } from './local';\nexport class ViaLocal {\n  public readonly name?: LocalName;\n}\n",
    );
    write(
      'b.ts',
      '/// <reference types="globals" />\nexport class Other {\n  public readonly default?: GlobalName;\n}\n',
    );
  });

  /** A full pass, then a check after `changedFile` changed on disk, which must give the result of a fresh full pass. */
  async function checkAfterChange(changedFile: string, text: string) {
    const runs: string[] = [];
    const run = (JsiiChecker.prototype as any).run;
    const checker = await JsiiChecker.open(projectRoot);
    const spy = jest.spyOn(JsiiChecker.prototype as any, 'run').mockImplementation(function (this: any, ...args) {
      if (this === checker) {
        runs.push(args[2] == null ? 'full' : 'partial');
      }
      return run.apply(this, args);
    });
    try {
      await checker.check({}, []);
      fs.writeFileSync(changedFile, text);
      const result = await checker.check({}, [changedFile]);
      const fresh = await JsiiChecker.open(projectRoot);
      try {
        expect(result).toEqual(await fresh.check({}, []));
      } finally {
        await fresh.close();
      }
      return { result, runs };
    } finally {
      await checker.close();
      spy.mockRestore();
    }
  }
  const filesWithItems = (result: JsiiDiagnosticsByUri) =>
    [...result]
      .filter(([, items]) => items.length > 0)
      .map(([uri]) => path.basename(uri))
      .sort();

  test('checks again the files that import its package, directly or through other files', async () => {
    const { result, runs } = await checkAfterChange(depFile(), 'export type DepName = symbol;\n');
    expect(runs).toEqual(['full', 'partial']);
    expect(filesWithItems(result)).toEqual(['a.ts', 'b.ts', 'c.ts']);
  });

  test('while the server was down is found from the cache', async () => {
    const first = await JsiiChecker.open(projectRoot);
    try {
      await first.check({}, []);
      first.addFileHashes(await hashFiles(await first.programFiles()));
      await writeCache(projectRoot, first.cacheContents()!, () => false);
    } finally {
      await first.close();
    }
    fs.writeFileSync(depFile(), 'export type DepName = symbol;\n');
    const cache = readCache(projectRoot, settingsKey(projectRoot, loadProjectInfo(projectRoot)))!;
    const checker = await JsiiChecker.open(projectRoot);
    const fresh = await JsiiChecker.open(projectRoot);
    try {
      const changed = await checker.seed(cache, await hashFiles(cache.files.map((f) => f.file)));
      expect(changed).toEqual([posixPath(depFile())]);
      expect(await checker.check({}, changed!)).toEqual(await fresh.check({}, []));
    } finally {
      await checker.close();
      await fresh.close();
    }
  });

  test('that declares global names makes a full pass', async () => {
    const { runs } = await checkAfterChange(globalsFile(), 'declare type GlobalName = symbol;\n');
    expect(runs).toEqual(['full', 'full']);
  });
});

describe('suppressed warnings', () => {
  const source = [
    'export class Greeter {',
    '  /** @jsii suppress JSII5018 this name is intentional */',
    '  public readonly default = 1;',
    '  /** @jsii suppress reserved-word */',
    '  public readonly package = 2;',
    '  /** @jsii suppress JSII5019 */',
    '  public readonly fine = 3;',
    '}',
    '',
  ].join('\n');

  test('are hints at their place, a directive that suppresses nothing is faded, and package.json counts them', async () => {
    const checker = await JsiiChecker.open(projectRoot);
    try {
      const items = await checker.check({ [file]: source }, [file]);
      expect(items.get(pathToFileURL(file).href)).toEqual([
        expect.objectContaining({
          code: 'JSII5018',
          severity: 4,
          range: expect.objectContaining({ start: { line: 2, character: 18 } }),
          message: expect.stringMatching(/\(JSII5018 suppressed: this name is intentional\)$/),
        }),
        expect.objectContaining({
          code: 'JSII5018',
          severity: 4,
          message: expect.stringMatching(/\(JSII5018 suppressed by @jsii suppress\)$/),
        }),
        {
          // The range of the tag, `@jsii suppress JSII5019`.
          range: { start: { line: 5, character: 6 }, end: { line: 5, character: 29 } },
          severity: 4,
          tags: [1],
          code: 'JSII5019',
          source: 'jsii',
          message: '@jsii suppress JSII5019: nothing to suppress',
        },
      ]);
      // The cache gives the same items.
      checker.addFileHashes(await hashFiles(await checker.programFiles()));
      await writeCache(projectRoot, checker.cacheContents()!, () => false);
      const cache = readCache(projectRoot, settingsKey(projectRoot, loadProjectInfo(projectRoot)))!;
      expect(itemsOf(cache, projectRoot)).toEqual(items);

      const packageJson = items.get(pathToFileURL(path.join(projectRoot, 'package.json')).href);
      expect(packageJson).toEqual([
        expect.objectContaining({
          severity: 3,
          message: 'Suppressed jsii warnings:\nJSII5018: 2 suppressed in code, 0 by settings',
          // Each warning suppressed in code, at its place, with the reason of its directive.
          relatedInformation: [
            {
              location: {
                uri: pathToFileURL(file).href,
                range: expect.objectContaining({ start: { line: 2, character: 18 } }),
              },
              message: 'JSII5018: this name is intentional',
            },
            {
              location: {
                uri: pathToFileURL(file).href,
                range: expect.objectContaining({ start: { line: 4, character: 18 } }),
              },
              message: 'JSII5018: no reason',
            },
          ],
        }),
      ]);
    } finally {
      await checker.close();
    }
  });

  test('the note lists at most 200 warnings suppressed in code, sorted by file and line, and counts the rest', () => {
    const suppressedAt = (name: string, line: number, reason?: string, inCode = true) => ({
      isError: false,
      fromValidation: false,
      lsp: {
        uri: pathToFileURL(path.join(projectRoot, name)).href,
        diagnostic: {
          range: { start: { line, character: 0 }, end: { line, character: 1 } },
          severity: 4,
          code: 'JSII5018',
          source: 'jsii',
          message: 'm',
        },
      },
      suppressed: inCode ? { directive: `${name}:${line}`, ...(reason != null ? { reason } : {}) } : {},
    });
    const diagnostics = [
      ...Array.from({ length: 200 }, (_, i) => suppressedAt('b.ts', 200 - i, 'TODO: why is this OK?')),
      suppressedAt('a.ts', 7),
      // Suppressed by settings: only counted.
      suppressedAt('a.ts', 1, undefined, false),
    ];
    const [note] = itemsOf({ diagnostics, suppressions: new Map() }, projectRoot).get(
      pathToFileURL(path.join(projectRoot, 'package.json')).href,
    )!;
    const related = note.relatedInformation!;

    expect(note.message).toBe('Suppressed jsii warnings:\nJSII5018: 201 suppressed in code, 1 by settings');
    expect(related).toHaveLength(201);
    const first = diagnostics[200].lsp;
    expect(related[0]).toEqual({
      location: { uri: first.uri, range: first.diagnostic.range },
      message: 'JSII5018: no reason',
    });
    expect(related[1]).toMatchObject({
      message: 'JSII5018: TODO: why is this OK?',
      location: { range: { start: { line: 1 } } },
    });
    expect(related[199].location.range.start.line).toBe(199);
    const packageJsonUri = pathToFileURL(path.join(projectRoot, 'package.json')).href;
    expect(related[200]).toEqual({ location: { uri: packageJsonUri, range: note.range }, message: '... and 1 more' });
  });

  test('give the result of a full pass after an edit', async () => {
    const checker = await JsiiChecker.open(projectRoot);
    try {
      await checker.check({ [file]: source }, [file]);
      const edited = source.replace('readonly default', 'readonly fallback');
      const result = await checker.check({ [file]: edited }, [file]);
      const fresh = await JsiiChecker.open(projectRoot);
      try {
        expect(result).toEqual(await fresh.check({ [file]: edited }, [file]));
      } finally {
        await fresh.close();
      }
      // The first directive now suppresses nothing.
      expect(
        result
          .get(pathToFileURL(file).href)
          ?.filter((d) => d.tags != null)
          .map((d) => d.code),
      ).toEqual(['JSII5018', 'JSII5019']);
    } finally {
      await checker.close();
    }
  });

  test.each([
    ['a member without docs', 'export class Greeter {\n  public readonly default = 1;\n}\n'],
    ['a member with docs', 'export class Greeter {\n  /**\n   * The name.\n   */\n  public readonly default = 1;\n}\n'],
    ['a member with one-line docs', 'export class Greeter {\n  /** The name. */\n  public readonly default = 1;\n}\n'],
    [
      'a parameter of a method',
      'export class Greeter {\n  public greet(default_: string, string: string) {\n    return default_ + string;\n  }\n}\n',
    ],
  ])('the quick fix on %s turns the warning into a suppressed hint', async (_, text) => {
    const checker = await JsiiChecker.open(projectRoot);
    try {
      const uri = pathToFileURL(file).href;
      const [warning] = (await checker.check({ [file]: text }, [file])).get(uri)!;
      expect(warning).toMatchObject({ code: 'JSII5018', severity: 2, data: { declarationStart: expect.anything() } });

      const [fix] = jsiiQuickFixes(uri, text, [warning], warning.range, { snippets: false, resolves: false }) as any[];
      const fixed = applyContentChanges(text, [
        { range: fix.edit.changes[uri][0].range, text: fix.edit.changes[uri][0].newText },
      ]);
      expect((await checker.check({ [file]: fixed }, [file])).get(uri)).toEqual([
        expect.objectContaining({
          code: 'JSII5018',
          severity: 4,
          message: expect.stringMatching(/\(JSII5018 suppressed: TODO: why is this OK\?\)$/),
        }),
      ]);
    } finally {
      await checker.close();
    }
  });
});

describe('the quick fixes of errors', () => {
  /** The text after a fix of `item`. A rename is made as TypeScript's server would, on every use of the name. */
  function applyFix(text: string, fix: FixData): string {
    if (fix.rename != null) {
      const start = offsetAt(text, fix.rename.position);
      const oldName = /^[\w$]+/.exec(text.slice(start))![0];
      return text.replace(new RegExp(`\\b${oldName}\\b`, 'g'), fix.rename.newName);
    }
    const edits = [
      ...(fix.edits ?? []),
      ...(fix.docTag != null ? [docTagEdit(text, fix.docTag.declarationStart, fix.docTag.tag)] : []),
    ];
    // From the last edit to the first, so that the ranges of the others stay right.
    const sorted = [...edits].sort((a, b) => offsetAt(text, b.range.start) - offsetAt(text, a.range.start));
    return applyContentChanges(
      text,
      sorted.map((e) => ({ range: e.range, text: e.newText })),
    );
  }

  test.each([
    ['JSII1000', 'export const enum Color {\n  RED = 0,\n}\n', 'Remove "const"'],
    ['JSII7001', '/**\n * @jsii struct\n */\nexport class Foo {}\n', 'Remove "@jsii struct"'],
    ['JSII7001', '/** @jsii struct */\nexport class Foo {}\n', 'Remove "@jsii struct"'],
    ['JSII7001', '/**\n * Docs.\n * @struct\n */\nexport class Foo {}\n', 'Remove @struct'],
    [
      'JSII7001',
      '/**\n * Greets.\n * @struct\n */\nexport interface IGreeter {\n  greet(): void;\n}\n',
      'Remove @struct',
    ],
    [
      'JSII3001',
      'interface Hidden {\n  readonly a: string;\n}\nexport class Foo {\n  public bar(h: Hidden): string {\n    return h.a;\n  }\n}\n',
      'Export "Hidden"',
    ],
    ['JSII3008', 'export interface Props {\n  name: string;\n}\n', 'Make the property readonly'],
    [
      'JSII7000',
      'export class Foo {\n  /**\n   * @param nope a missing param\n   */\n  public greet(who: string) {\n    return who;\n  }\n}\n',
      'Rename @param "nope" to "who"',
    ],
    [
      'JSII7000',
      'export class Foo {\n  /**\n   * Greets.\n   * @param nope a missing param\n   *   on two lines\n   * @returns nothing\n   */\n  public greet() {\n    return 1;\n  }\n}\n',
      'Remove @param "nope"',
    ],
    [
      'JSII7000',
      'export class Foo {\n  /** @param nope a missing param */\n  public greet() {\n    return 1;\n  }\n}\n',
      'Remove @param "nope"',
    ],
    ['JSII8000', 'export class foo {}\n', 'Rename to "Foo"'],
    ['JSII8001', 'export enum Color {\n  red = 0,\n}\n', 'Rename to "RED"'],
    ['JSII8002', 'export class Foo {\n  public Bar = 1;\n}\n', 'Rename to "bar"'],
    ['JSII8003', 'export class Foo {\n  public static readonly some_value = 1;\n}\n', 'Rename to "SOME_VALUE"'],
    ['JSII8006', 'export class Foo {\n  public _hidden = 1;\n}\n', 'Mark as @internal'],
    ['JSII8007', 'export interface Greeter {\n  greet(): void;\n}\n', 'Rename to "IGreeter"'],
  ])('%s: "%s" with its fix gives no item of the code, and no new items', async (code, text, title) => {
    void title;
    const checker = await JsiiChecker.open(projectRoot);
    try {
      const uri = pathToFileURL(file).href;
      const before = (await checker.check({ [file]: text }, [file])).get(uri) ?? [];
      const item = before.find((i) => i.code === code);
      const fix = (item?.data as JsiiItemData | undefined)?.fixes?.[0];
      expect(fix?.title).toBe(title);

      const fixed = applyFix(text, fix!);
      const after = (await checker.check({ [file]: fixed }, [file])).get(uri) ?? [];
      expect(after.map((i) => i.code)).not.toContain(code);
      expect(after.filter((i) => !before.some((b) => b.code === i.code)).map((i) => i.code)).toEqual([]);
    } finally {
      await checker.close();
    }
  });
});

test('fix all on a file with several problems leaves only those that need a rename', async () => {
  const text = [
    'export const enum Color {',
    '  RED = 0,',
    '}',
    'export interface Props {',
    '  name: string;',
    '  other: string;',
    '}',
    'export class Foo {',
    '  public _hidden = 1;',
    '  /**',
    '   * @param nope a missing param',
    '   */',
    '  public greet(who: string) {',
    '    return who;',
    '  }',
    '}',
    'export class bar {}',
    '',
  ].join('\n');
  const checker = await JsiiChecker.open(projectRoot);
  try {
    const uri = pathToFileURL(file).href;
    const before = (await checker.check({ [file]: text }, [file])).get(uri) ?? [];
    expect([...new Set(before.map((i) => i.code))].sort()).toEqual([
      'JSII1000',
      'JSII3008',
      'JSII7000',
      'JSII8000',
      'JSII8006',
    ]);

    const edits: Array<{ range: LspRange; newText: string }> = (fixAllAction(uri, text, before) as any).edit.changes[
      uri
    ];
    const sorted = [...edits].sort((a, b) => offsetAt(text, b.range.start) - offsetAt(text, a.range.start));
    const fixed = applyContentChanges(
      text,
      sorted.map((e) => ({ range: e.range, text: e.newText })),
    );
    const after = (await checker.check({ [file]: fixed }, [file])).get(uri) ?? [];
    // The rename of `bar` is left to the user.
    expect(after.map((i) => i.code)).toEqual(['JSII8000']);
  } finally {
    await checker.close();
  }
});

describe('hashFiles', () => {
  test('hashes in a worker, and in this thread when no worker can start, with the same result', async () => {
    const missing = path.join(projectRoot, 'missing.ts');
    const expected = new Map([[file, hashText(fs.readFileSync(file))]]);
    expect(await hashFiles([file, missing])).toEqual(expected);

    let started = 0;
    let inThisThread: typeof hashFiles | undefined;
    jest.isolateModules(() => {
      jest.doMock('node:worker_threads', () => ({
        ...jest.requireActual('node:worker_threads'),
        Worker: class {
          public constructor() {
            started++;
            throw new Error('no worker');
          }
        },
      }));
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      inThisThread = require('../../../src/language-server/hash-files').hashFiles;
    });
    jest.dontMock('node:worker_threads');
    expect(await inThisThread!([file, missing])).toEqual(expected);
    expect(started).toBe(1);
  });
});
