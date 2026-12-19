import * as spec from '@jsii/spec';
import { JsiiDiagnostic } from '../../../src/jsii-diagnostic';
import { ProjectInfo } from '../../../src/project-info';
import { Validator, ValidatorBindings } from '../../../src/validator';

// These tests run the validator directly on hand-written assemblies. This
// reaches checks that the assembler never gets to exercise, because it either
// rejects the source code first, or always produces a well-formed model.

describe('type references', () => {
  test('JSII9000: a type from an assembly that is not in the dependency closure', async () => {
    const diagnostics = await validate(
      assemblyWith({
        'testpkg.Klass': klass('Klass', { methods: [{ name: 'method', returns: { type: { fqn: 'other.Foreign' } } }] }),
      }),
    );

    expect(diagnostics).toEqual([
      expect.objectContaining({
        jsiiCode: 9000,
        messageText: 'Encountered use of module that is not declared in "dependencies" or "peerDependencies": "other"',
      }),
    ]);
  });

  test('JSII9001: a type that the dependency does not declare', async () => {
    const diagnostics = await validate(
      assemblyWith({
        'testpkg.Klass': klass('Klass', { methods: [{ name: 'method', returns: { type: { fqn: 'other.Missing' } } }] }),
      }),
      [dependency('other', { 'other.Foreign': klass('Foreign', { assembly: 'other', fqn: 'other.Foreign' }) })],
    );

    expect(diagnostics).toEqual([
      expect.objectContaining({
        jsiiCode: 9001,
        messageText: 'Type not found in the corresponding assembly: "other.Missing"',
      }),
    ]);
  });
});

describe('the location of an interface reference', () => {
  // Stand-ins for the TypeScript 7 nodes the assembler binds: heritage clauses whose types are named by identifiers.
  const kinds = { ExtendsKeyword: 1, ImplementsKeyword: 2, Identifier: 3, PropertyAccessExpression: 4 };
  const typeNode = (name: string) => ({ expression: { kind: kinds.Identifier, text: name } });
  const declaration = (token: number, ...names: string[]) => ({
    heritageClauses: [{ token, types: names.map(typeNode) }],
  });
  const foreign = dependency('other', {
    'other.IFoo': { assembly: 'other', fqn: 'other.IFoo', kind: spec.TypeKind.Interface, name: 'IFoo' },
  });

  /** The JSII9001 diagnostics, with the node each one was bound to. */
  async function validateBound(assembly: spec.Assembly, nodes: Map<object, any>) {
    const bound: Array<{ code: number; node: any }> = [];
    const bindings: ValidatorBindings = {
      syntaxKind: kinds,
      nodeOf: (element) => nodes.get(element),
      create: (code, node, ...args) => {
        bound.push({ code: code.code, node });
        return code.create(undefined, ...args);
      },
      location: async () => undefined,
    };
    const projectInfo = { dependencyClosure: [foreign] } as unknown as ProjectInfo;
    await new Validator(projectInfo, assembly, bindings).emit();
    return bound.filter((b) => b.code === 9001);
  }

  test('JSII9001: points to the matching interface type in an interface extends clause', async () => {
    const ifaceType: spec.InterfaceType = {
      assembly: 'testpkg',
      fqn: 'testpkg.ILocal',
      kind: spec.TypeKind.Interface,
      name: 'ILocal',
      interfaces: ['other.IFoo', 'other.IBar'],
    };
    const decl = declaration(kinds.ExtendsKeyword, 'IFoo', 'IBar');

    expect(await validateBound(assemblyWith({ 'testpkg.ILocal': ifaceType }), new Map([[ifaceType, decl]]))).toEqual([
      { code: 9001, node: decl.heritageClauses[0].types[1] },
    ]);
  });

  test('JSII9001: points to the matching interface type in a class implements clause', async () => {
    const classType = klass('Local', { interfaces: ['other.IFoo', 'other.IBar'] });
    const decl = declaration(kinds.ImplementsKeyword, 'IFoo', 'IBar');

    expect(await validateBound(assemblyWith({ 'testpkg.Local': classType }), new Map([[classType, decl]]))).toEqual([
      { code: 9001, node: decl.heritageClauses[0].types[1] },
    ]);
  });
});

describe('assemblies without types', () => {
  // "types" is optional in the assembly schema.
  test('an assembly without types is valid', async () => {
    const assembly = assemblyWith({});
    delete assembly.types;

    expect(await validate(assembly)).toEqual([]);
  });
});

describe('member names', () => {
  test('members without a name are skipped by the Java getter and setter checks', async () => {
    // The spec requires a name, the validator still guards against its absence.
    const diagnostics = await validate(
      assemblyWith({
        'testpkg.Klass': klass('Klass', { methods: [{} as spec.Method, { name: 'getFoo' }] }),
      }),
    );

    expect(diagnostics).toEqual([expect.objectContaining({ jsiiCode: 5000 })]);
  });

  test('a member that is not bound to a source node gets a diagnostic without a location', async () => {
    const diagnostics = await validate(
      assemblyWith({
        'testpkg.Klass': klass('Klass', { methods: [{ name: 'getFoo' }] }),
      }),
    );

    expect(diagnostics).toEqual([
      expect.objectContaining({
        jsiiCode: 5000,
        messageText: expect.stringContaining('Rename "Klass.getFoo"'),
        file: undefined,
        start: undefined,
      }),
    ]);
  });
});

describe('inheritance', () => {
  test('an abstract class "implementing" a class is not checked for optional properties', async () => {
    // JSII5021 only applies to interfaces. A class in the "interfaces" list is reported elsewhere (JSII3005).
    const diagnostics = await validate(
      assemblyWith({
        'testpkg.Other': klass('Other', {
          properties: [{ name: 'prop', optional: true, type: { primitive: spec.PrimitiveType.String } }],
        }),
        'testpkg.Klass': klass('Klass', { abstract: true, interfaces: ['testpkg.Other'] }),
      }),
    );

    expect(diagnostics.map((d) => d.jsiiCode)).not.toContain(5021);
  });
});

describe('JSII5020 language-compatibility/static-member-name-conflicts-with-nested-type', () => {
  test('is reported for an enum member and a type nested in the enum', async () => {
    const diagnostics = await validate(
      assemblyWith({
        'testpkg.Enum': {
          assembly: 'testpkg',
          fqn: 'testpkg.Enum',
          kind: spec.TypeKind.Enum,
          name: 'Enum',
          members: [{ name: 'A' }, { name: 'B' }],
        },
        'testpkg.Enum.A': klass('A', { fqn: 'testpkg.Enum.A', namespace: 'Enum' }),
      }),
    );

    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        jsiiCode: 5020,
        messageText:
          'The static member "Enum.A" has the same PascalCased representation as nested type "Enum.A". This would result in invalid code in Go.',
      }),
    );
  });
});

describe('JSII5022 language-compatibility/type-name-conflicts-with-go-constructor', () => {
  const initializer: spec.Initializer = {};

  test('is reported for a type named like the constructor of a class in the same submodule', async () => {
    const diagnostics = await validate(
      assemblyWith({
        'testpkg.sub.Project': klass('Project', { fqn: 'testpkg.sub.Project', namespace: 'sub', initializer }),
        'testpkg.sub.NewProject': klass('NewProject', { fqn: 'testpkg.sub.NewProject', namespace: 'sub' }),
      }),
    );

    expect(diagnostics).toEqual([
      expect.objectContaining({
        jsiiCode: 5022,
        messageText:
          'The type "NewProject" has the same name as the function "NewProject" that Go generates to construct class "Project". This would result in invalid code in Go. Consider renaming "NewProject".',
      }),
    ]);
  });

  test('is not reported for a type in another submodule, which is another Go package', async () => {
    const diagnostics = await validate(
      assemblyWith({
        'testpkg.Project': klass('Project', { initializer }),
        'testpkg.sub.NewProject': klass('NewProject', { fqn: 'testpkg.sub.NewProject', namespace: 'sub' }),
      }),
    );

    expect(diagnostics).toEqual([]);
  });

  test('uses the Go name of a nested class, and finds the Go name of a nested type', async () => {
    const diagnostics = await validate(
      assemblyWith({
        'testpkg.Outer': klass('Outer'),
        'testpkg.Outer.Inner': klass('Inner', { fqn: 'testpkg.Outer.Inner', namespace: 'Outer', initializer }),
        'testpkg.NewOuter': klass('NewOuter'),
        'testpkg.NewOuter.Inner_Override': klass('Inner_Override', {
          fqn: 'testpkg.NewOuter.Inner_Override',
          namespace: 'NewOuter',
        }),
      }),
    );

    expect(diagnostics).toEqual([
      expect.objectContaining({
        jsiiCode: 5022,
        messageText: expect.stringContaining('the function "NewOuter_Inner_Override"'),
      }),
    ]);
  });
});

async function validate(assembly: spec.Assembly, dependencyClosure: spec.Assembly[] = []): Promise<JsiiDiagnostic[]> {
  // The validator only reads the dependency closure from the project info.
  const projectInfo = { dependencyClosure } as unknown as ProjectInfo;
  return (await new Validator(projectInfo, assembly).emit()).diagnostics.filter(JsiiDiagnostic.isJsiiDiagnostic);
}

function assemblyWith(types: spec.Assembly['types']): spec.Assembly {
  return dependency('testpkg', types);
}

function dependency(name: string, types: spec.Assembly['types']): spec.Assembly {
  return {
    schema: spec.SchemaVersion.LATEST,
    name,
    version: '0.0.1',
    license: 'Apache-2.0',
    author: { name: 'John Doe', roles: ['author'] },
    description: name,
    homepage: 'https://github.com/aws/jsii-compiler',
    repository: { type: 'git', url: 'https://github.com/aws/jsii-compiler.git' },
    jsiiVersion: '0.0.0',
    fingerprint: '<TBD>',
    types,
  };
}

function klass(name: string, props: Partial<spec.ClassType> = {}): spec.ClassType {
  return {
    assembly: 'testpkg',
    fqn: `testpkg.${name}`,
    kind: spec.TypeKind.Class,
    name,
    ...props,
  };
}
