import * as log4js from 'log4js';

import { compileJsiiForTest } from '../../src';

// With `-v` to `-vvv`, the assembler logs what it does (logger `jsii/assembler`), as the classic compiler did. The
// lines below are what `main` logs for the same package, in the same order: they are made while the module exports are
// registered, and are logged when the types are visited.

const SOURCE = {
  'index.ts': `
    export * as sub from './sub';
    export namespace ns {
      export class Inner { public readonly x = 1; }
    }
    class Hidden {
      public hid(): string { return 'hidden'; }
      public over(): string { return 'x'; }
    }
    export class Base extends Hidden {
      public baseMethod(a: string): string { return a; }
      public over(): string { return 'y'; }
    }
    export interface IFoo { readonly a: string; foo(x: number): void; }
    export enum Color { RED, GREEN }
    export enum Single { ONLY }
    export class Greeter extends Base implements IFoo {
      public readonly a = 'a';
      private readonly priv = 1;
      #hash = 2;
      public static readonly K = 1;
      public get count(): number { return this.priv + this.#hash; }
      public set count(_v: number) { /* ignored */ }
      public constructor(public readonly name: string, opt?: number) { super(); void opt; }
      public greet(who: string, n?: number): string { return who + n; }
      public foo(x: number): void { void x; }
    }
    export class Locked { private constructor() { /* private */ } public static create(): Locked { return new Locked(); } }
    export namespace outer {
      export namespace deeper { export class D { public d(): void { /* d */ } } }
      export enum E1 { A, B }
    }
    /** @internal */
    export class _Internal { }
    /** @jsii ignore */
    export class Ignored { }
    export class WithNested { public n(): void { /* n */ } }
    export namespace WithNested { export class Nested { public m(): void { /* m */ } } }
  `,
  'sub.ts': `
    export class S { public s(): void { /* s */ } }
  `,
};

async function record(
  level: string,
  source: Parameters<typeof compileJsiiForTest>[0],
  options?: object,
): Promise<string[]> {
  log4js.configure({
    appenders: { recorded: { type: 'recording' } },
    categories: {
      'default': { appenders: ['recorded'], level: 'off' },
      'jsii/assembler': { appenders: ['recorded'], level },
    },
  });
  try {
    await compileJsiiForTest(source, options as any);
    return log4js
      .recording()
      .replay()
      .map((event) =>
        `[${event.level.levelStr}] ${event.categoryName} - ${event.data.join(' ')}`
          // eslint-disable-next-line no-control-regex
          .replace(/\u001b\[\d+m/g, '')
          .replace(/"[^"]*?[\\/](sub)"/, '"<dir>/$1"')
          .replace(/Emitting assembly: .*/, 'Emitting assembly: <dir>/.jsii'),
      );
  } finally {
    log4js.recording().reset();
    log4js.configure({
      appenders: { recorded: { type: 'recording' } },
      categories: { default: { appenders: ['recorded'], level: 'off' } },
    });
  }
}

test('logs what the assembler does at the trace level', async () => {
  expect(await record('trace', SOURCE)).toEqual([
    '[TRACE] jsii/assembler - Processing source file: index.ts',
    '[TRACE] jsii/assembler - Entering submodule: "<dir>/sub"',
    '[TRACE] jsii/assembler - Processing class: sub.S',
    '[TRACE] jsii/assembler - Processing method: testpkg.sub.S#s',
    '[INFO] jsii/assembler - Registering JSII class: testpkg.sub.S',
    '[TRACE] jsii/assembler - Leaving submodule: "<dir>/sub"',
    '[TRACE] jsii/assembler - Entering namespace: ns',
    '[TRACE] jsii/assembler - Processing class: ns.Inner',
    '[TRACE] jsii/assembler - Processing property: testpkg.ns.Inner#x',
    '[INFO] jsii/assembler - Registering JSII class: testpkg.ns.Inner',
    '[TRACE] jsii/assembler - Leaving namespace:  ns',
    '[TRACE] jsii/assembler - Processing class: .Base',
    '[TRACE] jsii/assembler - Hidden is marked "private", or is an unexported type declaration',
    '[DEBUG] jsii/assembler - Base class of testpkg.Base named Hidden is not exported, erasing it...',
    '[TRACE] jsii/assembler - Processing method: testpkg.Base#baseMethod',
    '[TRACE] jsii/assembler - Processing parameter: a',
    '[TRACE] jsii/assembler - Processing method: testpkg.Base#over',
    '[TRACE] jsii/assembler - Processing method: testpkg.Base#hid',
    '[TRACE] jsii/assembler - Processing method: testpkg.Base#over',
    '[TRACE] jsii/assembler - Dropping re-declaration of testpkg.Base#over',
    '[INFO] jsii/assembler - Registering JSII class: testpkg.Base',
    '[TRACE] jsii/assembler - Processing interface: .IFoo',
    '[TRACE] jsii/assembler - Processing property: testpkg.IFoo#a',
    '[TRACE] jsii/assembler - Processing method: testpkg.IFoo#foo',
    '[TRACE] jsii/assembler - Processing parameter: x',
    '[INFO] jsii/assembler - Registering JSII interface: testpkg.IFoo',
    '[TRACE] jsii/assembler - Processing enum: .Color',
    '[INFO] jsii/assembler - Registering JSII enum: testpkg.Color',
    '[TRACE] jsii/assembler - Processing enum: .ONLY',
    '[INFO] jsii/assembler - Registering JSII enum: testpkg.Single',
    '[TRACE] jsii/assembler - Processing class: .Greeter',
    '[TRACE] jsii/assembler - Processing property: testpkg.Greeter#a',
    '[TRACE] jsii/assembler - priv is marked "private", or is an unexported type declaration',
    '[TRACE] jsii/assembler - #hash is marked "private", or is an unexported type declaration',
    '[TRACE] jsii/assembler - Processing property: testpkg.Greeter#K',
    '[TRACE] jsii/assembler - Processing property: testpkg.Greeter#count',
    '[TRACE] jsii/assembler - Processing method: testpkg.Greeter#greet',
    '[TRACE] jsii/assembler - Processing parameter: who',
    '[TRACE] jsii/assembler - Processing parameter: n',
    '[TRACE] jsii/assembler - Processing method: testpkg.Greeter#foo',
    '[TRACE] jsii/assembler - Processing parameter: x',
    '[TRACE] jsii/assembler - Processing parameter: name',
    '[TRACE] jsii/assembler - Processing parameter: opt',
    '[TRACE] jsii/assembler - Processing property: testpkg.Greeter#name',
    '[INFO] jsii/assembler - Registering JSII class: testpkg.Greeter',
    '[TRACE] jsii/assembler - Processing class: .Locked',
    '[TRACE] jsii/assembler - __constructor is marked "private", or is an unexported type declaration',
    '[TRACE] jsii/assembler - Processing method: testpkg.Locked#create',
    '[INFO] jsii/assembler - Registering JSII class: testpkg.Locked',
    '[TRACE] jsii/assembler - Entering namespace: outer',
    '[TRACE] jsii/assembler - Entering namespace: outer.deeper',
    '[TRACE] jsii/assembler - Processing class: outer.deeper.D',
    '[TRACE] jsii/assembler - Processing method: testpkg.outer.deeper.D#d',
    '[INFO] jsii/assembler - Registering JSII class: testpkg.outer.deeper.D',
    '[TRACE] jsii/assembler - Leaving namespace:  outer.deeper',
    '[TRACE] jsii/assembler - Processing enum: outer.E1',
    '[INFO] jsii/assembler - Registering JSII enum: testpkg.outer.E1',
    '[TRACE] jsii/assembler - Leaving namespace:  outer',
    '[TRACE] jsii/assembler - Processing class: ._Internal',
    '[TRACE] jsii/assembler - Processing class: .WithNested',
    '[TRACE] jsii/assembler - Processing method: testpkg.WithNested#n',
    '[INFO] jsii/assembler - Registering JSII class: testpkg.WithNested',
    '[TRACE] jsii/assembler - Processing class: WithNested.Nested',
    '[TRACE] jsii/assembler - Processing method: testpkg.WithNested.Nested#m',
    '[INFO] jsii/assembler - Registering JSII class: testpkg.WithNested.Nested',
    '[TRACE] jsii/assembler - Emitting assembly: <dir>/.jsii',
  ]);
});

test('logs the registered types, and nothing else, at the info level', async () => {
  const lines = await record('info', SOURCE);
  expect(lines).toContain('[INFO] jsii/assembler - Registering JSII class: testpkg.Greeter');
  expect(lines.every((line) => line.startsWith('[INFO] jsii/assembler - Registering JSII '))).toBe(true);
});

test('says that the emit is skipped when the assembler reports an error', async () => {
  const lines = await record('debug', 'export interface Behavioral { m(): void; }', { captureDiagnostics: true });
  expect(lines).toEqual([
    '[INFO] jsii/assembler - Registering JSII interface: testpkg.Behavioral',
    '[DEBUG] jsii/assembler - Skipping emit due to errors.',
  ]);
});

test('logs a type exported twice under one name once', async () => {
  const lines = await record('info', {
    'index.ts': 'export { A } from "./a";\nexport * from "./a";',
    'a.ts': 'export class A { public readonly x = 1; }',
  });
  expect(lines).toEqual(['[INFO] jsii/assembler - Registering JSII class: testpkg.A']);
});
