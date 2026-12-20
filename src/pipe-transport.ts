/*
 * A transport for the async TypeScript 7 client that speaks the MessagePack protocol of the sync client over the
 * process's stdio pipes, without waiting for each answer. The TypeScript process answers the requests in the order
 * it reads them, so many can be in flight, and the answers are matched to them in order.
 */
import { ChildProcess, spawn } from 'node:child_process';

const FIXARRAY3 = 0x93;
const UINT8 = 0xcc;
const BIN8 = 0xc4;
const BIN16 = 0xc5;
const BIN32 = 0xc6;
const MSG_REQUEST = 1;
const MSG_RESPONSE = 4;
const MSG_ERROR = 5;

interface Pending {
  readonly method: string;
  readonly resolve: (payload: Buffer) => void;
  readonly reject: (error: Error) => void;
}

/** What `AsyncTransport.request` gives back. */
interface Response<T> {
  readonly value: T;
  readonly bytesSent: number;
  readonly bytesReceived: number;
}

export class PipeTransport {
  private readonly child: ChildProcess;
  private readonly pending: Pending[] = [];
  private chunks: Buffer[] = [];
  private buffered = 0;
  /** How many bytes the next answer needs, once its header is there. */
  private needed = 0;
  private failure?: Error;

  public constructor(exe: string, args: readonly string[]) {
    this.child = spawn(exe, args, { stdio: ['pipe', 'pipe', 'inherit'] });
    this.child.stdout!.on('data', (chunk: Buffer) => this.receive(chunk));
    this.child.on('exit', (code, signal) => this.fail(new Error(`TypeScript exited (${signal ?? code})`)));
    this.child.on('error', (error) => this.fail(error));
  }

  public async request(method: string, payload: string): Promise<Response<string>> {
    const bytes = Buffer.from(payload, 'utf8');
    const answer = await this.send(method, bytes);
    return { value: answer.toString('utf8'), bytesSent: bytes.length, bytesReceived: answer.length };
  }

  public async requestBinary(method: string, payload: Uint8Array): Promise<Response<Uint8Array>> {
    const answer = await this.send(method, payload);
    return { value: answer, bytesSent: payload.length, bytesReceived: answer.length };
  }

  public close(): void {
    this.failure ??= new Error('The transport is closed');
    this.child.stdin!.end();
    this.child.kill();
  }

  private async send(method: string, payload: Uint8Array): Promise<Buffer> {
    if (this.failure != null) {
      throw this.failure;
    }
    const name = Buffer.from(method, 'utf8');
    this.child.stdin!.write(Buffer.concat([Buffer.from([FIXARRAY3, MSG_REQUEST]), binHeader(name.length), name]));
    this.child.stdin!.write(binHeader(payload.length));
    this.child.stdin!.write(payload);
    return new Promise((resolve, reject) => this.pending.push({ method, resolve, reject }));
  }

  /**
   * Takes the answers that are complete from what the process wrote so far. A large answer comes in many chunks,
   * which are joined once all of it is there.
   */
  private receive(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.buffered += chunk.length;
    if (this.buffered < this.needed) {
      return;
    }
    const data = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks, this.buffered);
    let offset = 0;
    let tuple;
    while ((tuple = readTuple(data, offset)) != null && tuple.payload != null) {
      offset = tuple.end;
      this.answer(tuple.type, tuple.payload);
    }
    const rest = data.subarray(offset);
    this.chunks = rest.length > 0 ? [rest] : [];
    this.buffered = rest.length;
    this.needed = tuple?.end != null ? tuple.end - offset : 0;
  }

  private answer(type: number, payload: Buffer): void {
    const request = this.pending.shift();
    if (request == null) {
      this.fail(new Error('TypeScript answered a request that was not sent'));
    } else if (type === MSG_RESPONSE) {
      request.resolve(payload);
    } else {
      const text = type === MSG_ERROR ? payload.toString('utf8') : `message type ${type}`;
      request.reject(new Error(`${request.method}: ${text}`));
    }
  }

  private fail(error: Error): void {
    this.failure ??= error;
    for (const request of this.pending.splice(0)) {
      request.reject(this.failure);
    }
  }
}

function binHeader(length: number): Buffer {
  if (length < 0x100) {
    return Buffer.from([BIN8, length]);
  }
  if (length < 0x10000) {
    return Buffer.from([BIN16, length >>> 8, length & 0xff]);
  }
  const header = Buffer.alloc(5);
  header[0] = BIN32;
  header.writeUInt32BE(length, 1);
  return header;
}

/**
 * The `[type, name, payload]` tuple at `offset`. Without `payload`, the tuple is not all there yet, and `end` is where
 * it ends when its header is there. `undefined` when not even the header is there.
 */
function readTuple(data: Buffer, offset: number): { type: number; end: number; payload?: Buffer } | undefined {
  let at = offset + 1;
  let type = data[at++];
  if (type === UINT8) {
    type = data[at++];
  }
  const name = binAt(data, at);
  const payload = name && binAt(data, name.end);
  if (payload == null || payload.end > data.length) {
    return payload && { type, end: payload.end };
  }
  // The client reads views over the whole buffer of a binary answer, so it gets a buffer of its own.
  const copy = Buffer.allocUnsafeSlow(payload.end - payload.start);
  data.copy(copy, 0, payload.start, payload.end);
  return { type, end: payload.end, payload: copy };
}

/** Where the MessagePack bin field at `at` starts and ends, or `undefined` when its header is not all there. */
function binAt(data: Buffer, at: number): { start: number; end: number } | undefined {
  const marker = data[at];
  const headerSize = marker === BIN8 ? 2 : marker === BIN16 ? 3 : 5;
  if (data.length < at + headerSize) {
    return undefined;
  }
  const size =
    marker === BIN8 ? data[at + 1] : marker === BIN16 ? data.readUInt16BE(at + 1) : data.readUInt32BE(at + 1);
  return { start: at + headerSize, end: at + headerSize + size };
}
