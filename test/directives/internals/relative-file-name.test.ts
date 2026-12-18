import * as ts from 'typescript';
import { JsiiDiagnostic } from '../../../src';
import { Directives } from '../../../src/directives';
import { formatDiagnostic, stripAnsi } from '../../../src/utils';

// The directives of a TypeScript 6 source file made by hand, whose file name is not absolute. The files of a build
// always have absolute names, so this is the only way a diagnostic shows a relative name as it is (formatLocation in
// src/diagnostic.ts). The directives as a build reads them are in test/directives.test.ts.
test('a diagnostic in a file with a relative name shows the name as it is', () => {
  // Given
  const sourceFile = ts.createSourceFile(
    'test.ts',
    `/** @jsii absolutely-not-a-directive */ export class Internal { public constructor() {} }`,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const classDecl = sourceFile.statements[0];
  let hadDiagnostic = false;
  const onDiagnostic = (diag: JsiiDiagnostic) => {
    expect(hadDiagnostic).toBeFalsy();
    const formatted = formatDiagnostic(diag, __dirname);
    expect(stripAnsi(formatted)).toMatchInlineSnapshot(`
        "test.ts:1:5 - warning JSII2999: Unknown @jsii directive: "absolutely-not-a-directive". Refer to the jsii compiler documentation for more information. [jsii-directive/unknown]

        1 /** @jsii absolutely-not-a-directive */ export class Internal { public constructor() {} }
              ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

        "
      `);
    hadDiagnostic = true;
  };

  // When
  const directives = Directives.of(classDecl, onDiagnostic);

  // Then
  expect(hadDiagnostic).toBeTruthy();
  expect(directives.tsInternal).toBeFalsy();
  expect(directives.ignore).toBeFalsy();
});
