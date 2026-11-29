import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { Diagnostic, DiagnosticCategory } from '../../../src/diagnostic';
import { compileJsiiForTest } from '../../../src/helpers';
import { formatDiagnostic } from '../../../src/utils';

// How a diagnostic is shown: its category in its color, the lines of code it points to with a squiggle under the range,
// and the nested messages of a chain. The tests compile a small project and format the diagnostics it reports.
// (The CLI strips the colors; the formatter itself, which the compiler's helpers print as it is, keeps them.)

// eslint-disable-next-line no-control-regex
const plain = (text: string) => text.replace(/\u001b\[\d+m/g, '');

/** Compile a project, and format the diagnostics it reports. */
function format(source: string | { 'index.ts': string; [name: string]: string }, packageJson?: object): string[] {
  const result = compileJsiiForTest(source, { captureDiagnostics: true, ...(packageJson ? { packageJson } : {}) });
  return result.diagnostics.map((d) => formatDiagnostic(d as Diagnostic, process.cwd()));
}

/** The first error of a project that fails. */
function firstError(source: string | { 'index.ts': string; [name: string]: string }): string {
  const result = compileJsiiForTest(source, { captureDiagnostics: true });
  const error = result.diagnostics.find((d) => d.category === DiagnosticCategory.Error)!;
  return formatDiagnostic(error as Diagnostic, path.dirname(error.file!.fileName));
}

test('an error shows its code, the line it is on and a squiggle under the range, in red', () => {
  const error = firstError('export class A {}\nexport const x: number = "text";\n');

  expect(error).toContain('\u001b[91merror');
  expect(plain(error)).toBe(
    [
      "index.ts:2:14 - error TS2322: Type 'string' is not assignable to type 'number'.",
      '',
      '2 export const x: number = "text";',
      '               ~',
      '',
    ].join('\n'),
  );
});

test('a tab in the line is shown as a space', () => {
  const error = firstError('export class A {}\nexport const x:\tnumber = "text";\n');

  expect(plain(error)).toContain('2 export const x: number = "text";');
});

// Direct: the diagnostics the compiler reads from TypeScript 7 have no chain of messages, so no project makes one.
test('the nested messages of a chain are indented, one level for each step', () => {
  const text = formatDiagnostic(
    {
      category: DiagnosticCategory.Error,
      code: 2416,
      messageText: {
        category: DiagnosticCategory.Error,
        code: 2416,
        messageText: 'top',
        next: [
          {
            category: DiagnosticCategory.Error,
            code: 1,
            messageText: 'one',
            next: [{ category: DiagnosticCategory.Error, code: 2, messageText: 'deeper' }],
          },
          { category: DiagnosticCategory.Error, code: 3, messageText: 'two' },
        ],
      },
      file: undefined,
      start: undefined,
      length: undefined,
    },
    process.cwd(),
  );

  expect(plain(text)).toBe('error TS2416: top\n  one\n    deeper\n  two\n');
});

test('a range of more than five lines is shortened with an ellipsis', () => {
  const properties = Array.from({ length: 10 }, (_, i) => `property${i}: number;`).join(' ');
  const values = Array.from({ length: 10 }, (_, i) => `  property${i}: ${i},`).join('\n');
  const error = firstError(
    `export class A {}\nexport function f(_: { ${properties} missing: string }) { return 1; }\nexport const x = f({\n${values}\n});\n`,
  );

  const text = plain(error);
  expect(text).toContain('...');
  expect(text).toContain('\n  4   property0: 0,');
  expect(text).toContain('\n 13   property9: 9,');
  expect(text).not.toContain('property4: 4,');
});

test('a warning is shown in yellow', () => {
  const diagnostics = format('export class Klass { public base(): void {} }');

  const warning = diagnostics.find((text) => plain(text).includes('JSII5018'))!;
  expect(warning).toContain('\u001b[93mwarning');
});

test('a suggestion is shown in green', () => {
  const diagnostics = format('export class Klass {}', { description: undefined, homepage: undefined });

  const suggestion = diagnostics.find((text) => plain(text).includes('JSII0001'))!;
  expect(suggestion).toContain('\u001b[92msuggestion');
});

// Direct: no project makes a diagnostic of the message category, the one that gets the default color.
test('a message is shown in blue', () => {
  const text = formatDiagnostic(
    {
      category: DiagnosticCategory.Message,
      code: 1,
      messageText: 'something happened',
      file: undefined,
      start: undefined,
      length: undefined,
    },
    process.cwd(),
  );

  expect(text).toContain('\u001b[94mmessage');
});

// Direct: a diagnostic that points into a file that is gone (or has no text) cannot be made by compiling a project.
test('only the location is shown when the file cannot be read', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsii-diagnostic-'));
  try {
    const text = formatDiagnostic(
      {
        category: DiagnosticCategory.Error,
        code: 1234,
        messageText: 'something happened',
        file: { fileName: path.join(dir, 'missing.ts') },
        start: 0,
        length: 1,
      },
      dir,
    );

    expect(plain(text)).toBe('missing.ts - error TS1234: something happened\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
