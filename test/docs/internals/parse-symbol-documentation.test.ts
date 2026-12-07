import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as ts from 'typescript';

import { parseSymbolDocumentation } from '../../../src/docs';

/**
 * TypeScript terminates a `{@link}` at the first newline, and leaks the rest of the label as text.
 * `parseSymbolDocumentation` repairs this by cross-checking the JSDoc AST against the rendered comment. These tests
 * feed it rendered comments that do not line up with the AST, which cannot be produced from source code alone.
 */

const SOURCE = `
/**
 * See {@link https://example.com | a label
 * on two lines} for details.
 */
export class Foo {}
`;

// A link that carries no label of its own and is closed on a later JSDoc line:
// TypeScript reads the next line as its label, keeping the line's `*` decoration.
const LATER_CLOSED_SOURCE = `
/**
 * See {@link Foo
 * end}.
 */
export class Foo {}
`;

// The same, as the second link of the comment: the first link is complete on its
// own line, so it occupies the first rendered `{@link}` opener.
const LATER_CLOSED_SECOND_SOURCE = `
/**
 * See {@link Bar} and {@link Foo
 * end}.
 */
export class Foo {}
`;

let workdir: string;
let program: ts.Program;
let symbol: ts.Symbol;
let laterClosedSymbol: ts.Symbol;
let laterClosedChecker: ts.TypeChecker;
let laterClosedSecondSymbol: ts.Symbol;
let laterClosedSecondChecker: ts.TypeChecker;

beforeAll(() => {
  workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsii-docs-guards-'));
  const file = path.join(workdir, 'index.ts');
  fs.writeFileSync(file, SOURCE);
  program = ts.createProgram([file], { noLib: true });
  const checker = program.getTypeChecker();
  const classDecl = program.getSourceFile(file)!.statements.find(ts.isClassDeclaration)!;
  symbol = checker.getSymbolAtLocation(classDecl.name!)!;

  const laterFile = path.join(workdir, 'later-closed.ts');
  fs.writeFileSync(laterFile, LATER_CLOSED_SOURCE);
  const laterProgram = ts.createProgram([laterFile], { noLib: true });
  laterClosedChecker = laterProgram.getTypeChecker();
  const laterDecl = laterProgram.getSourceFile(laterFile)!.statements.find(ts.isClassDeclaration)!;
  laterClosedSymbol = laterClosedChecker.getSymbolAtLocation(laterDecl.name!)!;

  const laterSecondFile = path.join(workdir, 'later-closed-second.ts');
  fs.writeFileSync(laterSecondFile, LATER_CLOSED_SECOND_SOURCE);
  const laterSecondProgram = ts.createProgram([laterSecondFile], { noLib: true });
  laterClosedSecondChecker = laterSecondProgram.getTypeChecker();
  const laterSecondDecl = laterSecondProgram.getSourceFile(laterSecondFile)!.statements.find(ts.isClassDeclaration)!;
  laterClosedSecondSymbol = laterClosedSecondChecker.getSymbolAtLocation(laterSecondDecl.name!)!;
});

afterAll(() => {
  fs.rmSync(workdir, { recursive: true, force: true });
});

/**
 * Wraps the real symbol so that its documentation comment is rendered as `text`, while its declarations (and their
 * JSDoc AST) remain those of the real source.
 */
function withRenderedComment(text: string, base: ts.Symbol = symbol): ts.Symbol {
  const parts: ts.SymbolDisplayPart[] = [{ kind: 'text', text }];
  return Object.create(base, {
    getDocumentationComment: { value: () => parts },
  });
}

test('repairs a truncated link when the rendered comment matches the source', () => {
  const rendered = 'See {@link https://example.com | a label} * on two lines} for details.';
  const result = parseSymbolDocumentation(withRenderedComment(rendered), program.getTypeChecker());

  expect(result.docs.summary).toBe('See {@link https://example.com | a label on two lines} for details.');
});

test('leaves the comment unchanged when the leaked label text is absent from the rendered comment', () => {
  const rendered = 'See {@link https://example.com | a label} but TypeScript rendered the tail differently.';
  const result = parseSymbolDocumentation(withRenderedComment(rendered), program.getTypeChecker());

  expect(result.docs.summary).toBe(rendered);
});

test('leaves the comment unchanged when the leaked label text is not preceded by a link tag', () => {
  // The leaked tail is found, but no `{@` precedes it, so there is no link to rewrite.
  const rendered = 'a label} * on two lines} then {@link later.';
  const result = parseSymbolDocumentation(withRenderedComment(rendered), program.getTypeChecker());

  expect(result.docs.summary).toBe(rendered);
});

test('repairs a link that is closed on a later line when the rendered comment matches the source', () => {
  const rendered = 'See {@link Foo | * end}.';
  const result = parseSymbolDocumentation(withRenderedComment(rendered, laterClosedSymbol), laterClosedChecker);

  expect(result.docs.summary).toBe('See {@link Foo | end}.');
});

test('leaves the comment unchanged when a link closed on a later line is absent from the rendered comment', () => {
  const rendered = 'No inline links in this rendering at all.';
  const result = parseSymbolDocumentation(withRenderedComment(rendered, laterClosedSymbol), laterClosedChecker);

  expect(result.docs.summary).toBe(rendered);
});

test('leaves the comment unchanged when a link closed on a later line has no closing brace in the rendered comment', () => {
  const rendered = 'See {@link Foo';
  const result = parseSymbolDocumentation(withRenderedComment(rendered, laterClosedSymbol), laterClosedChecker);

  expect(result.docs.summary).toBe('See {@link Foo.');
});

test('leaves the comment unchanged when the rendered comment has fewer links than the source', () => {
  // The source's second link is the later-closed one, but the rendered comment
  // only carries the first link, so no opener matches it.
  const rendered = 'See {@link Bar} and nothing else.';
  const result = parseSymbolDocumentation(
    withRenderedComment(rendered, laterClosedSecondSymbol),
    laterClosedSecondChecker,
  );

  expect(result.docs.summary).toBe(rendered);
});

test('leaves the comment unchanged when the rendered link is not the source link with a leaked decoration', () => {
  const rendered = 'See {@link Foo | a completely different label}.';
  const result = parseSymbolDocumentation(withRenderedComment(rendered, laterClosedSymbol), laterClosedChecker);

  expect(result.docs.summary).toBe(rendered);
});
