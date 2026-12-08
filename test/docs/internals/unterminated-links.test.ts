import { sourceToAssemblyHelper as compile } from '../../../src';

jest.setTimeout(60_000);

// These tests exercise `lastLinkOpener` and `closeUnterminatedLinkOnLine` of `src/docs.ts` with real doc comments.
// An unterminated `{@link}` is cut by TypeScript at the line break, and the next line is carried as its label.

function summaryOf(comment: string): string | undefined {
  const assembly = compile(`${comment}\nexport class Subject {}`);
  return assembly.types!['testpkg.Subject'].docs?.summary;
}

describe('a link opener inside the carried text of an unterminated link', () => {
  test('{@link at the end of a line is closed', () => {
    expect(summaryOf('/**\n * See {@link Foo\n * more {@link\n * end.\n */')).toBe('See {@link Foo} more {@link} end.');
  });

  test('{@link at the end of the comment is closed', () => {
    expect(summaryOf('/**\n * See {@link Foo\n * more {@link\n */')).toBe('See {@link Foo} more {@link}.');
  });

  test('{@link followed by a tab is closed', () => {
    expect(summaryOf('/**\n * See {@link Foo\n * more {@link\tx\n * end.\n */')).toBe(
      'See {@link Foo} more {@link x} end.',
    );
  });

  test('{@link followed by a tab at the end of a line is closed', () => {
    expect(summaryOf('/**\n * See {@link Foo\n * more {@link\t\n * end.\n */')).toBe(
      'See {@link Foo} more {@link} end.',
    );
  });

  test('{@linkcode at the end of a line is closed', () => {
    expect(summaryOf('/**\n * See {@link Foo\n * more {@linkcode\n * end.\n */')).toBe(
      'See {@link Foo} more {@linkcode} end.',
    );
  });
});

// https://github.com/aws/jsii-compiler/issues/3409
describe('a link without a label that is closed on a later line', () => {
  test('a label that is written on the opening line is joined with the next line', () => {
    expect(summaryOf('/**\n * See {@link Foo | lbl\n * end}.\n */')).toBe('See {@link Foo | lbl end}.');
  });

  test('drops the "*" of the next line from the label', () => {
    expect(summaryOf('/**\n * See {@link Foo\n * end}.\n */')).toBe('See {@link Foo | end}.');
  });

  test('drops the "*" of the next line from the label of a second link', () => {
    expect(summaryOf('/**\n * See {@link Foo | lbl\n * more {@link Bar\n * end}.\n */')).toBe(
      'See {@link Foo | lbl} more {@link Bar | end}.',
    );
  });

  test('closes the first link at the line break when the next line opens a link closed later', () => {
    expect(summaryOf('/**\n * See {@link Foo\n * more {@link Bar\n * end}.\n */')).toBe(
      'See {@link Foo} more {@link Bar | end}.',
    );
  });

  test('drops the "*" for an unresolved target, {@linkcode} and {@linkplain}', () => {
    expect(
      summaryOf('/**\n * See {@link Nope\n * end} and {@linkcode Foo\n * code} and {@linkplain Bar\n * plain}.\n */'),
    ).toBe('See {@link Nope | end} and {@linkcode Foo | code} and {@linkplain Bar | plain}.');
  });

  test('keeps the links before and after the repaired one in place', () => {
    expect(
      summaryOf('/**\n * One {@link Foo\n * a} two {@link Bar | b} three {@link Foo\n * c} four {@link Subject}.\n */'),
    ).toBe('One {@link Foo | a} two {@link Bar | b} three {@link Foo | c} four {@link Subject}.');
    expect(summaryOf('/**\n * Uses {@code x} then {@link Foo\n * end} ok.\n */')).toBe(
      'Uses {@code x} then {@link Foo | end} ok.',
    );
  });

  test('repairs every link that follows a link closed at the line break', () => {
    expect(
      summaryOf(
        '/**\n * See {@link Foo\n * more {@link Bar\n * end} then {@link Foo | x\n * y} and {@link Bar\n * z}.\n */',
      ),
    ).toBe('See {@link Foo} more {@link Bar | end} then {@link Foo | x y} and {@link Bar | z}.');
  });
});

describe('a link whose closing brace is alone on the next line', () => {
  test('the link is closed without a label', () => {
    expect(summaryOf('/** See {@link Foo\n * }. */')).toBe('See {@link Foo}.');
  });
});

// https://github.com/aws/jsii-compiler/issues/3465
describe('a link closed after an empty comment line', () => {
  test('drops the "*" of empty comment lines from the label', () => {
    expect(summaryOf('/**\n * See {@link Foo\n *\n * end}.\n */')).toBe('See {@link Foo | end}.');
  });

  test('drops the "*" when the link already has a label', () => {
    expect(summaryOf('/**\n * See {@link Foo | lbl\n *\n * end}.\n */')).toBe('See {@link Foo | lbl end}.');
  });

  test('drops the "*" across two to five consecutive empty comment lines', () => {
    for (const emptyLines of [2, 3, 4, 5]) {
      const gap = '\n *'.repeat(emptyLines);
      expect(summaryOf(`/**\n * See {@link Foo${gap}\n * end}.\n */`)).toBe('See {@link Foo | end}.');
      expect(summaryOf(`/**\n * See {@link Foo | lbl${gap}\n * end}.\n */`)).toBe('See {@link Foo | lbl end}.');
    }
  });

  test('drops the "*" when a link with empty lines uses {@linkcode}, {@linkplain}, or closes cleanly', () => {
    expect(summaryOf('/**\n * See {@linkcode Foo\n *\n * code} and {@linkplain Foo\n *\n * plain}.\n */')).toBe(
      'See {@linkcode Foo | code} and {@linkplain Foo | plain}.',
    );
    expect(summaryOf('/**\n * See {@link Foo\n *\n * }.\n */')).toBe('See {@link Foo}.');
  });
});
