import { compileJsiiForTest } from '../../src/helpers';

// How a declaration takes the docs of another one with the inline `{@inheritDoc X}` tag.
describe('{@inheritDoc X}', () => {
  const compile = async (source: string) => {
    const result = await compileJsiiForTest(source, { captureDiagnostics: true });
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

  test('an override takes the docs of the member it names, with its params and returns', async () => {
    const { assembly, warnings } = await compile(`${BASE}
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

  test('a member that overrides nothing takes the docs of the member it names', async () => {
    const { assembly } = await compile(`${BASE}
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

  test('a type takes the docs of the type it names, and keeps its own tags', async () => {
    const { assembly } = await compile(`${BASE}
      /** {@inheritDoc Documented} */
      export class Copy {}
    `);

    expect((assembly.types as any)['testpkg.Copy'].docs).toEqual({ summary: 'Documented type.' });
  });

  test('the docs of the name come before the own text', async () => {
    const { assembly } = await compile(`${BASE}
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

  test('a chain is followed to its end', async () => {
    const { assembly } = await compile(`${BASE}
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

  test('a cycle ends, and the members keep the docs they have', async () => {
    const { assembly, warnings } = await compile(`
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

  test('a name that is not found is a warning, and the member keeps its own docs', async () => {
    const { assembly, warnings } = await compile(`${BASE}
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
    ])('%s', async (_, comment, ownText) => {
      const { assembly, warnings } = await compile(`${BASE}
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
