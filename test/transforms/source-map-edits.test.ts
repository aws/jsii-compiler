import { compileJsiiForTest } from '../../src';

// The rtti is spliced into the emitted `.js`, and the source map of the file is edited to match. These tests compile a
// project with each kind of source map and check that the map still points each line of the edited file to the line of
// the source it comes from.

async function compile(source: string, compilerOptions: Record<string, unknown>): Promise<Record<string, string>> {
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
            target: 'es2022',
            ...compilerOptions,
          },
          include: ['**/*.ts'],
          exclude: ['node_modules'],
        }),
        // Listed so that the helper returns the file the compiler writes over it.
        'index.js.map': '{}',
      },
      undefined,
      { typeScriptConfig: 'tsconfig.json', validateTypeScriptConfig: 'off' as any },
    )
  ).files;
}

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** The source line (0-based) the first segment of each generated line points to; `undefined` for a line without one. */
function sourceLines(mappings: string): Array<number | undefined> {
  let sourceLine = 0;
  return mappings.split(';').map((line) => {
    const first = line.split(',')[0];
    if (first === '') {
      return undefined;
    }
    // A segment is a list of variable length quantities: [generated column, source, source line, source column, ...]
    const values: number[] = [];
    let value = 0;
    let shift = 0;
    for (const char of first) {
      const digit = BASE64.indexOf(char);
      value += (digit & 31) << shift;
      if (digit & 32) {
        shift += 5;
      } else {
        values.push(value & 1 ? -(value >> 1) : value >> 1);
        value = 0;
        shift = 0;
      }
    }
    sourceLine += values[2] ?? 0;
    return sourceLine;
  });
}

/** The source line each line of `js` that holds `text` points to, according to the map. */
function pointsTo(js: string, mappings: string, text: string): number | undefined {
  const lines = js.split('\n');
  return sourceLines(mappings)[lines.findIndex((line) => line.includes(text))];
}

const SOURCE = 'export class Foo {\n  public readonly label = "label";\n  // the end\n}\n';

test('the source map file of the emitted file is updated', async () => {
  const files = await compile(SOURCE, { sourceMap: true });

  expect(files['index.js']).toContain('jsii.rtti');
  expect(files['index.js']).toMatch(/\/\/# sourceMappingURL=index\.js\.map\n?$/);
  const map = JSON.parse(files['index.js.map']);
  expect(map.sources).toEqual(['index.ts']);
  expect(pointsTo(files['index.js'], map.mappings, 'class Foo')).toBe(0);
});

test('the inline source map is updated', async () => {
  const files = await compile(SOURCE, { inlineSourceMap: true });

  const [js, url] = files['index.js'].split('//# sourceMappingURL=data:application/json;base64,');
  expect(js).toContain('jsii.rtti');
  const map = JSON.parse(Buffer.from(url.trim(), 'base64').toString('utf-8'));
  expect(pointsTo(js, map.mappings, 'class Foo')).toBe(0);
});

test('a file without a source map is edited as it is', async () => {
  const files = await compile(SOURCE, { sourceMap: false });

  expect(files['index.js']).toContain('jsii.rtti');
  expect(files['index.js']).not.toContain('sourceMappingURL');
});

test.each([
  ['assignments', { target: 'es2020' }],
  ['static blocks', { target: 'es2022', useDefineForClassFields: false }],
])('the comments before the closing brace are kept and the map follows (%s form)', async (_form, options) => {
  const files = await compile(SOURCE, { sourceMap: true, ...options });

  expect(files['index.js']).toContain('jsii.rtti');
  expect(files['index.js']).toContain('// the end');
  expect(pointsTo(files['index.js'], JSON.parse(files['index.js.map']).mappings, 'class Foo')).toBe(0);
});
