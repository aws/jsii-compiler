import * as spec from '@jsii/spec';
import * as ts from 'typescript';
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
