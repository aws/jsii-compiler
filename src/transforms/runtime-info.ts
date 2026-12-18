/*
 * ---------------------------------------------------------------------------
 * jsii runtime type information (rtti) in the emitted `.js`.
 *
 * jsii on TypeScript 6 adds it with a TypeScript transformer (main:
 * src/transforms/runtime-info.ts, `RuntimeTypeInfoInjector`): a
 * `const JSII_RTTI_SYMBOL_1 = Symbol.for("jsii.rtti");` at the top of the file
 * and, as the first member of each jsii class,
 * `static [JSII_RTTI_SYMBOL_1] = { fqn: "...", version: "..." };`.
 * TypeScript 7 has no transformer hook, so the same code is spliced into the
 * emitted text after emit, in the form TypeScript 6 turned that static into for
 * the compilation's target (see `RttiForm`).
 * ---------------------------------------------------------------------------
 */
/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return */
import { EmittedFile, indentationAt } from './emitted-js';
import { Insertion } from './source-map';

// @TODO(NEXT): the rtti form (a `static [JSII_RTTI_SYMBOL_1]` member spliced into the emitted text) copies TS6's
// transformer output, and needs text surgery because TS7 has no transformers. After 7.1's first release: settle on
// one form (e.g. the `Object.defineProperty` statements of `rttiSnippet`) and drop the splicing.
const RTTI_SYMBOL_NAME = 'JSII_RTTI_SYMBOL';
/** `ScriptTarget.ES2022`: the first target with native class fields and static blocks. */
const ES2022 = 9;

/**
 * The code TypeScript 6 emitted for the transformer's `static [JSII_RTTI_SYMBOL_1] = {...}`:
 *
 * - `field`: kept as is (`useDefineForClassFields`, the default from ES2022);
 * - `staticBlocks`: without `useDefineForClassFields` on ES2022 and later,
 *   `static { this[JSII_RTTI_SYMBOL_1] = {...}; }`;
 * - `assignments`: before ES2022 (without `useDefineForClassFields`),
 *   `Foo[JSII_RTTI_SYMBOL_1] = {...};` after the class;
 * - `defineProperty`: before ES2022 with `useDefineForClassFields`,
 *   `Object.defineProperty(Foo, JSII_RTTI_SYMBOL_1, {...});` after the class.
 */
export type RttiForm = 'field' | 'staticBlocks' | 'assignments' | 'defineProperty';

/** The `RttiForm` for the compiler options of the program. */
export function rttiForm(options: { target?: number; useDefineForClassFields?: boolean }): RttiForm {
  const target = options.target ?? Number.MAX_SAFE_INTEGER;
  const defineFields = options.useDefineForClassFields ?? target >= ES2022;
  if (target >= ES2022) {
    return defineFields ? 'field' : 'staticBlocks';
  }
  return defineFields ? 'defineProperty' : 'assignments';
}

/**
 * The rtti edits for one emitted file, and the statement declaring the rtti
 * symbol to put at its top when any class got rtti.
 *
 * @param fqnByName the fqn of each jsii class of the file, by in-file name
 */
export function rttiInsertions(
  file: EmittedFile,
  fqnByName: ReadonlyMap<string, string>,
  version: string,
  compilerOptions: { target?: number; useDefineForClassFields?: boolean } = {},
): { readonly edits: Insertion[]; readonly prepend?: string } {
  const form = rttiForm(compilerOptions);
  const symbol = uniqueName(file);
  const edits: Insertion[] = [];
  for (const { ts: tsClass, js: jsClass, qualifiedName } of file.classes) {
    const fqn = qualifiedName != null ? fqnByName.get(qualifiedName) : undefined;
    if (fqn == null || tsClass.kind !== file.k.ClassDeclaration) {
      continue;
    }
    const target: RttiTarget = {
      jsClass,
      offset: rttiOffset(file, tsClass, jsClass),
      indent: `${indentationAt(file.jsText, jsClass.getStart(file.jsSource))}    `,
      // shortcut: fqn and version are JSON-quoted; the TypeScript printer escapes the same for ASCII text.
      info: `{ fqn: ${JSON.stringify(fqn)}, version: ${JSON.stringify(version)} }`,
    };
    if (form === 'field') {
      edits.push({ offset: target.offset, text: `\n${target.indent}static [${symbol}] = ${target.info};` });
      continue;
    }
    edits.push(form === 'staticBlocks' ? staticBlockEdit(target, symbol) : afterClassEdit(file, target, symbol, form));
  }
  return edits.length > 0 ? { edits, prepend: `const ${symbol} = Symbol.for("jsii.rtti");` } : { edits };
}

/** A jsii class of the emitted file, and the rtti to add to it. */
interface RttiTarget {
  readonly jsClass: any;
  /** Where the rtti static goes among the members of the class. */
  readonly offset: number;
  /** The indentation of the members of the class. */
  readonly indent: string;
  /** The rtti object, `{ fqn: ..., version: ... }`. */
  readonly info: string;
}

/**
 * Where the rtti static goes among the members of the emitted class. It was the first member when the TypeScript
 * transforms ran, and they put their own members before it: the static blocks of ES decorators, then the fields
 * of parameter properties.
 */
function rttiOffset(file: EmittedFile, tsClass: any, jsClass: any): number {
  const members: any = jsClass.members;
  const skip = addedLeadingMembers(tsClass, members, file.k);
  return skip > 0 ? members[skip - 1].end : members.pos;
}

/** The rtti in a static block: `static { this[JSII_RTTI_SYMBOL_1] = {...}; }`. */
function staticBlockEdit({ offset, indent, info }: RttiTarget, symbol: string): Insertion {
  return { offset, text: `\n${indent}static { this[${symbol}] = ${info}; }` };
}

/** The rtti in a statement after the class: `Foo[SYMBOL] = {...};` or `Object.defineProperty(Foo, SYMBOL, {...});`. */
function afterClassEdit(
  file: EmittedFile,
  { jsClass, info }: RttiTarget,
  symbol: string,
  /** `assignments`, or else `defineProperty`. */
  form: RttiForm,
): Insertion {
  const { jsText, jsSource, k } = file;
  const at = indentationAt(jsText, jsClass.getStart(jsSource));
  const name: string = jsClass.name.text;
  const define =
    form === 'assignments'
      ? `${name}[${symbol}] = ${info};`
      : [
          `Object.defineProperty(${name}, ${symbol}, {`,
          `${at}    enumerable: true,`,
          `${at}    configurable: true,`,
          `${at}    writable: true,`,
          `${at}    value: ${info}`,
          `${at}});`,
        ].join('\n');
  return { offset: afterClassStatement(jsClass, jsSource, k), text: `\n${at}${define}` };
}

/**
 * How many members at the start of the emitted class the TypeScript emit added
 * there: a constructor it made up (for field initializers, without
 * `useDefineForClassFields`), the static blocks of ES decorators, then a field
 * per parameter property of the constructor (with `useDefineForClassFields`).
 */
function addedLeadingMembers(tsClass: any, jsMembers: readonly any[], k: any): number {
  const tsMembers: any[] = tsClass.members;
  const isStaticBlock = (m: any) => m?.kind === k.ClassStaticBlockDeclaration;
  let count = 0;
  if (jsMembers[0]?.kind === k.Constructor && !hasConstructor(tsClass, k)) {
    count++;
  }
  if ((tsClass.modifiers ?? []).some((m: any) => m.kind === k.Decorator)) {
    let own = 0;
    while (isStaticBlock(tsMembers[own])) {
      own++;
    }
    let emitted = count;
    while (isStaticBlock(jsMembers[emitted])) {
      emitted++;
    }
    count += Math.max(0, emitted - count - own);
  }
  const ctor = tsMembers.find((m) => m.kind === k.Constructor && m.body != null);
  const parameterProperties: string[] = (ctor?.parameters ?? [])
    .filter((p: any) => (p.modifiers ?? []).some((m: any) => m.kind !== k.Decorator))
    .map((p: any) => p.name?.text);
  for (const name of parameterProperties) {
    const m = jsMembers[count];
    if (m?.kind !== k.PropertyDeclaration || m.initializer != null || m.name?.text !== name) {
      break;
    }
    count++;
  }
  return count;
}

/** Whether the `.ts` class declares a constructor with a body (otherwise an emitted one was made up). */
export function hasConstructor(tsClass: any, k: any): boolean {
  return tsClass.members.some((m: any) => m.kind === k.Constructor && m.body != null);
}

/**
 * Where the statements that follow a class go: after the class statement, and
 * after its `exports.X = X;` when the CommonJS emit put that right after it.
 */
function afterClassStatement(jsClass: any, jsSource: any, k: any): number {
  const statements: any[] = jsClass.parent?.statements ?? [];
  const next = statements[statements.indexOf(jsClass) + 1];
  const name: string = jsClass.name.text;
  const text: string | undefined = next?.kind === k.ExpressionStatement ? next.getText(jsSource) : undefined;
  return text === `exports.${name} = ${name};` || text === `exports.default = ${name};` ? next.end : jsClass.end;
}

/**
 * `factory.createUniqueName('JSII_RTTI_SYMBOL')`: the first `JSII_RTTI_SYMBOL_<n>`
 * that is not an identifier of the `.ts` file.
 */
function uniqueName(file: EmittedFile): string {
  const text: string = file.tsSource.text;
  let n = 1;
  if (!text.includes(`${RTTI_SYMBOL_NAME}_`)) {
    return `${RTTI_SYMBOL_NAME}_${n}`;
  }
  const identifiers = new Set<string>();
  const visit = (node: any): undefined => {
    if (node.kind === file.k.Identifier) {
      identifiers.add(node.text);
    }
    node.forEachChild(visit);
    return undefined;
  };
  file.tsSource.forEachChild(visit);
  while (identifiers.has(`${RTTI_SYMBOL_NAME}_${n}`)) {
    n++;
  }
  return `${RTTI_SYMBOL_NAME}_${n}`;
}
