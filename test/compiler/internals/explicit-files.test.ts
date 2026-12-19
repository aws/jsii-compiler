import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { makeProjectInfo } from './make-project-info';
import { Compiler } from '../../../src/compiler';

// `Compiler.emit` takes the source files to compile. The CLI and `compileJsiiForTest` never pass any (they compile the
// project), so only a direct call compiles a chosen file. test/negatives.test.ts used to do this for each of its files.

let sourceDir: string;

beforeEach(() => {
  sourceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsii-explicit-files-'));
  fs.writeFileSync(path.join(sourceDir, 'chosen.ts'), 'export class Chosen {}\n');
  fs.writeFileSync(path.join(sourceDir, 'other.ts'), 'export const x: number = "not compiled";\n');
  fs.writeFileSync(path.join(sourceDir, 'README.md'), '# Test package');
});

afterEach(() => {
  fs.rmSync(sourceDir, { recursive: true, force: true });
});

test('compiles only the given files, and lists them in the generated tsconfig', async () => {
  const result = await new Compiler({ projectInfo: makeProjectInfo(sourceDir, 'chosen.d.ts') }).emit(
    path.join(sourceDir, 'chosen.ts'),
  );

  expect(result.emitSkipped).toBe(false);
  const tsconfig = JSON.parse(fs.readFileSync(path.join(sourceDir, 'tsconfig.json'), 'utf-8'));
  expect(tsconfig.files).toEqual(['chosen.ts']);
  expect(tsconfig.include).toBeUndefined();
});

test('rejects explicit files together with a user-provided tsconfig', async () => {
  fs.writeFileSync(path.join(sourceDir, 'tsconfig.dev.json'), JSON.stringify({ compilerOptions: {} }));
  const compiler = new Compiler({
    projectInfo: makeProjectInfo(sourceDir, 'chosen.d.ts'),
    typeScriptConfig: 'tsconfig.dev.json',
  });

  await expect(async () => compiler.emit(path.join(sourceDir, 'chosen.ts'))).rejects.toThrow(
    'Explicit source files cannot be combined with a user-provided tsconfig',
  );
});
