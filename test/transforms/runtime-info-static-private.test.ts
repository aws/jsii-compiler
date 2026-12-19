import { compileJsiiForTest } from '../../src';

// Before ES2022 (and with `useDefineForClassFields: false`), the rtti temporary is named together with the emit's
// own temporaries. A static private member makes the emit alias the class (`_a = Foo`) and declare temporaries in the
// methods that use it (`var _b, _c;`), which must not shadow the alias (issue #3217).

const RTTI = Symbol.for('jsii.rtti');

const FORMS: Array<[string, Record<string, unknown>]> = [
  ['assignments', { target: 'es2020' }],
  ['defineProperty', { target: 'es2020', useDefineForClassFields: true }],
  ['staticBlocks', { target: 'es2022', useDefineForClassFields: false }],
];

describe.each(FORMS)('static private members with the %s form', (_form, options) => {
  test('a class that uses a static private member in a method', async () => {
    const { Foo } = load(
      await compile(
        [
          'export class Foo {',
          '  #secret = 1;',
          '  static #count = 0;',
          '  public static next() { return ++Foo.#count; }',
          '  public peek() { return this.#secret; }',
          '}',
        ].join('\n'),
        options,
      ),
    );
    expect(Foo[RTTI]).toEqual({ fqn: 'testpkg.Foo', version: '0.0.1' });
    expect(Foo.next()).toBe(1);
    expect(Foo.next()).toBe(2);
    expect(new Foo().peek()).toBe(1);
  });

  test('two classes with static private members, methods and accessors', async () => {
    const { A, B } = load(
      await compile(
        [
          'export class A {',
          '  static #a = 1;',
          '  static #m() { return 10; }',
          '  public static next() { return A.#a++ + A.#m(); }',
          '}',
          'export class B {',
          '  static #b = 2;',
          '  #c = 3;',
          '  public constructor() { B.#b++; }',
          '  public static get b() { return B.#b; }',
          '  public get sum() { return B.#b + this.#c; }',
          '}',
        ].join('\n'),
        options,
      ),
    );
    expect(A[RTTI]).toEqual({ fqn: 'testpkg.A', version: '0.0.1' });
    expect(B[RTTI]).toEqual({ fqn: 'testpkg.B', version: '0.0.1' });
    expect(A.next()).toBe(11);
    expect(A.next()).toBe(12);
    expect(new B().sum).toBe(6);
    expect(B.b).toBe(3);
  });
});

async function compile(source: string, options: Record<string, unknown>): Promise<Record<string, string>> {
  return (
    await compileJsiiForTest(
      {
        'index.ts': source,
        'tsconfig.json': JSON.stringify({
          compilerOptions: {
            alwaysStrict: true,
            declaration: true,
            lib: ['es2020'],
            module: 'commonjs',
            newLine: 'lf',
            noEmitOnError: true,
            strict: true,
            outDir: '.',
            ...options,
          },
          include: ['**/*.ts'],
          exclude: ['node_modules'],
        }),
      },
      undefined,
      { typeScriptConfig: 'tsconfig.json', validateTypeScriptConfig: 'off' as any },
    )
  ).files;
}

/** Evaluate an emitted CommonJS file and return its `exports`. */
function load(files: Record<string, string>, fileName = 'index.js'): any {
  const exports: any = {};
  const module = { exports };
  // eslint-disable-next-line @typescript-eslint/no-implied-eval, @typescript-eslint/no-require-imports
  new Function('exports', 'require', 'module', files[fileName])(exports, require, module);
  return module.exports;
}
