import * as spec from '@jsii/spec';
import * as ts from 'typescript';
import { compileJsiiForTest } from '../../../src/helpers';
import { JsiiDiagnostic } from '../../../src/jsii-diagnostic';
import * as bindings from '../../../src/node-bindings';
import { ProjectInfo } from '../../../src/project-info';
import { Validator } from '../../../src/validator';

// These tests run the validator directly on hand-written assemblies. This
// reaches checks that the assembler never gets to exercise, because it either
// rejects the source code first, or always produces a well-formed model.

describe('type references', () => {
  test('JSII9001: points to the matching interface type in an interface extends clause', () => {
    const source = 'export interface ILocal extends IFoo, IBar {}';
    const sourceFile = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true);
    const decl = sourceFile.statements[0] as ts.InterfaceDeclaration;
    const ifaceType: spec.InterfaceType = {
      assembly: 'testpkg',
      fqn: 'testpkg.ILocal',
      kind: spec.TypeKind.Interface,
      name: 'ILocal',
      interfaces: ['other.IFoo', 'other.IBar'],
    };
    bindings.setInterfaceRelatedNode(ifaceType, decl);

    const diagnostics = validate(assemblyWith({ 'testpkg.ILocal': ifaceType }), [
      dependency('other', {
        'other.IFoo': {
          assembly: 'other',
          fqn: 'other.IFoo',
          kind: spec.TypeKind.Interface,
          name: 'IFoo',
        },
      }),
    ]);

    expect(diagnostics).toEqual([
      expect.objectContaining({
        jsiiCode: 9001,
        file: sourceFile,
        start: source.indexOf('IBar'),
        length: 'IBar'.length,
      }),
    ]);
  });

  test('JSII9001: points to the matching interface type in a class implements clause', () => {
    const source = 'export class Local implements IFoo, IBar {}';
    const sourceFile = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true);
    const decl = sourceFile.statements[0] as ts.ClassDeclaration;
    const classType = klass('Local', { interfaces: ['other.IFoo', 'other.IBar'] });
    bindings.setClassRelatedNode(classType, decl);

    const diagnostics = validate(assemblyWith({ 'testpkg.Local': classType }), [
      dependency('other', {
        'other.IFoo': {
          assembly: 'other',
          fqn: 'other.IFoo',
          kind: spec.TypeKind.Interface,
          name: 'IFoo',
        },
      }),
    ]);

    expect(diagnostics).toEqual([
      expect.objectContaining({
        jsiiCode: 9001,
        file: sourceFile,
        start: source.indexOf('IBar'),
        length: 'IBar'.length,
      }),
    ]);
  });
});

describe('JSII5022 language-compatibility/type-name-conflicts-with-go-constructor', () => {
  const initializer: spec.Initializer = {};

  test('is reported for a type named like the constructor of a class in the same submodule', () => {
    const diagnostics = validate(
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

  test('is not reported for a type in another submodule, which is another Go package', () => {
    const diagnostics = validate(
      assemblyWith({
        'testpkg.Project': klass('Project', { initializer }),
        'testpkg.sub.NewProject': klass('NewProject', { fqn: 'testpkg.sub.NewProject', namespace: 'sub' }),
      }),
    );

    expect(diagnostics).toEqual([]);
  });

  test('uses the Go name of a nested class, and finds the Go name of a nested type', () => {
    const diagnostics = validate(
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

  describe('when compiling', () => {
    const compileForDiagnostics = (source: string) =>
      compileJsiiForTest(source, { captureDiagnostics: true }).diagnostics.filter(JsiiDiagnostic.isJsiiDiagnostic);

    // https://github.com/aws/jsii/issues/3259
    test('is reported for a type named like the Go constructor of a class', () => {
      const diagnostics = compileForDiagnostics(`
        export class Project {}
        export interface NewProjectOptions { readonly name: string }
        export interface NewProject { readonly name: string }
      `);

      expect(diagnostics).toContainEqual(
        expect.objectContaining({
          jsiiCode: 5022,
          messageText:
            'The type "NewProject" has the same name as the function "NewProject" that Go generates to construct class "Project". This would result in invalid code in Go. Consider renaming "NewProject".',
        }),
      );
      expect(diagnostics.filter((d) => d.jsiiCode === 5022)).toHaveLength(1);
    });

    // Go names a nested type after its nesting type: NewBase.Override is NewBase_Override.
    test('is reported for a nested type named like the Go function that overrides a subclassable class', () => {
      const diagnostics = compileForDiagnostics(`
        export abstract class Base {}
        export class NewBase {}
        export namespace NewBase {
          export interface Override { readonly name: string }
        }
      `);

      expect(diagnostics).toContainEqual(
        expect.objectContaining({
          jsiiCode: 5022,
          messageText: expect.stringContaining(
            'the function "NewBase_Override" that Go generates to construct class "Base"',
          ),
        }),
      );
    });

    test.each([
      ['an abstract class', 'export abstract class Project {}\nexport class NewProject {}'],
      [
        'a class without a public constructor',
        'export class Project { private constructor() {} }\nexport class NewProject {}',
      ],
    ])('is not reported for %s', (_, source) => {
      const diagnostics = compileForDiagnostics(source);

      expect(diagnostics.map((d) => d.jsiiCode)).not.toContain(5022);
    });
  });
});

function validate(assembly: spec.Assembly, dependencyClosure: spec.Assembly[] = []): JsiiDiagnostic[] {
  // The validator only reads the dependency closure from the project info.
  const projectInfo = { dependencyClosure } as unknown as ProjectInfo;
  return new Validator(projectInfo, assembly).emit().diagnostics.filter(JsiiDiagnostic.isJsiiDiagnostic);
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
