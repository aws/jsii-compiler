import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

import { CACHE_VERSION } from '../../../src/language-server/check-cache';
import { CheckChannel, CheckReply, serve } from '../../../src/language-server/checker-process';
import { CheckCancelled } from '../../../src/language-server/jsii-items';
import { ProcessChecker } from '../../../src/language-server/process-checker';

// The check process runs in this process: `fork` is replaced by a child whose channel is served by `serve`.

/** A forked child, as `ProcessChecker` sees it, wired to a channel that `serve` answers. */
class FakeChild extends EventEmitter {
  public readonly channel = new EventEmitter();
  public readonly sent: unknown[] = [];
  public killed?: string;

  public constructor(public readonly args: readonly string[]) {
    super();
    const channel: CheckChannel = {
      send: (reply: CheckReply, sent?: () => void) => {
        this.emit('message', reply);
        sent?.();
      },
      on: (event: string, listener: (...a: any[]) => void) => this.channel.on(event, listener),
    };
    serve(args[0], channel, () => this.emit('exit', 0));
  }

  public send(request: unknown) {
    this.sent.push(request);
    if (answering) {
      setImmediate(() => this.channel.emit('message', request));
    }
  }

  public kill(signal = 'SIGTERM') {
    this.killed = signal;
    this.channel.emit('disconnect');
  }
}

const children: FakeChild[] = [];
/** Whether the fake children answer the requests they get. */
let answering = true;
jest.mock('node:child_process', () => ({
  ...jest.requireActual('node:child_process'),
  fork: (_script: string, args: string[]) => {
    const child = new FakeChild(args);
    children.push(child);
    return child;
  },
}));

let projectRoot: string;
let file: string;

beforeEach(() => {
  children.length = 0;
  answering = true;
  projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jsii-process-checker-')));
  fs.writeFileSync(
    path.join(projectRoot, 'package.json'),
    JSON.stringify({
      name: 'process-pkg',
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
    JSON.stringify({ compilerOptions: { target: 'es2022', module: 'node20', strict: true, lib: ['es2022'] } }),
  );
  file = path.join(projectRoot, 'index.ts');
  fs.writeFileSync(file, 'export class Greeter {}\n');
});

afterEach(() => {
  fs.rmSync(projectRoot, { recursive: true, force: true });
});

test('runs the checks in the child, which keeps its project between runs', async () => {
  const checker = new ProcessChecker(projectRoot);
  const edited = await checker.check({ [file]: 'export class Greeter { public default = 1; }\n' }, [file]);
  expect(edited.get(pathToFileURL(file).href)?.map((d) => d.code)).toEqual(['JSII5018']);
  expect(await checker.check({}, [file])).toEqual(new Map());
  expect(children).toHaveLength(1);
  expect(children[0].args).toEqual([projectRoot]);
  checker.close();
  expect(children[0].killed).toBe('SIGTERM');
});

test('a restart kills the child and cancels its run, and the next run reads every open file in a new one', async () => {
  const checker = new ProcessChecker(projectRoot);
  checker.restart(); // Nothing runs yet, so nothing is killed.
  answering = false;
  const running = checker.check({ [file]: 'x' }, []);
  checker.restart();
  await expect(running).rejects.toBeInstanceOf(CheckCancelled);
  expect(children[0].killed).toBe('SIGKILL');

  answering = true;
  const overlay = { [file]: 'export class Greeter {}\n' };
  await checker.check(overlay, []);
  expect(children).toHaveLength(2);
  expect(children[1].sent).toEqual([{ type: 'check', id: 2, overlay, changed: [file] }]);
  checker.close();
});

test('a failed run, and a child that stops, reject the run', async () => {
  fs.rmSync(path.join(projectRoot, 'package.json'));
  const checker = new ProcessChecker(projectRoot);
  await expect(checker.check({}, [])).rejects.toThrow(/package.json/);

  answering = false;
  const stopping = checker.check({}, []);
  children[0].emit('exit', 1);
  await expect(stopping).rejects.toThrow('The jsii check process stopped');
  // An answer to a run that is no longer waited for is dropped.
  children[0].emit('message', { type: 'result', id: 99, diagnostics: [], ms: 0 });
});

test('writes the cache once idle, and a new child sends its items before it checks', async () => {
  fs.writeFileSync(file, 'export class Greeter { public default = 1; }\n');
  const first = new ProcessChecker(projectRoot);
  const result = await first.check({}, []);
  const manifest = path.join(projectRoot, `node_modules/.cache/jsii/language-server/manifest.v${CACHE_VERSION}.json`);
  for (let i = 0; i < 100 && !fs.existsSync(manifest); i++) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  first.close();
  expect(fs.existsSync(manifest)).toBe(true);

  const second = new ProcessChecker(projectRoot);
  const events: string[] = [];
  const verified = await second.check({}, [], (cached) => {
    events.push('cached');
    expect(cached).toEqual(result);
  });
  events.push('verified');
  expect(events).toEqual(['cached', 'verified']);
  expect(verified).toEqual(result);
  second.close();
});
