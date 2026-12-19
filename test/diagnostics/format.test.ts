import * as fs from 'node:fs';

import { compileJsiiForTest } from '../../src';
import { makeCliProject, mockYargsToTrackParse, runCli } from '../cli-helpers';

jest.mock('yargs', () => mockYargsToTrackParse());

// How a diagnostic is shown: its category, the lines of code it points to with a squiggle under the range. The `jsii`
// CLI prints the diagnostics of a build without colors; `compileJsiiForTest` prints its errors with them.

const projects = new Array<string>();
afterEach(() => {
  for (const dir of projects.splice(0)) {
    fs.rmSync(dir, { force: true, recursive: true });
  }
  jest.restoreAllMocks();
});

/** What the CLI prints for a project with this index.ts. */
async function output(source: string, pkgJson: Record<string, unknown> = {}, ...args: string[]): Promise<string> {
  const dir = makeCliProject({ 'index.ts': source }, pkgJson);
  projects.push(dir);
  const result = await runCli(dir, ...args);
  return result.stdout + result.stderr;
}

/** What the CLI prints, with colors, as it does on a terminal. */
async function coloredOutput(source: string, pkgJson: Record<string, unknown> = {}): Promise<string> {
  const isTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
  try {
    return await output(source, pkgJson, '-vvv');
  } finally {
    if (isTTY) {
      Object.defineProperty(process.stdout, 'isTTY', isTTY);
    } else {
      delete (process.stdout as { isTTY?: boolean }).isTTY;
    }
  }
}

test('an error shows its code, the line it is on and a squiggle under the range', async () => {
  const out = await output('export class A {}\nexport const x: number = "text";\n');

  expect(out).toContain(
    [
      "index.ts:2:14 - error TS2322: Type 'string' is not assignable to type 'number'.",
      '',
      '2 export const x: number = "text";',
      '               ~',
      '',
    ].join('\n'),
  );
});

test('an error is shown in red by compileJsiiForTest', async () => {
  const printed = new Array<string>();
  jest.spyOn(console, 'error').mockImplementation((text) => printed.push(String(text)));

  await expect(async () => compileJsiiForTest('export class A {}\nexport const x: number = "text";\n')).rejects.toThrow(
    'There were compiler errors',
  );
  expect(printed).toEqual([expect.stringContaining('\u001b[91merror\u001b[0m')]);
});

test('a tab in the line is shown as a space', async () => {
  const out = await output('export class A {}\nexport const x:\tnumber = "text";\n');

  expect(out).toContain('2 export const x: number = "text";');
});

test('a range of more than five lines is shortened with an ellipsis', async () => {
  const properties = Array.from({ length: 10 }, (_, i) => `property${i}: number;`).join(' ');
  const values = Array.from({ length: 10 }, (_, i) => `  property${i}: ${i},`).join('\n');
  const out = await output(
    `export class A {}\nexport function f(_: { ${properties} missing: string }) { return 1; }\nexport const x = f({\n${values}\n});\n`,
  );

  expect(out).toContain('...');
  expect(out).toContain('\n  4   property0: 0,');
  expect(out).toContain('\n 13   property9: 9,');
  expect(out).not.toContain('property4: 4,');
});

test.each([
  ['warning', '93', 'JSII5018', 'export class Klass { public base(): void {} }', {}],
  // A needless `;` between the members of a class is reported as a message.
  ['message', '94', 'JSII9996', 'export class Klass {\n  ;\n}', {}],
  // No description in package.json.
  ['suggestion', '92', 'JSII0001', 'export class Klass {}', { description: undefined }],
])('a %s is shown in its color on a terminal', async (category, color, code, source, pkgJson) => {
  const out = await coloredOutput(source, pkgJson);

  expect(out).toContain(`\u001b[${color}m${category}\u001b[0m\u001b[90m ${code}`);
});
