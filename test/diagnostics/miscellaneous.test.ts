import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { TestWorkspace, compileJsiiForTest } from '../../src/helpers';
import { compileJsiiForDiagnostics } from '../compiler-helpers';

describe('JSII9000 miscellaneous/unknown-module', () => {
  test('is reported when a type comes from a module that is not a declared dependency', async () =>
    TestWorkspace.withWorkspace(async (ws) => {
      ws.addDependency(await compileJsiiForTest('export class Foreign {}', { packageJson: { name: 'dependency' } }));

      const diagnostics = await compileJsiiForDiagnostics(
        `
          import { Foreign } from 'dependency';
          export class Klass {
            public method(): Foreign {
              return new Foreign();
            }
          }
        `,
        { compilationDirectory: ws.rootDirectory },
      );

      expect(diagnostics).toContainEqual(
        expect.objectContaining({
          jsiiCode: 9000,
          messageText:
            'Encountered use of module that is not declared in "dependencies" or "peerDependencies": "dependency"',
        }),
      );
    }));
});

describe('JSII9002 miscellaneous/unresolveable-type', () => {
  test('is reported when a built-in type that is not a jsii type is exposed', async () => {
    const diagnostics = await compileJsiiForDiagnostics(`
      export class Klass {
        public method(_arg: symbol) {}
      }
    `);

    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        jsiiCode: 9002,
        messageText: expect.stringContaining('Type "Symbol" is part of the public API but not exported'),
      }),
    );
  });
});

describe('JSII9003 miscellaneous/unresolveable-module', () => {
  let externalDir: string;

  beforeEach(() => {
    // A directory that is not inside any package (no package.json in any parent).
    externalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsii-external-'));
    fs.writeFileSync(path.join(externalDir, 'external.d.ts'), 'export declare class External {}');
  });

  afterEach(() => {
    fs.rmSync(externalDir, { recursive: true, force: true });
  });

  test('is reported when a type is declared in a location that is not part of any package', async () => {
    // Imports take `/` separators, on Windows too.
    const externalModule = `${externalDir.split(path.sep).join('/')}/external`;
    const diagnostics = await compileJsiiForDiagnostics(`
      import { External } from '${externalModule}';
      export class Klass {
        public method(): External {
          return null as any;
        }
      }
    `);

    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        jsiiCode: 9003,
        messageText: `Unable to resolve module location "${externalModule}"`,
      }),
    );
  });
});

describe('JSII8006 code-style/underscored-members-must-be-internal', () => {
  // This documents current behavior, see https://github.com/aws/jsii-compiler/issues/2971
  // TypeScript does not attach a comment to a declaration when the comment starts on a line with code before it.
  test('is reported for a member marked @internal by a comment that follows code on the same line', async () => {
    const diagnostics = await compileJsiiForDiagnostics(`
      export class X { /** @internal */ public _ok = 1; }

      export class Y {
        public a = 1; /** @internal */ public _b = 2;
      }

      export class Z {
        /** @internal */ public _c = 1;
      }
    `);

    expect(diagnostics.filter((d) => d.jsiiCode === 8006).map((d) => d.messageText)).toEqual([
      'Members with a name starting with "_" (e.g: "_ok") must be marked @internal',
      'Members with a name starting with "_" (e.g: "_b") must be marked @internal',
    ]);
  });
});

describe('JSII8001 code-style/enum-members-must-use-all-caps', () => {
  const locationsOf8001 = async (source: string) =>
    (await compileJsiiForDiagnostics(source))
      .filter((d) => d.jsiiCode === 8001)
      .map((d) => {
        const { line, character } = d.file!.getLineAndCharacterOfPosition(d.start!);
        return { message: d.messageText, line: line + 1, column: character + 1 };
      });

  test('is reported on the member', async () => {
    expect(await locationsOf8001('export enum Plain {\n  lower = "a",\n}')).toEqual([
      { message: 'Enum members must be ALL_CAPS. Rename "testpkg.Plain.lower" to "LOWER"', line: 2, column: 3 },
    ]);
  });

  test('is reported on the member when its name is quoted', async () => {
    expect(await locationsOf8001("export enum Quoted {\n  'lower' = 'a',\n}")).toEqual([
      { message: 'Enum members must be ALL_CAPS. Rename "testpkg.Quoted.lower" to "LOWER"', line: 2, column: 3 },
    ]);
  });

  // https://github.com/aws/jsii-compiler/issues/3338
  test('is reported on the member when it is in a merged enum declaration', async () => {
    expect(await locationsOf8001('export enum E {\n  A = "a",\n}\nexport enum E {\n  lower = "x",\n}')).toEqual([
      { message: 'Enum members must be ALL_CAPS. Rename "testpkg.E.lower" to "LOWER"', line: 5, column: 3 },
    ]);
  });

  test('is reported on a computed member name in a merged enum declaration', async () => {
    expect(await locationsOf8001("export enum E {\n  A = 'a',\n}\nexport enum E {\n  ['lower'] = 'x',\n}")).toEqual([
      { message: 'Enum members must be ALL_CAPS. Rename "testpkg.E.lower" to "LOWER"', line: 5, column: 3 },
    ]);
  });

  test('is reported on an escaped member name in a merged enum declaration', async () => {
    expect(await locationsOf8001('export enum E {\n  A = "a",\n}\nexport enum E {\n  l\\u006fwer = "x",\n}')).toEqual([
      { message: 'Enum members must be ALL_CAPS. Rename "testpkg.E.lower" to "LOWER"', line: 5, column: 3 },
    ]);
  });
});
