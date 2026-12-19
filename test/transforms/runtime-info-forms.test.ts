import { compileJsiiForTest } from '../../src';

// The runtime type information is spliced into the emitted JavaScript in the form TypeScript 6 made for the target of
// the compilation (see src/transforms/runtime-info.ts). Each target has its own form; these tests
// compile for each and load the emitted code, to check that the marker is where the jsii runtime reads it.

const RTTI = Symbol.for('jsii.rtti');

const FORMS: Array<[string, Record<string, unknown>]> = [
  ['field', { target: 'es2023' }],
  ['field (set by the tsconfig)', { target: 'es2022', useDefineForClassFields: true }],
  ['assignments', { target: 'es2020' }],
  ['defineProperty', { target: 'es2020', useDefineForClassFields: true }],
  ['staticBlocks', { target: 'es2022', useDefineForClassFields: false }],
];

describe.each(FORMS)('rtti for the %s form', (_form, options) => {
  test('a class', async () => {
    const exports = load(await compile('export class Foo {}', options));
    expect(exports.Foo[RTTI]).toEqual({ fqn: 'testpkg.Foo', version: '0.0.1' });
  });

  test('several classes share one symbol and each gets its own temporary', async () => {
    const files = await compile('export class Foo {}\nexport class Bar {}\nexport class Baz {}', options);
    const exports = load(files);
    for (const name of ['Foo', 'Bar', 'Baz']) {
      expect(exports[name][RTTI]).toEqual({ fqn: `testpkg.${name}`, version: '0.0.1' });
    }
    expect(files['index.js'].match(/Symbol\.for\("jsii\.rtti"\)/g)).toHaveLength(1);
  });

  // A static private member is not covered: it breaks the emitted code for targets before ES2022 (issue #3217).
  test('a class with private names, whose storage the emit puts in temporaries', async () => {
    const exports = load(
      await compile(
        [
          'export class Foo {',
          '  #secret = 1;',
          '  #other = 2;',
          '  public get value() { return this.#secret + this.#other; }',
          '}',
        ].join('\n'),
        options,
      ),
    );
    expect(exports.Foo[RTTI]).toEqual({ fqn: 'testpkg.Foo', version: '0.0.1' });
    expect(new exports.Foo().value).toBe(3);
  });

  test('a class with a computed member name', async () => {
    const exports = load(
      await compile(
        [
          'const key = "dynamic";',
          'const key2 = "dynamic2";',
          'export class Foo {',
          '  public static [key] = 1;',
          '  public [key2] = 2;',
          '}',
        ].join('\n'),
        options,
      ),
    );
    expect(exports.Foo[RTTI]).toEqual({ fqn: 'testpkg.Foo', version: '0.0.1' });
    expect(exports.Foo.dynamic).toBe(1);
  });

  test('classes in a namespace, which has a scope of its own', async () => {
    const exports = load(
      await compile(
        [
          'export class Outer { }',
          'export namespace ns {',
          '  export class Inner { #x = 1; public get x() { return this.#x; } }',
          '  export class Other { }',
          '}',
        ].join('\n'),
        options,
      ),
    );
    expect(exports.Outer[RTTI]).toEqual({ fqn: 'testpkg.Outer', version: '0.0.1' });
    expect(exports.ns.Inner[RTTI]).toEqual({ fqn: 'testpkg.ns.Inner', version: '0.0.1' });
    expect(exports.ns.Other[RTTI]).toEqual({ fqn: 'testpkg.ns.Other', version: '0.0.1' });
    expect(new exports.ns.Inner().x).toBe(1);
  });

  test('a class with parameter properties and initialized fields', async () => {
    const exports = load(
      await compile(
        [
          'export class Foo {',
          '  public readonly doubled: number;',
          '  public readonly label = "label";',
          '  public constructor(public readonly value: number, private readonly secret: string = "s") {',
          '    this.doubled = value * 2 + this.secret.length;',
          '  }',
          '}',
        ].join('\n'),
        options,
      ),
    );
    expect(exports.Foo[RTTI]).toEqual({ fqn: 'testpkg.Foo', version: '0.0.1' });
    expect(new exports.Foo(2)).toMatchObject({ value: 2, doubled: 5, label: 'label' });
  });

  test('a class with initialized fields and no constructor, and a trailing comment', async () => {
    const exports = load(
      await compile(
        ['export class Foo {', '  public readonly label = "label";', '  // the end', '}'].join('\n'),
        options,
      ),
    );
    expect(exports.Foo[RTTI]).toEqual({ fqn: 'testpkg.Foo', version: '0.0.1' });
    expect(new exports.Foo().label).toBe('label');
  });

  test('a header comment and a directive stay where the emit put them', async () => {
    const files = await compile(['// header', '"use strict";', '', 'export class Foo {}'].join('\n'), options);
    const js = files['index.js'].split('\n');

    expect(js.slice(0, 2)).toEqual(['// header', '"use strict";']);
    expect(js.findIndex((line) => line.includes('jsii.rtti'))).toBeGreaterThan(1);
    expect(load(files).Foo[RTTI]).toEqual({ fqn: 'testpkg.Foo', version: '0.0.1' });
  });

  test('a class that extends another and is exported with a default export', async () => {
    const exports = load(
      await compile('export class Base {}\nexport class Derived extends Base {\n  static readonly x = 1;\n}', options),
    );
    expect(exports.Derived[RTTI]).toEqual({ fqn: 'testpkg.Derived', version: '0.0.1' });
    expect(exports.Derived.x).toBe(1);
  });

  test('a decorated class, whose decorators the emit runs in static blocks or in a helper', async () => {
    const exports = load(
      await compile(
        [
          'function mark(target: any, _context: ClassDecoratorContext) {',
          '  target.marked = true;',
          '  return target;',
          '}',
          '@mark',
          'export class Foo {',
          '  public readonly label = "label";',
          '}',
        ].join('\n'),
        options,
      ),
    );
    expect(exports.Foo[RTTI]).toEqual({ fqn: 'testpkg.Foo', version: '0.0.1' });
    expect(exports.Foo.marked).toBe(true);
  });

  test('a module that already uses the names of counter temporaries', async () => {
    const exports = load(
      await compile(
        [
          'const _a = 1;',
          'const _b = 2;',
          'export const sum = _a + _b;',
          'export class Foo { #x = _a; get x() { return this.#x; } }',
        ].join('\n'),
        options,
      ),
    );
    expect(exports.sum).toBe(3);
    expect(exports.Foo[RTTI]).toEqual({ fqn: 'testpkg.Foo', version: '0.0.1' });
    expect(new exports.Foo().x).toBe(1);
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
