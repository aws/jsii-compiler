import { ChildProcess, fork } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { MessageReader } from '../../src/language-server/lsp-protocol';
import { TsServerMessage } from '../../src/language-server/tsserver-proxy';

// These tests start `tsdk/ts6/lib/tsserver.js` as VS Code's built-in TypeScript support does, on a small jsii project.
// It wraps the TypeScript 6 of this repository's dev dependencies.

const TSSERVER = path.resolve(__dirname, '../../tsdk/ts6/lib/tsserver.js');

jest.setTimeout(60_000);

let projectRoot: string;
let file: string;

beforeEach(() => {
  projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jsii-tsserver-')));
  fs.writeFileSync(
    path.join(projectRoot, 'package.json'),
    JSON.stringify({
      name: 'tsserver-pkg',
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
  fs.rmSync(projectRoot, { recursive: true, force: true });
});

/** A client that starts the server as VS Code does, over IPC or over the standard streams. */
class TestClient {
  private readonly child: ChildProcess;
  private readonly received: TsServerMessage[] = [];
  private readonly waiters: Array<() => void> = [];
  private seq = 1;

  public constructor(private readonly ipc: boolean) {
    const args = ['--disableAutomaticTypingAcquisition', ...(ipc ? ['--useNodeIpc'] : [])];
    this.child = fork(TSSERVER, args, {
      cwd: projectRoot,
      silent: true,
      stdio: ['pipe', 'pipe', 'ignore', 'ipc'],
    });
    if (ipc) {
      this.child.on('message', (message) => this.receive(message as TsServerMessage));
    } else {
      const reader = new MessageReader();
      this.child.stdout!.on('data', (chunk: Buffer) => {
        for (const message of reader.push(chunk)) this.receive(message as unknown as TsServerMessage);
      });
    }
  }

  public send(command: string, args: unknown): number {
    const message = { seq: this.seq++, type: 'request', command, arguments: args };
    if (this.ipc) {
      this.child.send(message);
    } else {
      this.child.stdin!.write(`${JSON.stringify(message)}\r\n`);
    }
    return message.seq;
  }

  public async waitFor(match: (message: TsServerMessage) => boolean): Promise<TsServerMessage> {
    const deadline = Date.now() + 40_000;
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

  public async stop() {
    if (this.child.exitCode != null || this.child.signalCode != null) {
      return;
    }
    const exited = new Promise((resolve) => this.child.once('exit', resolve));
    this.send('exit', undefined);
    await exited;
  }

  private receive(message: TsServerMessage) {
    this.received.push(message);
    for (const wake of this.waiters.splice(0)) {
      wake();
    }
  }
}

const RESERVED_WORD =
  'export class Greeter {\n  public readonly default = "x";\n}\nexport const bad: number = "text";\n';

function hasJsiiItem(message: TsServerMessage) {
  return (
    message.type === 'event' &&
    message.event === 'semanticDiag' &&
    message.body.diagnostics.some((d: { code: unknown }) => d.code === 'JSII5018')
  );
}

test.each([
  ['IPC', true],
  ['the standard streams', false],
])('over %s, the semantic diagnostics have those of TypeScript and of jsii', async (_, ipc) => {
  const client = new TestClient(ipc);
  let event: TsServerMessage;
  let answer: TsServerMessage;
  try {
    client.send('open', { file, fileContent: RESERVED_WORD, projectRootPath: projectRoot });
    client.send('geterr', { files: [file], delay: 0 });

    // After the checks of jsii, the server sends the semantic diagnostics again, with the items of jsii.
    event = await client.waitFor(hasJsiiItem);
    const sync = client.send('semanticDiagnosticsSync', { file });
    answer = await client.waitFor((m) => m.type === 'response' && m.request_seq === sync);
  } finally {
    // Also when the server does not answer: Windows can't remove the directory while the server runs in it.
    await client.stop();
  }

  for (const diagnostics of [event.body.diagnostics, answer.body]) {
    expect(diagnostics.find((d: { code: unknown }) => d.code === 2322)).toBeDefined();
    expect(diagnostics.find((d: { code: unknown }) => d.code === 'JSII5018')).toMatchObject({
      category: 'warning',
      source: 'jsii',
      start: { line: 2, offset: 19 },
      end: { line: 2, offset: 26 },
    });
  }
});

test('a syntactic server only forwards the messages', async () => {
  const child = fork(TSSERVER, ['--serverMode', 'syntactic', '--useNodeIpc'], {
    cwd: projectRoot,
    silent: true,
    stdio: ['pipe', 'pipe', 'ignore', 'ipc'],
  });
  const received: TsServerMessage[] = [];
  child.on('message', (message) => received.push(message as TsServerMessage));
  child.send({ seq: 1, type: 'request', command: 'open', arguments: { file, fileContent: RESERVED_WORD } });
  child.send({ seq: 2, type: 'request', command: 'navtree', arguments: { file } });
  while (!received.some((m) => m.request_seq === 2)) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const exited = new Promise((resolve) => child.on('exit', resolve));
  child.send({ seq: 3, type: 'request', command: 'exit' });
  await exited;

  expect(received.find((m) => m.request_seq === 2)).toMatchObject({ success: true, command: 'navtree' });
});

test('the TypeScript 7 extension still takes tsdk/, and VS Code finds the version of tsdk/ts6/lib', () => {
  const tsdk = path.resolve(__dirname, '../../tsdk');
  // The TypeScript 7 extension skips a tsdk folder with one of these (`pathHasTsserverJs`).
  expect(fs.existsSync(path.join(tsdk, 'tsserver.js'))).toBe(false);
  expect(fs.existsSync(path.join(tsdk, 'lib', 'tsserver.js'))).toBe(false);
  // VS Code reads the version from the package.json two levels above tsserver.js.
  const version = JSON.parse(fs.readFileSync(path.join(path.dirname(TSSERVER), '..', 'package.json'), 'utf8')).version;
  expect(version).toMatch(/^6\./);
});
