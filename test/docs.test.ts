import * as spec from '@jsii/spec';
import { Stability } from '@jsii/spec';

import { compileJsiiForTest, sourceToAssemblyHelper as compile } from '../src';

jest.setTimeout(60_000);

// ----------------------------------------------------------------------
test('extract summary line from doc block, ends with a period', async () => {
  const assembly = await compile(`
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
test('extract remarks from whitespace-separated doc block', async () => {
  const assembly = await compile(`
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

test('preserves scoped package commands in inline code spans', async () => {
  const assembly = await compile(`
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

test('does not let a stray backtick hide a tag on a later line', async () => {
  const assembly = await compile(`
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

test('does not validate a param-like word in inline code as a parameter tag', async () => {
  const assembly = await compile(`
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

test.each([
  ['@param x - the text', 'the text.'],
  ['@param x the text', 'the text.'],
  ['@param x -the text', '-the text.'],
  ['@param x --flag to set', '--flag to set.'],
  ['@param x -1 is the default', '-1 is the default.'],
  ['@param x -\n       * the text', 'the text.'],
  ['@param x - first line\n       * second line', 'first line second line.'],
])('the hyphen after the name of a @param tag is not part of its docs: %j', (tag, summary) => {
  const assembly = compile(`
    export class Foo {
      /**
       * Summary.
       *
       * ${tag}
       */
      public bar(x: string) { Array.isArray(x); }
    }
  `);

  const classType = assembly.types!['testpkg.Foo'] as spec.ClassType;
  expect(classType.methods![0].parameters![0].docs!.summary).toBe(summary);
});

test('a @param tag with nothing after the hyphen has no docs', () => {
  const assembly = compile(`
    export class Foo {
      /**
       * Summary.
       *
       * @param x -
       */
      public bar(x: string) { Array.isArray(x); }
    }
  `);

  const classType = assembly.types!['testpkg.Foo'] as spec.ClassType;
  expect(classType.methods![0].parameters![0].docs).toBeUndefined();
});

// ----------------------------------------------------------------------
test('separate long doc comment into summary and remarks', async () => {
  const assembly = await compile(`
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
test('separate non-space but newline terminated docs into summary&remarks', async () => {
  const assembly = await compile(`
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
test('dont add period to summary that ends in exclamation mark', async () => {
  const assembly = await compile(`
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
test('parse method docs', async () => {
  const assembly = await compile(`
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
test('associate parameter comments with right parameter', async () => {
  const assembly = await compile(`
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
test('read example', async () => {
  const assembly = await compile(`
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
test('read default value', async () => {
  const assembly = await compile(`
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
test('read "see" annotation', async () => {
  const assembly = await compile(`
    /**
     * @see http://aws.amazon.com/
     */
    export class Foo {
    }
  `);

  expect(assembly.types!['testpkg.Foo'].docs!.see).toBe('http://aws.amazon.com/');
});

// ----------------------------------------------------------------------
test('read "returns" annotation', async () => {
  const assembly = await compile(`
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
test('can haz deprecated', async () => {
  const assembly = await compile(`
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
test('can mark stable', async () => {
  const assembly = await compile(`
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
test('can mark experimental', async () => {
  const assembly = await compile(`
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

test('can mark external', async () => {
  const assembly = await compile(`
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
test('can mark subclassable', async () => {
  const assembly = await compile(`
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
test('can add arbitrary tags', async () => {
  const assembly = await compile(`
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
test('a lone @ that starts no tag stays in the text (#3444)', async () => {
  const assembly = await compile(`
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
test('a lone @ before a non-letter does not swallow the tags after it (#3444)', async () => {
  const assembly = await compile(`
    /**
     * Summary.
     *
     * - Allowed characters: @, . and /.
     * @see https://aws.amazon.com/
     */
    export interface Props {
      readonly tags?: string;
    }
  `);

  expect(assembly.types!['testpkg.Props'].docs).toEqual({
    summary: 'Summary.',
    remarks: '- Allowed characters: @, . and /.',
    see: 'https://aws.amazon.com/',
  });
});

// ----------------------------------------------------------------------
test('a lone @ rejoins the text with the line breaks it had in the source (#3444)', async () => {
  const assembly = await compile(`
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
test('an @ followed by whitespace at the start of a line starts no tag (#3444)', async () => {
  const assembly = await compile(`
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

  // A tag has a name. An '@' followed by whitespace starts no tag, so it stays in the text of the tag before it.
  const classType = assembly.types!['testpkg.Foo'] as spec.ClassType;
  expect(classType.methods![0].docs).toEqual({
    summary: 'Does things.',
    returns: 'the value\n@ note',
  });
});

// ----------------------------------------------------------------------
test('two lone @s keep the whitespace that was between them (#3444)', async () => {
  const assembly = await compile(`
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
test('a lone @ inside a tag stays in that tag (#3444)', async () => {
  const assembly = await compile(`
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
test('a lone @ after @param stays in the parameter docs (#3444)', async () => {
  const assembly = await compile(`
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
test('stability is inherited from parent type', async () => {
  const stabilities = [
    ['@deprecated Not good no more', Stability.Deprecated],
    ['@experimental', Stability.Experimental],
    ['@stable', Stability.Stable],
  ];

  for (const [tag, stability] of stabilities) {
    // eslint-disable-next-line no-await-in-loop
    const assembly = await compile(`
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
test('@example can contain @ sign', async () => {
  const assembly = await compile(`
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
test('preserves {@link} labels that span multiple JSDoc lines', async () => {
  const assembly = await compile(`
    /**
     * Matches the content of a variable that comes from a state. See {@link https://docs.aws.amazon.com/cdk/v2/guide/defining-contracts/state-definitions | state
     * definitions}
     * and {@link https://docs.aws.amazon.com/cdk/v2/guide/reference/state-handlers | state handlers} for
     * more details.
     *
     * Also see {@link https://aws.amazon.com/one-line | a one-line label}.
     * Compact: {@link https://aws.com|label}.
     * Compact multiline: {@link https://aws.com|label across
     * lines}.
     */
    export class Foo {
    }
  `);

  const docs = assembly.types!['testpkg.Foo'].docs!;
  const text = [docs.summary, docs.remarks].filter(Boolean).join('\n');

  expect(text).toContain(
    '{@link https://docs.aws.amazon.com/cdk/v2/guide/defining-contracts/state-definitions | state definitions}',
  );
  expect(text).toContain('{@link https://docs.aws.amazon.com/cdk/v2/guide/reference/state-handlers | state handlers}');
  expect(text).toContain('{@link https://aws.amazon.com/one-line | a one-line label}');
  expect(text).toContain('{@link https://aws.com|label}.');
  expect(text).toContain('{@link https://aws.com|label across lines}');

  expect(text.match(/state definitions/g)).toEqual(['state definitions']);
  expect(text).not.toMatch(/\*\s*definitions/);
});

// ----------------------------------------------------------------------
test('preserves multiline {@link} labels on methods and properties', async () => {
  const assembly = await compile(`
    export class Foo {
      /**
       * See {@link https://aws.amazon.com/method | method
       * label} for details.
       */
      public bar() {}

      /**
       * See {@link https://aws.amazon.com/property | property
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

  expect(methodText).toContain('{@link https://aws.amazon.com/method | method label}');
  expect(methodText).not.toMatch(/\*\s*label/);
  expect(propertyText).toContain('{@link https://aws.amazon.com/property | property label}');
  expect(propertyText).not.toMatch(/\*\s*label/);
});

// ----------------------------------------------------------------------
test('does not rewrite an earlier intact {@link} when a later label closes on its own line', async () => {
  const assembly = await compile(`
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
  // The line break inside the link is a space, and nothing else about the link is rewritten.
  expect(text).toContain('{@link Baz | x }');
  expect(text).not.toContain('{@link Baz | x}}');
});

// ----------------------------------------------------------------------
test('gives {@link} labels as written', async () => {
  const assembly = await compile(`
    export class Foo {}
    /**
     * Resolved pipe {@link Foo | b}.
     * Resolved space {@link Foo some text}.
     * Unresolved pipe {@link Bar | b}.
     * Unresolved space {@link Bar some text}.
     * URL pipe {@link https://aws.com|label}.
     * URL space {@link https://aws.com label with spaces}.
     * Unlabeled resolved {@link Foo}.
     * Unlabeled unresolved {@link Bar}.
     * Unlabeled URL {@link https://aws.com}.
     */
    export class Probe {}
  `);

  const docs = assembly.types!['testpkg.Probe'].docs!;
  const text = [docs.summary, docs.remarks].filter(Boolean).join('\n');

  // Links are given as written, whether their target resolves or not.
  expect(text).toContain('Resolved pipe {@link Foo | b}.');
  expect(text).toContain('Resolved space {@link Foo some text}.');
  expect(text).toContain('Unresolved pipe {@link Bar | b}.');
  expect(text).toContain('Unresolved space {@link Bar some text}.');
  expect(text).toContain('URL pipe {@link https://aws.com|label}.');
  expect(text).toContain('URL space {@link https://aws.com label with spaces}.');
  expect(text).toContain('Unlabeled resolved {@link Foo}.');
  expect(text).toContain('Unlabeled unresolved {@link Bar}.');
  expect(text).toContain('Unlabeled URL {@link https://aws.com}.');
});

// ----------------------------------------------------------------------
test('renders {@link} labels in @deprecated and @see as {@link target | label}', async () => {
  const assembly = await compile(`
    export class Foo {}
    /**
     * @deprecated use {@link Foo | the replacement} instead
     * @see {@link https://aws.com | see label}
     */
    export class Probe {}
  `);

  const docs = assembly.types!['testpkg.Probe'].docs!;
  expect(docs.deprecated).toBe('use {@link Foo | the replacement} instead');
  expect(docs.see).toBe('{@link https://aws.com | see label}');
});

// ----------------------------------------------------------------------
test('leaves a {@link} that is never closed as written', async () => {
  const assembly = await compile(`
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
     * Also \`{@foo}\` and {@link Foo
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

  // A link that is never closed is not guessed at: the text stays as written, and no tag is read out of it.
  expect(assembly.types!['testpkg.Foo'].docs!.summary).toBe('See {@link Foo | label which continues without closing.');
  expect(assembly.types!['testpkg.Bar'].docs).toMatchObject({
    summary: 'See {@link Foo which continues.',
    remarks: 'Then {@link Foo | intact} and {@link Foo\nagain.',
  });
  expect(assembly.types!['testpkg.Baz'].docs).toMatchObject({
    summary: 'Uses {@code x} and {@link Foo | lbl again.',
    remarks: 'Also `{@foo}` and {@link Foo\nhere.',
  });
  expect(assembly.types!['testpkg.Qux'].docs!.summary).toBe('See {@link Foo | lbl and {@code y}.');
});

// ----------------------------------------------------------------------
// https://github.com/aws/jsii-compiler/issues/3282
test('leaves a second {@link} after an unterminated {@link} as written', async () => {
  const assembly = await compile(`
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

  expect(assembly.types!['testpkg.Foo'].docs!.summary).toBe('Two {@link Foo {@link Foo | b end.');
  expect(assembly.types!['testpkg.Bar'].docs).toMatchObject({
    summary: 'See {@link Foo one.',
    remarks: 'Also {@link Bar | b\ntwo.',
  });
});

// ----------------------------------------------------------------------
test('does not keep the "*" of the next line in the label of a multiline {@link}', async () => {
  const assembly = await compile(`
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
    summary: 'Use {@link Bar the bar} to start.',
    remarks: 'Then call {@link Foo.go | go with} {@link Bar a bar}, or {@link Bar\nread {@link Foo the docs}.',
  });
  expect(classType.methods![0].docs?.summary).toBe('Runs {@link Bar once}.');
  expect(classType.properties![0].docs?.summary).toBe('See {@linkcode Bar the code}.');
});

// ----------------------------------------------------------------------
test('leaves the links after an unclosed {@link} that carries another link opener as written', async () => {
  const assembly = await compile(`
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
    summary: 'One {@link Foo more {@link Bar end} then {@link Foo tail.',
  });
  expect(classType.methods![0].docs?.summary).toBe('See {@link Foo one {@link Bar two {@link Foo end}.');
});

// ----------------------------------------------------------------------
test('keeps the links of a getter doc when the setter doc has a multiline {@link}', async () => {
  const assembly = await compile(`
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
    remarks: 'B {@link Bar y}.',
  });
});

// ----------------------------------------------------------------------
test('gives the own doc of a member with @inheritDoc after the inherited doc, links as written', async () => {
  const assembly = await compile(`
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
  expect(await docsOf('x')).toMatchObject({
    summary: 'A {@link Bar | lbl} ok.',
    remarks: 'B {@link Bar y}.',
  });
  expect(await docsOf('sameLabel')).toMatchObject({
    summary: 'First {@link Bar | y} ok.',
    remarks: 'Second {@link Bar y}.',
  });
  expect(await docsOf('withEmptyLine')).toMatchObject({
    summary: 'Empty gap inherited {@link Bar | base}.',
    remarks: 'Own {@link Bar y}.',
  });
  expect(await docsOf('accessorProp')).toMatchObject({
    summary: 'Inherited {@link Bar | base}.',
    remarks: 'Getter {@link Bar g}.\nSetter {@link Bar s}.',
  });
  expect(await docsOf('getterInheritProp')).toMatchObject({
    summary: 'Getter {@link Bar | g}.',
    remarks: 'Getter {@link Bar g}.\nSetter {@link Bar s}.',
  });
  expect(await docsOf('linkOnlyProp')).toMatchObject({
    summary: 'See {@link Bar | base}.',
    remarks: '{@link Bar own}.',
  });
  expect(await docsOf('accessorIdentical')).toMatchObject({
    summary: 'Identical getter/setter {@link Bar | base}.',
    remarks: 'Item {@link Bar same}.',
  });
  expect(await docsOf('accessorOverlap')).toMatchObject({
    summary: 'Overlap base {@link Bar | base}.',
    remarks: 'Item {@link Bar same}.\nItem {@link Bar same}. Extra {@link Bar end}.',
  });
  expect(await docsOf('mixedKindProp')).toMatchObject({
    summary: 'Base {@linkcode Bar | c} and {@linkplain Bar | p}.',
    remarks: 'Own {@linkcode Bar oc} and {@linkplain Bar op}.',
  });
});

// ----------------------------------------------------------------------
test('renders {@link} in docs of a property declared through a constructor parameter', async () => {
  const assembly = await compile(`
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
  ])('@stability %s', async (value, expected) => {
    const assembly = await compile(`
      /**
       * @stability ${value}
       */
      export class Foo {
      }
    `);

    expect(assembly.types!['testpkg.Foo'].docs!.stability).toBe(expected);
  });

  test('@deprecated can be combined with @stability deprecated', async () => {
    const assembly = await compile(`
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
  async function documentationErrors(source: string): Promise<string[]> {
    const { diagnostics } = await compileJsiiForTest(source, { captureDiagnostics: true });
    return diagnostics.filter((d) => (d as { jsiiCode?: number }).jsiiCode === 7999).map((d) => `${d.messageText}`);
  }

  test('unrecognized @stability value', async () => {
    expect(
      await documentationErrors(`
        /** @stability banana */
        export class Foo {}
      `),
    ).toEqual(["Unrecognized @stability: 'banana'"]);
  });

  test.each([
    ['@stability stable', '@experimental'],
    ['@stability experimental', '@stable'],
    ['@experimental', '@stable'],
  ])('%s combined with %s', async (first, second) => {
    expect(
      await documentationErrors(`
        /**
         * ${first}
         * ${second}
         */
        export class Foo {}
      `),
    ).toEqual(['Use only one of @stability, @experimental or @stable']);
  });

  test('@deprecated combined with another @stability', async () => {
    expect(
      await documentationErrors(`
        /**
         * @stability stable
         * @deprecated Use something else
         */
        export class Foo {}
      `),
    ).toEqual(["@deprecated tag requires '@stability deprecated' or no @stability at all."]);
  });

  test('@deprecated without a reason', async () => {
    expect(
      await documentationErrors(`
        /** @deprecated */
        export class Foo {}
      `),
    ).toEqual(['@deprecated tag needs a reason and/or suggested alternatives.']);
  });

  test('@example with code block fences', async () => {
    // 7.1 reads an example that is one fenced block as its code, so this is no error (agreed exception).
    expect(
      await documentationErrors(`
        /**
         * @example
         * \`\`\`ts
         * new Foo();
         * \`\`\`
         */
        export class Foo {}
      `),
    ).toEqual([]);
  });

  test('valid documentation does not produce errors', async () => {
    expect(
      await documentationErrors(`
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
  test('preserves the decorator and the code that follows it', async () => {
    const assembly = await compile(`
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

  test('keeps decorator arguments on the same line at the start of an example', async () => {
    const assembly = await compile(`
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

  test('a recognized tag after the example ends the example', async () => {
    const assembly = await compile(`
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

// The first sentence of a doc comment is its summary, and the rest its remarks.
describe('summary and remarks', () => {
  async function docsOf(text: string) {
    const comment = `/**\n${text
      .split('\n')
      .map((line) => ` * ${line}`)
      .join('\n')}\n */`;
    return (await compileJsiiForTest(`${comment}\nexport class Foo {}`)).assembly.types!['testpkg.Foo'].docs;
  }

  test('a single sentence gains a terminal period', async () => {
    expect(await docsOf('Creates a bucket')).toEqual({ summary: 'Creates a bucket.' });
  });

  test('the first sentence is the summary, the rest the remarks', async () => {
    expect(await docsOf('Creates a bucket. It is encrypted by default.')).toEqual({
      summary: 'Creates a bucket.',
      remarks: 'It is encrypted by default.',
    });
  });

  test('a semicolon ends a sentence', async () => {
    expect(await docsOf('the resource type;\nex: `AWS::S3::Bucket`')).toEqual({
      summary: 'the resource type;',
      remarks: 'ex: `AWS::S3::Bucket`',
    });
  });

  test('a short first paragraph wins over the first sentence', async () => {
    expect(await docsOf('A short title\n\nLonger body. With sentences.')).toEqual({
      summary: 'A short title.',
      remarks: 'Longer body. With sentences.',
    });
  });

  test('an empty doc comment gives no docs', async () => {
    expect(await docsOf('')).toBeUndefined();
  });
});
