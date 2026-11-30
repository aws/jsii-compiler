import * as ts from 'typescript';

import { TypeTracker } from '../../../src/type-tracker';

function enumDeclaration(source: string): ts.EnumDeclaration {
  const sf = ts.createSourceFile('test.ts', source, ts.ScriptTarget.ES2020, true);
  const decl = sf.statements.find(ts.isEnumDeclaration);
  if (!decl) {
    throw new Error('No enum in test source');
  }
  return decl;
}

// https://github.com/aws/jsii-compiler/issues/2949
describe('TypeTracker', () => {
  test('returns an enum member named by a string literal under its text', () => {
    const tracker = new TypeTracker();
    tracker.registerEnum('lib.Quoted', enumDeclaration('enum Quoted { PLAIN = 0, "QUOTED" = 1 }'));

    expect(Object.keys(tracker.getEnumMembers('lib.Quoted'))).toEqual(['PLAIN', 'QUOTED']);
  });

  test('returns an enum member with a computed string-literal name under its text', () => {
    const tracker = new TypeTracker();
    tracker.registerEnum('lib.Computed', enumDeclaration('enum Computed { ["A"] = 1, [`B`] = 2 }'));

    expect(Object.keys(tracker.getEnumMembers('lib.Computed'))).toEqual(['A', 'B']);
  });

  test('throws a readable error for an enum member with a computed name that is not a literal', () => {
    const tracker = new TypeTracker();
    tracker.registerEnum('lib.Computed', enumDeclaration('enum Computed { [name] = 1 }'));

    expect(() => tracker.getEnumMembers('lib.Computed')).toThrow(
      'Expected an identifier or a string literal, got ComputedPropertyName',
    );
  });
});
