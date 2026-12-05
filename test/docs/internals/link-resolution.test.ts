import { compileJsiiForTest } from '../../../src/helpers';

// A `{@link}` keeps its text when the name it points to resolves, and gets a space before the closing brace when it
// does not (or when it names a member with `#`): that is how the classic compiler rendered it, and main still does.
// Names are resolved in the scope of the documented declaration: types, namespaces, members (through `.`) and, for
// a bare name, the members of the class or interface that is documented.

const SOURCE = {
  'index.ts':
    "import * as Alias from './aliased';\nexport * as ns from './aliased';\nexport enum Color { RED, GREEN }\nexport class Foo {\n  public static make(): Foo { return new Foo(); }\n  public readonly value = 1;\n  public run(): void { /* run */ }\n}\n/** See {@link Foo}. */\nexport class L0 { public readonly value = 1; public run(): void { /* run */ } public static make(): void { /* make */ } }\n/** See {@link Foo.make}. */\nexport class L1 { public readonly value = 1; public run(): void { /* run */ } public static make(): void { /* make */ } }\n/** See {@link Foo.value}. */\nexport class L2 { public readonly value = 1; public run(): void { /* run */ } public static make(): void { /* make */ } }\n/** See {@link Foo.run}. */\nexport class L3 { public readonly value = 1; public run(): void { /* run */ } public static make(): void { /* make */ } }\n/** See {@link Foo#value}. */\nexport class L4 { public readonly value = 1; public run(): void { /* run */ } public static make(): void { /* make */ } }\n/** See {@link ns.Inner}. */\nexport class L5 { public readonly value = 1; public run(): void { /* run */ } public static make(): void { /* make */ } }\n/** See {@link ns.Inner.go}. */\nexport class L6 { public readonly value = 1; public run(): void { /* run */ } public static make(): void { /* make */ } }\n/** See {@link ns.Missing}. */\nexport class L7 { public readonly value = 1; public run(): void { /* run */ } public static make(): void { /* make */ } }\n/** See {@link Foo.Missing}. */\nexport class L8 { public readonly value = 1; public run(): void { /* run */ } public static make(): void { /* make */ } }\n/** See {@link Nope}. */\nexport class L9 { public readonly value = 1; public run(): void { /* run */ } public static make(): void { /* make */ } }\n/** See {@link Nope.x}. */\nexport class L10 { public readonly value = 1; public run(): void { /* run */ } public static make(): void { /* make */ } }\n/** See {@link run}. */\nexport class L11 { public readonly value = 1; public run(): void { /* run */ } public static make(): void { /* make */ } }\n/** See {@link value}. */\nexport class L12 { public readonly value = 1; public run(): void { /* run */ } public static make(): void { /* make */ } }\n/** See {@link make}. */\nexport class L13 { public readonly value = 1; public run(): void { /* run */ } public static make(): void { /* make */ } }\n/** See {@link Color.RED}. */\nexport class L14 { public readonly value = 1; public run(): void { /* run */ } public static make(): void { /* make */ } }\n/** See {@link Color.PURPLE}. */\nexport class L15 { public readonly value = 1; public run(): void { /* run */ } public static make(): void { /* make */ } }\n/** See {@link Alias.Inner}. */\nexport class L16 { public readonly value = 1; public run(): void { /* run */ } public static make(): void { /* make */ } }\n/** See {@link https://x.dev}. */\nexport class L17 { public readonly value = 1; public run(): void { /* run */ } public static make(): void { /* make */ } }\n/** See {@link Foo | the foo}. */\nexport class L18 { public readonly value = 1; public run(): void { /* run */ } public static make(): void { /* make */ } }\n/** See {@link ns.Inner | inner}. */\nexport class L19 { public readonly value = 1; public run(): void { /* run */ } public static make(): void { /* make */ } }\n/** See {@link Nope | label}. */\nexport class L20 { public readonly value = 1; public run(): void { /* run */ } public static make(): void { /* make */ } }\n/** Inside {@link run} and {@link value} and {@link make}. */\nexport interface IMember { run(): void; readonly value: number; }\n",
  'aliased.ts': 'export class Inner { public go(): void { /* go */ } }\n',
};

const assembly = compileJsiiForTest(SOURCE).assembly;

test.each<[number, string, string]>([
  [0, 'Foo', 'See {@link Foo}.'],
  [1, 'Foo.make', 'See {@link Foo.make}.'],
  [2, 'Foo.value', 'See {@link Foo.value}.'],
  [3, 'Foo.run', 'See {@link Foo.run}.'],
  [4, 'Foo#value', 'See {@link Foo#value }.'],
  [5, 'ns.Inner', 'See {@link ns.Inner }.'],
  [6, 'ns.Inner.go', 'See {@link ns.Inner.go }.'],
  [7, 'ns.Missing', 'See {@link ns.Missing }.'],
  [8, 'Foo.Missing', 'See {@link Foo.Missing }.'],
  [9, 'Nope', 'See {@link Nope }.'],
  [10, 'Nope.x', 'See {@link Nope.x }.'],
  [11, 'run', 'See {@link run}.'],
  [12, 'value', 'See {@link value}.'],
  [13, 'make', 'See {@link make}.'],
  [14, 'Color.RED', 'See {@link Color.RED}.'],
  [15, 'Color.PURPLE', 'See {@link Color.PURPLE }.'],
  [16, 'Alias.Inner', 'See {@link Alias.Inner}.'],
  [17, 'https://x.dev', 'See {@link https://x.dev}.'],
  [18, 'Foo | the foo', 'See {@link Foo | the foo}.'],
  [19, 'ns.Inner | inner', 'See {@link ns.Inner | inner}.'],
  [20, 'Nope | label', 'See {@link Nope | label}.'],
])('{@link %s}', (index, _link, summary) => {
  expect(assembly.types![`testpkg.L${index}`].docs?.summary).toBe(summary);
});

test('a bare name that is a member of the documented interface', () => {
  expect(assembly.types!['testpkg.IMember'].docs?.summary).toBe(
    'Inside {@link run} and {@link value} and {@link make }.',
  );
});
