/*
 * The array methods, for callbacks that are async. Each callback runs after the one before it finished, so the
 * assembler's side effects (diagnostics, trace lines, caches) happen in the order the sync code had them.
 */

export async function mapInOrder<T, R>(
  items: Iterable<T>,
  fn: (item: T, index: number) => R | Promise<R>,
): Promise<R[]> {
  const out: R[] = [];
  let i = 0;
  for (const item of items) {
    out.push(await fn(item, i++));
  }
  return out;
}

export async function flatMapInOrder<T, R>(
  items: Iterable<T>,
  fn: (item: T, index: number) => R | readonly R[] | Promise<R | readonly R[]>,
): Promise<R[]> {
  return (await mapInOrder(items, fn)).flat() as R[];
}

export async function filterInOrder<T>(
  items: Iterable<T>,
  fn: (item: T, index: number) => unknown | Promise<unknown>,
): Promise<T[]> {
  const out: T[] = [];
  let i = 0;
  for (const item of items) {
    if (await fn(item, i++)) {
      out.push(item);
    }
  }
  return out;
}

export async function findIndexInOrder<T>(
  items: Iterable<T>,
  fn: (item: T, index: number) => unknown | Promise<unknown>,
): Promise<number> {
  let i = 0;
  for (const item of items) {
    if (await fn(item, i)) {
      return i;
    }
    i++;
  }
  return -1;
}

export async function findInOrder<T>(
  items: Iterable<T>,
  fn: (item: T, index: number) => unknown | Promise<unknown>,
): Promise<T | undefined> {
  let i = 0;
  for (const item of items) {
    if (await fn(item, i++)) {
      return item;
    }
  }
  return undefined;
}

export async function someInOrder<T>(
  items: Iterable<T>,
  fn: (item: T, index: number) => unknown | Promise<unknown>,
): Promise<boolean> {
  return (await findIndexInOrder(items, fn)) >= 0;
}

export async function everyInOrder<T>(
  items: Iterable<T>,
  fn: (item: T, index: number) => unknown | Promise<unknown>,
): Promise<boolean> {
  return (await findIndexInOrder(items, async (item, i) => !(await fn(item, i)))) < 0;
}

/**
 * Reads ahead for a list of items in chunks, a few chunks ahead of the item being worked on. The TypeScript process
 * then answers the requests of the next chunks while this thread works on the current one.
 */
export class ReadAheadPipeline<T> {
  private readonly chunkOf = new Map<T, number>();
  private readonly started: Array<Promise<void>> = [];

  public constructor(
    private readonly items: readonly T[],
    private readonly read: (chunk: readonly T[]) => Promise<void>,
    private readonly chunkSize = Number(process.env.JSII_READ_AHEAD_CHUNK ?? 500),
    private readonly ahead = Number(process.env.JSII_READ_AHEAD_CHUNKS ?? 2),
  ) {
    for (const [i, item] of items.entries()) {
      this.chunkOf.set(item, Math.floor(i / chunkSize));
    }
  }

  /** Waits until the chunk of `item` is read, and starts reading the chunks after it. Other items are ready. */
  public async readyFor(item: T): Promise<void> {
    const chunk = this.chunkOf.get(item);
    if (chunk === undefined) {
      return;
    }
    const last = Math.min(chunk + this.ahead, Math.ceil(this.items.length / this.chunkSize) - 1);
    for (let next = this.started.length; next <= last; next++) {
      const reading = this.read(this.items.slice(next * this.chunkSize, (next + 1) * this.chunkSize));
      // A chunk that fails fails when it is waited for, not before.
      reading.catch(() => undefined);
      this.started.push(reading);
    }
    await this.started[chunk];
  }
}

export async function forEachInOrder<T>(
  items: Iterable<T>,
  fn: (item: T, index: number) => unknown | Promise<unknown>,
): Promise<void> {
  await mapInOrder(items, fn);
}
