import { isInterfaceName, isStdlibDeclPath, splitSummary } from '../../../src/assembler';
import { compileJsiiForTest } from '../../../src/helpers';

// Unit tests for the pure helpers of the assembler.

describe('isInterfaceName (port of the classic Assembler rule)', () => {
  test.each([
    ['IBucket', true],
    ['IAMUser', true], // second char uppercase, even though third is uppercase too
    ['IDs', true],
    ['IonicColumnProps', false], // second char lowercase: not a behavioral name
    ['Bucket', false],
    ['I', false], // too short
  ])('%s -> %s', (name, expected) => {
    expect(isInterfaceName(name)).toBe(expected);
  });
});

describe('isStdlibDeclPath', () => {
  test.each([
    ['/toolchain/node_modules/lib/lib.es2022.d.ts', true],
    ['lib.dom.d.ts', true],
    ['/project/src/lib.foo.ts', false], // not a .d.ts
    ['/project/src/mylib.es5.d.ts', false], // must be exactly `lib.` after a separator
    ['/project/src/tag-lib.something.d.ts', false],
  ])('%s -> %s', (declPath, expected) => {
    expect(isStdlibDeclPath(declPath)).toBe(expected);
  });
});

describe('splitSummary (port of jsii docs.ts)', () => {
  test('single sentence gains a terminal period', () => {
    expect(splitSummary('Creates a bucket')).toEqual({ summary: 'Creates a bucket.', remarks: undefined });
  });

  test('first sentence becomes summary, rest becomes remarks', () => {
    expect(splitSummary('Creates a bucket. It is encrypted by default.')).toEqual({
      summary: 'Creates a bucket.',
      remarks: 'It is encrypted by default.',
    });
  });

  test('semicolon counts as terminal punctuation', () => {
    expect(splitSummary('the resource type;\nex: `AWS::S3::Bucket`')).toEqual({
      summary: 'the resource type;',
      remarks: 'ex: `AWS::S3::Bucket`',
    });
  });

  test('short first paragraph wins over the sentence split', () => {
    expect(splitSummary('A short title\n\nLonger body. With sentences.')).toEqual({
      summary: 'A short title.',
      remarks: 'Longer body. With sentences.',
    });
  });

  test('empty input produces no docs', () => {
    expect(splitSummary('')).toEqual({});
  });
});

describe('{@inheritDoc X}', () => {
  const compile = (source: string) => {
    const result = compileJsiiForTest(source, { captureDiagnostics: true });
    const warnings = result.diagnostics
      .filter((d) => (d as { jsiiCode?: number }).jsiiCode === 7002)
      .map((d) => `${d.messageText}`);
    if (result.type !== 'success') {
      throw new Error('The compilation failed');
    }
    return { assembly: result.assembly, warnings };
  };
  const BASE = `
    export class Base {
      /**
       * Base summary.
       *
       * Base remarks.
       * @param x the base x
       * @returns the base result
       * @default 7
       */
      public foo(x: number): number { return x; }
      /** Base bar. */
      public bar(): void {}
    }
    export interface IThing {
      /** The thing name. */
      readonly name: string;
    }
    /** Documented type. @stability stable */
    export class Documented {}
  `;
  const docsOf = (assembly: any, type: string, member: string) => {
    const t = assembly.types[`testpkg.${type}`];
    return [...(t.methods ?? []), ...(t.properties ?? [])].find((m: any) => m.name === member)?.docs;
  };

  test('an override takes the docs of the member it names, with its params and returns', () => {
    const { assembly, warnings } = compile(`${BASE}
      export class Sub extends Base {
        /** {@inheritDoc Base.foo} */
        public foo(x: number): number { return x; }
      }
    `);

    expect(docsOf(assembly, 'Sub', 'foo')).toEqual({
      summary: 'Base summary.',
      remarks: 'Base remarks.',
      returns: 'the base result',
    });
    const param = (assembly.types as any)['testpkg.Sub'].methods[0].parameters[0];
    expect(param.docs).toEqual({ summary: 'the base x.' });
    expect(warnings).toEqual([]);
  });

  test('a member that overrides nothing takes the docs of the member it names', () => {
    const { assembly } = compile(`${BASE}
      export class Other {
        /** {@inheritDoc Base.bar} */
        public bar(): void {}
        /** {@inheritDoc IThing.name} */
        public readonly name = 'x';
        /**
         * {@inheritDoc Base.foo}
         * @default 1
         */
        public qux(x: number): number { return x; }
      }
    `);

    expect(docsOf(assembly, 'Other', 'bar')).toEqual({ summary: 'Base bar.' });
    expect(docsOf(assembly, 'Other', 'name')).toEqual({ summary: 'The thing name.' });
    expect(docsOf(assembly, 'Other', 'qux')).toMatchObject({ summary: 'Base summary.', default: '1' });
  });

  test('a type takes the docs of the type it names, and keeps its own tags', () => {
    const { assembly } = compile(`${BASE}
      /** {@inheritDoc Documented} */
      export class Copy {}
    `);

    expect((assembly.types as any)['testpkg.Copy'].docs).toEqual({ summary: 'Documented type.' });
  });

  test('the docs of the name come before the own text', () => {
    const { assembly } = compile(`${BASE}
      export class Sub extends Base {
        /**
         * Own text.
         * {@inheritDoc Base.bar}
         */
        public bar(): void {}
      }
    `);

    expect(docsOf(assembly, 'Sub', 'bar')).toEqual({ summary: 'Base bar.', remarks: 'Own text.' });
  });

  test('a chain is followed to its end', () => {
    const { assembly } = compile(`${BASE}
      export class Mid {
        /** {@inheritDoc Base.bar} */
        public bar(): void {}
      }
      export class Last {
        /** {@inheritDoc Mid.bar} */
        public bar(): void {}
      }
    `);

    expect(docsOf(assembly, 'Last', 'bar')).toEqual({ summary: 'Base bar.' });
  });

  test('a cycle ends, and the members keep the docs they have', () => {
    const { assembly, warnings } = compile(`
      export class Cycle {
        /** Alpha. {@inheritDoc Cycle.b} */
        public a(): void {}
        /** Beta. {@inheritDoc Cycle.a} */
        public b(): void {}
        /** {@inheritDoc Cycle.loop} */
        public loop(): void {}
      }
    `);

    expect(docsOf(assembly, 'Cycle', 'a')).toEqual({ summary: 'Beta.', remarks: 'Alpha.' });
    expect(docsOf(assembly, 'Cycle', 'b')).toEqual({ summary: 'Alpha.', remarks: 'Beta.' });
    expect(docsOf(assembly, 'Cycle', 'loop')).toBeUndefined();
    expect(warnings).toEqual([]);
  });

  test('a name that is not found is a warning, and the member keeps its own docs', () => {
    const { assembly, warnings } = compile(`${BASE}
      export class Sub extends Base {
        /** Own. {@inheritDoc Nothing.here} */
        public foo(x: number): number { return x; }
        /** Own too. {@inheritDoc Base.missing} */
        public bar(): void {}
        /** Own as well. {@inheritDoc other-package#Base.foo} */
        public baz(): void {}
      }
    `);

    expect(docsOf(assembly, 'Sub', 'foo')).toEqual({ summary: 'Own.' });
    expect(docsOf(assembly, 'Sub', 'bar')).toEqual({ summary: 'Own too.' });
    expect(docsOf(assembly, 'Sub', 'baz')).toEqual({ summary: 'Own as well.' });
    expect(warnings).toEqual([
      expect.stringContaining('Cannot find "Nothing.here"'),
      expect.stringContaining('Cannot find "Base.missing"'),
      expect.stringContaining('Cannot find "other-package#Base.foo"'),
    ]);
  });

  describe('without a name, it takes the docs of the member of the same name in a super type', () => {
    test.each([
      ['the block tag', '/** @inheritDoc */', undefined],
      ['the block tag in lower case', '/** @inheritdoc */', undefined],
      ['the inline tag', '/** {@inheritDoc} */', undefined],
      ['the inline tag after own text', '/** Own text. {@inheritDoc} */', 'Own text.'],
      ['the block tag after own text', '/** Own text.\n * @inheritDoc */', 'Own text.'],
    ])('%s', (_, comment, ownText) => {
      const { assembly, warnings } = compile(`${BASE}
        export class Sub extends Base {
          ${comment}
          public bar(): void {}
        }
      `);

      // The block tags also stay as custom tags, as they do without this feature.
      expect(docsOf(assembly, 'Sub', 'bar')).toMatchObject(
        ownText == null ? { summary: 'Base bar.' } : { summary: 'Base bar.', remarks: ownText },
      );
      expect(warnings).toEqual([]);
    });
  });
});
