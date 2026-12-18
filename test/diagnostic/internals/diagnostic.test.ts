import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { DiagnosticCategory } from '../../../src/diagnostic';
import { formatDiagnostic } from '../../../src/utils';

// What a build cannot show of the formatter: the other cases of how a diagnostic is shown are in
// test/diagnostics/format.test.ts, through the CLI.

// eslint-disable-next-line no-control-regex
const plain = (text: string) => text.replace(/\u001b\[\d+m/g, '');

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
