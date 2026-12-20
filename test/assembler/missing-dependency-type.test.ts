import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { compileJsiiForTest, TestWorkspace } from '../../src/helpers';

// A dependency whose assembly does not have a type its declarations export. The assembly of a dependency is trusted
// input, so this only happens with a broken one; the diagnostics are those of main.
describe('a type missing from the assembly of a dependency', () => {
  const diagnosticsOf = async (source: string) =>
    TestWorkspace.withWorkspace(async (ws) => {
      ws.addDependency(
        await compileJsiiForTest('export interface IFoo {}\nexport interface IBar {}', {
          packageJson: { name: 'dependency' },
        }),
      );
      const file = join(ws.dependencyDir('dependency'), '.jsii');
      const assembly = JSON.parse(readFileSync(file, 'utf-8'));
      delete assembly.types['dependency.IBar'];
      writeFileSync(file, JSON.stringify(assembly));

      const result = await compileJsiiForTest(source, {
        compilationDirectory: ws.rootDirectory,
        packageJson: { dependencies: { dependency: '0.0.1' } },
        captureDiagnostics: true,
      });
      return result.diagnostics
        .filter((d) => [5, 3002, 9002].includes((d as { jsiiCode?: number }).jsiiCode ?? 0))
        .map((d) => {
          const where = d.file == null ? 'none' : d.file.fileName.includes('node_modules') ? 'dependency' : 'local';
          return `JSII${(d as { jsiiCode?: number }).jsiiCode} (${where}) ${`${d.messageText}`.split('\n')[0]}`;
        });
    });

  test.each([
    ['an interface extends it', "import { IBar } from 'dependency';\nexport interface ILocal extends IBar {}"],
    ['a class implements it', "import { IBar } from 'dependency';\nexport class Local implements IBar {}"],
  ])('is reported as a base interface, without a location in the dependency, when %s', async (_, source) => {
    expect(await diagnosticsOf(source)).toEqual([
      expect.stringMatching(/^JSII5 \(none\) The type "dependency.IBar" is exposed/),
      expect.stringMatching(/^JSII3002 \(none\) Type "dependency.IBar" cannot be used as a base interface because/),
      expect.stringMatching(/^JSII9002 \(none\) Type "dependency.IBar" is part of the public API/),
      expect.stringMatching(/^JSII5 \(local\) The type "dependency.IBar" is exposed/),
      expect.stringMatching(/^JSII9002 \(local\) Type "dependency.IBar" is part of the public API/),
    ]);
  });
});
