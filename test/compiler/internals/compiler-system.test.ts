import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as ts from 'typescript';

import { makeProjectInfo } from './make-project-info';
import { Compiler } from '../../../src/compiler';

/**
 * The `Compiler` gives TypeScript a file system that resolves relative paths against the project root, and not against
 * the working directory of the process. Watch mode of TypeScript 6 only calls `createDirectory`, `deleteFile` and
 * `getFileSize` of that file system from tools that jsii does not run (the language service and `tsc --build`), so
 * these tests call the file system of the compiler directly.
 */

let sourceDir: string;
let system: Pick<Required<ts.System>, 'createDirectory' | 'deleteFile' | 'getFileSize'>;

beforeEach(() => {
  sourceDir = mkdtempSync(join(tmpdir(), 'jsii-compiler-system-'));
  const compiler = new Compiler({ projectInfo: makeProjectInfo(sourceDir, 'index.d.ts') });
  // `system` is private, and used to compile.
  system = (compiler as unknown as { system: typeof system }).system;
});

afterEach(() => {
  rmSync(sourceDir, { force: true, recursive: true });
});

test('createDirectory creates a relative directory below the project root', () => {
  system.createDirectory('created');

  expect(existsSync(join(sourceDir, 'created'))).toBe(true);
  expect(existsSync(join(process.cwd(), 'created'))).toBe(false);
});

test('deleteFile deletes a relative file below the project root', () => {
  writeFileSync(join(sourceDir, 'doomed.txt'), 'bye');

  system.deleteFile('doomed.txt');

  expect(existsSync(join(sourceDir, 'doomed.txt'))).toBe(false);
});

test('getFileSize reads the size of a relative file below the project root', () => {
  writeFileSync(join(sourceDir, 'sized.txt'), '12345');

  expect(system.getFileSize('sized.txt')).toBe(5);
});
