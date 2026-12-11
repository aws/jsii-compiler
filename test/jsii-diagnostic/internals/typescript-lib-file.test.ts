import { DiagnosticLocationFile, JsiiDiagnostic } from '../../../src/jsii-diagnostic';

describe('related information in the TypeScript lib files', () => {
  const at = (fileName: string, isDefaultLibrary: boolean) => ({
    file: new DiagnosticLocationFile(fileName, 'declare var Error: ErrorConstructor;'),
    start: 0,
    length: 5,
    isDefaultLibrary,
  });

  test.each([
    '/repo/node_modules/@typescript/typescript-linux-x64/lib/lib.es5.d.ts',
    '/repo/node_modules/typescript/lib/lib.es5.d.ts',
    '/repo/node_modules/@tsrs/linux-x64/lib.es5.d.ts',
    '/anywhere/else/lib.es5.d.ts',
  ])('is skipped for the default library file %s, wherever it is', (fileName) => {
    const diagnostic = JsiiDiagnostic.JSII_0001_PKG_MISSING_DESCRIPTION.createDetached()
      .addRelatedInformation(at(fileName, true), 'skipped')
      .addRelatedInformation(at('/repo/lib/index.ts', false), 'kept');
    expect(diagnostic.relatedInformation.map((info) => info.messageText)).toEqual(['kept']);
  });

  test('is kept for a file named like a lib file that the program does not report as one', () => {
    const diagnostic = JsiiDiagnostic.JSII_0001_PKG_MISSING_DESCRIPTION.createDetached().addRelatedInformation(
      at('/repo/node_modules/typescript/lib/lib.es5.d.ts', false),
      'kept',
    );
    expect(diagnostic.relatedInformation.map((info) => info.messageText)).toEqual(['kept']);
  });
});
