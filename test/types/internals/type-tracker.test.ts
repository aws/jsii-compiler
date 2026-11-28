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

describe('TypeTracker', () => {
  test('returns the registered enum declaration', () => {
    const tracker = new TypeTracker();
    const decl = enumDeclaration('enum Color { Red, Green }');
    tracker.registerEnum('lib.Color', decl);

    expect(tracker.getEnum('lib.Color')).toBe(decl);
  });

  test('throws when asking for an enum that was never registered', () => {
    const tracker = new TypeTracker();

    expect(() => tracker.getEnum('lib.Missing')).toThrow('No declaration was registered for enum lib.Missing');
    expect(() => tracker.getEnumMembers('lib.Missing')).toThrow('No declaration was registered for enum lib.Missing');
  });

  test('returns enum members keyed by name', () => {
    const tracker = new TypeTracker();
    tracker.registerEnum('lib.Color', enumDeclaration('enum Color { Red, Green = "green" }'));

    const members = tracker.getEnumMembers('lib.Color');

    expect(Object.keys(members)).toEqual(['Red', 'Green']);
    expect(members.Green.initializer?.getText()).toBe('"green"');
  });

  // https://github.com/aws/jsii-compiler/issues/2949
  test('returns enum members named by string literals', () => {
    const tracker = new TypeTracker();
    tracker.registerEnum('lib.Quoted', enumDeclaration('enum Quoted { A, "QUOTED" = 1, \'SINGLE\' = 2 }'));

    expect(Object.keys(tracker.getEnumMembers('lib.Quoted'))).toEqual(['A', 'QUOTED', 'SINGLE']);
  });

  test('throws a readable error if an enum member name is neither an identifier nor a string literal', () => {
    const tracker = new TypeTracker();
    tracker.registerEnum('lib.Computed', enumDeclaration('enum Computed { ["A"] = 1 }'));

    expect(() => tracker.getEnumMembers('lib.Computed')).toThrow(
      'Expected an identifier or string literal as enum member name, got ComputedPropertyName',
    );
  });
});
