import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { loadTypeScriptApi } from '../../../src/compiler-host';
import { DiagnosticCategory } from '../../../src/diagnostic';
import { compileJsiiForTest, TestWorkspace } from '../../../src/helpers';

// On a case-insensitive file system (macOS), TypeScript 7 gives declaration paths in lower case. A dependency that is
// linked into node_modules from a directory with capitals, as in a monorepo, must still be found. The TypeScript 7
// client is told the file system is case-insensitive, so this runs on Linux too.
describe('a dependency linked from a directory with capitals, on a case-insensitive file system', () => {
  const ts = loadTypeScriptApi() as { API: new (options: object) => unknown };
  const RealAPI = ts.API;
  const savedTmpDir = process.env.TMPDIR;
  let tmpRoot: string;

  beforeEach(() => {
    ts.API = class extends (RealAPI as any) {
      public constructor(options: object) {
        super({ ...options, useCaseSensitiveFileNames: false });
      }
    };
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jsii-Case-'));
    process.env.TMPDIR = tmpRoot;
  });

  afterEach(() => {
    ts.API = RealAPI;
    process.env.TMPDIR = savedTmpDir;
    fs.rmSync(tmpRoot, { force: true, recursive: true });
  });

  test('is the dependency of a base interface', async () => {
    const errors = await TestWorkspace.withWorkspace(async (ws) => {
      ws.addDependency(await compileJsiiForTest('export interface IBase {}', { packageJson: { name: 'dependency' } }));
      const linked = ws.dependencyDir('dependency');
      const real = path.join(ws.rootDirectory, 'Packages', 'dependency');
      fs.mkdirSync(path.dirname(real));
      fs.renameSync(linked, real);
      fs.symlinkSync(real, linked, 'dir');

      const result = await compileJsiiForTest(
        "import { IBase } from 'dependency';\nexport interface ILocal extends IBase {}",
        {
          compilationDirectory: ws.rootDirectory,
          packageJson: { dependencies: { dependency: '0.0.1' } },
          captureDiagnostics: true,
        },
      );
      return result.diagnostics
        .filter((d) => d.category === DiagnosticCategory.Error)
        .map((d) => `${d.messageText}`.split('\n')[0]);
    });
    expect(errors).toEqual([]);
  });
});
