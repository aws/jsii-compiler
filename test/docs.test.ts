import * as spec from '@jsii/spec';
import { Stability } from '@jsii/spec';

import { compileJsiiForTest, sourceToAssemblyHelper as compile } from '../src';

jest.setTimeout(60_000);

// ----------------------------------------------------------------------
test('extract summary line from doc block, ends with a period', () => {
  const assembly = compile(`
    /**
     * Hello this is the documentation for this class
     */
    export class Foo {
      public bar() { }
    }
  `);

  expect(assembly.types!['testpkg.Foo'].docs).toEqual({
    summary: 'Hello this is the documentation for this class.',
  });
});

// ----------------------------------------------------------------------
test('extract remarks from whitespace-separated doc block', () => {
  const assembly = compile(`
    /**
     * Hello this is the documentation for this class.
     *
     * Here are some more details about it.
     *
     * It looks pretty good, doesn't it?
     */
    export class Foo {
      public bar() { }
    }
  `);

  expect(assembly.types!['testpkg.Foo'].docs!.remarks).toBe(
    "Here are some more details about it.\n\nIt looks pretty good, doesn't it?",
  );
});

test('preserves scoped package commands in inline code spans', () => {
  const assembly = compile(`
    /**
     * Summary.
     *
     * Install \`@scope/package\`.
     *
     * - npm: \`npm i @scope/package\`
     * - Yarn: \`yarn add @scope/package\`
     *
     * @custom Real tag
     */
    export interface Props {
      readonly name?: string;
    }
  `);

  expect(assembly.types!['testpkg.Props'].docs).toEqual({
    summary: 'Summary.',
    remarks: 'Install `@scope/package`.\n\n- npm: `npm i @scope/package`\n- Yarn: `yarn add @scope/package`',
    custom: { custom: 'Real tag' },
  });
});

test('does not let a stray backtick hide a tag on a later line', () => {
  const assembly = compile(`
    export interface Props {
      /**
       * The delimiter, for example \` (a backtick).
       * @default - use \`,\`
       */
      readonly delimiter?: string;
    }
  `);

  const props = assembly.types!['testpkg.Props'] as spec.InterfaceType;
  expect(props.properties![0].docs).toEqual({
    summary: 'The delimiter, for example ` (a backtick).',
    default: '- use `,`',
  });
});

test('does not validate a param-like word in inline code as a parameter tag', () => {
  const assembly = compile(`
    export class Foo {
      /**
       * Summary.
       *
       * Try \`cli @param value\`.
       *
       * @param arg Actual argument
       */
      public bar(arg: string) { Array.isArray(arg); }
    }
  `);

  const classType = assembly.types!['testpkg.Foo'] as spec.ClassType;
  expect(classType.methods![0].docs!.remarks).toBe('Try `cli @param value`.');
  expect(classType.methods![0].parameters![0].docs!.summary).toBe('Actual argument.');
});

// ----------------------------------------------------------------------
test('separate long doc comment into summary and remarks', () => {
  const assembly = compile(`
    /**
     * Lots of people enjoy writing very long captions here. I think it's because they
     * copy/paste them out of CloudFormation, which has a tendency to just have one
     * doc block per API item and no structural separation.
     */
    export class Foo {
      public bar() { }
    }
  `);

  expect(assembly.types!['testpkg.Foo'].docs).toEqual({
    summary: 'Lots of people enjoy writing very long captions here.',
    remarks:
      "I think it's because they\ncopy/paste them out of CloudFormation, which has a tendency to just have one\n" +
      'doc block per API item and no structural separation.',
  });
});

// ----------------------------------------------------------------------
test('separate non-space but newline terminated docs into summary&remarks', () => {
  const assembly = compile(`
    /**
     * Lots of people enjoy writing very long captions here.
     * I think it's because they copy/paste them out of CloudFormation,
     * which has a tendency to just have one
     * doc block per API item and no structural separation.
     */
    export class Foo {
      public bar() { }
    }
  `);

  expect(assembly.types!['testpkg.Foo'].docs).toEqual({
    summary: 'Lots of people enjoy writing very long captions here.',
    remarks:
      "I think it's because they copy/paste them out of CloudFormation,\nwhich has a tendency to just have one\n" +
      'doc block per API item and no structural separation.',
  });
});

// ----------------------------------------------------------------------
test('dont add period to summary that ends in exclamation mark', () => {
  const assembly = compile(`
    /**
     * I'm happy about this class!
     */
    export class Foo {
      public bar() { }
    }
  `);

  expect(assembly.types!['testpkg.Foo'].docs).toEqual({
    summary: "I'm happy about this class!",
  });
});

// ----------------------------------------------------------------------
test('parse method docs', () => {
  const assembly = compile(`
    export class Foo {
      /**
       * Do the foo
       */
      public bar(arg: string) { Array.isArray(arg); }
    }
  `);

  const classType = assembly.types!['testpkg.Foo'] as spec.ClassType;

  expect(classType.methods![0].docs).toEqual({
    summary: 'Do the foo.',
  });
});

// ----------------------------------------------------------------------
test('associate parameter comments with right parameter', () => {
  const assembly = compile(`
    export class Foo {
      /**
       * Do the foo
       *
       * @param arg First argument is best argument
       */
      public bar(arg: string) { Array.isArray(arg); }
    }
  `);

  const classType = assembly.types!['testpkg.Foo'] as spec.ClassType;

  expect(classType.methods![0].parameters![0].docs).toEqual({
    summary: 'First argument is best argument.',
  });
});

// ----------------------------------------------------------------------
test('read example', () => {
  const assembly = compile(`
    export class Foo {
      /**
       * Do the foo
       *
       * @example
       *
       * // Example of fooing it up:
       * new Foo().bar();
       */
      public bar() {}
    }
  `);

  const classType = assembly.types!['testpkg.Foo'] as spec.ClassType;

  expect(classType.methods![0].docs!.example).toBe('// Example of fooing it up:\n' + 'new Foo().bar();');
});

// ----------------------------------------------------------------------
test('read default value', () => {
  const assembly = compile(`
    export interface Foo {
      /**
       * The foo we're talking about
       *
       * @default Some foo
       */
      readonly foo?: string;
    }
  `);

  const classType = assembly.types!['testpkg.Foo'] as spec.InterfaceType;

  expect(classType.properties![0].docs!.default).toBe('Some foo');
});

// ----------------------------------------------------------------------
test('read "see" annotation', () => {
  const assembly = compile(`
    /**
     * @see http://lmgtfy.com/
     */
    export class Foo {
    }
  `);

  expect(assembly.types!['testpkg.Foo'].docs!.see).toBe('http://lmgtfy.com/');
});

// ----------------------------------------------------------------------
test('read "returns" annotation', () => {
  const assembly = compile(`
    export class Foo {
      /**
       * Do the foo
       *
       * @returns Nothing, why would it?
       */
      public bar(arg: string) { Array.isArray(arg); }
    }
  `);

  const classType = assembly.types!['testpkg.Foo'] as spec.ClassType;

  expect(classType.methods![0].docs!.returns).toBe('Nothing, why would it?');
});

// ----------------------------------------------------------------------
test('can haz deprecated', () => {
  const assembly = compile(`
    export class Foo {
      /**
       * Do the foo
       *
       * @deprecated These days we do the bar
       */
      public bar(arg: string) { Array.isArray(arg); }
    }
  `);

  const classType = assembly.types!['testpkg.Foo'] as spec.ClassType;

  expect(classType.methods![0].docs!.deprecated).toBe('These days we do the bar');
});

// ----------------------------------------------------------------------
test('can mark stable', () => {
  const assembly = compile(`
    /**
     * Rock solid Foo
     *
     * @stable
     */
    export class Foo {
    }
  `);

  const classType = assembly.types!['testpkg.Foo'] as spec.ClassType;

  expect(classType.docs!.stability).toBe(spec.Stability.Stable);
});

// ----------------------------------------------------------------------
test('can mark experimental', () => {
  const assembly = compile(`
    /**
     * Slightly less solid Foo
     *
     * @experimental
     */
    export class Foo {
    }
  `);

  const classType = assembly.types!['testpkg.Foo'] as spec.ClassType;

  expect(classType.docs!.stability).toBe(spec.Stability.Experimental);
});

// ----------------------------------------------------------------------

test('can mark external', () => {
  const assembly = compile(`
    /**
     * @stability external
     */
    export class Foo {
      public floop() {
        Array.isArray(3);
      }
    }
  `);

  const classType = assembly.types!['testpkg.Foo'] as spec.ClassType;
  const method = classType.methods!.find((m) => m.name === 'floop');

  expect(classType.docs!.stability).toBe(spec.Stability.External);
  expect(method!.docs!.stability).toBe(spec.Stability.External);
});

// ----------------------------------------------------------------------
test('can mark subclassable', () => {
  const assembly = compile(`
    /**
     * Become this Foo
     *
     * @subclassable
     */
    export class Foo {
    }
  `);

  const classType = assembly.types!['testpkg.Foo'] as spec.ClassType;

  expect(classType.docs!.subclassable).toBeTruthy();
});

// ----------------------------------------------------------------------
test('can add arbitrary tags', () => {
  const assembly = compile(`
    /**
     * @boop
     */
    export class Foo {
    }
  `);

  const classType = assembly.types!['testpkg.Foo'] as spec.ClassType;

  expect(classType.docs!.custom).toEqual({ boop: 'true' });
});

// ----------------------------------------------------------------------
test('a lone @ that starts no tag stays in the text (#3444)', () => {
  const assembly = compile(`
    /**
     * Summary.
     *
     * - Allowed characters: + - = . _ : / @.
     * - Tag keys are case sensitive.
     */
    export interface Props {
      readonly tags?: string;
    }
  `);

  // TypeScript starts a tag at an '@' that is not followed by a letter, which used to cut the text short
  // and file the rest under a tag named "". TypeScript 7 keeps the text as written.
  expect(assembly.types!['testpkg.Props'].docs).toEqual({
    summary: 'Summary.',
    remarks: '- Allowed characters: + - = . _ : / @.\n- Tag keys are case sensitive.',
  });
});

// ----------------------------------------------------------------------
test('a lone @ before a non-letter does not swallow the tags after it (#3444)', () => {
  const assembly = compile(`
    /**
     * Summary.
     *
     * - Allowed characters: @, . and /.
     * @see https://example.com/
     */
    export interface Props {
      readonly tags?: string;
    }
  `);

  expect(assembly.types!['testpkg.Props'].docs).toEqual({
    summary: 'Summary.',
    remarks: '- Allowed characters: @, . and /.',
    see: 'https://example.com/',
  });
});

// ----------------------------------------------------------------------
test('a lone @ rejoins the text with the line breaks it had in the source (#3444)', () => {
  const assembly = compile(`
    /**
     * Intro.
     *
     * Line one
     * @. starts line two.
     */
    export interface Props {
      readonly tags?: string;
    }
  `);

  // A paragraph or line break before the '@' must not collapse into a space: TypeScript 7 keeps
  // the comment as written, and so the line break survives into the remarks.
  expect(assembly.types!['testpkg.Props'].docs).toEqual({
    summary: 'Intro.',
    remarks: 'Line one\n@. starts line two.',
  });
});

// ----------------------------------------------------------------------
test('an @ followed by whitespace at the start of a line still starts a tag (#3444)', () => {
  const assembly = compile(`
    export class Foo {
      /**
       * Does things.
       * @returns the value
       * @ note
       */
      public bar(): string {
        return 'x';
      }
    }
  `);

  // TypeScript 7 also reads this '@' as a tag, so it is not text to give back.
  const classType = assembly.types!['testpkg.Foo'] as spec.ClassType;
  expect(classType.methods![0].docs).toEqual({
    summary: 'Does things.',
    returns: 'the value',
    custom: { '': 'note' },
  });
});

// ----------------------------------------------------------------------
test('two lone @s keep the whitespace that was between them (#3444)', () => {
  const assembly = compile(`
    /**
     * Use @. or @: here.
     */
    export interface Props {
      readonly tags?: string;
    }
  `);

  // The second '@' was written after a space; rejoining must not glue it onto the first one's text.
  expect(assembly.types!['testpkg.Props'].docs).toEqual({
    summary: 'Use @.',
    remarks: 'or @: here.',
  });
});

// ----------------------------------------------------------------------
test('a lone @ inside a tag stays in that tag (#3444)', () => {
  const assembly = compile(`
    export class Foo {
      /**
       * Does things.
       * @returns the value, or @. when none
       */
      public bar(): string {
        return 'x';
      }
    }
  `);

  // The '@' belongs to the tag's own text; it must not end the tag and leak into the remarks.
  const classType = assembly.types!['testpkg.Foo'] as spec.ClassType;
  expect(classType.methods![0].docs).toEqual({
    summary: 'Does things.',
    returns: 'the value, or @. when none',
  });
});

// ----------------------------------------------------------------------
test('a lone @ after @param stays in the parameter docs (#3444)', () => {
  const assembly = compile(`
    export class Foo {
      /**
       * Does things.
       * @param x allowed: + - @. and more
       */
      public bar(x: string): void {
        if (x) {
          return;
        }
      }
    }
  `);

  // The parameter keeps the '@' and the text after it; only what follows the sentence lands in remarks.
  const classType = assembly.types!['testpkg.Foo'] as spec.ClassType;
  expect(classType.methods![0].parameters![0].docs).toEqual({
    summary: 'allowed: + - @.',
    remarks: 'and more',
  });
  expect(classType.methods![0].docs).toEqual({ summary: 'Does things.' });
});

// ----------------------------------------------------------------------
test('stability is inherited from parent type', () => {
  const stabilities = [
    ['@deprecated Not good no more', Stability.Deprecated],
    ['@experimental', Stability.Experimental],
    ['@stable', Stability.Stable],
  ];

  for (const [tag, stability] of stabilities) {
    // eslint-disable-next-line no-await-in-loop
    const assembly = compile(`
      /**
       * ${tag}
       */
      export class Foo {
        constructor() {
          Array.isArray(3);
        }

        public bar() {
          Array.isArray(3);
        }
      }
    `);
    /* eslint-enable no-await-in-loop */

    const classType = assembly.types!['testpkg.Foo'] as spec.ClassType;
    const initializer = classType.initializer!;
    const method = classType.methods!.find((m) => m.name === 'bar')!;

    expect(classType.docs!.stability).toBe(stability);
    expect(initializer.docs!.stability).toBe(stability);
    expect(method.docs!.stability).toBe(stability);
  }
});

// ----------------------------------------------------------------------
test('@example can contain @ sign', () => {
  const assembly = compile(`
    /**
     * An IAM role to associate with the instance profile assigned to this Auto Scaling Group.
     *
     * @example
     *
     * import * as x from '@banana';
     */
    export class Foo {
    }
  `);

  const classType = assembly.types!['testpkg.Foo'] as spec.ClassType;
  expect(classType.docs!.example).toBe("import * as x from '@banana';");
});

// ----------------------------------------------------------------------
test('preserves {@link} labels that span multiple JSDoc lines', () => {
  const assembly = compile(`
    /**
     * Matches the content of a variable that comes from a state. See {@link https://case.contract-testing.io/docs/defining-contracts/state-definitions | state
     * definitions}
     * and {@link https://case.contract-testing.io/docs/reference/state-handlers | state handlers} for
     * more details.
     *
     * Also see {@link https://example.com/one-line | a one-line label}.
     * Compact: {@link https://x.dev|label}.
     * Compact multiline: {@link https://x.dev|label across
     * lines}.
     */
    export class Foo {
    }
  `);

  const docs = assembly.types!['testpkg.Foo'].docs!;
  const text = [docs.summary, docs.remarks].filter(Boolean).join('\n');

  expect(text).toContain(
    '{@link https://case.contract-testing.io/docs/defining-contracts/state-definitions | state definitions}',
  );
  expect(text).toContain('{@link https://case.contract-testing.io/docs/reference/state-handlers | state handlers}');
  expect(text).toContain('{@link https://example.com/one-line | a one-line label}');
  expect(text).toContain('{@link https://x.dev | label}.');
  expect(text).toContain('{@link https://x.dev | label across lines}');
  expect(text).not.toContain('https://x.dev|');

  expect(text.match(/state definitions/g)).toEqual(['state definitions']);
  expect(text).not.toMatch(/\*\s*definitions/);
});

// ----------------------------------------------------------------------
test('preserves multiline {@link} labels on methods and properties', () => {
  const assembly = compile(`
    export class Foo {
      /**
       * See {@link https://example.com/method | method
       * label} for details.
       */
      public bar() {}

      /**
       * See {@link https://example.com/property | property
       * label} for details.
       */
      public readonly baz: string = 'x';
    }
  `);

  const classType = assembly.types!['testpkg.Foo'] as spec.ClassType;
  const methodText = [classType.methods![0].docs?.summary, classType.methods![0].docs?.remarks]
    .filter(Boolean)
    .join('\n');
  const propertyText = [classType.properties![0].docs?.summary, classType.properties![0].docs?.remarks]
    .filter(Boolean)
    .join('\n');

  expect(methodText).toContain('{@link https://example.com/method | method label}');
  expect(methodText).not.toMatch(/\*\s*label/);
  expect(propertyText).toContain('{@link https://example.com/property | property label}');
  expect(propertyText).not.toMatch(/\*\s*label/);
});

// ----------------------------------------------------------------------
test('does not rewrite an earlier intact {@link} when a later label closes on its own line', () => {
  const assembly = compile(`
    /**
     * First {@link Bar | b} then {@link Baz | x
} end.
     */
    export class Foo {
    }
  `);

  const docs = assembly.types!['testpkg.Foo'].docs!;
  const text = [docs.summary, docs.remarks].filter(Boolean).join('\n');

  expect(text).toContain('{@link Bar | b}');
  expect(text).toContain('{@link Baz | x}');
  expect(text).not.toContain('{@link Baz | x }');
  expect(text).not.toContain('{@link Baz | x}}');
});

// ----------------------------------------------------------------------
test('renders {@link} labels as {@link target | label}', () => {
  const assembly = compile(`
    export class Foo {}
    /**
     * Resolved pipe {@link Foo | b}.
     * Resolved space {@link Foo some text}.
     * Unresolved pipe {@link Bar | b}.
     * Unresolved space {@link Bar some text}.
     * URL pipe {@link https://x.dev|label}.
     * URL space {@link https://x.dev label with spaces}.
     * Unlabeled resolved {@link Foo}.
     * Unlabeled unresolved {@link Bar}.
     * Unlabeled URL {@link https://x.dev}.
     */
    export class Probe {}
  `);

  const docs = assembly.types!['testpkg.Probe'].docs!;
  const text = [docs.summary, docs.remarks].filter(Boolean).join('\n');

  expect(text).toContain('Resolved pipe {@link Foo | b}.');
  expect(text).toContain('Resolved space {@link Foo | some text}.');
  expect(text).toContain('Unresolved pipe {@link Bar | b}.');
  expect(text).toContain('Unresolved space {@link Bar | some text}.');
  expect(text).toContain('URL pipe {@link https://x.dev | label}.');
  expect(text).toContain('URL space {@link https://x.dev | label with spaces}.');
  expect(text).toContain('Unlabeled resolved {@link Foo}.');
  // TypeScript renders an unlabeled unresolved name as `{@link Bar }` (trailing space).
  expect(text).toContain('Unlabeled unresolved {@link Bar }.');
  expect(text).not.toContain('Unlabeled unresolved {@link Bar |');
  expect(text).toContain('Unlabeled URL {@link https://x.dev}.');
  expect(text).not.toContain('{@link Foob}');
  expect(text).not.toContain('{@link Foosome text}');
});

// ----------------------------------------------------------------------
test('renders {@link} labels in @deprecated and @see as {@link target | label}', () => {
  const assembly = compile(`
    export class Foo {}
    /**
     * @deprecated use {@link Foo | the replacement} instead
     * @see {@link https://x.dev | see label}
     */
    export class Probe {}
  `);

  const docs = assembly.types!['testpkg.Probe'].docs!;
  expect(docs.deprecated).toBe('use {@link Foo | the replacement} instead');
  expect(docs.see).toBe('{@link https://x.dev | see label}');
});

// ----------------------------------------------------------------------
test('closes a {@link} that is never closed at the line break', () => {
  const assembly = compile(`
    /**
     * See {@link Foo | label
     * which continues without closing.
     */
    export class Foo {
    }

    /**
     * See {@link Foo
     * which continues.
     *
     * Then {@link Foo | intact} and {@link Foo
     * again.
     */
    export class Bar {
    }

    /**
     * Uses {@code x} and {@link Foo | lbl
     * again.
     *
     * Also {@inheritDoc Foo}, \`{@foo}\` and {@link Foo
     * here.
     */
    export class Baz {
    }

    /**
     * See {@link Foo | lbl
     * and {@code y}.
     */
    export class Qux {
    }
  `);

  expect(assembly.types!['testpkg.Foo'].docs!.summary).toBe('See {@link Foo | label} which continues without closing.');
  expect(assembly.types!['testpkg.Bar'].docs).toMatchObject({
    summary: 'See {@link Foo} which continues.',
    remarks: 'Then {@link Foo | intact} and {@link Foo} again.',
  });
  // Inline tags that are not links are plain text and must not shift which link is closed
  expect(assembly.types!['testpkg.Baz'].docs).toMatchObject({
    summary: 'Uses {@code x} and {@link Foo | lbl} again.',
    remarks: 'Also {@inheritDoc Foo}, `{@foo}` and {@link Foo} here.',
  });
  // ...and the `}` of a later inline tag does not close the link
  expect(assembly.types!['testpkg.Qux'].docs!.summary).toBe('See {@link Foo | lbl} and {@code y}.');
});

// ----------------------------------------------------------------------
// https://github.com/aws/jsii-compiler/issues/3282
test('closes a second {@link} carried over as the label of an unterminated {@link}', () => {
  const assembly = compile(`
    /**
     * Two {@link Foo
     * {@link Foo | b
     * end.
     */
    export class Foo {
    }

    /**
     * See {@link Foo
     * one. Also {@link Bar | b
     * two.
     */
    export class Bar {
    }
  `);

  expect(assembly.types!['testpkg.Foo'].docs!.summary).toBe('Two {@link Foo} {@link Foo | b} end.');
  expect(assembly.types!['testpkg.Bar'].docs).toMatchObject({
    summary: 'See {@link Foo} one.',
    remarks: 'Also {@link Bar | b} two.',
  });
});

// ----------------------------------------------------------------------
test('does not keep the "*" of the next line in the label of an unlabeled multiline {@link}', () => {
  const assembly = compile(`
    export class Bar {}

    /**
     * Use {@link Bar
     * the bar} to start.
     *
     * Then call {@link Foo.go | go
     * with} {@link Bar
     * a bar}, or {@link Bar
     * read {@link Foo
     * the docs}.
     */
    export class Foo {
      /**
       * Runs {@link Bar
       * once}.
       */
      public go() {}

      /**
       * See {@linkcode Bar
       * the code}.
       */
      public readonly name: string = 'x';
    }
  `);

  const classType = assembly.types!['testpkg.Foo'] as spec.ClassType;
  expect(classType.docs).toEqual({
    summary: 'Use {@link Bar | the bar} to start.',
    remarks: 'Then call {@link Foo.go | go with} {@link Bar | a bar}, or {@link Bar} read {@link Foo | the docs}.',
  });
  expect(classType.methods![0].docs?.summary).toBe('Runs {@link Bar | once}.');
  expect(classType.properties![0].docs?.summary).toBe('See {@linkcode Bar | the code}.');
});

// ----------------------------------------------------------------------
test('repairs the links after an unlabeled {@link} that carries another link opener', () => {
  const assembly = compile(`
    export class Bar {}

    /**
     * One {@link Foo
     * more {@link Bar
     * end} then {@link Foo
     * tail.
     */
    export class Foo {
      /**
       * See {@link Foo
       * one {@link Bar
       * two {@link Foo
       * end}.
       */
      public go() {}
    }
  `);

  const classType = assembly.types!['testpkg.Foo'] as spec.ClassType;
  expect(classType.docs).toEqual({
    summary: 'One {@link Foo} more {@link Bar | end} then {@link Foo} tail.',
  });
  expect(classType.methods![0].docs?.summary).toBe('See {@link Foo} one {@link Bar} two {@link Foo | end}.');
});

// ----------------------------------------------------------------------
test('keeps the links of a getter doc when the setter doc has an unlabeled multiline {@link}', () => {
  const assembly = compile(`
    export class Bar {}

    export class Foo {
      private _x = 1;

      /**
       * A {@link Foo | lbl} ok.
       */
      public get x(): number {
        return this._x;
      }

      /**
       * B {@link Bar
       * y}.
       */
      public set x(v: number) {
        this._x = v;
      }
    }
  `);

  const classType = assembly.types!['testpkg.Foo'] as spec.ClassType;
  expect(classType.properties![0].docs).toEqual({
    summary: 'A {@link Foo | lbl} ok.',
    remarks: 'B {@link Bar | y}.',
  });
});

// ----------------------------------------------------------------------
test('repairs the own doc of a member with @inheritDoc when the inherited doc has links', () => {
  const assembly = compile(`
    export class Bar {}

    export interface IThing {
      /**
       * A {@link Bar | lbl} ok.
       */
      readonly x: number;

      /**
       * First {@link Bar | y} ok.
       */
      readonly sameLabel: number;

      /**
       * Empty gap inherited {@link Bar | base}.
       */
      readonly withEmptyLine: number;

      /**
       * Inherited {@link Bar | base}.
       */
      accessorProp: number;

      /**
       * Getter {@link Bar | g}.
       */
      getterInheritProp: number;

      /**
       * See {@link Bar | base}.
       */
      readonly linkOnlyProp: number;

      /**
       * Identical getter/setter {@link Bar | base}.
       */
      accessorIdentical: number;

      /**
       * Overlap base {@link Bar | base}.
       */
      accessorOverlap: number;

      /**
       * Base {@linkcode Bar | c} and {@linkplain Bar | p}.
       */
      readonly mixedKindProp: number;
    }

    export class Foo implements IThing {
      /**
       * B {@link Bar
       * y}.
       * @inheritDoc
       */
      public readonly x = 1;

      /**
       * Second {@link Bar
       * y}.
       * @inheritDoc
       */
      public readonly sameLabel = 1;

      /**
       * Own {@link Bar
       *
       * y}.
       * @inheritDoc
       */
      public readonly withEmptyLine = 1;

      /**
       * Getter {@link Bar
       * g}.
       */
      public get accessorProp(): number {
        return 1;
      }

      /**
       * Setter {@link Bar
       * s}.
       * @inheritDoc
       */
      public set accessorProp(_v: number) {}

      /**
       * Getter {@link Bar
       * g}.
       * @inheritDoc
       */
      public get getterInheritProp(): number {
        return 1;
      }

      /**
       * Setter {@link Bar
       * s}.
       */
      public set getterInheritProp(_v: number) {}

      /**
       * {@link Bar
       * own}.
       * @inheritDoc
       */
      public readonly linkOnlyProp = 1;

      /**
       * Item {@link Bar
       * same}.
       * @inheritDoc
       */
      public get accessorIdentical(): number {
        return 1;
      }

      /**
       * Item {@link Bar
       * same}.
       */
      public set accessorIdentical(_v: number) {}

      /**
       * Item {@link Bar
       * same}.
       * @inheritDoc
       */
      public get accessorOverlap(): number {
        return 1;
      }

      /**
       * Item {@link Bar
       * same}. Extra {@link Bar
       * end}.
       */
      public set accessorOverlap(_v: number) {}

      /**
       * Own {@linkcode Bar
       * oc} and {@linkplain Bar
       * op}.
       * @inheritDoc
       */
      public readonly mixedKindProp = 1;
    }
  `);

  const classType = assembly.types!['testpkg.Foo'] as spec.ClassType;
  const docsOf = (name: string) => classType.properties!.find((p) => p.name === name)?.docs;
  expect(docsOf('x')).toMatchObject({
    summary: 'A {@link Bar | lbl} ok.',
    remarks: 'B {@link Bar | y}.',
  });
  expect(docsOf('sameLabel')).toMatchObject({
    summary: 'First {@link Bar | y} ok.',
    remarks: 'Second {@link Bar | y}.',
  });
  expect(docsOf('withEmptyLine')).toMatchObject({
    summary: 'Empty gap inherited {@link Bar | base}.',
    remarks: 'Own {@link Bar | y}.',
  });
  expect(docsOf('accessorProp')).toMatchObject({
    summary: 'Inherited {@link Bar | base}.',
    remarks: 'Getter {@link Bar | g}.\nSetter {@link Bar | s}.',
  });
  expect(docsOf('getterInheritProp')).toMatchObject({
    summary: 'Getter {@link Bar | g}.',
    remarks: 'Getter {@link Bar | g}.\nSetter {@link Bar | s}.',
  });
  expect(docsOf('linkOnlyProp')).toMatchObject({
    summary: 'See {@link Bar | base}.',
    remarks: '{@link Bar | own}.',
  });
  expect(docsOf('accessorIdentical')).toMatchObject({
    summary: 'Identical getter/setter {@link Bar | base}.',
    remarks: 'Item {@link Bar | same}.',
  });
  expect(docsOf('accessorOverlap')).toMatchObject({
    summary: 'Overlap base {@link Bar | base}.',
    remarks: 'Item {@link Bar | same}.\nItem {@link Bar | same}. Extra {@link Bar | end}.',
  });
  expect(docsOf('mixedKindProp')).toMatchObject({
    summary: 'Base {@linkcode Bar | c} and {@linkplain Bar | p}.',
    remarks: 'Own {@linkcode Bar | oc} and {@linkplain Bar | op}.',
  });
});

// ----------------------------------------------------------------------
test('renders {@link} in docs of a property declared through a constructor parameter', () => {
  const assembly = compile(`
    export class Foo {
      /**
       * Creates a Foo.
       *
       * @param value the {@link Foo | value} to wrap
       */
      public constructor(public readonly value: string) {}
    }
  `);

  const classType = assembly.types!['testpkg.Foo'] as spec.ClassType;
  expect(classType.properties!.find((p) => p.name === 'value')!.docs).toEqual({
    summary: 'the {@link Foo | value} to wrap.',
  });
});

// ----------------------------------------------------------------------
describe('@stability', () => {
  test.each([
    ['stable', Stability.Stable],
    ['experimental', Stability.Experimental],
    ['external', Stability.External],
    ['deprecated', Stability.Deprecated],
  ])('@stability %s', (value, expected) => {
    const assembly = compile(`
      /**
       * @stability ${value}
       */
      export class Foo {
      }
    `);

    expect(assembly.types!['testpkg.Foo'].docs!.stability).toBe(expected);
  });

  test('@deprecated can be combined with @stability deprecated', () => {
    const assembly = compile(`
      /**
       * @stability deprecated
       * @deprecated Use something else
       */
      export class Foo {
      }
    `);

    expect(assembly.types!['testpkg.Foo'].docs).toEqual({
      stability: Stability.Deprecated,
      deprecated: 'Use something else',
    });
  });
});

// ----------------------------------------------------------------------
describe('documentation errors (JSII7999)', () => {
  function documentationErrors(source: string): string[] {
    const { diagnostics } = compileJsiiForTest(source, { captureDiagnostics: true });
    return diagnostics.filter((d) => (d as { jsiiCode?: number }).jsiiCode === 7999).map((d) => `${d.messageText}`);
  }

  test('unrecognized @stability value', () => {
    expect(
      documentationErrors(`
        /** @stability banana */
        export class Foo {}
      `),
    ).toEqual(["Unrecognized @stability: 'banana'"]);
  });

  test.each([
    ['@stability stable', '@experimental'],
    ['@stability experimental', '@stable'],
    ['@experimental', '@stable'],
  ])('%s combined with %s', (first, second) => {
    expect(
      documentationErrors(`
        /**
         * ${first}
         * ${second}
         */
        export class Foo {}
      `),
    ).toEqual(['Use only one of @stability, @experimental or @stable']);
  });

  test('@deprecated combined with another @stability', () => {
    expect(
      documentationErrors(`
        /**
         * @stability stable
         * @deprecated Use something else
         */
        export class Foo {}
      `),
    ).toEqual(["@deprecated tag requires '@stability deprecated' or no @stability at all."]);
  });

  test('@deprecated without a reason', () => {
    expect(
      documentationErrors(`
        /** @deprecated */
        export class Foo {}
      `),
    ).toEqual(['@deprecated tag needs a reason and/or suggested alternatives.']);
  });

  test('@example with code block fences', () => {
    expect(
      documentationErrors(`
        /**
         * @example
         * \`\`\`ts
         * new Foo();
         * \`\`\`
         */
        export class Foo {}
      `),
    ).toEqual(['@example must be code only, no code block fences allowed.']);
  });

  test('valid documentation does not produce errors', () => {
    expect(
      documentationErrors(`
        /**
         * Hello.
         *
         * @stability experimental
         * @example new Foo();
         */
        export class Foo {}
      `),
    ).toEqual([]);
  });
});

// ----------------------------------------------------------------------
describe('@example followed by an unrecognized tag', () => {
  test('preserves the decorator and the code that follows it', () => {
    const assembly = compile(`
      /**
       * Summary.
       *
       * @example
       * const x = 1;
       * @decorator
       * class Foo {}
       */
      export class Foo {
      }
    `);

    expect(assembly.types!['testpkg.Foo'].docs!.example).toBe('const x = 1;\n@decorator\nclass Foo {}');
  });

  test('keeps decorator arguments on the same line at the start of an example', () => {
    const assembly = compile(`
      /**
       * @example
       * @framework.Component({ selector: 'foo' })
       * class Foo {}
       * @stable
       */
      export class Foo {}
    `);

    const docs = assembly.types!['testpkg.Foo'].docs!;
    expect(docs.example).toBe("@framework.Component({ selector: 'foo' })\nclass Foo {}");
    expect(docs.stability).toBe(Stability.Stable);
  });

  test('a recognized tag after the example ends the example', () => {
    const assembly = compile(`
      /**
       * Summary.
       *
       * @example
       * const x = 1;
       * @stable
       */
      export class Foo {
      }
    `);

    const docs = assembly.types!['testpkg.Foo'].docs!;
    expect(docs.example).toBe('const x = 1;');
    expect(docs.stability).toBe(Stability.Stable);
  });
});
