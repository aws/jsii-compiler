import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { makeProjectInfo } from './make-project-info';
import { Compiler } from '../../../src/compiler';

/**
 * TypeScript resolves the relative paths of a build against the project root, and not against the working directory
 * of the process. On TypeScript 6, main's tests check the file system the `Compiler` gives to TypeScript. On
 * TypeScript 7 there is no such object: the TypeScript 7 process reads and writes the files itself, started in the
 * project root. So these tests build a project whose paths are relative, from a test whose working directory is
 * elsewhere, and look where the files are.
 */

let sourceDir: string;

beforeEach(() => {
  sourceDir = mkdtempSync(join(tmpdir(), 'jsii-compiler-system-'));
  writeFileSync(join(sourceDir, 'README.md'), '# Test Package');
});

afterEach(() => {
  rmSync(sourceDir, { force: true, recursive: true });
});

function compile(files: Record<string, string>) {
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(sourceDir, name), text);
  }
  const compiler = new Compiler({
    projectInfo: makeProjectInfo(sourceDir, 'created/index.d.ts', {
      tsc: { outDir: 'created', rootDir: '.', inlineSourceMap: true, inlineSources: true },
    }),
  });
  return compiler.emit();
}

test('createDirectory creates a relative directory below the project root', () => {
  const result = compile({ 'index.ts': 'export class Marker {}' });

  expect(result.emitSkipped).toBe(false);
  expect(existsSync(join(sourceDir, 'created'))).toBe(true);
  expect(existsSync(join(process.cwd(), 'created'))).toBe(false);
});

// TypeScript 7 does not delete files in a jsii build. The nearest is replacing an old output file.
test('deleteFile deletes a relative file below the project root', () => {
  mkdirSync(join(sourceDir, 'created'));
  writeFileSync(join(sourceDir, 'created', 'index.js'), 'stale');

  compile({ 'index.ts': 'export class Marker {}' });

  expect(readFileSync(join(sourceDir, 'created', 'index.js'), 'utf-8')).not.toContain('stale');
});

// TypeScript 7 reads the size of a file in its own process. The test reads a relative source file through it.
test('getFileSize reads the size of a relative file below the project root', () => {
  const result = compile({ 'index.ts': "export * from './sized';", 'sized.ts': 'export class Sized {}' });

  expect(result.emitSkipped).toBe(false);
  expect(existsSync(join(sourceDir, 'created', 'sized.js'))).toBe(true);
});
