import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

import { encodeMessage, LspMessage, MessageReader } from '../../src/language-server/lsp-protocol';

// These tests start `tsdk/tsgo` as an editor does, on a small jsii project, and talk to it over stdio.

const TSGO = path.resolve(__dirname, '../../tsdk/tsgo');
const JSII = path.resolve(__dirname, '../../bin/jsii');

jest.setTimeout(60_000);

let projectRoot: string;
let file: string;
let uri: string;

beforeEach(() => {
  projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jsii-lsp-')));
  fs.writeFileSync(
    path.join(projectRoot, 'package.json'),
    JSON.stringify({
      name: 'lsp-pkg',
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
  uri = pathToFileURL(file).href;
  fs.writeFileSync(file, 'export class Greeter {\n  public readonly name = "x";\n}\n');
});

afterEach(() => {
  fs.rmSync(projectRoot, { recursive: true, force: true });
});

/** A client that starts the server and sends and waits for messages. */
class TestClient {
  private readonly child;
  private readonly reader = new MessageReader();
  private readonly received: LspMessage[] = [];
  private readonly waiters: Array<() => void> = [];
  private nextId = 1;

  public constructor(private readonly pullDiagnostics: boolean, command = TSGO) {
    this.child = spawn(process.execPath, [command, '--lsp', '--stdio'], {
      cwd: projectRoot,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    this.child.stdout.on('data', (chunk: Buffer) => {
      for (const message of this.reader.push(chunk)) {
        this.received.push(message);
        if (message.method != null && message.id != null) {
          // The server asks the client for settings and for permission to register; the answers are empty.
          const settings = message.method === 'workspace/configuration' ? [null, null, null, null] : null;
          this.send({ id: message.id, result: settings });
        }
        for (const wake of this.waiters.splice(0)) {
          wake();
        }
      }
    });
  }

  public send(message: LspMessage) {
    this.child.stdin.write(encodeMessage(message));
  }

  public async request(method: string, params: unknown): Promise<LspMessage> {
    const id = this.nextId++;
    this.send({ id, method, params });
    return this.waitFor((m) => m.method == null && m.id === id);
  }

  public async waitFor(match: (message: LspMessage) => boolean): Promise<LspMessage> {
    const deadline = Date.now() + 30_000;
    for (;;) {
      const found = this.received.find(match);
      if (found != null) {
        this.received.splice(this.received.indexOf(found), 1);
        return found;
      }
      if (Date.now() > deadline) {
        throw new Error('The server did not send the message');
      }
      // eslint-disable-next-line no-await-in-loop
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
        setTimeout(resolve, 1000).unref();
      });
    }
  }

  public async start() {
    const capabilities = this.pullDiagnostics
      ? { textDocument: { diagnostic: {} }, workspace: { configuration: true, diagnostics: { refreshSupport: true } } }
      : { textDocument: { publishDiagnostics: {} }, workspace: { configuration: true } };
    const rootUri = pathToFileURL(projectRoot).href;
    await this.request('initialize', { processId: process.pid, rootUri, capabilities });
    this.send({ method: 'initialized', params: {} });
  }

  public open(text: string) {
    this.send({
      method: 'textDocument/didOpen',
      params: { textDocument: { uri, languageId: 'typescript', version: 1, text } },
    });
  }

  public async stop() {
    await this.request('shutdown', undefined);
    // Wait for the server to exit: Windows can't remove the project directory while the server runs in it.
    const exited = new Promise((resolve) => this.child.once('exit', resolve));
    this.send({ method: 'exit' });
    await exited;
  }
}

test('the answer to a pull request has the diagnostics of TypeScript and of jsii', async () => {
  const client = new TestClient(true);
  await client.start();
  // An unsaved edit: TypeScript reports the type error, and jsii the reserved word.
  client.open('export class Greeter {\n  public readonly default = "x";\n}\nexport const bad: number = "text";\n');

  await client.waitFor((m) => m.method === 'workspace/diagnostic/refresh');
  const answer = await client.request('textDocument/diagnostic', { textDocument: { uri } });
  await client.stop();

  const items = answer.result.items as Array<{ source: string; code: string | number; message: string }>;
  expect(items.find((i) => i.source === 'ts')?.code).toBe(2322);
  expect(items.find((i) => i.code === 'JSII5018')).toMatchObject({ source: 'jsii', severity: 2 });
  expect(answer.result.resultId).toBeUndefined();
});

test('a client that cannot pull gets the diagnostics of jsii pushed', async () => {
  const client = new TestClient(false);
  await client.start();
  client.open('export class Greeter {\n  public readonly default = "x";\n}\n');

  const pushed = await client.waitFor(
    (m) => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri && m.params.diagnostics.length > 0,
  );
  await client.stop();

  expect(pushed.params.diagnostics).toEqual([
    expect.objectContaining({ source: 'jsii', code: 'JSII5018', range: expect.objectContaining({}) }),
  ]);
  expect(pushed.params.version).toBe(1);
});

test('a project without a jsii field gets only the answers of TypeScript', async () => {
  fs.writeFileSync(path.join(projectRoot, 'package.json'), JSON.stringify({ name: 'plain', version: '1.0.0' }));
  const client = new TestClient(true);
  await client.start();
  client.open('export class Greeter {\n  public readonly default = "x";\n}\nexport const bad: number = "text";\n');

  const answer = await client.request('textDocument/diagnostic', { textDocument: { uri } });
  await client.stop();

  expect((answer.result.items as Array<{ source: string }>).map((i) => i.source)).toEqual(['ts']);
});

test('`jsii --lsp --stdio` runs the same server', async () => {
  const client = new TestClient(true, JSII);
  await client.start();
  client.open('export class Greeter {\n  public readonly default = "x";\n}\n');

  await client.waitFor((m) => m.method === 'workspace/diagnostic/refresh');
  const answer = await client.request('textDocument/diagnostic', { textDocument: { uri } });
  await client.stop();

  expect(answer.result.items).toEqual([expect.objectContaining({ source: 'jsii', code: 'JSII5018' })]);
});

test('`jsii --lsp` without --stdio stops with a clear error', async () => {
  const child = spawn(process.execPath, [JSII, '--lsp'], { cwd: projectRoot, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
  let stdout = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
  const code = await new Promise((resolve) => child.on('exit', resolve));

  expect(code).toBe(1);
  expect(stderr).toContain('--lsp needs --stdio');
  expect(stdout).toBe('');
});

test('quick fixes at the cursor, as VS Code asks for them with Cmd+.', async () => {
  const client = new TestClient(true);
  await client.start();
  client.open('export interface Props {\n  name: string;\n  other: string;\n}\n');
  await client.waitFor((m) => m.method === 'workspace/diagnostic/refresh');
  const pulled = await client.request('textDocument/diagnostic', { textDocument: { uri } });
  const items = (pulled.result.items as Array<{ source: string; range: any }>).filter((i) => i.source === 'jsii');

  // The cursor inside the first name, with the items there as the client has them from the pull.
  const cursor = { start: { line: 1, character: 4 }, end: { line: 1, character: 4 } };
  const answer = await client.request('textDocument/codeAction', {
    textDocument: { uri },
    range: cursor,
    context: { diagnostics: [items[0]], only: ['quickfix'], triggerKind: 1 },
  });
  await client.stop();

  expect((answer.result as Array<{ title: string }>).map((a) => a.title)).toEqual(
    expect.arrayContaining(['Make the property readonly', 'Fix all JSII3008 in this file']),
  );
});
