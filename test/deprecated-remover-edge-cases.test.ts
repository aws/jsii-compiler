import { DiagnosticCategory } from 'typescript';

import { compileJsiiForTest, TestWorkspace } from '../src';

const DEPRECATED = '/** @deprecated stripped */';

async function strip(source: Parameters<typeof compileJsiiForTest>[0]) {
  return compileJsiiForTest(source, undefined /* callback */, { stripDeprecated: true });
}

function declarations(result: Awaited<ReturnType<typeof strip>>, file = 'index.d.ts') {
  return result.files[file];
}

describe('deprecated interfaces in the inheritance chain', () => {
  test('are replaced by the interfaces they extend', async () => {
    const result = await strip(`
      export interface IBase {}
      ${DEPRECATED}
      export interface IMid extends IBase {}
      export interface ILeaf extends IMid {}
      export class Impl implements IMid {}
      export class ImplBoth implements IMid, IBase {}
    `);

    expect(Object.keys(result.assembly.types!).sort()).toEqual([
      'testpkg.IBase',
      'testpkg.ILeaf',
      'testpkg.Impl',
      'testpkg.ImplBoth',
    ]);
    expect(result.assembly.types!['testpkg.ILeaf']).toHaveProperty('interfaces', ['testpkg.IBase']);
    expect(result.assembly.types!['testpkg.Impl']).toHaveProperty('interfaces', ['testpkg.IBase']);
    expect(result.assembly.types!['testpkg.ImplBoth']).toHaveProperty('interfaces', ['testpkg.IBase']);

    expect(declarations(result)).toMatchInlineSnapshot(`
      "export interface IBase {
      }
      export interface ILeaf extends IBase {
      }
      export declare class Impl implements IBase {
      }
      export declare class ImplBoth implements IBase {
      }
      "
    `);
  });

  test('are replaced while preserving the other interfaces that were already declared', async () => {
    const result = await strip(`
      export interface IA {}
      export interface IB {}
      ${DEPRECATED}
      export interface IMid extends IA {}
      export interface ILeaf extends IMid, IB {}
      export class Impl implements IMid, IB {}
      export class SubImpl extends Impl implements IMid {}
    `);

    expect(result.assembly.types!['testpkg.ILeaf']).toHaveProperty('interfaces', ['testpkg.IA', 'testpkg.IB']);
    expect(result.assembly.types!['testpkg.Impl']).toHaveProperty('interfaces', ['testpkg.IA', 'testpkg.IB']);
    expect(result.assembly.types!['testpkg.SubImpl']).toHaveProperty('interfaces', ['testpkg.IA']);

    expect(declarations(result)).toMatchInlineSnapshot(`
      "export interface IA {
      }
      export interface IB {
      }
      export interface ILeaf extends IB, IA {
      }
      export declare class Impl implements IB, IA {
      }
      export declare class SubImpl extends Impl implements IA {
      }
      "
    `);
  });

  test('are removed when they do not extend anything', async () => {
    const result = await strip(`
      ${DEPRECATED}
      export interface IMid {}
      export interface ILeaf extends IMid {}
      export class Impl implements IMid {}
    `);

    expect(result.assembly.types!['testpkg.ILeaf']).not.toHaveProperty('interfaces');
    expect(result.assembly.types!['testpkg.Impl']).not.toHaveProperty('interfaces');

    expect(declarations(result)).toMatchInlineSnapshot(`
      "export interface ILeaf {
      }
      export declare class Impl {
      }
      "
    `);
  });

  test('imports of the deprecated type are removed while other named imports are kept', async () => {
    const result = await strip({
      'index.ts': `
        export * from './types';
        export * from './impl';
      `,
      'types.ts': `
        export interface IKeep {}
        ${DEPRECATED}
        export interface IDeprecated {}
      `,
      'impl.ts': `
        import { IKeep, IDeprecated } from './types';
        export class Impl implements IKeep, IDeprecated {}
      `,
    });

    expect(declarations(result, 'impl.d.ts')).toMatchInlineSnapshot(`
      "import { IKeep } from './types';
      export declare class Impl implements IKeep {
      }
      "
    `);
  });
});

describe('deprecated classes in the inheritance chain', () => {
  test('are replaced by their base class', async () => {
    const result = await strip(`
      export class Base {}
      ${DEPRECATED}
      export class Mid extends Base {}
      export class Leaf extends Mid {}
    `);

    expect(result.assembly.types!['testpkg.Leaf']).toHaveProperty('base', 'testpkg.Base');
    expect(declarations(result)).toMatchInlineSnapshot(`
      "export declare class Base {
      }
      export declare class Leaf extends Base {
      }
      "
    `);
  });

  test('are removed when they have no base class', async () => {
    const result = await strip(`
      ${DEPRECATED}
      export class Mid {}
      export class Leaf extends Mid {}
    `);

    expect(result.assembly.types!['testpkg.Leaf']).not.toHaveProperty('base');
    expect(declarations(result)).toMatchInlineSnapshot(`
      "export declare class Leaf {
      }
      "
    `);
  });

  test('are replaced by their base class when the subclass also implements an interface', async () => {
    const result = await strip(`
      export class Base {}
      export interface IThing {}
      ${DEPRECATED}
      export class Dep extends Base {}
      export class C extends Dep implements IThing {}
    `);

    expect(result.assembly.types!['testpkg.C']).toHaveProperty('base', 'testpkg.Base');
    expect(declarations(result)).toMatchInlineSnapshot(`
      "export declare class Base {
      }
      export interface IThing {
      }
      export declare class C extends Base implements IThing {
      }
      "
    `);
  });

  test('are replaced in a merged class and interface that extends them', async () => {
    const result = await strip(`
      export class Base {}
      export interface IThing {}
      ${DEPRECATED}
      export class Dep extends Base {}
      export class M {}
      export interface M extends Dep, IThing {}
    `);

    expect(declarations(result)).toMatchInlineSnapshot(`
      "export declare class Base {
      }
      export interface IThing {
      }
      export declare class M {
      }
      export interface M extends Base, IThing {
      }
      "
    `);
  });

  describe('that extend types from a dependency', () => {
    async function compileWithDependency(
      callback: (consumer: Awaited<ReturnType<typeof strip>>) => void,
      dependencyName = 'foreign',
    ) {
      await TestWorkspace.withWorkspace(async (ws) => {
        ws.addDependency(
          await compileJsiiForTest(
            `
              export class ForeignBase {}
              export interface IForeign {}
            `,
            { packageJson: { name: dependencyName } },
          ),
        );
        const consumer = await compileJsiiForTest(
          `
            import { ForeignBase, IForeign } from '${dependencyName}';
            ${DEPRECATED}
            export class Old extends ForeignBase implements IForeign {}
            export class Leaf extends Old {}
            export class OnlyInterface implements IForeign {}
          `,
          {
            compilationDirectory: ws.rootDirectory,
            packageJson: { dependencies: { [dependencyName]: '0.0.1' } },
          },
          { stripDeprecated: true },
        );
        callback(consumer);
      });
    }

    test('are replaced by the types from the dependency in the assembly', async () => {
      await compileWithDependency((consumer) => {
        expect(Object.keys(consumer.assembly.types!).sort()).toEqual(['testpkg.Leaf', 'testpkg.OnlyInterface']);
        expect(consumer.assembly.types!['testpkg.Leaf']).toHaveProperty('base', 'foreign.ForeignBase');
        expect(consumer.assembly.types!['testpkg.Leaf']).toHaveProperty('interfaces', ['foreign.IForeign']);
      });
    });

    test.each([
      ['base class', /extends (\w+)\.ForeignBase/],
      ['interface', /implements (\w+)\.IForeign/],
    ])('get a synthetic import for the %s from the dependency', async (_, reference) => {
      await compileWithDependency((consumer) => {
        const dts = declarations(consumer);
        const namespace = reference.exec(dts)?.[1];
        expect(namespace).toBeDefined();
        expect(dts).toContain(`import * as ${namespace} from "foreign";`);
      });
    });

    test('get a valid namespace name for a scoped package', async () => {
      await compileWithDependency((consumer) => {
        const dts = declarations(consumer);
        expect(dts).toContain('import * as scope_foreign_1 from "@scope/foreign";');
        expect(dts).toContain('export declare class Leaf extends scope_foreign_1.ForeignBase');
      }, '@scope/foreign');
    });
  });

  test('get a valid namespace name for a base class from a file whose name is not an identifier', async () => {
    const result = await strip({
      'index.ts': `
        import { Base } from './my-base';
        export * from './my-base';
        ${DEPRECATED}
        export class Old extends Base {}
        export class Leaf extends Old {}
      `,
      'my-base.ts': 'export class Base {}',
    });

    const dts = declarations(result);
    expect(dts).toContain('import * as my_base_1 from "./my-base";');
    expect(dts).toContain('export declare class Leaf extends my_base_1.Base');
  });
});

describe('leftover usage of deprecated types', () => {
  async function leftoverDiagnostics(source: string) {
    const result = await compileJsiiForTest(source, { captureDiagnostics: true }, { stripDeprecated: true });
    return result.diagnostics.filter(
      (d) => d.category === DiagnosticCategory.Error && `${d.messageText}`.includes('erased by --strip-deprecated'),
    );
  }

  const PRELUDE = `
    ${DEPRECATED}
    export interface IOld {}
    export interface IOther {}
  `;

  test.each([
    ['method return type', 'public method(): IOld { return {} as any; }', 'Method'],
    ['method parameter', 'public method(x: IOld) { Array.isArray(x); }', 'Parameter'],
    ['constructor parameter', 'public constructor(x: IOld) { Array.isArray(x); }', 'Parameter'],
    ['property', 'public readonly prop?: IOld;', 'Property'],
    ['array element', 'public readonly prop?: IOld[];', 'Property'],
    ['map element', 'public readonly prop?: { [key: string]: IOld };', 'Property'],
    ['union member in a parameter', 'public method(x: string | IOld) { Array.isArray(x); }', 'Parameter'],
    ['union member in a return type', 'public method(): IOld | string { return ""; }', 'Method'],
    ['intersection member', 'public method(x: IOther & IOld) { Array.isArray(x); }', 'Parameter'],
  ])('%s', async (_, member, expectedPrefix) => {
    const diagnostics = await leftoverDiagnostics(`
      ${PRELUDE}
      export class Klass {
        ${member}
      }
    `);

    expect(diagnostics.map((d) => `${d.messageText}`)).toContain(
      `${expectedPrefix} has @deprecated type testpkg.IOld, and it is erased by --strip-deprecated.`,
    );
  });

  test('is reported on the method when its return type is inferred', async () => {
    const [diagnostic] = await leftoverDiagnostics(`
      ${PRELUDE}
      export class Klass {
        public method() { return {} as IOld; }
      }
    `);

    expect(diagnostic.messageText).toBe(
      'Method has @deprecated type testpkg.IOld, and it is erased by --strip-deprecated.',
    );
    expect(diagnostic.file?.text.slice(diagnostic.start, diagnostic.start! + diagnostic.length!)).toBe(
      'public method() { return {} as IOld; }',
    );
  });

  test('refers to the declaration of the deprecated type', async () => {
    const [diagnostic] = await leftoverDiagnostics(`
      ${PRELUDE}
      export class Klass {
        public method(x: IOld) { Array.isArray(x); }
      }
    `);

    expect(diagnostic.relatedInformation?.map((info) => info.messageText)).toEqual([
      'The @deprecated type is declared here',
    ]);
  });

  test('is not reported for primitives, or for types that are not deprecated', async () => {
    const diagnostics = await leftoverDiagnostics(`
      ${PRELUDE}
      export class Klass {
        public method(x: string, y: IOther): number { Array.isArray(y); return x.length; }
        public readonly prop?: string | IOther;
      }
    `);

    expect(diagnostics).toEqual([]);
  });
});

describe('a class merged with an interface', () => {
  test.each([
    [
      'a deprecated base class of the class',
      `
        ${DEPRECATED}
        export class Base {}
        export interface IRetained {}
        export class Klass extends Base {}
        export interface Klass extends IRetained { readonly extra: string }
      `,
      'class Klass {',
      'interface Klass extends IRetained {',
    ],
    [
      'a deprecated base class that is replaced by its own base class',
      `
        export class Root {}
        ${DEPRECATED}
        export class Base extends Root {}
        export class Klass extends Base {}
        export interface Klass { readonly extra: string }
      `,
      'class Klass extends Root {',
      'interface Klass {',
    ],
    [
      'a deprecated class that the interface extends',
      `
        ${DEPRECATED}
        export class Base {}
        export class Klass {}
        export interface Klass extends Base {}
      `,
      'class Klass {',
      'interface Klass {',
    ],
  ])('strips %s', async (_, source, classDeclaration, interfaceDeclaration) => {
    const output = declarations(await strip(source));
    expect(output).toContain(classDeclaration);
    expect(output).toContain(interfaceDeclaration);
    expect(output).not.toMatch(/\bBase\b/);
  });
});

describe('leftover usage of deprecated types, together with deprecation warnings', () => {
  const source = `
    ${DEPRECATED}
    export interface IOld { readonly a: string }
    export interface Props { readonly old: IOld }
  `;

  test('is reported with the type it uses when only --strip-deprecated is used', async () => {
    const result = await compileJsiiForTest(source, { captureDiagnostics: true }, { stripDeprecated: true });

    expect(result.diagnostics.map((d) => `${d.messageText}`)).toContain(
      'Property has @deprecated type testpkg.IOld, and it is erased by --strip-deprecated.',
    );
  });

  test('is reported the same way when --add-deprecation-warnings is used as well', async () => {
    const stripOnly = await compileJsiiForTest(source, { captureDiagnostics: true }, { stripDeprecated: true });
    const result = await compileJsiiForTest(
      source,
      { captureDiagnostics: true },
      { stripDeprecated: true, addDeprecationWarnings: true },
    );

    expect(result.type).toBe('failure');
    expect(result.diagnostics.map((d) => `${d.messageText}`)).toEqual(
      stripOnly.diagnostics.map((d) => `${d.messageText}`),
    );
    expect(result.diagnostics.map((d) => `${d.messageText}`)).not.toContainEqual(
      expect.stringContaining('Unknown error'),
    );
  });

  test('still adds deprecation warnings when no public API uses a stripped type', async () => {
    const result = await compileJsiiForTest(
      `
        ${DEPRECATED}
        export interface IOld { readonly a: string }
        export interface Props {
          ${DEPRECATED}
          readonly old?: string;
          readonly current: string;
        }
      `,
      undefined /* callback */,
      { stripDeprecated: true, addDeprecationWarnings: true },
    );

    expect(result.assembly.metadata?.jsii).toMatchObject({ compiledWithDeprecationWarnings: true });
    expect(result.files['.warnings.jsii.js']).toBeDefined();
  });
});
