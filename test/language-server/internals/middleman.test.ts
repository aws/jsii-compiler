import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';

import { CheckCancelled, Checker } from '../../../src/language-server/jsii-items';
import {
  encodeMessage,
  JsiiDiagnosticsByUri,
  LspDiagnostic,
  LspMessage,
  MessageReader,
} from '../../../src/language-server/lsp-protocol';
import { Middleman } from '../../../src/language-server/middleman';

// The middleman between a fake editor and a fake TypeScript server, with a checker the tests answer by hand.

let projectRoot: string;
let uri: string;

beforeEach(() => {
  projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jsii-middleman-')));
  fs.writeFileSync(path.join(projectRoot, 'package.json'), JSON.stringify({ name: 'p', jsii: {} }));
  uri = pathToFileURL(path.join(projectRoot, 'index.ts')).href;
});

/** The middlemen of a test, closed after it, so that no run that waits keeps the tests going. */
const middlemen: Middleman[] = [];

afterEach(() => {
  for (const middleman of middlemen.splice(0)) middleman.close();
  fs.rmSync(projectRoot, { recursive: true, force: true });
});

function jsiiItem(message: string): LspDiagnostic {
  return {
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
    severity: 1,
    code: 'JSII5016',
    source: 'jsii',
    message,
  };
}

class FakeChecker implements Checker {
  public readonly runs: Array<{
    overlay: Record<string, string>;
    changed: string[];
    onCached?: (r: JsiiDiagnosticsByUri) => void;
    resolve: (r: JsiiDiagnosticsByUri) => void;
    reject: (e: Error) => void;
  }> = [];
  public restarted = 0;
  public closed = false;

  public check(overlay: Record<string, string>, changed: string[], onCached?: (r: JsiiDiagnosticsByUri) => void) {
    return new Promise<JsiiDiagnosticsByUri>((resolve, reject) => {
      this.runs.push({ overlay, changed, resolve, reject, onCached });
    });
  }

  public restart() {
    this.restarted++;
    this.runs.at(-1)?.reject(new CheckCancelled());
  }

  public close() {
    this.closed = true;
  }
}

/** Collects the messages written to a stream. */
function collect(stream: PassThrough): LspMessage[] {
  const reader = new MessageReader();
  const messages: LspMessage[] = [];
  stream.on('data', (chunk: Buffer) => messages.push(...reader.push(chunk)));
  return messages;
}

function setUp() {
  const client = { input: new PassThrough(), output: new PassThrough() };
  const server = { input: new PassThrough(), output: new PassThrough() };
  const checker = new FakeChecker();
  const roots: string[] = [];
  const checkerByRoot = new Map<string, FakeChecker>();
  const logs: string[] = [];
  const middleman = new Middleman({
    client,
    server,
    createChecker: (root) => {
      roots.push(root);
      // The first project gets the shared checker, so a test with one project can use `checker` directly.
      const created = roots.length === 1 ? checker : new FakeChecker();
      checkerByRoot.set(root, created);
      return created;
    },
    debounceMs: 5,
    log: (m) => logs.push(m),
  });
  middlemen.push(middleman);
  return {
    middleman,
    checker,
    roots,
    checkerByRoot,
    logs,
    toClient: collect(client.output),
    toServer: collect(server.input),
    fromClient: (m: LspMessage) => client.input.write(encodeMessage(m)),
    fromServer: (m: LspMessage) => server.output.write(encodeMessage(m)),
  };
}

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

const PULL_CAPABILITIES = { textDocument: { diagnostic: {} }, workspace: { diagnostics: { refreshSupport: true } } };

function initialize(t: ReturnType<typeof setUp>, pull: boolean) {
  t.fromClient({
    id: 1,
    method: 'initialize',
    params: { rootUri: pathToFileURL(projectRoot).href, capabilities: pull ? PULL_CAPABILITIES : {} },
  });
}

function open(t: ReturnType<typeof setUp>, text = 'export class A {}\n', fileUri = uri) {
  t.fromClient({
    method: 'textDocument/didOpen',
    params: { textDocument: { uri: fileUri, languageId: 'typescript', version: 1, text } },
  });
}

test('messages are forwarded unchanged in both directions', async () => {
  const t = setUp();
  initialize(t, true);
  open(t);
  t.fromClient({ id: 2, method: 'textDocument/hover', params: { x: 1 } });
  t.fromServer({ id: 2, result: { contents: 'hi' } });
  t.fromServer({ id: 'ts1', method: 'workspace/configuration', params: { items: [] } });
  t.fromClient({ id: 'ts1', result: [] });
  await tick();
  expect(t.toServer.map((m) => m.method ?? m.id)).toEqual([
    'initialize',
    'textDocument/didOpen',
    'textDocument/hover',
    'ts1',
  ]);
  expect(t.toClient).toEqual([
    { jsonrpc: '2.0', id: 2, result: { contents: 'hi' } },
    { jsonrpc: '2.0', id: 'ts1', method: 'workspace/configuration', params: { items: [] } },
  ]);
  expect(t.roots).toEqual([projectRoot]);
  t.middleman.close();
  expect(t.checker.closed).toBe(true);
});

test('the items of a cache are shown while the run checks them, and its result replaces them', async () => {
  const t = setUp();
  initialize(t, false);
  open(t);
  await tick();
  t.checker.runs[0].onCached!(new Map([[uri, [jsiiItem('cached')]]]));
  await tick();
  expect(t.toClient.at(-1)?.params.diagnostics).toEqual([jsiiItem('cached')]);
  t.checker.runs[0].resolve(new Map());
  await tick();
  expect(t.toClient.at(-1)?.params.diagnostics).toEqual([]);
});

test('a pull answer gets the items of jsii, and a run that changes them asks the client to pull again', async () => {
  const t = setUp();
  initialize(t, true);
  open(t, 'export class A { public default = 1; }\n');
  await tick();
  expect(t.checker.runs).toHaveLength(1);
  const file = path.join(projectRoot, 'index.ts');
  expect(t.checker.runs[0].overlay).toEqual({ [file]: 'export class A { public default = 1; }\n' });
  expect(t.checker.runs[0].changed).toEqual([file]);

  t.checker.runs[0].resolve(new Map([[uri, [jsiiItem('bad')]]]));
  await tick();
  expect(t.toClient).toEqual([{ jsonrpc: '2.0', id: 'jsii-refresh-1', method: 'workspace/diagnostic/refresh' }]);
  t.fromClient({ id: 'jsii-refresh-1', result: null });

  const pull = { textDocument: { uri }, previousResultId: 'old' };
  t.fromClient({ id: 7, method: 'textDocument/diagnostic', params: pull });
  await tick();
  // Without the result id, TypeScript answers with a full report.
  const forwarded = { jsonrpc: '2.0', id: 7, method: 'textDocument/diagnostic', params: { textDocument: { uri } } };
  expect(t.toServer.at(-1)).toEqual(forwarded);
  t.fromServer({ id: 7, result: { kind: 'full', resultId: 'r', items: [] } });
  await tick();
  expect(t.toClient.at(-1)).toEqual({ jsonrpc: '2.0', id: 7, result: { kind: 'full', items: [jsiiItem('bad')] } });
  // The answer to the refresh request is not forwarded.
  expect(t.toServer.some((m) => m.id === 'jsii-refresh-1')).toBe(false);
});

test('a run with the same items as before sends nothing', async () => {
  const t = setUp();
  initialize(t, true);
  open(t);
  await tick();
  t.checker.runs[0].resolve(new Map());
  t.fromClient({ method: 'textDocument/didSave', params: { textDocument: { uri } } });
  await tick();
  expect(t.checker.runs).toHaveLength(2);
  expect(t.checker.runs[1].changed).toEqual([]);
  t.checker.runs[1].resolve(new Map());
  await tick();
  expect(t.toClient).toEqual([]);
});

test('a client that pulls without refresh support pulls on its own', async () => {
  const t = setUp();
  t.fromClient({
    id: 1,
    method: 'initialize',
    params: { rootUri: pathToFileURL(projectRoot).href, capabilities: { textDocument: { diagnostic: {} } } },
  });
  open(t);
  await tick();
  t.checker.runs[0].resolve(new Map([[uri, [jsiiItem('bad')]]]));
  await tick();
  expect(t.toClient).toEqual([]);
});

test('a client that cannot pull gets the items of jsii with the ones TypeScript pushed', async () => {
  const t = setUp();
  initialize(t, false);
  open(t);
  const tsItem = { ...jsiiItem('ts'), source: 'ts', code: 2322 };
  t.fromServer({ method: 'textDocument/publishDiagnostics', params: { uri, diagnostics: [tsItem] } });
  await tick();
  expect(t.toClient.at(-1)?.params.diagnostics).toEqual([tsItem]);

  t.checker.runs[0].resolve(new Map([[uri, [jsiiItem('bad')]]]));
  await tick();
  expect(t.toClient.at(-1)).toEqual({
    jsonrpc: '2.0',
    method: 'textDocument/publishDiagnostics',
    params: { uri, version: 1, diagnostics: [tsItem, jsiiItem('bad')] },
  });

  // TypeScript pushes again: the items of jsii stay.
  t.fromServer({ method: 'textDocument/publishDiagnostics', params: { uri, diagnostics: [] } });
  await tick();
  expect(t.toClient.at(-1)?.params.diagnostics).toEqual([jsiiItem('bad')]);

  // Closing the file checks again; when jsii has nothing left for it, the file is pushed without them.
  t.fromClient({ method: 'textDocument/didClose', params: { textDocument: { uri } } });
  await tick();
  t.checker.runs[1].resolve(new Map());
  await tick();
  expect(t.toClient.at(-1)).toEqual({
    jsonrpc: '2.0',
    method: 'textDocument/publishDiagnostics',
    params: { uri, diagnostics: [] },
  });
});

const edit = (t: ReturnType<typeof setUp>, text: string, version = 2) =>
  t.fromClient({
    method: 'textDocument/didChange',
    params: { textDocument: { uri, version }, contentChanges: [{ text }] },
  });

test('the items of a file move with its edits, also those of a run that ends after them', async () => {
  const t = setUp();
  initialize(t, true);
  open(t, 'export class Box<T> {}\n');
  await tick();
  const itemAt = (start: number, end: number) => ({
    ...jsiiItem('bad'),
    range: { start: { line: 0, character: start }, end: { line: 0, character: end } },
  });
  const deleteCharacter = (version: number, character: number) =>
    t.fromClient({
      method: 'textDocument/didChange',
      params: {
        textDocument: { uri, version },
        contentChanges: [
          { range: { start: { line: 0, character }, end: { line: 0, character: character + 1 } }, text: '' },
        ],
      },
    });
  const pull = async (id: number) => {
    t.fromClient({ id, method: 'textDocument/diagnostic', params: { textDocument: { uri } } });
    t.fromServer({ id, result: { kind: 'full', items: [] } });
    await tick();
    return t.toClient.at(-1)?.result.items;
  };

  t.checker.runs[0].resolve(new Map([[uri, [itemAt(13, 16)]]]));
  await tick();
  // `export` becomes `expor`: the item on `Box` moves one character to the left at once.
  deleteCharacter(2, 5);
  expect(await pull(10)).toEqual([itemAt(12, 15)]);

  // A run that checked `expor class Box<T> {}` ends after one more deletion, `expor` to `expo`.
  await tick();
  expect(t.checker.runs).toHaveLength(2);
  deleteCharacter(3, 4);
  t.checker.runs[1].resolve(new Map([[uri, [itemAt(12, 15)]]]));
  await tick();
  expect(await pull(11)).toEqual([itemAt(11, 14)]);
});

test('an edit during a run waits for it, and the next run reads the changed file', async () => {
  const t = setUp();
  initialize(t, true);
  open(t, 'one');
  await tick();
  expect(t.checker.runs).toHaveLength(1);
  edit(t, 'two');
  await tick();
  expect(t.checker.runs).toHaveLength(1);
  t.checker.runs[0].resolve(new Map([[uri, [jsiiItem('for the old text')]]]));
  await tick();
  expect(t.toClient).toEqual([]);
  expect(t.checker.runs).toHaveLength(2);
  expect(t.checker.runs[1].overlay).toEqual({ [path.join(projectRoot, 'index.ts')]: 'two' });
  expect(t.checker.runs[1].changed).toEqual([path.join(projectRoot, 'index.ts')]);
});

test('an edit is checked when typing pauses', async () => {
  const t = setUp();
  initialize(t, true);
  open(t, 'one');
  await tick();
  t.checker.runs[0].resolve(new Map());
  await tick();
  edit(t, 'two');
  edit(t, 'three', 3);
  await tick();
  expect(t.checker.runs).toHaveLength(2);
  expect(t.checker.runs[1].overlay).toEqual({ [path.join(projectRoot, 'index.ts')]: 'three' });
});

test.each([
  ['a snippet edit, for a client that supports them', true],
  ['a plain edit, for a client without snippet edits', false],
])('a quick fix suppresses a warning at the cursor with %s, after the actions of TypeScript', async (_, snippets) => {
  const t = setUp();
  t.fromClient({
    id: 1,
    method: 'initialize',
    params: {
      rootUri: pathToFileURL(projectRoot).href,
      capabilities: { workspace: { workspaceEdit: { snippetEditSupport: snippets } } },
    },
  });
  t.fromServer({ id: 1, result: { capabilities: { codeActionProvider: { codeActionKinds: ['refactor'] } } } });
  open(t, 'export class A {\n  public readonly default = 1;\n}\n');
  await tick();
  const warning = {
    ...jsiiItem('reserved'),
    range: { start: { line: 1, character: 18 }, end: { line: 1, character: 25 } },
    severity: 2,
    code: 'JSII5018',
    data: { declarationStart: { line: 1, character: 2 } },
  };
  t.checker.runs[0].resolve(new Map([[uri, [warning]]]));
  await tick();
  const cursor = { start: { line: 1, character: 20 }, end: { line: 1, character: 20 } };
  t.fromClient({
    id: 2,
    method: 'textDocument/codeAction',
    params: { textDocument: { uri }, range: cursor, context: {} },
  });
  const fromTypeScript = { title: 'Extract', kind: 'refactor.extract' };
  t.fromServer({ id: 2, result: [fromTypeScript] });
  await tick();

  expect(t.toClient.find((m) => m.id === 1)?.result.capabilities.codeActionProvider.codeActionKinds).toEqual([
    'refactor',
    'quickfix',
    'source.fixAll.jsii',
    'source.jsii.clearCache',
  ]);
  const [typeScripts, fix, clearCache] = t.toClient.find((m) => m.id === 2)?.result;
  expect(typeScripts).toEqual(fromTypeScript);
  expect(fix).toMatchObject({
    title: 'Suppress JSII5018 with @jsii suppress',
    kind: 'quickfix',
    diagnostics: [warning],
  });
  expect(snippets ? fix.edit.documentChanges[0].edits[0].snippet.value : fix.edit.changes[uri][0].newText).toBe(
    snippets
      ? '/**\n * @jsii suppress JSII5018 ${1:TODO: why is this OK?}\n */\n'
      : '/**\n   * @jsii suppress JSII5018 TODO: why is this OK?\n   */\n  ',
  );
  expect(clearCache.kind).toBe('source.jsii.clearCache');
});

test('a rename fix is listed without its edit, and resolved with the rename of TypeScript', async () => {
  const t = setUp();
  t.fromClient({
    id: 1,
    method: 'initialize',
    params: {
      rootUri: pathToFileURL(projectRoot).href,
      capabilities: { textDocument: { codeAction: { resolveSupport: { properties: ['edit'] } } } },
    },
  });
  t.fromServer({ id: 1, result: { capabilities: {} } });
  open(t, 'export class foo {}\n');
  await tick();
  const error = {
    ...jsiiItem('Type names must be PascalCased. Rename "foo" to "Foo"'),
    code: 'JSII8000',
    data: {
      fixes: [
        {
          title: 'Rename to "Foo"',
          isPreferred: true,
          rename: { position: { line: 0, character: 13 }, newName: 'Foo' },
        },
      ],
    },
  };
  t.checker.runs[0].resolve(new Map([[uri, [error]]]));
  await tick();
  const cursor = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
  t.fromClient({
    id: 2,
    method: 'textDocument/codeAction',
    params: { textDocument: { uri }, range: cursor, context: {} },
  });
  t.fromServer({ id: 2, result: [] });
  await tick();
  const [action] = t.toClient.find((m) => m.id === 2)?.result;
  expect(action).toEqual({
    title: 'Rename to "Foo"',
    kind: 'quickfix',
    diagnostics: [error],
    isPreferred: true,
    data: { jsiiRename: { uri, position: { line: 0, character: 13 }, newName: 'Foo' } },
  });

  t.fromClient({ id: 3, method: 'codeAction/resolve', params: action });
  await tick();
  const rename = t.toServer.at(-1)!;
  expect(rename).toMatchObject({
    method: 'textDocument/rename',
    params: { textDocument: { uri }, position: { line: 0, character: 13 }, newName: 'Foo' },
  });
  const renameEdit = { changes: { [uri]: [{ range: cursor, newText: 'Foo' }] } };
  t.fromServer({ id: rename.id, result: renameEdit });
  // TypeScript resolves no code actions of its own: others come back as they are.
  t.fromClient({ id: 4, method: 'codeAction/resolve', params: { title: 'TypeScript', edit: renameEdit } });
  await tick();
  expect(t.toClient.find((m) => m.id === 3)?.result).toEqual({ ...action, edit: renameEdit });
  expect(t.toClient.find((m) => m.id === 4)?.result).toEqual({ title: 'TypeScript', edit: renameEdit });
  expect(t.toServer.some((m) => m.method === 'codeAction/resolve')).toBe(false);
});

test('completion and hover in a doc comment get the help of jsii after the answers of TypeScript', async () => {
  const t = setUp();
  initialize(t, true);
  open(t, '/**\n * @jsii \n */\nexport class A {}\n');
  t.fromClient({
    id: 2,
    method: 'textDocument/completion',
    params: { textDocument: { uri }, position: { line: 1, character: 9 } },
  });
  t.fromClient({
    id: 3,
    method: 'textDocument/hover',
    params: { textDocument: { uri }, position: { line: 1, character: 5 } },
  });
  t.fromClient({
    id: 4,
    method: 'textDocument/hover',
    params: { textDocument: { uri }, position: { line: 3, character: 2 } },
  });
  t.fromServer({ id: 2, result: { isIncomplete: true, items: [{ label: 'ts' }] } });
  t.fromServer({ id: 3, result: null });
  t.fromServer({ id: 4, result: { contents: { kind: 'markdown', value: 'class A' } } });
  await tick();

  const completion = t.toClient.find((m) => m.id === 2)?.result;
  expect(completion.isIncomplete).toBe(true);
  expect(completion.items.map((i: { label: string }) => i.label)).toEqual(['ts', 'ignore', 'struct', 'suppress']);
  // `@jsii` with no directive after it has no docs of its own.
  expect(t.toClient.find((m) => m.id === 3)?.result).toBeNull();
  expect(t.toClient.find((m) => m.id === 4)?.result).toEqual({ contents: { kind: 'markdown', value: 'class A' } });
});

test('a request for exactly the kind of fix all, or of clearing the cache, gets that action', async () => {
  const t = setUp();
  initialize(t, true);
  open(t, 'export const enum E {\n  A,\n}\n');
  await tick();
  const removeConst = {
    title: 'Remove "const"',
    isPreferred: true,
    edits: [{ range: { start: { line: 0, character: 7 }, end: { line: 0, character: 13 } }, newText: '' }],
  };
  t.checker.runs[0].resolve(
    new Map([[uri, [{ ...jsiiItem('const enum'), code: 'JSII1000', data: { fixes: [removeConst] } }]]]),
  );
  await tick();
  const ask = (id: number, only: string[]) =>
    t.fromClient({
      id,
      method: 'textDocument/codeAction',
      params: {
        textDocument: { uri },
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
        context: { only },
      },
    });
  // As VS Code asks on save for `"editor.codeActionsOnSave": { "source.fixAll.jsii": "explicit" }`, and for a key binding.
  ask(2, ['source.fixAll.jsii']);
  ask(3, ['source.jsii.clearCache']);
  ask(4, ['source.fixAll']);
  for (const id of [2, 3, 4]) {
    t.fromServer({ id, result: [] });
  }
  await tick();

  const titles = (id: number) => t.toClient.find((m) => m.id === id)?.result.map((a: { title: string }) => a.title);
  expect(titles(2)).toEqual(['Fix all auto-fixable jsii problems']);
  expect(titles(3)).toEqual(['Clear jsii cache and check all']);
  expect(titles(4)).toEqual(['Fix all auto-fixable jsii problems']);
  expect(t.toClient.find((m) => m.id === 2)?.result[0].edit).toEqual({ changes: { [uri]: removeConst.edits } });
});

test('a code action clears the cache of the checks and checks the project again', async () => {
  const t = setUp();
  initialize(t, true);
  t.fromServer({ id: 1, result: { capabilities: { codeActionProvider: { codeActionKinds: ['quickfix'] } } } });
  await tick();
  expect(t.toClient.at(-1)?.result.capabilities).toEqual({
    codeActionProvider: {
      codeActionKinds: ['quickfix', 'source.fixAll.jsii', 'source.jsii.clearCache'],
      resolveProvider: true,
    },
    executeCommandProvider: { commands: ['jsii.clearCache'] },
  });

  const action = {
    title: 'Clear jsii cache and check all',
    kind: 'source.jsii.clearCache',
    command: { title: 'Clear jsii cache and check all', command: 'jsii.clearCache', arguments: [projectRoot] },
  };
  const askActions = (id: number, only?: string[]) =>
    t.fromClient({ id, method: 'textDocument/codeAction', params: { textDocument: { uri }, context: { only } } });
  askActions(2, ['source']);
  askActions(3, ['quickfix']);
  t.fromServer({ id: 2, result: null });
  t.fromServer({ id: 3, result: [] });
  await tick();
  expect(t.toClient.slice(-2)).toEqual([
    { jsonrpc: '2.0', id: 2, result: [action] },
    { jsonrpc: '2.0', id: 3, result: [] },
  ]);

  open(t);
  await tick();
  t.checker.runs[0].resolve(new Map());
  const cache = path.join(projectRoot, 'node_modules', '.cache', 'jsii', 'language-server');
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(path.join(cache, 'manifest.json'), '{}');
  t.fromClient({ id: 4, method: 'workspace/executeCommand', params: action.command });
  await tick();
  expect(t.toClient.at(-1)).toEqual({ jsonrpc: '2.0', id: 4, result: null });
  expect(t.toServer.some((m) => m.method === 'workspace/executeCommand')).toBe(false);
  expect(fs.existsSync(cache)).toBe(false);
  expect(t.checker.restarted).toBe(1);
  expect(t.checker.runs).toHaveLength(2);
});

test('the items of package.json are pushed and logged, also to a client that pulls', async () => {
  const t = setUp();
  initialize(t, true);
  open(t);
  await tick();
  const packageJson = pathToFileURL(path.join(projectRoot, 'package.json')).href;
  const note = { ...jsiiItem('Suppressed jsii warnings:\nJSII5018: 1 suppressed in code, 0 by settings'), severity: 3 };
  t.checker.runs[0].resolve(new Map([[packageJson, [note]]]));
  await tick();
  expect(t.toClient).toEqual([
    { jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri: packageJson, diagnostics: [note] } },
  ]);
  expect(t.logs).toEqual([note.message]);
});

test('a change of a declaration file outside the projects is checked by each project', async () => {
  const t = setUp();
  initialize(t, true);
  open(t);
  await tick();
  t.checker.runs[0].resolve(new Map());
  const declarationFile = path.join(projectRoot, 'node_modules', 'dep', 'index.d.ts');
  const changes = [
    { uri: pathToFileURL(declarationFile).href, type: 2 },
    { uri: pathToFileURL(path.join(projectRoot, 'node_modules', 'dep', 'index.js')).href, type: 2 },
  ];
  t.fromClient({ method: 'workspace/didChangeWatchedFiles', params: { changes } });
  await tick();
  expect(t.checker.runs[1].changed).toEqual([declarationFile]);
  // TypeScript gets the notification too.
  expect(t.toServer.at(-1)?.method).toBe('workspace/didChangeWatchedFiles');
});

test('a change of package.json runs the checks, and a change of tsconfig.json restarts the checker', async () => {
  const t = setUp();
  initialize(t, true);
  open(t);
  await tick();
  t.checker.runs[0].resolve(new Map());
  const settingsUri = (name: string) => pathToFileURL(path.join(projectRoot, name)).href;
  t.fromClient({ method: 'textDocument/didSave', params: { textDocument: { uri: settingsUri('package.json') } } });
  await tick();
  expect(t.checker.restarted).toBe(0);
  expect(t.checker.runs).toHaveLength(2);

  // A run in progress is cancelled, and the next one reads its changed files again.
  const changes = [{ uri: settingsUri('tsconfig.json'), type: 2 }];
  t.fromClient({ method: 'workspace/didChangeWatchedFiles', params: { changes } });
  await tick();
  expect(t.checker.restarted).toBe(1);
  expect(t.checker.runs).toHaveLength(3);

  // Other files are not settings.
  t.fromClient({ method: 'textDocument/didSave', params: { textDocument: { uri: settingsUri('README.md') } } });
  await tick();
  expect(t.checker.restarted).toBe(1);
});

test('a save during a run waits for the run to end', async () => {
  const t = setUp();
  initialize(t, true);
  open(t);
  await tick();
  t.fromClient({ method: 'textDocument/didSave', params: { textDocument: { uri } } });
  await tick();
  expect(t.checker.runs).toHaveLength(1);
  t.checker.runs[0].resolve(new Map());
  await tick();
  expect(t.checker.runs).toHaveLength(2);
});

test('a failed run is logged', async () => {
  const t = setUp();
  initialize(t, true);
  open(t);
  await tick();
  t.checker.runs[0].reject(new Error('boom'));
  await tick();
  expect(t.logs).toEqual(['The jsii checks failed: boom']);
});

test('files outside the project, and projects without a jsii field, are not checked', async () => {
  const t = setUp();
  initialize(t, true);
  open(t, 'x', pathToFileURL(path.join(projectRoot, 'node_modules', 'dep', 'index.d.ts')).href);
  open(t, 'x', pathToFileURL(path.join(projectRoot, 'README.md')).href);
  const elsewhere = pathToFileURL(path.resolve('/elsewhere.ts')).href;
  t.fromClient({
    method: 'textDocument/didChange',
    params: { textDocument: { uri: elsewhere, version: 2 }, contentChanges: [{ text: 'y' }] },
  });
  t.fromClient({ method: 'textDocument/didClose', params: { textDocument: { uri: elsewhere } } });
  await tick();
  expect(t.checker.runs).toHaveLength(0);

  fs.writeFileSync(path.join(projectRoot, 'package.json'), JSON.stringify({ name: 'p' }));
  const plain = setUp();
  const workspaceFolders = [{ uri: pathToFileURL(projectRoot).href }];
  plain.fromClient({ id: 1, method: 'initialize', params: { workspaceFolders } });
  open(plain);
  plain.fromClient({ method: 'textDocument/didSave', params: { textDocument: { uri } } });
  await tick();
  expect(plain.roots).toEqual([]);
  expect(plain.checker.runs).toHaveLength(0);
});

describe('a workspace that is not itself a jsii project', () => {
  /** A monorepo: the root has no `jsii` field, `packages/a` and `packages/b` do, `packages/plain` does not. */
  function monorepo() {
    const packages: Record<string, object> = { '.': { name: 'root' }, 'packages/a': { jsii: {} } };
    packages['packages/b'] = { jsii: {} };
    packages['packages/plain'] = { name: 'plain' };
    for (const [dir, json] of Object.entries(packages)) {
      fs.mkdirSync(path.join(projectRoot, dir, 'lib'), { recursive: true });
      fs.writeFileSync(path.join(projectRoot, dir, 'package.json'), JSON.stringify(json));
    }
    return (pkg: string) => pathToFileURL(path.join(projectRoot, 'packages', pkg, 'lib', 'index.ts')).href;
  }

  const diagnosticsFor = (t: ReturnType<typeof setUp>, fileUri: string) => {
    t.fromClient({ id: 9, method: 'textDocument/diagnostic', params: { textDocument: { uri: fileUri } } });
    t.fromServer({ id: 9, result: { kind: 'full', items: [] } });
    return tick().then(() => t.toClient.at(-1)?.result.items);
  };

  test('the jsii package of a file is found, and a package without the jsii field gets no checks', async () => {
    const fileUri = monorepo();
    fs.writeFileSync(path.join(projectRoot, 'package.json'), JSON.stringify({ name: 'root' }));
    const t = setUp();
    initialize(t, true);
    open(t, 'export class A {}', fileUri('plain'));
    open(t, 'export class A {}', fileUri('a'));
    await tick();
    expect(t.roots).toEqual([path.join(projectRoot, 'packages', 'a')]);

    t.checker.runs[0].resolve(new Map([[fileUri('a'), [jsiiItem('bad')]]]));
    await tick();
    expect(await diagnosticsFor(t, fileUri('a'))).toEqual([jsiiItem('bad')]);
    expect(await diagnosticsFor(t, fileUri('plain'))).toEqual([]);
  });

  test('each jsii package has its own checker, which sees only its own files', async () => {
    const fileUri = monorepo();
    const t = setUp();
    initialize(t, true);
    open(t, 'a', fileUri('a'));
    open(t, 'b', fileUri('b'));
    await tick();
    const [rootA, rootB] = [path.join(projectRoot, 'packages', 'a'), path.join(projectRoot, 'packages', 'b')];
    expect(t.roots).toEqual([rootA, rootB]);
    expect(t.checkerByRoot.get(rootA)).not.toBe(t.checkerByRoot.get(rootB));
    expect(t.checkerByRoot.get(rootA)!.runs[0].overlay).toEqual({ [path.join(rootA, 'lib', 'index.ts')]: 'a' });
    expect(t.checkerByRoot.get(rootB)!.runs[0].overlay).toEqual({ [path.join(rootB, 'lib', 'index.ts')]: 'b' });

    t.checkerByRoot.get(rootB)!.runs[0].resolve(new Map([[fileUri('b'), [jsiiItem('in b')]]]));
    await tick();
    expect(await diagnosticsFor(t, fileUri('a'))).toEqual([]);
    expect(await diagnosticsFor(t, fileUri('b'))).toEqual([jsiiItem('in b')]);

    t.middleman.close();
    expect([...t.checkerByRoot.values()].every((c) => c.closed)).toBe(true);
  });

  test('the search for the package stops at the workspace folder', async () => {
    const fileUri = monorepo();
    // The jsii project above the workspace folder is not the folder's own.
    fs.writeFileSync(path.join(projectRoot, 'package.json'), JSON.stringify({ jsii: {} }));
    fs.unlinkSync(path.join(projectRoot, 'packages', 'plain', 'package.json'));
    const t = setUp();
    const workspaceFolders = [{ uri: pathToFileURL(path.join(projectRoot, 'packages', 'plain')).href }];
    t.fromClient({ id: 1, method: 'initialize', params: { workspaceFolders, capabilities: {} } });
    open(t, 'x', fileUri('plain'));
    await tick();
    expect(t.roots).toEqual([]);
  });
});
