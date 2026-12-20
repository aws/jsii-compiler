import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as ts from 'typescript';

import { TestWorkspace, compileJsiiForTest } from '../../src/helpers';
import { JsiiDiagnostic } from '../../src/jsii-diagnostic';
import { compileJsiiForDiagnostics } from '../compiler-helpers';

/**
 * Where a "see also" note of a diagnostic points: the file, the (1-based) line, and the text found at that position.
 */
function notesOf(diagnostics: readonly JsiiDiagnostic[], code: number) {
  const [diagnostic, ...others] = diagnostics.filter((d) => d.jsiiCode === code);
  expect(diagnostic).toBeDefined();
  expect(others).toEqual([]);

  return diagnostic.relatedInformation.map((info) => ({
    message: info.messageText,
    file: path.basename(info.file!.fileName),
    line: ts.getLineAndCharacterOfPosition(info.file!, info.start!).line + 1,
    text: info.file!.text.slice(info.start!, info.start! + info.length!),
  }));
}

// The notes of JSII1004, JSII1005, JSII3001, JSII3003, JSII3999, JSII5002 to JSII5004, JSII5006, JSII5008 to JSII5011,
// JSII5019 to JSII5021 and JSII7001 are covered by the snapshots of test/negatives.test.ts.

describe('JSII3002 type-model/unexported-foreign-type', () => {
  test('points to the declaration of the type in the dependency', async () =>
    TestWorkspace.withWorkspace(async (ws) => {
      ws.addDependency(await compileJsiiForTest('export class Exported {}', { packageJson: { name: 'dependency' } }));

      // Add a type to the dependency's declarations that is absent from its jsii assembly.
      const dependencyDir = ws.dependencyDir('dependency');
      fs.appendFileSync(path.join(dependencyDir, 'index.d.ts'), '\nexport declare class Hidden {}\n');
      fs.appendFileSync(path.join(dependencyDir, 'index.js'), '\nexports.Hidden = class Hidden {};\n');

      const diagnostics = await compileJsiiForDiagnostics(
        `
          import { Hidden } from 'dependency';
          export class Klass {
            public method(): Hidden {
              return new Hidden();
            }
          }
        `,
        {
          compilationDirectory: ws.rootDirectory,
          packageJson: { dependencies: { dependency: '*' }, peerDependencies: { dependency: '*' } },
        },
      );

      expect(notesOf(diagnostics, 3002)).toEqual([
        {
          message: 'The referenced type is declared here',
          file: 'index.d.ts',
          line: 4,
          text: 'export declare class Hidden {}',
        },
      ]);
    }));
});

describe('JSII3004 type-model/invalid-supertype', () => {
  test('points to the declaration of the invalid super type', async () => {
    const diagnostics = await compileJsiiForDiagnostics(`
      type Alias = { readonly y: string };
      export interface IBad extends Alias {
        readonly z: string;
      }
    `);

    expect(notesOf(diagnostics, 3004)).toEqual([
      {
        message: 'The invalid super type is declared here.',
        file: 'index.ts',
        line: 2,
        text: '{ readonly y: string }',
      },
    ]);
  });

  test('has no note when the invalid super type is declared by the TypeScript library', async () => {
    const diagnostics = await compileJsiiForDiagnostics(`
      export interface Base {
        readonly foo: string;
      }
      export interface Derived extends Partial<Base> {
        readonly baz: number;
      }
    `);

    expect(notesOf(diagnostics, 3004)).toEqual([]);
  });
});

describe('JSII5002 language-compatibility/override-changes-visibility', () => {
  /** Where a diagnostic itself points: the text found at its position. */
  function textOf(diagnostics: readonly JsiiDiagnostic[], code: number) {
    const [diagnostic] = diagnostics.filter((d) => d.jsiiCode === code);
    return diagnostic.file!.text.slice(diagnostic.start!, diagnostic.start! + diagnostic.length!);
  }

  test.each([
    { member: 'method', base: 'protected member() {}', override: 'member() {}' },
    { member: 'property', base: 'protected readonly member: string = "";', override: 'readonly member: string = "";' },
  ])('points to the name of an overriding $member that has no visibility modifier', async ({ base, override }) => {
    const diagnostics = await compileJsiiForDiagnostics(`
      export class Base {
        ${base}
      }
      export class Derived extends Base {
        ${override}
      }
    `);

    expect(textOf(diagnostics, 5002)).toBe('member');
    expect(notesOf(diagnostics, 5002)).toEqual([
      { message: 'The implemented declaration is here.', file: 'index.ts', line: 3, text: 'protected' },
    ]);
  });

  test.each([
    { member: 'method', declaration: 'member(): void;', implementation: 'protected member() {}' },
    { member: 'property', declaration: 'readonly member: string;', implementation: 'protected readonly member = "";' },
  ])('points the note to the name of an interface $member, which has no visibility modifier', async (example) => {
    // TypeScript also reports that the class does not implement the interface (TS2420).
    const diagnostics = await compileJsiiForDiagnostics(`
      export interface IBase {
        ${example.declaration}
      }
      export class Implementation implements IBase {
        ${example.implementation}
      }
    `);

    expect(textOf(diagnostics, 5002)).toBe('protected');
    expect(notesOf(diagnostics, 5002)).toEqual([
      { message: 'The implemented declaration is here.', file: 'index.ts', line: 3, text: 'member' },
    ]);
  });
});

describe('JSII5005 language-compatibility/override-changes-param-count', () => {
  test('points to the method that is overridden', async () => {
    const diagnostics = await compileJsiiForDiagnostics(`
      export class Base {
        public method(a: string) {
          return a;
        }
      }
      export class Derived extends Base {
        public method(a: string, b: string) {
          return a + b;
        }
      }
    `);

    expect(notesOf(diagnostics, 5005)).toEqual([
      { message: 'The implemented declaration is here.', file: 'index.ts', line: 3, text: 'method' },
    ]);
  });
});

describe('JSII5007 language-compatibility/override-changes-variadic', () => {
  test('points to the variadic parameter that is overridden', async () => {
    const diagnostics = await compileJsiiForDiagnostics(`
      export class Base {
        public method(...items: string[]) {
          return items;
        }
      }
      export class Derived extends Base {
        public method(items: string[]) {
          return items;
        }
      }
    `);

    expect(notesOf(diagnostics, 5007)).toEqual([
      { message: 'The implemented declaration is here.', file: 'index.ts', line: 3, text: '...' },
    ]);
  });
});

describe('JSII7001 documentation/illegal-hint', () => {
  test('points to the whole declaration of an anonymous class marked "@struct"', async () => {
    const diagnostics = await compileJsiiForDiagnostics('/** @struct */\nexport default class {}');

    expect(notesOf(diagnostics, 7001)).toEqual([
      {
        message: 'The annotated declaration is here',
        file: 'index.ts',
        line: 2,
        text: 'export default class {}',
      },
    ]);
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

  test('points to the declaration of the type outside of any package', async () => {
    // A module specifier has `/` separators, also on Windows.
    const externalModule = `${externalDir.split(path.sep).join('/')}/external`;
    const diagnostics = await compileJsiiForDiagnostics(`
      import { External } from '${externalModule}';
      export class Klass {
        public method(): External {
          return null as any;
        }
      }
    `);

    expect(notesOf(diagnostics, 9003)).toEqual([
      {
        message: 'The referenced type is declared here',
        file: 'external.d.ts',
        line: 1,
        text: 'export declare class External {}',
      },
    ]);
  });
});
