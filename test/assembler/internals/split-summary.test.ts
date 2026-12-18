import { splitSummary } from '../../../src/assembler';

// Every caller of splitSummary in the assembler passes a text that is not empty, so a build never reaches this case.
// The summary and remarks of real doc comments are in test/docs.test.ts ("summary and remarks").
test('empty input produces no docs', () => {
  expect(splitSummary('')).toEqual({});
});
