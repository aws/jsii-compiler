import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

import { Checker } from '../../../src/language-server/jsii-items';
import { JsiiDiagnosticsByUri, LspDiagnostic } from '../../../src/language-server/lsp-protocol';
import {
  toTsServerDiagnostic,
  TsServerChannel,
  TsServerMessage,
  TsServerProxy,
} from '../../../src/language-server/tsserver-proxy';

// The middleman between a fake VS Code and a fake tsserver, with a checker the tests answer by hand.

let projectRoot: string;
let file: string;
let uri: string;

beforeEach(() => {
  projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jsii-tsserver-proxy-')));
  fs.writeFileSync(path.join(projectRoot, 'package.json'), JSON.stringify({ name: 'p', jsii: {} }));
  file = path.join(projectRoot, 'index.ts');
  uri = pathToFileURL(file).href;
});

/** The proxies of a test, closed after it. */
const proxies: TsServerProxy[] = [];

afterEach(() => {
  for (const proxy of proxies.splice(0)) proxy.close();
  fs.rmSync(projectRoot, { recursive: true, force: true });
});

function jsiiItem(message: string, severity = 2): LspDiagnostic {
  return {
    range: { start: { line: 1, character: 2 }, end: { line: 1, character: 9 } },
    severity,
    code: 'JSII5018',
    source: 'jsii',
    message,
  };
}

const TS_ERROR = {
  start: { line: 4, offset: 1 },
  end: { line: 4, offset: 4 },
  text: 'ts',
  code: 2322,
  category: 'error',
};

class FakeChecker implements Checker {
  public readonly runs: Array<{
    overlay: Record<string, string>;
    changed: string[];
    resolve: (r: JsiiDiagnosticsByUri) => void;
  }> = [];

  public check(overlay: Record<string, string>, changed: string[]) {
    return new Promise<JsiiDiagnosticsByUri>((resolve) => this.runs.push({ overlay, changed, resolve }));
  }

  public restart() {}
  public close() {}
}

/** A channel that keeps what is sent to it, and that a test can send from. */
function fakeChannel() {
  const sent: TsServerMessage[] = [];
  let handler: (m: TsServerMessage) => void = () => {};
  const channel: TsServerChannel = { send: (m) => sent.push(m), onMessage: (h) => (handler = h) };
  return { channel, sent, receive: (m: TsServerMessage) => handler(m) };
}

function setUp() {
  const client = fakeChannel();
  const server = fakeChannel();
  const checker = new FakeChecker();
  const logs: string[] = [];
  const proxy = new TsServerProxy({
    client: client.channel,
    server: server.channel,
    createChecker: () => checker,
    debounceMs: 5,
    log: (m) => logs.push(m),
  });
  proxies.push(proxy);
  let seq = 1;
  return {
    checker,
    logs,
    toClient: client.sent,
    toServer: server.sent,
    request: (command: string, args: unknown) => {
      const message: TsServerMessage = { seq: seq++, type: 'request', command, arguments: args };
      client.receive(message);
      return message.seq;
    },
    fromServer: (m: Partial<TsServerMessage>) => server.receive({ seq: 0, type: 'event', ...m } as TsServerMessage),
  };
}

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

function semanticDiag(diagnostics: unknown[]): Partial<TsServerMessage> {
  return { type: 'event', event: 'semanticDiag', body: { file, diagnostics } };
}

test('requests go to tsserver unchanged, and a semanticDiag event gets the items of jsii', async () => {
  const t = setUp();
  t.request('open', {
    file,
    fileContent: 'export class A {\n  public default = 1;\n}\n',
    projectRootPath: projectRoot,
  });
  t.request('quickinfo', { file, line: 1, offset: 1 });
  expect(t.toServer.map((m) => m.command)).toEqual(['open', 'quickinfo']);
  await tick();
  expect(t.checker.runs[0].overlay).toEqual({ [file]: 'export class A {\n  public default = 1;\n}\n' });

  t.checker.runs[0].resolve(new Map([[uri, [jsiiItem('reserved')]]]));
  await tick();
  // TypeScript has not sent the diagnostics of the file yet: its event brings the items of jsii.
  expect(t.toClient).toEqual([]);
  t.fromServer(semanticDiag([TS_ERROR]));
  t.fromServer({ type: 'response', command: 'quickinfo', request_seq: 2, success: true, body: { x: 1 } });

  expect(t.toClient[0].body.diagnostics).toEqual([TS_ERROR, toTsServerDiagnostic(jsiiItem('reserved'))]);
  expect(t.toClient[1]).toMatchObject({ command: 'quickinfo', body: { x: 1 } });
});

test('a run that changes the items sends the semantic diagnostics again', async () => {
  const t = setUp();
  t.request('open', { file, fileContent: 'x', projectRootPath: projectRoot });
  t.fromServer(semanticDiag([TS_ERROR]));
  await tick();
  t.checker.runs[0].resolve(new Map([[uri, [jsiiItem('reserved')]]]));
  await tick();

  expect(t.toClient.map((m) => m.body.diagnostics.length)).toEqual([1, 2]);
  expect(t.toClient[1]).toMatchObject({ type: 'event', event: 'semanticDiag', body: { file } });
});

test('the answer to semanticDiagnosticsSync gets the items of jsii, unless it asks for line positions', async () => {
  const t = setUp();
  t.request('open', { file, fileContent: 'x', projectRootPath: projectRoot });
  await tick();
  t.checker.runs[0].resolve(new Map([[uri, [jsiiItem('reserved')]]]));
  await tick();
  const plain = t.request('semanticDiagnosticsSync', { file });
  const withLines = t.request('semanticDiagnosticsSync', { file, includeLinePosition: true });
  t.fromServer({ type: 'response', request_seq: plain, success: true, body: [TS_ERROR] });
  t.fromServer({ type: 'response', request_seq: withLines, success: true, body: [] });

  expect(t.toClient[0].body).toEqual([TS_ERROR, toTsServerDiagnostic(jsiiItem('reserved'))]);
  expect(t.toClient[1].body).toEqual([]);
});

test('edits reach the checker with 1-based positions turned into 0-based ones', async () => {
  const t = setUp();
  t.request('open', { file, fileContent: 'abc\ndef\n', projectRootPath: projectRoot });
  t.request('change', { file, line: 2, offset: 2, endLine: 2, endOffset: 3, insertString: 'X' });
  t.request('updateOpen', {
    changedFiles: [
      { fileName: file, textChanges: [{ start: { line: 1, offset: 1 }, end: { line: 1, offset: 1 }, newText: '>' }] },
    ],
  });
  await tick();

  expect(t.checker.runs[0].overlay).toEqual({ [file]: '>abc\ndXf\n' });
});

test('the items move with an edit until the next run', async () => {
  const t = setUp();
  t.request('open', { file, fileContent: 'a\n  default\n', projectRootPath: projectRoot });
  t.fromServer(semanticDiag([]));
  await tick();
  t.checker.runs[0].resolve(new Map([[uri, [jsiiItem('reserved')]]]));
  await tick();
  t.request('change', { file, line: 1, offset: 1, endLine: 1, endOffset: 1, insertString: '\n' });
  t.fromServer(semanticDiag([]));

  expect(t.toClient.at(-1)?.body.diagnostics[0]).toMatchObject({
    start: { line: 3, offset: 3 },
    end: { line: 3, offset: 10 },
  });
});

test('a closed file gets no more events, and items of files that are not open go to the log', async () => {
  const t = setUp();
  t.request('open', { file, fileContent: 'x', projectRootPath: projectRoot });
  t.fromServer(semanticDiag([]));
  t.request('updateOpen', { closedFiles: [file] });
  await tick();
  const packageJson = pathToFileURL(path.join(projectRoot, 'package.json')).href;
  t.checker.runs[0].resolve(
    new Map([
      [uri, [jsiiItem('reserved')]],
      [packageJson, [jsiiItem('a note')]],
    ]),
  );
  await tick();

  expect(t.toClient).toHaveLength(1);
  expect(t.logs).toEqual(['reserved', 'a note']);
});

test('a jsii item in the shape of tsserver', () => {
  const unnecessary = { ...jsiiItem('nothing to suppress', 4), tags: [1] };
  expect(toTsServerDiagnostic(unnecessary)).toEqual({
    start: { line: 2, offset: 3 },
    end: { line: 2, offset: 10 },
    text: 'nothing to suppress',
    code: 'JSII5018',
    category: 'suggestion',
    source: 'jsii',
    reportsUnnecessary: true,
  });
  expect(toTsServerDiagnostic(jsiiItem('e', 1)).category).toBe('error');
  expect(toTsServerDiagnostic(jsiiItem('i', 3)).category).toBe('suggestion');
});

test('files opened by updateOpen, or read from the disk, are checked, and close or watchChange start a run', async () => {
  const other = path.join(projectRoot, 'other.ts');
  fs.writeFileSync(other, 'on disk');
  const t = setUp();
  t.request('updateOpen', { openFiles: [{ file, content: 'in editor', projectRootPath: projectRoot }] });
  t.request('open', { file: other });
  t.request('open', { file: path.join(projectRoot, 'missing.ts') });
  await tick();
  expect(t.checker.runs[0].overlay).toEqual({ [file]: 'in editor', [other]: 'on disk' });
  t.checker.runs[0].resolve(new Map());
  await tick();

  t.request('close', { file: other });
  await tick();
  expect(Object.keys(t.checker.runs[1].overlay)).toEqual([file]);
  t.checker.runs[1].resolve(new Map());
  await tick();

  const declaration = path.join(path.dirname(projectRoot), 'dep', 'index.d.ts');
  t.request('watchChange', [{ id: 1, updated: [declaration] }]);
  await tick();
  expect(t.checker.runs[2].changed).toEqual([declaration]);
});

test('a jsii item with related information points at the other places in the shape of tsserver', () => {
  const related = {
    ...jsiiItem('clash'),
    relatedInformation: [{ location: { uri, range: jsiiItem('').range }, message: 'here' }],
  };
  expect(toTsServerDiagnostic(related).relatedInformation).toEqual([
    {
      span: { start: { line: 2, offset: 3 }, end: { line: 2, offset: 10 }, file },
      message: 'here',
      category: 'message',
    },
  ]);
});
