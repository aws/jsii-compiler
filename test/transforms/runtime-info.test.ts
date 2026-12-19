import * as fs from 'node:fs';
import * as path from 'node:path';

import { compileJsiiForTest, HelperCompilationResult, TestWorkspace } from '../../src';

/**
 * jsii tags every class of the assembly with runtime type info: a static member keyed by
 * `Symbol.for("jsii.rtti")` that holds the class's fqn and the assembly's version.
 *
 * These tests compile small jsii projects and check the emitted `.js`, by its text and by
 * loading it in Node. They do not look at how jsii adds the tag.
 */

const RTTI = Symbol.for('jsii.rtti');
const NAME = 'runtime-info-test';
const VERSION = '1.2.3';

test('a file without classes has no runtime type info', async () => {
  await withCompiled(
    `
      export interface IFoo {
        readonly foobar: string;
      }

      export enum Color { RED, GREEN }
    `,
    ({ files }) => {
      expect(files['index.js']).not.toContain('JSII_RTTI_SYMBOL');
      expect(files['index.js']).not.toContain('jsii.rtti');
    },
  );
});

test('an exported class gets its fqn and the assembly version', async () => {
  await withCompiled(
    `
      export class Foo {
        constructor(public readonly bar: string) {}
      }
    `,
    ({ files, mod }) => {
      expect(files['index.js']).toContain('Symbol.for("jsii.rtti")');
      expect(files['index.js']).toContain(`{ fqn: "${NAME}.Foo", version: "${VERSION}" }`);
      expect(mod.Foo[RTTI]).toEqual({ fqn: `${NAME}.Foo`, version: VERSION });
    },
  );
});

test('each exported class gets its own entry', async () => {
  await withCompiled(
    {
      'index.ts': `
        export * as sub from './sub';

        export class Foo {
          public doStuff() { return 42; }
        }

        /**
         * A bar.
         */
        export class Bar extends Foo {}

        export namespace Foo {
          export class Inner {}
        }
      `,
      'sub.ts': `
        export class Baz {}
      `,
    },
    ({ files, mod }) => {
      expect(mod.Foo[RTTI]).toEqual({ fqn: `${NAME}.Foo`, version: VERSION });
      expect(mod.Bar[RTTI]).toEqual({ fqn: `${NAME}.Bar`, version: VERSION });
      expect(mod.Foo.Inner[RTTI]).toEqual({ fqn: `${NAME}.Foo.Inner`, version: VERSION });
      expect(mod.sub.Baz[RTTI]).toEqual({ fqn: `${NAME}.sub.Baz`, version: VERSION });

      // A subclass has its own entry, not the one it would inherit from its base.
      expect(Object.prototype.hasOwnProperty.call(mod.Bar, RTTI)).toBe(true);

      expect(files['index.js']).toContain(`{ fqn: "${NAME}.Foo", version: "${VERSION}" }`);
      expect(files['index.js']).toContain(`{ fqn: "${NAME}.Bar", version: "${VERSION}" }`);
      expect(files['index.js']).toContain(`{ fqn: "${NAME}.Foo.Inner", version: "${VERSION}" }`);
      expect(files['sub.js']).toContain(`{ fqn: "${NAME}.sub.Baz", version: "${VERSION}" }`);
    },
  );
});

test('a class that is not in the assembly gets no entry', async () => {
  await withCompiled(
    {
      'index.ts': `
        import { Exported } from './hidden';

        export interface IThing {
          readonly answer: number;
        }

        class NotExported implements IThing {
          public readonly answer = 21;
        }

        export class Factory {
          public static notExported(): IThing { return new NotExported(); }
          public static exportedFromHiddenModule(): IThing { return new Exported(); }
          public static anonymous(): IThing {
            return new class implements IThing {
              public readonly answer = 42;
            }();
          }
        }
      `,
      // Exported from its own file, but index.ts does not re-export it.
      'hidden.ts': `
        export class Exported {
          public readonly answer = 1;
        }
      `,
    },
    ({ files, mod }) => {
      expect(mod.Factory[RTTI]).toEqual({ fqn: `${NAME}.Factory`, version: VERSION });
      expect(mod.Factory.notExported().constructor[RTTI]).toBeUndefined();
      expect(mod.Factory.exportedFromHiddenModule().constructor[RTTI]).toBeUndefined();
      expect(mod.Factory.anonymous().constructor[RTTI]).toBeUndefined();

      // Only Factory is tagged in index.js, and hidden.js has no classes of the assembly at all.
      expect(files['index.js'].match(/fqn:/g)).toHaveLength(1);
      expect(files['hidden.js']).not.toContain('JSII_RTTI_SYMBOL');
      expect(files['hidden.js']).not.toContain('jsii.rtti');
    },
  );
});

test('an existing JSII_RTTI_SYMBOL_1 in the file makes jsii use JSII_RTTI_SYMBOL_2', async () => {
  await withCompiled(
    `
      const JSII_RTTI_SYMBOL_1 = 42;

      export class Foo {
        public static answer() { return JSII_RTTI_SYMBOL_1; }
      }
    `,
    ({ files, mod }) => {
      expect(files['index.js']).toContain('JSII_RTTI_SYMBOL_2 = Symbol.for("jsii.rtti")');
      expect(files['index.js']).toContain(`{ fqn: "${NAME}.Foo", version: "${VERSION}" }`);
      expect(mod.Foo[RTTI]).toEqual({ fqn: `${NAME}.Foo`, version: VERSION });
      // The user's own variable keeps its value.
      expect(mod.Foo.answer()).toBe(42);
    },
  );
});

/**
 * Compile the source as a jsii project, then load the emitted `index.js` in Node.
 */
async function withCompiled(
  source: Parameters<typeof compileJsiiForTest>[0],
  block: (out: { files: HelperCompilationResult['files']; mod: any }) => void,
) {
  const result = await compileJsiiForTest(source, { packageJson: { name: NAME, version: VERSION } });
  expect(result.assembly.name).toBe(NAME);
  expect(result.assembly.version).toBe(VERSION);

  // Write out only the emitted .js: with the .ts sources beside it, Jest would load `./sub` from `sub.ts`.
  await TestWorkspace.withWorkspace((ws) => {
    for (const [fileName, content] of Object.entries(result.files)) {
      if (fileName.endsWith('.js')) {
        fs.writeFileSync(path.join(ws.rootDirectory, fileName), content);
      }
    }
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require(path.join(ws.rootDirectory, 'index.js'));
    block({ files: result.files, mod });
  });
}
