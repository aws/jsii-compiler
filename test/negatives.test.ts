import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { mockYargsToTrackParse, runCli } from './cli-helpers';

jest.mock('yargs', () => mockYargsToTrackParse());

// Each `neg.*.ts` file of test/negatives is a project that the `jsii` CLI must refuse to build. The test builds it in
// a project of its own, with the files of test/negatives it imports, and compares the errors and warnings the CLI
// prints with the snapshot.

const SOURCE_DIR = path.join(__dirname, 'negatives');

/** The files of test/negatives that a negative test can import, by the specifier it imports them with. */
const SUPPORT_FILES: Record<string, string[]> = {
  './_unexported': ['_unexported.ts'],
  './mylib': ['mylib.d.ts'],
  './namespaced': ['namespaced/index.ts'],
};

expect.addSnapshotSerializer({
  test: (val) => typeof val === 'string',
  serialize: (val: string) => val,
});

for (const source of fs.readdirSync(SOURCE_DIR)) {
  if (!source.startsWith('neg.') || !source.endsWith('.ts') || source.endsWith('.d.ts')) {
    continue;
  }
  const filePath = path.join(SOURCE_DIR, source);
  test(
    source.replace(/neg\.(.+)\.ts/, '$1'),
    async () => {
      const text = fs.readFileSync(filePath, 'utf-8');
      const args = [
        ...(text.split('\n').some((line) => line.startsWith('///!STRICT!')) ? ['--fail-on-warnings'] : []),
        ...(text.split('\n').some((line) => line.startsWith('///!STRIP_DEPRECATED!')) ? ['--strip-deprecated'] : []),
      ];

      const projectRoot = makeProject(source, text);
      try {
        const result = await runCli(projectRoot, ...args);

        expect(result.exitCode).toBe(1);
        expect(diagnosticsOf(result.stdout)).toMatchSnapshot();
      } finally {
        fs.rmSync(projectRoot, { force: true, recursive: true });
      }
    },
    50000,
  );
}

/** A project whose entry point is the negative test `source`, with the files of test/negatives it imports. */
function makeProject(source: string, text: string): string {
  const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jsii-negative-')));
  const outDir = '.build';
  const files = ['Readme.md', source];
  for (const [specifier, supportFiles] of Object.entries(SUPPORT_FILES)) {
    if (text.includes(`'${specifier}'`)) {
      files.push(...supportFiles);
    }
  }
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(projectRoot, file)), { recursive: true });
    fs.copyFileSync(path.join(SOURCE_DIR, file), path.join(projectRoot, file));
  }
  fs.writeFileSync(
    path.join(projectRoot, 'package.json'),
    JSON.stringify({
      // That's what package.json would tell if we look up...
      name: 'jsii',
      version: '0.0.1',
      license: 'Apache-2.0',
      author: { name: 'John Doe' },
      repository: { type: 'git', url: 'https://github.com/aws/jsii.git' },
      types: path.join(outDir, source.replace(/\.ts$/, '.d.ts')),
      main: path.join(outDir, source.replace(/\.ts$/, '.js')),
      jsii: { versionFormat: 'short', tsc: { outDir } },
    }),
  );
  return projectRoot;
}

/**
 * The errors and warnings in the output of the CLI, sorted, as the snapshot has them. Each one starts on a line of its
 * own with its location and category, or with its category when it has no location. The summary comes after them.
 */
function diagnosticsOf(stdout: string): string {
  const [diagnostics] = stdout.split(/^(?:✨|❌) /m);
  return (
    diagnostics
      .split(/^(?=(?:\S+ - )?(?:error|warning) (?:TS|JSII)\d+: )/m)
      .filter((d) => d.trim() !== '')
      // The snapshot was sorted on the colored text, where a color code follows the file name, the line and the column.
      .map((d) => ({ d, key: d.replace(/^([^\s:]+):(\d+):(\d+)/, '$1\u001b:$2\u001b:$3\u001b') }))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      .map(({ d }) => `${d.trim()}\n`)
      .join('\n')
  );
}
