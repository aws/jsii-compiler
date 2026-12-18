import { EventEmitter } from 'node:events';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';

import { MessageReader } from '../../../src/language-server/lsp-protocol';
import { ipcChannel, packageRootOfJsii, streamChannel } from '../../../src/language-server/tsserver-main';
import { TsServerMessage } from '../../../src/language-server/tsserver-proxy';

// The ways the jsii server for VS Code's built-in TypeScript support talks to VS Code and to tsserver.

const tick = () => new Promise((resolve) => setImmediate(resolve));

const MESSAGE: TsServerMessage = { seq: 1, type: 'request', command: 'open', arguments: { file: '/a/ü.ts' } };

test('to tsserver, a request is a line; from it, a message has a Content-Length frame', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const written: string[] = [];
  output.on('data', (chunk: Buffer) => written.push(chunk.toString('utf8')));
  const received: TsServerMessage[] = [];
  const channel = streamChannel(input, output, 'lines');
  channel.onMessage((m) => received.push(m));

  channel.send(MESSAGE);
  const event = JSON.stringify({ seq: 0, type: 'event', event: 'x', body: 'ü' });
  const framed = `Content-Length: ${Buffer.byteLength(event) + 1}\r\n\r\n${event}\n`;
  // A frame may arrive in pieces.
  input.write(framed.slice(0, 10));
  input.write(framed.slice(10));
  await tick();

  expect(written.join('')).toBe(`${JSON.stringify(MESSAGE)}\r\n`);
  expect(received).toEqual([JSON.parse(event)]);
});

test('from VS Code, a request is a line; to it, a message has a Content-Length frame', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const reader = new MessageReader();
  const written: unknown[] = [];
  output.on('data', (chunk: Buffer) => written.push(...reader.push(chunk)));
  const received: TsServerMessage[] = [];
  const channel = streamChannel(input, output, 'framed');
  channel.onMessage((m) => received.push(m));

  channel.send(MESSAGE);
  input.write(`${JSON.stringify(MESSAGE)}\r\n\r\n${JSON.stringify({ ...MESSAGE, seq: 2 })}\r\n`);
  await tick();

  expect(written).toEqual([MESSAGE]);
  expect(received.map((m) => m.seq)).toEqual([1, 2]);
});

test('over IPC, the messages are sent and received as they are', () => {
  const proc = Object.assign(new EventEmitter(), { send: jest.fn() });
  const received: TsServerMessage[] = [];
  const channel = ipcChannel(proc as any);
  channel.onMessage((m) => received.push(m));
  channel.send(MESSAGE);
  proc.emit('message', MESSAGE);

  expect(proc.send).toHaveBeenCalledWith(MESSAGE);
  expect(received).toEqual([MESSAGE]);
});

test("the project's TypeScript resolves from the package that has jsii in its node_modules", () => {
  const project = path.join(path.sep, 'repo', 'pkg');
  expect(packageRootOfJsii(path.join(project, 'node_modules', 'jsii'))).toBe(project);
  expect(packageRootOfJsii(path.join(project, 'node_modules', '@scope', 'jsii'))).toBe(project);
  // A checkout of jsii itself.
  expect(packageRootOfJsii(path.join(path.sep, 'src', 'jsii-compiler'))).toBe(
    path.join(path.sep, 'src', 'jsii-compiler'),
  );
});
