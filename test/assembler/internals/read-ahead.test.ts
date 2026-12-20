import { compileJsiiForTest } from '../../../src/helpers';
import { PipeTransport } from '../../../src/pipe-transport';

// The assembler reads types, members, docs and exports ahead in large batches, to ask the TypeScript process less
// often. A batch that fails only means that nothing was read ahead: each answer is then asked for on its own.

const SOURCE = {
  'index.ts': `
    export * as sub from './sub';
    export * from './other';
    /** The base. */
    export class Base {
      /** The name. */
      public readonly name: string = 'name';
      public constructor(public readonly id: number) {}
      /**
       * Greets.
       * @param who the one to greet
       */
      public greet(who: string, count?: number): string { return who + count; }
      public static make(): Base { return new Base(1); }
    }
    export interface IThing { readonly a: string; run(x: number): void; }
    export interface Options { readonly flag?: boolean; readonly list: string[]; }
    export class Impl extends Base implements IThing {
      public readonly a = 'a';
      public run(x: number): void { void x; }
    }
    export enum Color { RED, GREEN }
    export namespace ns {
      export class Inner { public inner(opts: Options): void { void opts; } }
    }
    export class WithNested { public n(): void { /* n */ } }
    export namespace WithNested {
      export class Nested { public m(): void { /* m */ } }
      export interface NestedProps { readonly p: string; }
    }
  `,
  'sub.ts': `
    export class S { public s(): number { return 1; } }
    export * as deeper from './deeper';
  `,
  'deeper.ts': `
    export class D { public d(): void { /* d */ } }
  `,
  'other.ts': `
    export class Other { public other(): void { /* other */ } }
  `,
};

// Compiles a project (public input); only the failure of the batches is injected: input does not make the TypeScript
// process fail a request, so the spy is how the fallback is reached.
test('the assembly is the same when no batch can be read ahead', async () => {
  const normal = (await compileJsiiForTest(SOURCE)).assembly;

  // The async client sends the requests made at the same time as one batch request. The large ones are read-aheads.
  const request = PipeTransport.prototype.request;
  const batch = jest.spyOn(PipeTransport.prototype, 'request').mockImplementation(async function (this: any, ...args) {
    if (args[0] === 'batchRequests' && JSON.parse(args[1]).requests.length >= 10) {
      throw new Error('batch failed');
    }
    return request.apply(this, args);
  });
  try {
    const withoutBatches = (await compileJsiiForTest(SOURCE)).assembly;

    expect(batch).toHaveBeenCalled();
    expect(withoutBatches).toEqual(normal);
  } finally {
    batch.mockRestore();
  }
  // The assembly lists what the source declares.
  expect(Object.keys(normal.types ?? {})).toEqual(
    expect.arrayContaining([
      'testpkg.Base',
      'testpkg.Impl',
      'testpkg.WithNested.Nested',
      'testpkg.sub.S',
      'testpkg.sub.deeper.D',
      'testpkg.ns.Inner',
    ]),
  );
});
