/*
 * ===========================================================================
 * The jsii Assembler: reads a TypeScript program through the TypeScript 7
 * programmatic API (the out-of-process `sync` client, see compiler-host.ts)
 * and produces the `spec.Assembly` (`.jsii`).
 *
 * The assembler reads the raw TypeScript 7 handles directly rather than
 * wrapping them to look like the in-process `ts.Program` / `ts.TypeChecker`
 * of TypeScript 6; the structure and method names of the previous
 * implementation (`_visitClass`, `_visitInterface`, `_visitEnum`,
 * `_visitMethod`, `_visitProperty`, `_visitDocumentation`) are kept so the
 * two can be compared. The `.jsii` it produces was compared field by field
 * with the previous implementation's on aws-cdk-lib and the fixtures.
 *
 * Not produced here (yet): most of the JSII_xxxx validation diagnostics of the
 * previous validator; they are ported one group at a time through `_report`.
 * TypeScript compilation errors are surfaced and fail the build (see
 * compiler.ts).
 * ===========================================================================
 */
/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import * as spec from '@jsii/spec';
import chalk from 'chalk';
import deepEqual from 'fast-deep-equal';
import * as log4js from 'log4js';

import * as Case from './case';
import { findDependencyDirectory } from './common/find-utils';
import { SymbolIdChecker, symbolIdentifier } from './common/symbol-id';
import { TypeScriptApi, TypeScriptProject } from './compiler-host';
import { DiagnosticCategory } from './diagnostic';
import { Directives, SuppressionDirective } from './directives';
import { normalizeConfigPath } from './helpers';
import {
  Code,
  DiagnosticLocation,
  DiagnosticLocationFile,
  DiagnosticMessageFormatter,
  JsiiDiagnostic,
} from './jsii-diagnostic';
import * as literate from './literate';
import { validateTargets, type ProjectInfo } from './project-info';
import { isReservedName } from './reserved-words';
import { DeclarationsStripping, HeritageReference, HeritageTransformation } from './transforms/deprecated-remover';
import { isAllowedCovariantSubtype } from './type-analysis';
import {
  compareUnionMembers,
  createTypeResolver,
  TypeResolver,
  typeReferenceEqual,
  typeReferenceToString,
} from './type-reference';
import { isBehavioralInterfaceType, isDataType, visitTypeReference } from './type-visitor';
import { JsiiError, parentFqn } from './utils';
import { Validator } from './validator';
import { SHORT_VERSION, VERSION } from './version';
import { parseWarningCodes, suppressInline } from './warnings';

const LOG = log4js.getLogger('jsii/assembler');

export interface AssemblerOptions {
  /** package.json contents of the package being assembled. */
  readonly packageJson: any;
  /** The fully-resolved jsii project info (targets, metadata, dependency closure, ...). */
  readonly projectInfo: ProjectInfo;
  /** The rendered package README, when one exists. */
  readonly readme?: spec.ReadMe;
  /** Absolute path to the package root. */
  readonly projectRoot: string;
  /** Absolute path to the entrypoint .ts (derived from `types`/`main`). */
  readonly entry: string;
  /** Assembly name (package name). */
  readonly assemblyName: string;
  /** Default stability for the package. */
  readonly defaultStability?: spec.Stability;
  /** Whether to strip deprecated members (cdk-build.stripDeprecated). */
  readonly stripDeprecated?: boolean;
  /** Optional allowlist file of FQNs to strip (one per line). */
  readonly stripDeprecatedAllowListFile?: string;
  /**
   * The effective tsc `rootDir`/`outDir` of the compilation, recorded in the
   * assembly metadata. Defaults to the values of the jsii config.
   */
  readonly tscRootDir?: string;
  readonly tscOutDir?: string;
  /** Whether the assembly is compressed (only for the log line; the file is written by the compiler). */
  readonly compressAssembly?: boolean;
  /** Whether TypeScript reports an error anywhere in the program. It waits for the type check when that is still running. */
  readonly hasTypeScriptErrors: () => boolean;
  /**
   * Types of an earlier run to keep instead of visiting them again.
   *
   * @internal for the jsii language server, which sets it to check only what an edit can change.
   */
  readonly reuse?: ReusedTypes;
}

/**
 * The types of an earlier run, for a run that visits only the types an edit can change.
 *
 * @internal for the jsii language server.
 */
export interface ReusedTypes {
  /** The types of the earlier run, by fqn. */
  readonly types: Readonly<Record<string, spec.Type>>;
  /**
   * Called once the exports are walked, with the declaration of each type by fqn. Gives the types to visit again, or
   * `undefined` to visit all of them.
   */
  readonly select: (declarations: ReadonlyMap<string, any>) => ReuseSelection | undefined;
  /** The walk over the exports of the earlier run, to take instead of walking them again, when the edit keeps it. */
  readonly exportWalk?: WalkedExports;
}

/**
 * What a walk over the exports found: the registered types, the tables by symbol id, and the diagnostics.
 *
 * @internal for the jsii language server.
 */
export interface WalkedExports {
  readonly exported: readonly RegisteredType[];
  readonly exportedSeq: ReadonlyMap<RegisteredType, number>;
  readonly typeFqnBySymbolId: ReadonlyMap<unknown, string>;
  readonly exportedUnderOwnName: ReadonlySet<unknown>;
  readonly strippedTypeSymIds: ReadonlySet<unknown>;
  readonly strippedTypeDecls: ReadonlyMap<string, any>;
  readonly strippedFqnBySymbolId: ReadonlyMap<unknown, string>;
  readonly strippedSymbolIdByFqn: ReadonlyMap<string, unknown>;
  readonly strippedDeclarations: readonly any[];
  readonly strippedClasses: readonly spec.ClassType[];
  readonly submoduleSymbols: ReadonlyMap<string, any>;
  readonly submodules: Readonly<Record<string, spec.Submodule>>;
  readonly diagnostics: readonly JsiiDiagnostic[];
}

/**
 * The types that a run with `reuse` visits again.
 *
 * @internal for the jsii language server.
 */
export interface ReuseSelection {
  /** The fqns of the types to visit again. Every other type that `types` has is taken from there. */
  readonly revisit: ReadonlySet<string>;
  /** Whether a type taken from `types` had an error in the earlier run. The validator does not run then. */
  readonly errorsElsewhere: boolean;
}

/**
 * A type that the walk over the exports registered, to be visited.
 *
 * @internal for the jsii language server, which keeps the walk of one run for the next.
 */
export interface RegisteredType {
  readonly name: string;
  readonly sym: any;
  readonly decl: any;
  readonly fqn: string;
}

/** An export of a type, seen while walking the exports of the modules. */
interface TypeExport {
  /** The fqn of the module that exports the type. */
  readonly prefix: string;
  /** The symbol of the type. */
  readonly sym: any;
  /**
   * The first declaration of the export when it is an alias. It tells `export { X } from '...'`, which gets an entry
   * of its own, from `import { X } ...; export { X };`, which does not.
   */
  readonly aliasDeclH?: any;
  /** The position of the export in the walk. Types are visited in this order. */
  readonly seq: number;
}

/** An export of a type of this assembly. */
interface LocalTypeExport extends TypeExport {
  readonly name: string;
  /** The directory of the module that exports the type. */
  readonly moduleDir: string;
  /** The file of the module that exports the type, when that module is a file. */
  readonly moduleFile?: string;
}

/** The state of the walk over the exports of the modules, shared by the steps of `_registerModuleExports`. */
interface ExportWalk {
  /** The exports of each type of this assembly, by symbol id. */
  readonly candidates: Map<unknown, LocalTypeExport[]>;
  /** The exports of types of dependencies. */
  readonly foreignCandidates: TypeExport[];
  /** The modules already walked, as `<symbol id>:<fqn>`. */
  readonly visitedModules: Set<string>;
  /** The submodule (its export symbol) each symbol exported by a submodule belongs to, for JSII3003. */
  readonly submoduleOfSymbol: Map<unknown, any>;
  /** The position of the next export in the walk. */
  seq: number;
}

/** A type to register under one fqn. */
interface TypeRegistration {
  readonly sym: any;
  readonly name: string;
  readonly fqn: string;
  readonly seq: number;
  readonly foreign?: boolean;
}

/**
 * Load the `.jsiirc.json` targets of a submodule: `<dir>/.jsiirc.json` for a
 * directory module (`index.ts`), `.<name>.jsiirc.json` next to a file module.
 * Invalid target configuration throws a JsiiError.
 */
function loadSubmoduleTargetConfig(submoduleMain: string): spec.Submodule['targets'] {
  const dirname = path.dirname(submoduleMain);
  const basenameWithoutExtension = path.basename(submoduleMain).replace(/(\.d)?\.ts$/, '');
  const jsiirc =
    basenameWithoutExtension === 'index'
      ? path.resolve(dirname, '.jsiirc.json')
      : path.resolve(dirname, `.${basenameWithoutExtension}.jsiirc.json`);
  if (!fs.existsSync(jsiirc)) {
    return undefined;
  }
  const data = JSON.parse(fs.readFileSync(jsiirc, 'utf-8'));
  return validateTargets(data.targets) as spec.Submodule['targets'];
}

/**
 * Load the README for a submodule: `README.md` in the directory of a directory
 * module, `<name>.README.md` next to a file module. Literate examples are
 * rendered relative to the project root, like the package README.
 */
function loadSubmoduleReadMe(submoduleMain: string, projectRoot: string): spec.ReadMe | undefined {
  const fileBase = path.basename(submoduleMain).replace(/(\.d)?\.ts$/, '');
  const readMeName = fileBase === 'index' ? 'README.md' : `${fileBase}.README.md`;
  const readmePath = path.join(path.dirname(submoduleMain), readMeName);
  if (!fs.existsSync(readmePath)) {
    return undefined;
  }
  return {
    markdown: literate
      .includeAndRenderExamples(
        literate.loadFromFile(readmePath),
        literate.fileSystemLoader(path.dirname(readmePath)),
        projectRoot,
      )
      .join('\n'),
  };
}

/**
 * Splits the inside of a `{@link ...}` tag into its target and label. The label
 * follows a `|`, or the first whitespace when there is no `|`.
 */
function splitLinkTarget(body: string): { target: string; label: string } {
  const trimmed = body.trim();
  const pipe = trimmed.indexOf('|');
  if (pipe >= 0) {
    return { target: trimmed.slice(0, pipe).trim(), label: trimmed.slice(pipe + 1).trim() };
  }
  const space = trimmed.search(/\s/);
  return space < 0
    ? { target: trimmed, label: '' }
    : { target: trimmed.slice(0, space), label: trimmed.slice(space).trim() };
}

/** A `{@link}` tag in a raw doc comment. A link that is never closed ends at the line break. */
const DOC_LINK = /\{@(linkcode|linkplain|link)\b([^}\n]*)(\}|$)/gm;

/** A `{@link}` tag found by `DOC_LINK` in a raw doc comment. */
interface DocLink {
  /** The text of the tag in the comment. */
  readonly text: string;
  /** `link`, `linkcode` or `linkplain`. */
  readonly kind: string;
  /** The text after the kind, without its leading spaces. */
  readonly after: string;
  /** The name the link starts with (`A.b`, `A#b`), if any. */
  readonly name?: string;
  readonly target: string;
  readonly label: string;
  /** Whether the tag ends with `}`. */
  readonly closed: boolean;
  /** Where the tag ends in the comment. */
  readonly end: number;
  /** Whether the tag ends at the end of the comment. */
  readonly atCommentEnd: boolean;
}

function parseDocLink(m: RegExpMatchArray, rawComment: string): DocLink {
  const after = m[2].replace(/^\s+/, '');
  const end = (m.index ?? 0) + m[0].length;
  return {
    text: m[0],
    kind: m[1],
    after,
    name: /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*(?:#[A-Za-z_$][\w$]*)*/.exec(after)?.[0],
    ...splitLinkTarget(after),
    closed: m[3] === '}',
    end,
    atCommentEnd: end === rawComment.length,
  };
}

/** The text of a link in TypeScript 7's rendering of the comment. A link that is never closed is its label alone. */
function ts7LinkText(link: DocLink): string {
  if (!link.name) {
    return link.after;
  }
  if (!link.closed && link.label) {
    return link.label;
  }
  return `${link.name.replace(/#/g, '.')}${link.after.slice(link.name.length)}`;
}

/**
 * Close a link that ends at a line break. Without a label, TypeScript reads the next line as the label, so that line
 * follows the link as text, with its links left as written, and the text after it joins with a space. With a label, or
 * before an empty line, the link is closed and followed by a space.
 */
function closeAtLineBreak(
  link: DocLink,
  rawComment: string,
): { replaced: string; replacement: string; carriedUntil?: number } {
  const { kind, target, label } = link;
  const closed = label ? `{@${kind} ${target} | ${label}}` : `{@${kind} ${target}}`;
  const lineEnd = rawComment.indexOf('\n', link.end + 1);
  const nextLine = rawComment.slice(link.end + 1, lineEnd < 0 ? undefined : lineEnd);
  if (!label && nextLine.trim() !== '') {
    // As on main, the line after the carried line joins it with a space.
    const joinsNext = lineEnd >= 0;
    return {
      replaced: `${link.text}\n${nextLine}${joinsNext ? '\n' : ''}`,
      // The next line can itself hold a `{@link}` that TypeScript read as this link's label (#3282). It is closed on
      // its own line, or it stays open and swallows the text that follows it.
      // Main joins the carried text with single spaces, so a tab in it becomes a space.
      replacement: `${closed} ${closeUnterminatedLinkOnLine(nextLine).replace(/\s+/g, ' ').trim()}${
        joinsNext ? ' ' : ''
      }`,
      carriedUntil: lineEnd < 0 ? rawComment.length : lineEnd,
    };
  }
  return { replaced: `${link.text}${/^\s*/.exec(rawComment.slice(link.end))![0]}`, replacement: `${closed} ` };
}

/**
 * Close a `{@link ...}` opener that is never closed on its own line.
 *
 * The carried text of an unterminated link can itself hold such a link
 * (https://github.com/aws/jsii-compiler/issues/3282): TypeScript reads the
 * next line as the first link's label, so the second link is only visible
 * inside the carried text. A `}` only closes the link when no other inline
 * tag opens before it. The line has no JSDoc margin (`*`) any more.
 */
function closeUnterminatedLinkOnLine(line: string): string {
  const text = line.trimStart();
  const open = lastLinkOpener(text);
  if (open < 0) {
    return text;
  }
  const close = text.indexOf('}', open);
  const nextOpen = text.indexOf('{', open + 1);
  if (close >= 0 && (nextOpen < 0 || nextOpen > close)) {
    return text;
  }
  return text.trimEnd() + '}';
}

function lastLinkOpener(text: string): number {
  // '{@link', '{@linkcode' and '{@linkplain', each followed by a word boundary.
  const forms = ['{@linkcode', '{@linkplain', '{@link'];
  let last = -1;
  for (const form of forms) {
    let at = text.indexOf(form);
    while (at >= 0) {
      const after = text[at + form.length];
      if (after === undefined || after === ' ' || after === '\t') {
        last = Math.max(last, at);
      }
      at = text.indexOf(form, at + form.length);
    }
  }
  return last;
}

/**
 * The comment part of a JSDoc block, the lines before its first tag. TypeScript ends a `{@link}` at a line break and
 * leaks the rest of its label as text. So a label that goes on to the next line is put back on one line, and
 * `rejoined` says so: TypeScript 7 renders such a link wrongly, and the raw comment is used instead.
 */
function rawDocComment(lines: readonly string[]): { text: string; rejoined: boolean; asWritten: Set<string> } {
  const commentLines: string[] = [];
  for (const line of lines) {
    if (/^@/.test(line)) {
      break;
    }
    commentLines.push(line);
  }
  let rejoined = false;
  const asWritten = new Set<string>();
  const text = commentLines.join('\n').replace(/\{@(?:link|linkcode|linkplain)\b[^{}]*\n[^{}]*\}/g, (link) => {
    rejoined = true;
    // As on main, the label of the joined link follows a `|`, as if the link was written on one line.
    const joined = link
      .replace(/\s*\n\s*/g, ' ')
      .replace(/\s+\}$/, '}')
      .replace(/^(\{@\w+\s+[^\s|}]+)\s+([^\s|}][^}]*)\}$/, '$1 | $2}');
    const [, ...rest] = link.split('\n');
    if (rest.some((line) => line.trim() === '') || rest.join('').trim() === '}') {
      // Main writes a link with an empty line, or a `}` alone on its last line, as it reads it: it has no link target
      // lookup, unlike the other links.
      asWritten.add(joined);
    }
    return joined;
  });
  return { text, rejoined, asWritten };
}

/**
 * Renders the `{@link}` tags in a JSDoc tag's text. Labeled links become
 * `{@link target | label}`; unlabeled links get a space before the closing `}`.
 */
function renderTagLinks(text: string): string {
  const renderClosed = (part: string) =>
    part.replace(/\{@(link|linkcode|linkplain)\s+([^}]*?)\s*\}/g, (_, kind: string, body: string) => {
      const { target, label } = splitLinkTarget(body);
      return label ? `{@${kind} ${target} | ${label}}` : `{@${kind} ${target} }`;
    });
  // A link with no `}` before the end of its line ends there, as TypeScript 6 read it. With a label or a URL, the
  // newline goes and the next line follows as written. Without one, the next line, its `*` included, is the label,
  // and the newline after it goes; links in that label line stay as written.
  const unclosed = /\{@(link|linkcode|linkplain)\s+([^}\n]*)(?=\n|$)/g;
  let result = '';
  let cursor = 0;
  for (let m = unclosed.exec(text); m != null; m = unclosed.exec(text)) {
    const [whole, kind, body] = m;
    const { target, label } = splitLinkTarget(body);
    const end = m.index + whole.length;
    let closed: string;
    let rest = end + 1;
    if (end >= text.length) {
      closed = label ? `{@${kind} ${target} | ${label}}` : `{@${kind} ${target} }`;
    } else if (label || target.includes('://')) {
      closed = label ? `{@${kind} ${target} | ${label}}` : `{@${kind} ${target}}`;
    } else {
      const lineEnd = text.indexOf('\n', end + 1);
      closed = `{@${kind} ${target} | ${text.slice(end + 1, lineEnd < 0 ? undefined : lineEnd).trimStart()}}`;
      rest = lineEnd < 0 ? text.length : lineEnd + 1;
    }
    result += renderClosed(text.slice(cursor, m.index)) + closed;
    cursor = Math.min(rest, text.length);
    unclosed.lastIndex = cursor;
  }
  return result + renderClosed(text.slice(cursor));
}

/**
 * The order of the members of a type in the assembly: static members first,
 * then immutable, then required, then lexicographical by name.
 */
function compareMembers(l: any, r: any): number {
  const key = (m: any) => [m.static ? '0' : '1', m.immutable ? '0' : '1', !m.optional ? '0' : '1', m.name].join('|');
  return key(l).localeCompare(key(r));
}

/** The state of one walk over the members of a type, shared by the steps of `_visitMembers`. */
interface MemberWalk {
  readonly sym: any;
  readonly decl: any;
  readonly jsiiType: any;
  readonly isInterface: boolean;
  /** The symbol ids of the erased bases whose members are listed on the type. */
  readonly erasedBaseSymIds: Set<unknown>;
  /** The symbol id of the type whose constructor's parameter properties are listed. */
  readonly effectiveCtorOwnerId: unknown;
  readonly traceOrderOf: (memberDecl: any) => number;
  readonly props: any[];
  readonly methods: any[];
  /**
   * Whether `--strip-deprecated` removed a property or a method. The type then keeps an empty list of that kind, as
   * with jsii on TypeScript 6.
   */
  strippedProps: boolean;
  strippedMethods: boolean;
}

/** The symbol of a type. */
function typeSymbol(type: any): any {
  return type?.getSymbol?.() ?? type?.symbol;
}

/**
 * Whether a member is named with a private identifier (`#name`). Such a member is never part of the type model, and
 * `_traceUnlistedPrivateMembers` writes its trace line. TypeScript 7.1.0-beta named its symbol `__#1@#name`, which the
 * `_` check of `_isInternal` caught; later builds name it `#name`, as TypeScript 6 does.
 */
function isPrivateName(sym: any): boolean {
  return sym.name.startsWith('#');
}

/** The declarations of a symbol (its overloads and merged declarations), resolved, or `[primary]` when none resolve. */
function declarationsOf(sym: any, primary: any, project: any): any[] {
  const decls: any[] = (sym.declarations ?? []).map((h: any) => h.resolve(project)).filter((d: any) => d != null);
  return decls.length > 0 ? decls : [primary];
}

/** The first non-nullish result of `fn` over `items`, or `undefined` when there is none. */
function firstDefined<T, R>(items: readonly T[], fn: (item: T) => R | null | undefined): R | undefined {
  for (const item of items) {
    const result = fn(item);
    if (result != null) {
      return result;
    }
  }
  return undefined;
}

/** The jsii primitive of a type, from its flags. `undefined` when the type is not one of these primitives. */
function primitiveOfFlags(flags: number, TypeFlags: any): spec.PrimitiveType | undefined {
  if (flags & TypeFlags.NonPrimitive) {
    return spec.PrimitiveType.Json;
  }
  if (flags & TypeFlags.StringLike) {
    return spec.PrimitiveType.String;
  }
  if (flags & TypeFlags.NumberLike) {
    return spec.PrimitiveType.Number;
  }
  if (flags & TypeFlags.BooleanLike) {
    return spec.PrimitiveType.Boolean;
  }
  if (flags & (TypeFlags.Any | TypeFlags.Unknown)) {
    return spec.PrimitiveType.Any;
  }
  return undefined;
}

/** The primitive a boxed type of the standard library stands for, as in `limit?: Number` or `Array<String>`. */
function boxedPrimitive(name: string): spec.PrimitiveType | undefined {
  switch (name) {
    case 'Boolean':
      return spec.PrimitiveType.Boolean;
    case 'Date':
      return spec.PrimitiveType.Date;
    case 'Number':
      return spec.PrimitiveType.Number;
    case 'String':
      return spec.PrimitiveType.String;
    default:
      return undefined;
  }
}

/** The diagnostics about the package itself: its name, description, homepage and README, in main's order. */
function packageDiagnostics(
  assemblyName: string,
  projectInfo: ProjectInfo,
  readme: spec.ReadMe | undefined,
): JsiiDiagnostic[] {
  const diagnostics: JsiiDiagnostic[] = [];
  if (assemblyName.includes('.')) {
    diagnostics.push(JsiiDiagnostic.JSII_0009_PACKAGE_NAME_CONTAINS_DOT.createDetached(assemblyName));
  }
  if (!projectInfo.description) {
    diagnostics.push(JsiiDiagnostic.JSII_0001_PKG_MISSING_DESCRIPTION.createDetached());
  }
  if (!projectInfo.homepage) {
    diagnostics.push(JsiiDiagnostic.JSII_0002_PKG_MISSING_HOMEPAGE.createDetached());
  }
  if (readme == null) {
    diagnostics.push(JsiiDiagnostic.JSII_0003_MISSING_README.createDetached());
  }
  return diagnostics;
}

/** The heritage of a class as if no type was stripped (--strip-deprecated): a stripped type is listed, not erased. */
interface UnstrippedHeritage {
  base?: string;
  readonly interfaces: Set<string>;
}

/** The state of the walk over the heritage clauses of a class and of its erased bases. */
interface HeritageWalk {
  readonly decl: any;
  readonly jsiiType: any;
  base?: string;
  /** The type's own interfaces first, then those of its erased base classes, in the order they are erased. */
  readonly interfaces: Set<string>;
  readonly erasedClassBases: any[];
  /** The declarations of the erased base classes, in the order they are erased. */
  readonly erasedDecls: any[];
  /** Whether --strip-deprecated changed the interfaces. They are then sorted, as main's deprecated-remover does. */
  interfacesRewrittenByStrip: boolean;
  /** The symbol of each type in the class's own heritage clauses, for `_validateHeritageClauses`. */
  readonly ownHeritageSymbols: Map<any, any>;
  /** The reference of the class's own base class when it is not a jsii type, once it is known. */
  unnamedBaseRef?: any;
}

/** Set the base class, unless one is already set, also in the heritage as if no type was stripped. */
function setHeritageBase(walk: HeritageWalk, raw: UnstrippedHeritage | undefined, fqn: string): void {
  walk.base ??= fqn;
  if (raw) {
    raw.base ??= fqn;
  }
}

/** Add an interface, also to the heritage as if no type was stripped. */
function addHeritageInterface(walk: HeritageWalk, raw: UnstrippedHeritage | undefined, fqn: string): void {
  walk.interfaces.add(fqn);
  raw?.interfaces.add(fqn);
}

/**
 * The text of each JSDoc tag of a symbol, by tag name, as main's `parseDocParts` (src/docs.ts) collects them. A tag
 * that comes twice keeps its last text. `@param` is read with the parameter itself, and `@jsii` is internal, so
 * neither is listed.
 */
function docTagValues(tags: readonly any[]): Map<string, string> {
  const tagValues = new Map<string, string>();
  for (const tag of tags) {
    if (tag.name === 'param' || tag.name === 'jsii') {
      continue;
    }
    let tagText =
      tag.renderedText ??
      renderTagLinks(typeof tag.text === 'string' ? tag.text : (tag.text ?? []).map((p: any) => p.text).join(''));
    if (tag.name === 'see' && /^[^\s$A-Za-z_{]/.test(tagText)) {
      // Main's parser reads a name first when `@see` starts with an identifier. Other texts get a leading space.
      tagText = ` ${tagText}`;
    } else if (tag.name === 'enum') {
      // Main's parser takes the type expression of `@enum {T}` out of the text.
      tagText = tagText.replace(/^\{[^}]*\}\s*/, '');
    }
    tagValues.set(tag.name, tagText);
  }
  return tagValues;
}

/** Take the first of `names` that is a tag out of `tagValues`, and return its text. */
function takeTag(tagValues: Map<string, string>, ...names: string[]): string | undefined {
  for (const name of names) {
    if (tagValues.has(name)) {
      const value = tagValues.get(name);
      tagValues.delete(name);
      return value ?? '';
    }
  }
  return undefined;
}

/**
 * Move the well-known tags out of `tagValues` into their fields of `docs`, with main's aliases and precedence. The
 * tags left over are custom tags. Returns the problems with the tags, for JSII7999.
 */
function readDocTags(docs: any, tagValues: Map<string, string>): string[] {
  const docDiagnostics = new Array<string>();
  const setIfDefined = (key: string, value: string | undefined) => {
    if (value !== undefined) {
      docs[key] = value;
    }
  };
  setIfDefined('default', takeTag(tagValues, 'default', 'defaultValue'));
  const deprecated = takeTag(tagValues, 'deprecated');
  setIfDefined('deprecated', deprecated);
  setIfDefined('example', takeTag(tagValues, 'example'));
  setIfDefined('returns', takeTag(tagValues, 'returns', 'return'));
  setIfDefined('see', takeTag(tagValues, 'see'));
  if (takeTag(tagValues, 'subclassable') !== undefined) {
    docs.subclassable = true;
  }
  const stability = takeTag(tagValues, 'stability');
  if (stability !== undefined) {
    if (['stable', 'experimental', 'external', 'deprecated'].includes(stability)) {
      docs.stability = stability;
    } else {
      docDiagnostics.push(`Unrecognized @stability: '${stability}'`);
    }
  }
  // @experimental and @stable are shorthands for the matching @stability.
  const experimental = takeTag(tagValues, 'experimental') !== undefined;
  const stable = takeTag(tagValues, 'stable') !== undefined;
  if ([docs.stability !== undefined, experimental, stable].filter((x) => x).length > 1) {
    docDiagnostics.push('Use only one of @stability, @experimental or @stable');
  }
  if (experimental) {
    docs.stability = 'experimental';
  }
  if (stable) {
    docs.stability = 'stable';
  }
  if (deprecated !== undefined) {
    if (docs.stability !== undefined && docs.stability !== 'deprecated') {
      docDiagnostics.push("@deprecated tag requires '@stability deprecated' or no @stability at all.");
    }
    docs.stability = 'deprecated';
  }
  if (docs.example?.includes('```')) {
    docDiagnostics.push('@example must be code only, no code block fences allowed.');
  }
  if (deprecated?.trim() === '') {
    docDiagnostics.push('@deprecated tag needs a reason and/or suggested alternatives.');
  }
  return docDiagnostics;
}

/** Whether two values have the same JSON, `undefined` and `null` being the same. */
function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/**
 * Set `overrides` on each method and property of a class that redeclares one of a base class, to that base. Returns
 * whether an override changes the type of a member in an allowed covariant way (`class-covariant-overrides`).
 */
function recordClassOverrides(type: spec.ClassType, dereference: TypeResolver): boolean {
  let covariant = false;
  for (const method of type.methods ?? []) {
    covariant = overrideFromBase(method, type, (t) => t.methods, isCovariantMethod, dereference) || covariant;
  }
  for (const property of type.properties ?? []) {
    covariant = overrideFromBase(property, type, (t) => t.properties, isCovariantProperty, dereference) || covariant;
  }
  return covariant;
}

/**
 * Set `overrides` on a member to the nearest base class that declares it. Returns whether it changes the member's
 * type in an allowed covariant way.
 */
function overrideFromBase<T extends spec.Method | spec.Property>(
  member: T,
  type: spec.ClassType,
  pick: (t: spec.ClassType) => readonly T[] | undefined,
  isCovariant: (actual: T, expected: T, dereference: TypeResolver) => boolean,
  dereference: TypeResolver,
): boolean {
  const baseType = type.base != null ? (dereference(type.base) as spec.ClassType | undefined) : undefined;
  if (baseType == null) {
    return false;
  }
  const overridden = pick(baseType)?.find((m) => m.name === member.name);
  if (overridden == null) {
    return overrideFromBase(member, baseType, pick, isCovariant, dereference);
  }
  const covariant = isCovariant(member, overridden, dereference);
  (member as any).overrides = baseType.fqn;
  return covariant;
}

/** Whether an override of a non-static method changes its return type to an allowed subtype. */
function isCovariantMethod(actual: spec.Method, expected: spec.Method, dereference: TypeResolver): boolean {
  return (
    !sameJson(actual.returns, expected.returns) &&
    !actual.static &&
    isAllowedCovariantSubtype(actual.returns?.type, expected.returns?.type, dereference)
  );
}

/** Whether an override of a non-static, immutable property changes its type to an allowed subtype. */
function isCovariantProperty(actual: spec.Property, expected: spec.Property, dereference: TypeResolver): boolean {
  return (
    !sameJson(actual.type, expected.type) &&
    !actual.static &&
    !!actual.immutable &&
    isAllowedCovariantSubtype(actual.type, expected.type, dereference)
  );
}

/**
 * Set `overrides` on each member of a class or interface, own or inherited, that implements a member of one of its
 * interfaces. An override of a base class's member keeps its `overrides`.
 */
function recordInterfaceImplementations(type: spec.ClassType | spec.InterfaceType, dereference: TypeResolver): void {
  for (const method of allImplementations<spec.Method>(type, (t) => t.methods, dereference)) {
    implementationOf(method, type, (t) => t.methods, dereference);
  }
  for (const property of allImplementations<spec.Property>(type, (t) => t.properties, dereference)) {
    implementationOf(property, type, (t) => t.properties, dereference);
  }
}

/**
 * The own members of a type and those it inherits from its base classes, like main's `_allImplementations`. The
 * inherited ones are copies, so that setting their `overrides` does not change the base class.
 */
function allImplementations<T extends spec.Method | spec.Property>(
  type: spec.ClassType | spec.InterfaceType,
  pick: (t: spec.ClassType | spec.InterfaceType) => readonly T[] | undefined,
  dereference: TypeResolver,
): T[] {
  const result: T[] = [...(pick(type) ?? [])];
  const known = new Set(result.map((m) => m.name));
  if (spec.isClassType(type) && type.base) {
    const base = dereference(type.base) as spec.ClassType | undefined;
    for (const member of base ? allImplementations(base, pick, dereference) : []) {
      if (!known.has(member.name)) {
        result.push({ ...member });
        known.add(member.name);
      }
    }
  }
  return result;
}

/** Set `overrides` on a member to the interface it implements a member of, if any, and return whether it does. */
function implementationOf<T extends spec.Method | spec.Property>(
  member: T,
  type: spec.ClassType | spec.InterfaceType,
  pick: (t: spec.ClassType | spec.InterfaceType) => readonly T[] | undefined,
  dereference: TypeResolver,
): boolean {
  if (!type.interfaces?.length) {
    // An abstract class may leave members of its interfaces to its base classes.
    if (spec.isClassType(type) && type.base && type.abstract) {
      const base = dereference(type.base) as spec.ClassType | undefined;
      return base != null && implementationOf(member, base, pick, dereference);
    }
    return false;
  }
  for (const iface of type.interfaces) {
    const ifaceType = dereference(iface) as spec.InterfaceType | undefined;
    if (ifaceType == null) {
      continue;
    }
    if (pick(ifaceType)?.some((m) => m.name === member.name)) {
      (member as any).overrides = (member as any).overrides ?? ifaceType.fqn;
      return true;
    }
    if (implementationOf(member, ifaceType, pick, dereference)) {
      return true;
    }
  }
  return false;
}

/** Member trace lines of the constructor (parameters, then parameter properties) come after those of the other members. */
const CONSTRUCTOR_TRACE_ORDER = 1e15;
const PARAMETER_PROPERTY_TRACE_ORDER = 2e15;

/** How many nodes or symbols go into one request when the assembler reads ahead for the whole project. */
const PREFETCH_CHUNK = 5000;

/** The flags of the symbols that can be exported as jsii types, or contain them. */
function EXPORTABLE_TYPE_FLAGS(SymbolFlags: any): number {
  return SymbolFlags.Class | SymbolFlags.Interface | SymbolFlags.Enum | SymbolFlags.Module;
}

export class Assembler {
  private readonly ts: TypeScriptApi;
  private readonly checker: any;
  private readonly program: any;
  private readonly project: TypeScriptProject;

  private readonly root: string;
  private readonly assemblyName: string;
  private readonly entry: string;
  private readonly defaultStability?: spec.Stability;
  private currentStability?: spec.Stability;

  private readonly types: Record<string, spec.Type> = {};
  /** Enum member declarations by enum fqn and member name (read by --add-deprecation-warnings). */
  public readonly enumMemberDeclarations = new Map<string, Map<string, any>>();
  /** Classes left out by --strip-deprecated. Their code is still emitted, with rtti. */
  public readonly strippedClasses = new Array<spec.ClassType>();
  /**
   * Whether the type model has errors, before the uses of stripped types and the validators are checked. With such
   * errors, the validators do not run and no deprecation warnings are made.
   */
  public typeModelFailed = false;
  /** Whether a public API still uses a type --strip-deprecated removes (JSII3999). */
  public strippedTypeInUse = false;
  private readonly submodules: Record<string, spec.Submodule> = {};
  private readonly typeFqnBySymbolId = new Map<unknown, string>();
  /** What `_prefetchWalk` read ahead: the symbol an alias stands for, and the exports of a module, by symbol id. */
  private readonly aliasedSymbols = new Map<unknown, any>();
  private readonly exportsOfModules = new Map<unknown, any[]>();
  private readonly exported: RegisteredType[] = [];
  /** The position (see `_registerModuleExports`) at which each registered type is visited. */
  private readonly exportedSeq = new Map<RegisteredType, number>();
  /**
   * The trace lines of the walk over the exports (entering and leaving a submodule or namespace, a type left out
   * for `@internal`), made while the types are registered and logged in the order of the types they surround.
   */
  private readonly walkTrace: Array<{ pos: number; text: string }> = [];
  /** The member trace lines of the type being visited, with the order in which they are logged. */
  private memberTrace?: Array<{ order: number; text: string }>;
  private memberTraceOrder = 0;
  private registeringSeq = 0;

  // Perf caches: memoize per-symbol doc reads (each is an RPC), keyed by
  // the symbol's declaration coordinate (path:index), which is stable.
  private readonly _jsDocTagsCache = new DeclarationMap<any[]>();
  private readonly _docCommentCache = new DeclarationMap<any>();
  /** The name of each source file relative to the project root, as `locationInModule` gives it. */
  private readonly _relativeFileNames = new WeakMap<object, string>();
  private readonly _sourceTextCache = new Map<string, string>();
  private readonly _typeOfSymbolAtCache = new Map<string, any>();
  private readonly _signatureCache = new Map<string, any>();
  private readonly _returnTypeCache = new Map<unknown, any>();
  private _docCacheHits = 0;

  /** Number of doc-read cache hits (RPCs avoided). Exposed for perf reporting. */
  public get docCacheHits(): number {
    return this._docCacheHits;
  }

  /** The jsii diagnostics (warnings and errors) collected while assembling. */
  public get diagnostics(): readonly JsiiDiagnostic[] {
    return this._diagnostics;
  }

  private readonly _diagnostics = new Array<JsiiDiagnostic>();

  /** The jsii features the assembly makes use of. */
  private readonly usedFeatures = new Set<spec.JsiiFeature>();

  /** FQNs of classes without their own constructor, whose initializer is the base type's. */
  private readonly inheritsInitializer = new Set<string>();

  // external dependency assemblies (peerDependencies): name -> Set(type names)
  private readonly externalDeps = new Map<string, Set<string>>();
  // full type records of external dependency assemblies, keyed by fqn (for
  // datatype propagation across assembly boundaries)
  private readonly externalTypeByFqn = new Map<string, any>();
  // dependency name -> (symbolId within that dependency -> fqn), the primary way
  // foreign symbols are mapped back to the types of the assembly declaring them
  private readonly externalFqnBySymbolId = new Map<string, Map<string, string>>();
  // dependency name -> its loaded assembly (metadata drives the symbolId path mapping)
  private readonly externalAssemblies = new Map<string, spec.Assembly>();
  /**
   * The name of each loaded dependency, by its real directory. A declaration belongs to the dependency whose directory
   * its path starts with. This also works when the package is reached through a symlink (workspaces, linked fixtures)
   * and TypeScript reports the resolved path, which has no `node_modules` segment.
   */
  private readonly externalDepDirs = new Map<string, string>();
  private readonly stripDeprecated: boolean;
  private stripAllowList?: Set<string>;
  /**
   * The ids of the type symbols dropped by --strip-deprecated. A stripped base is a named type that is removed from
   * the finished assembly, and its members are not copied into the types that extend it. So it is not treated like an
   * erased base, which is a base that is not exported.
   */
  private readonly strippedTypeSymIds = new Set<unknown>();
  /**
   * The ids of the symbols the entry point exports under their own name, including through `export { X }` and in
   * submodules and namespaces. Such a type is public even if its declaration has no `export` modifier.
   */
  private readonly exportedUnderOwnName = new Set<unknown>();
  /** The checker `symbolIdentifier` reads names from: TypeScript's, with `_fullyQualifiedName`. */
  private readonly symbolIdChecker: SymbolIdChecker<any>;
  /** The declaration of each type dropped by --strip-deprecated, by fqn (for the JSII3999 of a leftover use). */
  private readonly strippedTypeDecls = new Map<string, any>();
  /**
   * The fqn of each type dropped by --strip-deprecated, by symbol id (the first one). A reference to such a type
   * names it, but a heritage clause erases it (see `strippedTypeSymIds`).
   */
  private readonly strippedFqnBySymbolId = new Map<unknown, string>();
  /** The symbol id of each type dropped by --strip-deprecated, by fqn. */
  private readonly strippedSymbolIdByFqn = new Map<string, unknown>();
  /** The declarations (handles) of the types and members dropped by --strip-deprecated. */
  private readonly strippedDeclarations: any[] = [];
  /**
   * With --strip-deprecated: the base class and interfaces of each class and interface before the stripped types are
   * removed from them.
   */
  private readonly unstrippedHeritage = new Map<string, { base?: string; interfaces: string[] }>();
  /** With --strip-deprecated: what to remove and rewrite in the emitted `.d.ts` files. */
  public declarationsStripping?: DeclarationsStripping;

  /** The export symbol of each submodule, by submodule fqn. */
  private readonly submoduleSymbols = new Map<string, any>();
  private submodulesByParent?: Map<string, any[]>;
  /** The declaration each type and member of the assembly was read from. */
  private readonly relatedNodes = new WeakMap<object, any>();
  /** What the type being converted by `_typeReference` is used for, for JSII3001/JSII3002. */
  private typeUse = 'type';
  /** The package.json found for a directory, for `_unregisteredTypeFqn`. */
  private readonly packageInfoCache = new Map<string, any>();
  /** For dependencies without symbolIds: the submodule fqn of their types, by symbol id (`_dependencySubmodules`). */
  private readonly dependencySubmodules = new Map<string, Map<unknown, string>>();
  /** The declaration of a base class that is not a jsii type (`extends Error`), by class fqn, for JSII9002. */
  private readonly unregisteredBaseDecls = new Map<string, any>();
  /**
   * The symbol of a base class from a dependency, by class fqn, for JSII9002 when the dependency's assembly does not
   * have it (its declaration is only read then).
   */
  private readonly externalBaseSymbols = new Map<string, any>();
  /** The value declaration of an implemented or extended type that is not a jsii type, by fqn, for JSII9002. */
  private readonly unregisteredInterfaceDecls = new Map<string, any>();
  /**
   * Checks that need the whole type model, run in registration order once all
   * types are visited.
   *
   * shortcut: runs in registration order, not in the order of the types they depend on;
   * diagnostics can come out in another order when deferred checks depend on
   * types that are visited later. Upgrade if the order of diagnostics matters.
   */
  private readonly deferred = new Array<{ readonly owner?: string; readonly check: () => void }>();
  /** The diagnostics of the walk over the exports. */
  private walkDiagnostics: JsiiDiagnostic[] = [];
  /** The types this run takes from an earlier one (`options.reuse`), once the exports are walked. */
  private reuseSelection?: ReuseSelection;
  /** The fqn of the type being visited, which owns the diagnostics and deferred checks made meanwhile. */
  private visitingFqn?: string;
  /** The fqn of the type whose visit, or a check it deferred, reported each diagnostic. */
  private readonly ownerOfDiagnostic = new WeakMap<JsiiDiagnostic, string>();
  /** The diagnostics of `_validateAssembly`. */
  private readonly validationDiagnostics = new WeakSet<JsiiDiagnostic>();
  /** The `@jsii suppress` directive that suppressed each diagnostic. */
  private readonly suppressionOfDiagnostic = new WeakMap<JsiiDiagnostic, SuppressionDirective>();
  /** The node each diagnostic points at, for the quick fixes of the language server. */
  private readonly nodeOfDiagnostic = new WeakMap<JsiiDiagnostic, any>();
  /** The `@jsii suppress` directives of the declarations this run read. */
  private readonly readSuppressions = new Set<SuppressionDirective>();
  /** The JSII5018 diagnostics already reported, by `file:start:name`. */
  private readonly reservedWordReports = new Set<string>();

  public constructor(ts: TypeScriptApi, project: TypeScriptProject, private readonly options: AssemblerOptions) {
    this.ts = ts;
    this.project = project;
    this.program = project.program;
    this.checker = project.checker;
    this.symbolIdChecker = {
      getAliasedSymbol: this.checker.getAliasedSymbol.bind(this.checker),
      getFullyQualifiedName: this._fullyQualifiedName.bind(this),
    };
    this.root = options.projectRoot;
    this.assemblyName = options.assemblyName;
    this.entry = options.entry;
    this.defaultStability = options.defaultStability;
    this.currentStability = options.defaultStability;
    this.stripDeprecated = !!options.stripDeprecated;

    if (this.stripDeprecated && options.stripDeprecatedAllowListFile) {
      // A missing allow-list fails the build.
      if (!fs.existsSync(options.stripDeprecatedAllowListFile)) {
        throw new JsiiError(`--strip-deprecated file not found: ${options.stripDeprecatedAllowListFile}`);
      }
      this.stripAllowList = new Set(
        fs
          .readFileSync(options.stripDeprecatedAllowListFile, 'utf8')
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean),
      );
    }
  }

  /**
   * Build the assembly, in the steps of main's `Assembler.emit()`: check the package, load the dependency assemblies,
   * walk the exports of the entry module, visit each type, and validate the finished assembly.
   */
  public assemble(): spec.Assembly {
    this._diagnostics.push(...packageDiagnostics(this.assemblyName, this.options.projectInfo, this.options.readme));
    this._loadDependencyAssemblies();
    const earlierWalk = this.options.reuse?.exportWalk;
    if (earlierWalk != null) {
      this._takeExportWalk(earlierWalk);
    } else {
      const before = this._diagnostics.length;
      this._registerEntryModuleExports();
      this.walkDiagnostics = this._diagnostics.slice(before);
    }
    this._visitRegisteredTypes();
    this._propagateDatatype();
    for (const { owner, check } of this.deferred) {
      this._owning(owner, check);
    }
    this._resolveInheritedInitializers();
    this._validateTypesAgainstPositions();

    for (const fqn of this.strippedTypeDecls.keys()) {
      delete this.types[fqn];
    }
    const assembly = this._buildAssembly();
    if (this.stripDeprecated) {
      // As on main, the `.d.ts` files are still rewritten, for their imports and exports, when nothing is stripped.
      this.declarationsStripping = { declarations: [], transformations: [] };
    }
    // As on main, the validator runs on the finished assembly, and only when the assembler reported no error.
    this.typeModelFailed =
      !!this.reuseSelection?.errorsElsewhere || this._diagnostics.some((d) => d.category === DiagnosticCategory.Error);
    if (this.typeModelFailed) {
      LOG.debug('Skipping emit due to errors.');
    } else {
      const before = this._diagnostics.length;
      this._validateAssembly(assembly);
      for (const diagnostic of this._diagnostics.slice(before)) {
        this.validationDiagnostics.add(diagnostic);
      }
    }
    return assembly;
  }

  /**
   * What the walk over the exports found, for a later run of the language server that takes it (`reuse.exportWalk`).
   *
   * @internal for the jsii language server.
   */
  public exportWalk(): WalkedExports {
    return {
      exported: [...this.exported],
      exportedSeq: new Map(this.exportedSeq),
      typeFqnBySymbolId: new Map(this.typeFqnBySymbolId),
      exportedUnderOwnName: new Set(this.exportedUnderOwnName),
      strippedTypeSymIds: new Set(this.strippedTypeSymIds),
      strippedTypeDecls: new Map(this.strippedTypeDecls),
      strippedFqnBySymbolId: new Map(this.strippedFqnBySymbolId),
      strippedSymbolIdByFqn: new Map(this.strippedSymbolIdByFqn),
      strippedDeclarations: [...this.strippedDeclarations],
      strippedClasses: [...this.strippedClasses],
      submoduleSymbols: new Map(this.submoduleSymbols),
      submodules: { ...this.submodules },
      diagnostics: [...this.walkDiagnostics],
    };
  }

  /**
   * Take what an earlier walk over the exports found, instead of walking them again. The symbols of the types to
   * visit again are read in this run's program once they are known (`_readSymbolsAgain`).
   */
  private _takeExportWalk(walk: WalkedExports): void {
    this.exported.push(...walk.exported);
    for (const [entry, seq] of walk.exportedSeq.entries()) this.exportedSeq.set(entry, seq);
    for (const [id, fqn] of walk.typeFqnBySymbolId.entries()) this.typeFqnBySymbolId.set(id, fqn);
    for (const id of walk.exportedUnderOwnName) this.exportedUnderOwnName.add(id);
    for (const id of walk.strippedTypeSymIds) this.strippedTypeSymIds.add(id);
    for (const [fqn, decl] of walk.strippedTypeDecls.entries()) this.strippedTypeDecls.set(fqn, decl);
    for (const [id, fqn] of walk.strippedFqnBySymbolId.entries()) this.strippedFqnBySymbolId.set(id, fqn);
    for (const [fqn, id] of walk.strippedSymbolIdByFqn.entries()) this.strippedSymbolIdByFqn.set(fqn, id);
    this.strippedDeclarations.push(...walk.strippedDeclarations);
    this.strippedClasses.push(...walk.strippedClasses);
    for (const [fqn, sym] of walk.submoduleSymbols.entries()) this.submoduleSymbols.set(fqn, sym);
    Object.assign(this.submodules, walk.submodules);
    this._diagnostics.push(...walk.diagnostics);
    this.walkDiagnostics = [...walk.diagnostics];
  }

  /**
   * Read again, in this run's program, the symbols and declarations of the types `fqns` (all types without `fqns`),
   * and of the types declared in several files. Symbols of the earlier run whose file did not change keep their
   * ids, but not those of the edited files, nor those that merge declarations of several files.
   */
  private _readSymbolsAgain(fqns: ReadonlySet<string> | undefined): void {
    const declaredInSeveralFiles = (sym: any) => new Set((sym.declarations ?? []).map((d: any) => d.path)).size > 1;
    const stale = this.exported
      .map((entry, index) => ({ entry, index }))
      .filter(({ entry }) => fqns == null || fqns.has(entry.fqn) || declaredInSeveralFiles(entry.sym));
    const decls = stale.map(({ entry }) => this._declarationInThisProgram(entry.decl));
    this.checker.getSymbolAtLocation.readAhead(decls.map((d) => [d?.name ?? d]));
    const newIds = new Map<unknown, unknown>();
    for (const [i, { entry, index }] of stale.entries()) {
      const decl = decls[i];
      const sym = decl != null ? this.checker.getSymbolAtLocation(decl.name ?? decl) : undefined;
      if (sym == null) {
        throw new Error(`The declaration of ${entry.fqn} is not found again`);
      }
      newIds.set(entry.sym.id, sym.id);
      const fresh = { ...entry, sym, decl };
      this.exported[index] = fresh;
      this.exportedSeq.set(fresh, this.exportedSeq.get(entry) ?? 0);
      if (this.strippedTypeDecls.has(entry.fqn)) {
        this.strippedTypeDecls.set(entry.fqn, decl);
      }
    }
    const newId = (id: unknown) => (newIds.has(id) ? newIds.get(id) : id);
    for (const map of [this.typeFqnBySymbolId, this.strippedFqnBySymbolId]) {
      const entries = [...map].map(([id, fqn]) => [newId(id), fqn] as const);
      map.clear();
      for (const [id, fqn] of entries) map.set(id, fqn);
    }
    for (const set of [this.exportedUnderOwnName, this.strippedTypeSymIds]) {
      const ids = [...set].map(newId);
      set.clear();
      for (const id of ids) set.add(id);
    }
    for (const [fqn, id] of this.strippedSymbolIdByFqn.entries()) this.strippedSymbolIdByFqn.set(fqn, newId(id));
  }

  /**
   * The declaration in this run's program at the place of `decl`, a declaration of the earlier run: the same kinds
   * and names from the top of its file. The edit did not change them, else the walk would run again.
   */
  private _declarationInThisProgram(decl: any): any {
    const { SyntaxKind } = this.ts;
    const steps: Array<{ kind: number; name: string | undefined }> = [];
    for (let node = decl; node != null && node.kind !== SyntaxKind.SourceFile; node = node.parent) {
      if (node.kind !== SyntaxKind.ModuleBlock) {
        steps.unshift({ kind: node.kind, name: node.name?.text });
      }
    }
    let found: any = this.program.getSourceFile(decl.getSourceFile().fileName);
    for (const step of steps) {
      const children: any[] =
        found?.kind === SyntaxKind.SourceFile
          ? found.statements
          : found?.body?.kind === SyntaxKind.ModuleBlock
          ? found.body.statements
          : [found?.body].filter((b) => b != null);
      found = children.find((c: any) => c.kind === step.kind && c.name?.text === step.name);
    }
    return found;
  }

  /** Walk the exports of the entry module, and register the types they export. */
  private _registerEntryModuleExports(): void {
    const entrySf = this.program.getSourceFile(this.entry);
    if (!entrySf) {
      throw new Error(`ts: entrypoint not found: ${this.entry}`);
    }
    const moduleSymbol = this.checker.getSymbolAtLocation(entrySf);
    const moduleExports = this._exportsOfModule(moduleSymbol);
    if (LOG.isTraceEnabled()) {
      LOG.trace(
        `Processing source file: ${chalk.blue(path.relative(this.options.projectInfo.projectRoot, this.entry))}`,
      );
    }
    this._registerModuleExports(moduleExports, moduleSymbol.declarations?.[0]?.path);
  }

  /**
   * Visit the registered types, in the order their exports were seen. The trace lines of the walk over the exports
   * that were made at a position come before the type visited at that position.
   */
  private _visitRegisteredTypes(): void {
    const reuse = this.options.reuse;
    const selection = (this.reuseSelection = reuse?.select(this.typeDeclarations()));
    if (reuse?.exportWalk != null) {
      this._readSymbolsAgain(selection?.revisit);
    }
    const reusedType = (entry: RegisteredType) =>
      selection != null && !selection.revisit.has(entry.fqn) ? reuse!.types[entry.fqn] : undefined;
    const visited = selection == null ? this.exported : this.exported.filter((e) => reusedType(e) == null);
    this._prefetchMembersOfTypes(visited);
    this._prefetchEnumMembers(visited);
    // Each type's symbolId starts from TypeScript's fully qualified name of its symbol.
    this.checker.getFullyQualifiedName.readAhead(visited.map((e) => [e.sym]));
    let walked = 0;
    const logWalkUpTo = (pos: number) => {
      for (; walked < this.walkTrace.length && this.walkTrace[walked].pos <= pos; walked++) {
        LOG.trace(this.walkTrace[walked].text);
      }
    };
    for (const entry of this.exported) {
      logWalkUpTo(this.exportedSeq.get(entry) ?? 0);
      const reused = reusedType(entry);
      if (reused != null) {
        this.types[entry.fqn] = reused;
        this.relatedNodes.set(reused, entry.decl);
      } else {
        this._owning(entry.fqn, () => this._visitNode(entry.name, entry.sym, entry.decl, entry.fqn));
      }
    }
    logWalkUpTo(Infinity);
  }

  /** Run `work` with `owner` as the type that owns the diagnostics and deferred checks it makes. */
  private _owning(owner: string | undefined, work: () => void): void {
    const before = this._diagnostics.length;
    const outer = this.visitingFqn;
    this.visitingFqn = owner;
    try {
      work();
    } finally {
      this.visitingFqn = outer;
      if (owner != null) {
        for (const diagnostic of this._diagnostics.slice(before)) {
          this.ownerOfDiagnostic.set(diagnostic, owner);
        }
      }
    }
  }

  /** Run `check` once all types are visited, as a check of the type being visited now. */
  private _defer(check: () => void): void {
    this.deferred.push({ owner: this.visitingFqn, check });
  }

  /** The fqn of the type whose visit, or a check it deferred, reported `diagnostic`. */
  public ownerOf(diagnostic: JsiiDiagnostic): string | undefined {
    return this.ownerOfDiagnostic.get(diagnostic);
  }

  /** The `@jsii suppress` directive that suppressed `diagnostic`, if any. */
  public suppressionOf(diagnostic: JsiiDiagnostic): SuppressionDirective | undefined {
    return this.suppressionOfDiagnostic.get(diagnostic);
  }

  /**
   * The node `diagnostic` points at, if it has one. A warning with a node is one that `@jsii suppress` reads, on that
   * node or on a declaration around it.
   */
  public nodeOf(diagnostic: JsiiDiagnostic): any {
    return this.nodeOfDiagnostic.get(diagnostic);
  }

  /** The `@jsii suppress` directives of the declarations this run read. */
  public suppressionDirectives(): readonly SuppressionDirective[] {
    return [...this.readSuppressions];
  }

  /** Whether the checks of the finished assembly, which run only without errors in the type model, reported it. */
  public isFromValidation(diagnostic: JsiiDiagnostic): boolean {
    return this.validationDiagnostics.has(diagnostic);
  }

  /**
   * The declaration of each type of the assembly, by fqn.
   *
   * @internal for the jsii language server.
   */
  public typeDeclarations(): ReadonlyMap<string, any> {
    return new Map(this.exported.map((e) => [e.fqn, e.decl]));
  }

  /**
   * Check the assembly of a type model without errors: report the leftover uses of stripped types, plan the stripping
   * of the `.d.ts` files, and run the validator. The validator's features are added to the assembly's.
   */
  private _validateAssembly(assembly: spec.Assembly): void {
    const before = this._diagnostics.length;
    this._reportLeftoverUsesOfStrippedTypes(assembly);
    this.strippedTypeInUse = this._diagnostics.slice(before).some((d) => d.category === DiagnosticCategory.Error);
    if (this.stripDeprecated) {
      this.declarationsStripping = {
        declarations: this.strippedDeclarations.filter((d) => d != null),
        transformations: this._heritageTransformations(assembly),
      };
    }
    const validator = new Validator(this.options.projectInfo, assembly, {
      nodeOf: (element) => this.relatedNodes.get(element),
      syntaxKind: this.ts.SyntaxKind,
      create: (code, node, ...args) => this._createDiagnostic(code, node, ...args),
      location: (node) => this._diagnosticLocation(node),
    });
    const validation = validator.emit();
    this._diagnostics.push(...validation.diagnostics);
    for (const feature of validation.usedFeatures ?? []) {
      this.usedFeatures.add(feature);
    }
    assembly.usedFeatures = this.usedFeatures.size > 0 ? Array.from(this.usedFeatures).sort() : undefined;
    // The compiler writes the assembly file right after this returns, unless the validator reported an error.
    if (!validation.diagnostics.some((d) => d.category === DiagnosticCategory.Error)) {
      LOG.trace(
        `${this.options.compressAssembly ? 'Zipping' : 'Emitting'} assembly: ${chalk.blue(
          path.join(this.options.projectInfo.projectRoot, spec.SPEC_FILE_NAME),
        )}`,
      );
    }
  }

  /**
   * How the heritage clauses of the `.d.ts` files change when a base class or interface is stripped, in the order the
   * changes are applied.
   */
  private _heritageTransformations(assembly: spec.Assembly): HeritageTransformation[] {
    const result: HeritageTransformation[] = [];
    if (this.strippedTypeDecls.size === 0) {
      return result;
    }
    for (const type of Object.values(assembly.types ?? {})) {
      const target = this.relatedNodes.get(type);
      const unstripped = this.unstrippedHeritage.get(type.fqn);
      if (!spec.isClassOrInterfaceType(type) || target == null || unstripped == null) {
        continue;
      }
      const inheritedInterfaces = new Set<string>();
      if (spec.isClassType(type) && this._isStripped(unstripped.base)) {
        result.push(this._replaceStrippedBase(assembly, target, unstripped.base, inheritedInterfaces));
      }
      result.push(...this._replaceStrippedInterfaces(assembly, target, unstripped.interfaces, inheritedInterfaces));
    }
    return result;
  }

  /** Whether --strip-deprecated strips the type `fqn`. */
  private _isStripped(fqn: string | undefined): fqn is string {
    return fqn != null && this.strippedTypeDecls.has(fqn);
  }

  /** A type of the assembly in a heritage clause: its declaration when it has one, else its fqn. */
  private _heritageReference(assembly: spec.Assembly, fqn: string): HeritageReference {
    const type = assembly.types?.[fqn];
    const declaration = type != null ? this.relatedNodes.get(type) : undefined;
    return declaration != null ? { declaration } : { fqn };
  }

  /**
   * A class's stripped base class is erased, and replaced by the first of its own base classes that is kept. The
   * interfaces of the erased base classes are added to `inheritedInterfaces`.
   */
  private _replaceStrippedBase(
    assembly: spec.Assembly,
    target: any,
    strippedBase: string,
    inheritedInterfaces: Set<string>,
  ): HeritageTransformation {
    const { SyntaxKind } = this.ts;
    let base: string | undefined = strippedBase;
    while (this._isStripped(base)) {
      for (const iface of this.unstrippedHeritage.get(base)?.interfaces ?? []) {
        inheritedInterfaces.add(iface);
      }
      base = this.unstrippedHeritage.get(base)?.base;
    }
    // The `extends` types that name the stripped base, in the class and the interfaces merged with it.
    const merged = (target.parent?.statements ?? []).filter(
      (n: any) =>
        [SyntaxKind.ClassDeclaration, SyntaxKind.InterfaceDeclaration].includes(n.kind) &&
        n.name?.text === target.name?.text,
    );
    const types = merged.flatMap((decl: any) => this._heritageTypesOf(decl, strippedBase, SyntaxKind.ExtendsKeyword));
    return {
      kind: 'replaceBase',
      target,
      types,
      type: base != null ? this._heritageReference(assembly, base) : undefined,
    };
  }

  /**
   * Stripped interfaces are erased, and replaced by their own interfaces, until only kept ones are left. The
   * `inheritedInterfaces` of erased base classes are added the same way.
   */
  private _replaceStrippedInterfaces(
    assembly: spec.Assembly,
    target: any,
    interfaces: readonly string[],
    inheritedInterfaces: ReadonlySet<string>,
  ): HeritageTransformation[] {
    const result: HeritageTransformation[] = [];
    if (!interfaces.some((i) => this._isStripped(i)) && inheritedInterfaces.size === 0) {
      return result;
    }
    const original = new Set(interfaces);
    const candidates = Array.from(new Set([...original, ...inheritedInterfaces]));
    while (candidates.length > 0) {
      const candidate = candidates.pop()!;
      if (!this._isStripped(candidate)) {
        if (!original.has(candidate)) {
          result.push({ kind: 'addInterface', target, type: this._heritageReference(assembly, candidate) });
        }
        continue;
      }
      if (original.has(candidate)) {
        result.push({ kind: 'removeInterface', target, types: this._heritageTypesOf(target, candidate) });
      }
      candidates.push(...(this.unstrippedHeritage.get(candidate)?.interfaces ?? []));
    }
    return result;
  }

  /** The types in the heritage clauses (those of `token` only, when given) of `decl` that are the stripped type `fqn`. */
  private _heritageTypesOf(decl: any, fqn: string, token?: number): any[] {
    return (decl.heritageClauses ?? [])
      .filter((clause: any) => token == null || clause.token === token)
      .flatMap((clause: any) => clause.types)
      .filter((t: any) => {
        const s = this._heritageBaseSymbol(t);
        return s != null && s.id === this.strippedSymbolIdByFqn.get(fqn);
      });
  }

  /**
   * Report a JSII3999 for each initializer, method, parameter
   * and property of the assembly whose type uses a type dropped by --strip-deprecated.
   */
  private _reportLeftoverUsesOfStrippedTypes(assembly: spec.Assembly): void {
    if (this.strippedTypeDecls.size === 0) {
      return;
    }
    const strippedFqn = (type: spec.TypeReference | undefined): string | undefined => {
      if (type == null || spec.isPrimitiveTypeReference(type)) {
        return undefined;
      }
      if (spec.isNamedTypeReference(type)) {
        return this.strippedTypeDecls.has(type.fqn) ? type.fqn : undefined;
      }
      if (spec.isCollectionTypeReference(type)) {
        return strippedFqn(type.collection.elementtype);
      }
      const members = spec.isUnionTypeReference(type)
        ? type.union.types
        : (type as spec.IntersectionTypeReference).intersection.types;
      return members.map(strippedFqn).find((fqn) => fqn != null);
    };
    const report = (fqn: string | undefined, prefix: 'Method' | 'Parameter' | 'Property', element: object) => {
      if (fqn == null) {
        return;
      }
      const node = this.relatedNodes.get(element);
      this._report(
        JsiiDiagnostic.JSII_3999_INCOHERENT_TYPE_MODEL,
        node?.type ?? node,
        `${prefix} has @deprecated type ${fqn}, and it is erased by --strip-deprecated.`,
      ).addRelatedInformationIf(
        this._diagnosticLocation(this._nameOrDeclaration(this.strippedTypeDecls.get(fqn))),
        'The @deprecated type is declared here',
      );
    };
    const callable = (method: spec.Method | spec.Initializer) => {
      report(strippedFqn((method as spec.Method).returns?.type), 'Method', method);
      for (const param of method.parameters ?? []) {
        report(strippedFqn(param.type), 'Parameter', param);
      }
    };
    for (const type of Object.values(assembly.types ?? {})) {
      if (!spec.isClassOrInterfaceType(type)) {
        continue;
      }
      if (spec.isClassType(type) && type.initializer != null) {
        callable(type.initializer);
      }
      for (const method of type.methods ?? []) {
        callable(method);
      }
      for (const prop of type.properties ?? []) {
        report(strippedFqn(prop.type), 'Property', prop);
      }
    }
  }

  // -------------------------------------------------------------------------
  // symbol / alias helpers
  // -------------------------------------------------------------------------

  private _resolveAlias(sym: any): any {
    const { SymbolFlags } = this.ts;
    let s = sym;
    while ((s.flags & SymbolFlags.Alias) !== 0) {
      s = this.aliasedSymbols.get(s.id) ?? this.checker.getAliasedSymbol(s);
    }
    return s;
  }

  /**
   * Whether a symbol is hidden from the jsii type model: marked `@internal`,
   * named with a leading underscore, or ignored with `@jsii ignore` on every one
   * of its declarations. It reads the directives of a symbol before its
   * `@internal` tag and name, and not at all for a private member, since
   * reading directives can report JSII2000 and JSII2999.
   */
  private _isInternal(sym: any): boolean {
    const ignored =
      this._jsDocTags(sym).some((t: any) => t.name === 'jsii') && !this._isPrivate(sym) && this._isIgnored(sym);
    return ignored || this._jsDocTags(sym).some((t: any) => t.name === 'internal') || sym.name.startsWith('_');
  }

  /** Whether a member symbol is `private`, or is named with `#`. */
  private _isPrivate(sym: any): boolean {
    if (sym.name.startsWith('#')) {
      return true;
    }
    return this._hasPrivateModifier(sym.declarations?.[0]?.resolve(this.project));
  }

  /** Whether a declaration has the `private` modifier. */
  private _hasPrivateModifier(decl: any): boolean {
    return (decl?.modifiers ?? []).some((m: any) => m.kind === this.ts.SyntaxKind.PrivateKeyword);
  }

  /**
   * Whether every declaration of the symbol carries the `@jsii ignore` directive.
   * All declarations must be ignored so that a partially-ignored merged
   * declaration stays a visible part of the public API. Parsing the directives of a declaration reports JSII2000 and
   * JSII2999. The tags of a symbol are aggregated over its declarations, so
   * declarations are only resolved when the symbol has a `@jsii` tag at all.
   */
  private _isIgnored(sym: any): boolean {
    const decls: any[] = sym.declarations ?? [];
    if (decls.length === 0 || !this._jsDocTags(sym).some((t: any) => t.name === 'jsii')) {
      return false;
    }
    return decls.every((handle) => this._directivesOf(handle.resolve(this.project)).ignore != null);
  }

  private _directivesOf(node: any): Directives {
    const directives = Directives.of(node, (diag) => this._diagnostics.push(diag));
    for (const suppression of directives.suppressionDirectives) {
      this.readSuppressions.add(suppression);
    }
    return directives;
  }

  /**
   * The `@jsii suppress` directive on the node, or on one of its
   * ancestors, that suppresses the warning with this code, if any.
   */
  private _suppressionOf(node: any, jsiiCode: number): SuppressionDirective | undefined {
    for (let current = node; current != null; current = current.parent) {
      for (const suppression of this._directivesOf(current).suppressionDirectives) {
        try {
          if (parseWarningCodes(suppression.code).includes(jsiiCode)) {
            return suppression;
          }
        } catch {
          // Unknown code: ignore
        }
      }
    }
    return undefined;
  }

  /** The stability the tags of a symbol give it, with the precedence of `_visitDocumentation`. */
  private _tagStability(sym: any): string | undefined {
    const tags = this._jsDocTags(sym);
    const has = (name: string) => tags.some((t: any) => t.name === name);
    if (has('deprecated')) {
      return 'deprecated';
    }
    if (has('stable')) {
      return 'stable';
    }
    if (has('experimental')) {
      return 'experimental';
    }
    const stability = tags.filter((t: any) => t.name === 'stability').pop()?.text;
    if (stability == null) {
      return undefined;
    }
    return (typeof stability === 'string' ? stability : stability.map((p: any) => p.text).join('')).trim();
  }

  /**
   * Memoized `symbol.getJsDocTags(checker)`. The same symbol's tags are consulted
   * multiple times per member (isInternal + isDeprecated + _visitDocumentation),
   * and each call is an out-of-process round-trip. Keyed by the symbol's first
   * declaration coordinate `path:index` (a NodeHandle field readable WITHOUT a
   * resolve() RPC and stable across re-materialization — unlike `symbol.id`,
   * which is undefined/unstable here and made the previous cache inert). Results
   * are value-identical to the uncached call (pure read), so parity is unaffected.
   */
  private _jsDocTags(sym: any): any[] {
    const key = this._symbolDocKey(sym);
    if (key == null) {
      return sym.getJsDocTags(this.checker) ?? [];
    }
    let tags: any = this._jsDocTagsCache.get(key);
    if (tags === undefined) {
      tags = sym.getJsDocTags(this.checker) ?? [];
      this._jsDocTagsCache.set(key, tags);
    } else {
      this._docCacheHits++;
    }
    return tags;
  }

  /**
   * The documentation comment of a symbol, with its `{@link ...}` tags rendered as TypeScript 6's language service did
   * (`buildLinkParts`). A link whose name resolves keeps its text, `{@link Name text}`. A link that does not resolve, or
   * that uses a `#member` name, which TypeScript 6 never resolves, is rendered with a space before its `}`, as in
   * `{@link Foo }`. The TypeScript 7 checker renders links as plain text, so the raw JSDoc block is read for links.
   */
  // @TODO(NEXT): this re-renders `{@link}` like TS6's language service, trailing space in `{@link Foo }` included;
  // TS7 renders links as plain text. After 7.1's first release: use TS7's rendering and drop the raw-JSDoc pass.
  private _docCommentWithLinks(sym: any): any {
    const comment = this._docComment(sym);
    if (typeof comment !== 'string' || comment === '') {
      return comment;
    }
    const decl = sym.declarations?.[0]?.resolve(this.project);
    // The comment holds the doc of each declaration in turn (a getter, then its setter), one per line.
    const decls = (sym.declarations?.length ?? 0) > 1 ? declarationsOf(sym, decl, this.project) : [decl];
    const allRaws = decls.flatMap((d) => {
      const block = d ? this._leadingJsDocBlock(d) : undefined;
      return block ? [rawDocComment(this._jsDocLines(block))] : [];
    });
    // As TypeScript 6 did, a doc that a getter and its setter share is given once.
    const raws = allRaws.filter((raw, i) => allRaws.findIndex((other) => other.text.trim() === raw.text.trim()) === i);
    if (raws.length === 0) {
      return comment;
    }
    const rawComment = raws.length === 1 ? raws[0].text : raws.map((r) => r.text.trim()).join('\n');
    const rejoined = raws.some((r) => r.rejoined);
    if (!/\{@link(code|plain)?\b/.test(rawComment)) {
      return comment;
    }
    let result = comment;
    let cursor = 0;
    let rawRendered = rawComment;
    let allFound = !rejoined;
    let rawCursor = 0;
    // The end of a line that follows a link without a label as its text. The links in that line stay as written.
    let carriedUntil = -1;
    for (const m of rawComment.matchAll(DOC_LINK)) {
      if ((m.index ?? 0) < carriedUntil) {
        continue;
      }
      // Anchor the search on the end of the raw text before this link, so that a link text that also occurs earlier
      // in the comment is not found there.
      const preceding = rawComment.slice(rawCursor, m.index).trimEnd().slice(-24).trimStart();
      rawCursor = (m.index ?? 0) + m[0].length;
      if (preceding) {
        const anchor = result.indexOf(preceding, cursor);
        if (anchor >= 0) {
          cursor = anchor + preceding.length;
        }
      }
      const link = parseDocLink(m, rawComment);
      if (!link.closed && !link.atCommentEnd) {
        const closing = closeAtLineBreak(link, rawComment);
        rawRendered = rawRendered.replace(closing.replaced, closing.replacement);
        carriedUntil = closing.carriedUntil ?? carriedUntil;
        allFound = false;
        continue;
      }
      if (raws.some((r) => r.asWritten.has(link.text))) {
        continue;
      }
      const ts6Text = this._ts6LinkText(link, decl);
      rawRendered = rawRendered.replace(link.text, ts6Text);
      // Put the braces back where the TypeScript 7 rendering of this link is.
      const ts7Text = ts7LinkText(link);
      const at = result.indexOf(ts7Text, cursor);
      if (at < 0) {
        allFound = false;
        continue;
      }
      result = result.slice(0, at) + ts6Text + result.slice(at + ts7Text.length);
      cursor = at + ts6Text.length;
    }
    // When the TypeScript 7 rendering of a link is not found, such as "text (url)" for `{@link url | text}`, the raw
    // comment is used, with its links rendered.
    return allFound ? result : rawRendered.trim();
  }

  /** The text TypeScript 6 gives a link. A link that is never closed ends at the end of the comment here. */
  private _ts6LinkText(link: DocLink, decl: any): string {
    const { kind, target, label, name } = link;
    if (label) {
      return `{@${kind} ${target} | ${label}${link.closed ? '' : ' '}}`;
    }
    if (!name || target.includes('://')) {
      return `{@${kind} ${target}}`;
    }
    const resolved = !name.includes('#') && this._resolvesLinkName(name, decl);
    return resolved ? `{@${kind} ${target}}` : `{@${kind} ${target} }`;
  }

  /** Whether a `{@link A.b.c}` name resolves at `location`, as TypeScript 6's `getSymbolAtLocation` on the name. */
  private _resolvesLinkName(name: string, location: any): boolean {
    const { SymbolFlags, SyntaxKind } = this.ts;
    const parts = name.split('.');
    try {
      let sym: any = this.checker.resolveName(
        parts[0],
        SymbolFlags.Type | SymbolFlags.Namespace | SymbolFlags.Value,
        location,
      );
      if (!sym) {
        // As in TypeScript 6, a bare name can also be a member of the enclosing class or interface.
        let container = location;
        while (
          container &&
          container.kind !== SyntaxKind.ClassDeclaration &&
          container.kind !== SyntaxKind.InterfaceDeclaration
        ) {
          container = container.parent;
        }
        if (container) {
          const containerType = this.checker.getTypeAtLocation(container);
          const containerSym = containerType?.getSymbol?.();
          sym =
            (containerType && this.checker.getPropertyOfType(containerType, parts[0])) ??
            (containerSym && this.checker.getPropertyOfType(this.checker.getTypeOfSymbol(containerSym), parts[0]));
        }
      }
      for (const part of parts.slice(1)) {
        if (!sym) {
          return false;
        }
        if ((sym.flags & SymbolFlags.Alias) !== 0) {
          sym = this.checker.getAliasedSymbol(sym);
        }
        const exported = sym.getExports?.()?.get?.(part);
        if (exported) {
          sym = exported;
          continue;
        }
        const staticType = this.checker.getTypeOfSymbol(sym);
        const declaredType = this.checker.getDeclaredTypeOfSymbol(sym);
        sym =
          (staticType && this.checker.getPropertyOfType(staticType, part)) ??
          (declaredType && this.checker.getPropertyOfType(declaredType, part));
      }
      return sym != null && (sym.declarations?.length ?? 0) > 0;
    } catch {
      return false;
    }
  }

  /** Memoized `symbol.getDocumentationComment(checker)` (keyed by declaration coordinate). */
  private _docComment(sym: any): any {
    const key = this._symbolDocKey(sym);
    if (key == null) {
      return sym.getDocumentationComment(this.checker);
    }
    let doc = this._docCommentCache.get(key);
    if (doc === undefined) {
      doc = sym.getDocumentationComment(this.checker) ?? null;
      this._docCommentCache.set(key, doc);
    } else {
      this._docCacheHits++;
    }
    return doc;
  }

  /** The first declaration of a symbol, which keys its docs in the caches; undefined if it has none. */
  private _symbolDocKey(sym: any): DeclarationHandle | undefined {
    const d0 = sym?.declarations?.[0];
    return d0 != null && d0.path != null && d0.index != null ? d0 : undefined;
  }

  /**
   * Read the JSDoc tags and documentation comment of the symbols that are not
   * cached yet in one batch, instead of two round trips per symbol. The values
   * are the ones `_jsDocTags` and `_docComment` would read.
   */
  private _prefetchDocs(syms: any[]): void {
    const todo: Array<{ tags: boolean; sym: any; key: DeclarationHandle }> = [];
    const seen = new DeclarationMap<true>();
    for (const sym of syms) {
      const key = this._symbolDocKey(sym);
      if (key == null || seen.has(key)) {
        continue;
      }
      seen.set(key, true);
      if (!this._jsDocTagsCache.has(key)) {
        todo.push({ tags: true, sym, key });
      }
      if (!this._docCommentCache.has(key)) {
        todo.push({ tags: false, sym, key });
      }
    }
    if (todo.length < 2) {
      return;
    }
    let results: any[];
    try {
      results = this.project.api.batch(
        ...todo.map((t) =>
          t.tags ? t.sym.getJsDocTags.gen(this.checker) : t.sym.getDocumentationComment.gen(this.checker),
        ),
      );
    } catch {
      // shortcut: a failed batch reads nothing ahead; each symbol is then read on its own, as before.
      return;
    }
    for (const [i, t] of todo.entries()) {
      if (t.tags) {
        this._jsDocTagsCache.set(t.key, results[i] ?? []);
      } else {
        this._docCommentCache.set(t.key, results[i] ?? null);
      }
    }
  }

  /** `checker.getSignatureFromDeclaration`, from the values `_prefetchSignatures` read ahead when there is one. */
  private _signatureOf(decl: any): any {
    return this._signatureCache.has(decl.id)
      ? this._signatureCache.get(decl.id)
      : this.checker.getSignatureFromDeclaration(decl);
  }

  /** `checker.getTypeOfSymbolAtLocation`, from the values `_prefetchSignatures` read ahead when there is one. */
  private _typeOfSymbolAt(sym: any, node: any): any {
    const key = `${sym.id}|${node.id}`;
    return this._typeOfSymbolAtCache.has(key)
      ? this._typeOfSymbolAtCache.get(key)
      : this.checker.getTypeOfSymbolAtLocation(sym, node);
  }

  /**
   * Read ahead the type of each property declared by one of the types (as `_visitProperty` reads it), instead of a
   * round trip per property. Properties declared elsewhere are mostly not listed on these types, so they are left out.
   */
  private _prefetchPropertyTypes(props: readonly any[], typeDecls: ReadonlySet<any>): Array<[any, any]> {
    const { SymbolFlags, SyntaxKind } = this.ts;
    const argLists: Array<[any, any]> = [];
    for (const p of props) {
      if ((p.flags & SymbolFlags.Method) !== 0) {
        continue;
      }
      const node = p.declarations?.[0]?.resolve(this.project);
      const owner = node?.kind === SyntaxKind.Parameter ? node.parent?.parent : node?.parent;
      // `_visitMembers` skips a private property before it reads its type (aws-cdk-lib: 12.6k of 111k read ahead).
      const isPrivate = (node?.modifiers ?? []).some((m: any) => m.kind === SyntaxKind.PrivateKeyword);
      if (node != null && typeDecls.has(owner) && !isPrivate) {
        argLists.push([p, node]);
      }
    }
    this.checker.getTypeOfSymbolAtLocation.readAhead(argLists);
    return argLists;
  }

  /** Read ahead the type of each setter's value, which `_checkSeparateWriteType` compares with its getter's type. */
  private _prefetchSetterValueTypes(typeDecls: readonly any[]): void {
    const { SyntaxKind } = this.ts;
    const valueTypeNodes = typeDecls
      .flatMap((d) => d.members ?? [])
      .filter((m: any) => m.kind === SyntaxKind.SetAccessor)
      .map((m: any) => m.parameters?.[0]?.type)
      .filter((t: any) => t != null);
    this.checker.getTypeFromTypeNode.readAhead(valueTypeNodes.map((t: any) => [t]));
  }

  /**
   * Read the member types of each union among `types` (`type.getTypes()`) in a few batches, instead of one request
   * per union when `_unionTypeReference` meets it. The client keeps them on the type object.
   */
  private _prefetchUnionTypes(types: readonly any[]): void {
    const { TypeFlags } = this.ts;
    const unions = [...new Map(types.filter((t) => (t?.flags ?? 0) & TypeFlags.Union).map((t) => [t.id, t])).values()];
    for (let i = 0; i < unions.length; i += PREFETCH_CHUNK) {
      try {
        this.project.api.batch(...unions.slice(i, i + PREFETCH_CHUNK).map((t) => t.getTypes.gen()));
      } catch {
        // shortcut: a failed batch reads nothing ahead; each union is then read when it is met, as before.
        return;
      }
    }
  }

  /**
   * Read ahead the member types of each union written as the type of a member of the types, or of a parameter of a
   * member, instead of one request per union. `_unionTypeReference` asks for them.
   */
  private _prefetchUnionMemberTypes(typeDecls: readonly any[]): void {
    const { SyntaxKind } = this.ts;
    const typeNodes = typeDecls
      .flatMap((d) => d.members ?? [])
      .flatMap((m: any) => [m.type, ...(m.parameters ?? []).map((p: any) => p.type)]);
    this.checker.getTypeFromTypeNode.readAhead(
      typeNodes.filter((t) => t?.kind === SyntaxKind.UnionType).flatMap((t) => t.types.map((tn: any) => [tn])),
    );
  }

  /** Read ahead the symbol of each type a class extends or implements, instead of one request per heritage type. */
  private _prefetchHeritageSymbols(typeDecls: readonly any[]): void {
    const { SyntaxKind } = this.ts;
    const expressions = typeDecls
      .filter((d) => d.kind === SyntaxKind.ClassDeclaration)
      .flatMap((d) => (d.heritageClauses ?? []).flatMap((h: any) => h.types))
      .map((t: any) => t.expression);
    this._prefetchSymbolsAt(expressions);
  }

  /** Read ahead the symbol at each node, and the symbol an import alias stands for, instead of a request for each. */
  private _prefetchSymbolsAt(nodes: readonly any[]): void {
    const { SymbolFlags } = this.ts;
    this.checker.getSymbolAtLocation.readAhead(nodes.map((n) => [n]));
    const aliases = nodes.map((n) => this._symbolAtNodeSafe(n)).filter((s) => s != null && s.flags & SymbolFlags.Alias);
    this.checker.getAliasedSymbol.readAhead(aliases.map((s) => [s]));
  }

  /**
   * Read ahead the symbol of the type name of each property whose type is a union and that is written as a name (an
   * enum, an alias of a union, or an optional type), instead of one request per property. `_unionNodeOf` asks for them.
   */
  private _prefetchUnionNameSymbols(propertyNodes: ReadonlyArray<[any, any]>, propertyTypes: readonly any[]): void {
    const { SyntaxKind, TypeFlags } = this.ts;
    const names = propertyNodes
      .filter(
        ([, node], i) =>
          (propertyTypes[i]?.flags ?? 0) & TypeFlags.Union && node.type?.kind === SyntaxKind.TypeReference,
      )
      .map(([, node]) => node.type.typeName);
    this._prefetchSymbolsAt(names);
  }

  /**
   * Read the type, the members and the member docs (own and inherited) of all exported classes and interfaces in a few
   * large requests before they are visited, instead of a few requests per type. `_visitMembers` then finds them in the caches it
   * reads anyway (the checker's type cache, the members cached on each type, `_jsDocTags` and `_docComment`).
   */
  private _prefetchMembersOfTypes(entries: readonly RegisteredType[]): void {
    const { SyntaxKind } = this.ts;
    const decls = entries
      .map((e) => e.decl)
      .filter((d) => d?.kind === SyntaxKind.ClassDeclaration || d?.kind === SyntaxKind.InterfaceDeclaration);
    const members = new Set<any>();
    const constructors: any[] = [];
    try {
      for (let i = 0; i < decls.length; i += PREFETCH_CHUNK) {
        const types: any[] = this.checker.getTypeAtLocation(decls.slice(i, i + PREFETCH_CHUNK));
        this.checker.getBaseTypes.readAhead(types.filter((t) => t != null).map((t) => [t]));
        for (const m of this._readPropertiesOfTypes(types)) members.add(m);
      }
      // The static side of each class: its type, its properties and its members (the constructor is one of them).
      const classSyms = entries.filter((e) => e.decl?.kind === SyntaxKind.ClassDeclaration).map((e) => e.sym);
      this.checker.getTypeOfSymbol.readAhead(classSyms.map((s) => [s]));
      const staticProps = this._readPropertiesOfTypes(classSyms.map((s) => this.checker.getTypeOfSymbol(s)));
      // `prototype` has no declaration, so it has no docs to read.
      for (const m of staticProps.filter((p) => this._symbolDocKey(p) != null)) members.add(m);
      this.project.api.batch(...classSyms.map((s) => s.getMembers.gen()));
      for (const s of classSyms) constructors.push(s.getMembers().get('__constructor'));
    } catch {
      // shortcut: a failed request reads nothing more ahead; each type is then read when it is visited, as before.
      return;
    }
    const all = [...members];
    const withDocs = [...all, ...constructors.filter((c) => c != null)];
    for (let i = 0; i < withDocs.length; i += PREFETCH_CHUNK) {
      this._prefetchDocs(withDocs.slice(i, i + PREFETCH_CHUNK));
    }
    const propertyNodes = this._prefetchPropertyTypes(all, new Set(decls));
    const propertyTypes = propertyNodes.map(([p, node]) => this._typeOfSymbolAt(p, node));
    this._prefetchHeritageSymbols(decls);
    this._prefetchUnionMemberTypes(decls);
    this._prefetchUnionNameSymbols(propertyNodes, propertyTypes);
    this._prefetchSetterValueTypes(decls);
    const signatureKinds = [SyntaxKind.Constructor, SyntaxKind.MethodDeclaration, SyntaxKind.MethodSignature];
    const withSignatures = decls.flatMap((d) => (d.members ?? []).filter((m: any) => signatureKinds.includes(m.kind)));
    for (let i = 0; i < withSignatures.length; i += PREFETCH_CHUNK) {
      this._prefetchSignatures(withSignatures.slice(i, i + PREFETCH_CHUNK));
    }
    this._prefetchUnionTypes([
      ...propertyTypes,
      ...this._returnTypeCache.values(),
      ...this._typeOfSymbolAtCache.values(),
    ]);
    try {
      this._prefetchInheritedDocs(all);
    } catch {
      // shortcut: a failed request reads nothing more ahead; each member's super types are then read when it is visited.
    }
  }

  /** The properties of each type, read in one request. The client keeps them on the type object. */
  private _readPropertiesOfTypes(types: readonly any[]): any[] {
    const lists: any[][] = this.project.api.batch(...types.map((t) => this.checker.getPropertiesOfType.gen(t)));
    return lists.flatMap((list) => list ?? []);
  }

  /**
   * Read the signature, return type, parameters and parameter types of each method or constructor declaration in one
   * batch, instead of several round trips per declaration. `_signatureOf` and `_typeOfSymbolAt` then return them; the
   * values are the ones the single calls return.
   */
  private _prefetchSignatures(decls: readonly any[]): void {
    const { checker, project } = this;
    const signatures = this._signatureCache;
    const returnTypes = this._returnTypeCache;
    const types = this._typeOfSymbolAtCache;
    function* readMethod(decl: any): Generator<any, void, any> {
      const sig = yield* checker.getSignatureFromDeclaration.gen(decl);
      signatures.set(decl.id, sig);
      if (sig == null) {
        return;
      }
      returnTypes.set(sig.id, yield* checker.getReturnTypeOfSignature.gen(sig));
      for (const prm of yield* sig.getParameters.gen()) {
        const node = prm.declarations?.[0] != null ? yield* prm.declarations[0].resolve.gen(project) : undefined;
        if (node != null) {
          types.set(`${prm.id}|${node.id}`, yield* checker.getTypeOfSymbolAtLocation.gen(prm, node));
        }
      }
    }
    try {
      project.api.batch(...decls.map(readMethod));
    } catch {
      // shortcut: what was read before the failure stays cached (it is what the single calls return); the rest is
      // read on its own, as before.
    }
  }

  /**
   * Whether --strip-deprecated strips a symbol. It strips what the assembly lists as deprecated, so a symbol without a
   * stability tag of its own has the stability it inherits (the package's for a type, the type's for a member). The
   * members of a stripped type are kept until the type is removed.
   */
  private _shouldStrip(sym: any, fqn: string, inherited: string | undefined): boolean {
    if (!this.stripDeprecated || (this._tagStability(sym) ?? inherited) !== 'deprecated') {
      return false;
    }
    if (fqn.includes('#') && this.strippedTypeDecls.has(fqn.slice(0, fqn.indexOf('#')))) {
      return false;
    }
    if (!this.stripAllowList) {
      return true;
    }
    return this.stripAllowList.has(fqn);
  }

  // -------------------------------------------------------------------------
  // external (peer-dependency) assembly resolution
  // -------------------------------------------------------------------------

  private _loadDependencyAssemblies(): void {
    // The dependencies with an assembly: `dependencies` (minus bundled ones) and `peerDependencies`.
    const { dependencies, peerDependencies } = this.options.projectInfo;
    for (const dep of Object.keys({ ...dependencies, ...peerDependencies })) {
      try {
        // The directory is found without the package's `exports` map, which may not expose package.json.
        const depDir = fs.realpathSync(findDependencyDirectory(dep, this.root));
        this.externalDepDirs.set(depDir, dep);
        let depJsii = JSON.parse(fs.readFileSync(path.join(depDir, '.jsii'), 'utf8'));
        if (depJsii.schema === 'jsii/file-redirect') {
          depJsii = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(depDir, depJsii.filename))).toString('utf8'));
        }
        this.externalDeps.set(
          dep,
          new Set(Object.keys(depJsii.types ?? {}).map((f) => f.slice(depJsii.name.length + 1))),
        );
        const bySymbolId = new Map<string, string>();
        for (const [fqn, type] of Object.entries<any>(depJsii.types ?? {})) {
          this.externalTypeByFqn.set(fqn, type);
          if (typeof type.symbolId === 'string') {
            bySymbolId.set(type.symbolId, fqn);
          }
        }
        this.externalFqnBySymbolId.set(dep, bySymbolId);
        this.externalAssemblies.set(dep, depJsii);
      } catch {
        /* not a jsii dependency */
      }
    }
  }

  /**
   * The (alias-resolved) symbol of a heritage-clause entry (`extends X` /
   * `implements X`). Newer API clients materialize some resolved child nodes
   * (e.g. the `expression` of ExpressionWithTypeArguments) as local-only
   * objects that `getSymbolAtLocation` rejects, so prefer resolving the base
   * TYPE at the heritage node itself and taking its symbol.
   */
  private _heritageBaseSymbol(t: any): any {
    const viaExpression = this._symbolAtNodeSafe(t.expression);
    if (viaExpression) {
      return this._resolveAlias(viaExpression);
    }
    const type = this.checker.getTypeAtLocation(t);
    const s = type?.getSymbol?.() ?? type?.symbol;
    return s ? this._resolveAlias(s) : undefined;
  }

  /** `checker.getSymbolAtLocation` that tolerates local-only / missing nodes. */
  private _symbolAtNodeSafe(node: any): any {
    if (node == null) {
      return undefined;
    }
    try {
      return this.checker.getSymbolAtLocation(node);
    } catch {
      return undefined; // not a remote node handle in this API generation
    }
  }

  /** The alias symbol of the type at a node (e.g. a TypeReference to a type alias). */
  private _aliasSymbolAt(node: any): any {
    const type = this.checker.getTypeAtLocation(node);
    return type?.getAliasSymbol?.() ?? type?.aliasSymbol;
  }

  /**
   * The loaded jsii dependency a declaration path belongs to, if any: the
   * dependency whose (real) directory is a prefix of the path, falling back to
   * the `node_modules/<name>/` segment for paths that were not resolved.
   * A declaration path is in TypeScript's canonical form, which is lower case
   * on a case-insensitive file system (macOS), so the directory is compared in that form too.
   */
  private _dependencyOfPath(declPath: string): string | undefined {
    if (!declPath) {
      return undefined;
    }
    for (const [realDir, dep] of this.externalDepDirs) {
      const dir = this.project.api.getCanonicalFileName(realDir);
      if (declPath === dir || declPath.startsWith(`${dir}/`)) {
        return dep;
      }
    }
    const m = /node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(declPath);
    return m && this.externalDeps.has(m[1]) ? m[1] : undefined;
  }

  private _externalFqnOf(sym: any): string | undefined {
    const decl0 = sym.declarations?.[0];
    if (!decl0) {
      return undefined;
    }
    const dep = this._dependencyOfPath(decl0.path ?? '');
    if (dep == null) {
      return undefined;
    }
    // First, look up the symbol's id in the symbolIds of the dependency's assembly. The declaration is in the
    // dependency's compiled output, so its path is mapped from tscOutDir back to tscRootDir.
    const symbolId = this._symbolIdOf(sym, this.externalAssemblies.get(dep));
    if (symbolId != null) {
      const fqn = this.externalFqnBySymbolId.get(dep)?.get(symbolId);
      if (fqn != null) {
        return fqn;
      }
    }
    // Else the submodule that exports the type, then a top-level type of that name. A type of a submodule is named
    // after the submodule even when the dependency's assembly does not list it; the validator reports JSII9001 then.
    // shortcut: main looks at the submodule before the symbolId, which differs only for an inconsistent assembly.
    const submodule = this._dependencySubmodules(dep).get(sym.id);
    if (submodule != null) {
      return `${submodule}.${sym.name}`;
    }
    if (this.externalDeps.get(dep)!.has(sym.name)) {
      return `${dep}.${sym.name}`;
    }
    return undefined;
  }

  /**
   * The submodule fqn of each type a dependency exports from a submodule (`export * as ns from`, namespaces), found
   * by walking the dependency's entry point once. Only used for assemblies without symbolIds.
   * shortcut: types nested in classes are not mapped; upgrade if old assemblies with such types must be supported.
   */
  private _dependencySubmodules(dep: string): Map<unknown, string> {
    let result = this.dependencySubmodules.get(dep);
    if (result != null) {
      return result;
    }
    result = new Map<unknown, string>();
    this.dependencySubmodules.set(dep, result);
    const { SyntaxKind } = this.ts;
    const depDir = [...this.externalDepDirs].find(([, name]) => name === dep)?.[0];
    const types: string | undefined =
      depDir && JSON.parse(fs.readFileSync(path.join(depDir, 'package.json'), 'utf-8')).types;
    // `types` may name the source (`index.ts`) rather than the declarations
    const entry = types && this.program.getSourceFile(path.resolve(depDir!, types.replace(/(?<!\.d)\.ts$/, '.d.ts')));
    const entrySym = entry && this.checker.getSymbolAtLocation(entry);
    const visit = (moduleSym: any, prefix: string, seen: Set<unknown>) => {
      if (moduleSym == null || seen.has(moduleSym.id)) {
        return;
      }
      seen.add(moduleSym.id);
      for (const e of this.checker.getExportsOfModule(moduleSym)) {
        const target = this._resolveAlias(e);
        const kind = target.declarations?.[0]?.kind;
        if (kind === SyntaxKind.SourceFile || kind === SyntaxKind.ModuleDeclaration) {
          visit(target, `${prefix}.${e.name}`, seen);
        } else if (prefix !== dep && !result!.has(target.id)) {
          result!.set(target.id, prefix);
        }
      }
    };
    visit(entrySym, dep, new Set());
    return result;
  }

  // -------------------------------------------------------------------------
  // module walk + type registration (strada: _registerNamespaces / _visitNode)
  // -------------------------------------------------------------------------

  /**
   * The exports of a module in the order TypeScript 6 lists them: the module's own exports first, then the names that
   * its `export * from` declarations add, depth first. The TypeScript 7 checker lists the `export *`
   * names first; jsii visits types (and so orders `assembly.types` and the deprecation validators) in this order.
   */
  // @TODO(NEXT): this re-sorts TS7's export order to TS6's only so `assembly.types` (and the fingerprint) match main.
  // After 7.1's first release: use `checker.getExportsOfModule` order as is.
  private _exportsOfModule(moduleSym: any): any[] {
    // @TODO(NEXT): this walk only reproduces the TypeScript 6 order so that `assembly.types` and the validators in
    // `.warnings.jsii.js` come out as on main; the order has no meaning of its own. After 7.1's first release, use
    // `checker.getExportsOfModule` as is and drop this method (outputs that follow the type order change once).
    const exports: any[] = this.exportsOfModules.get(moduleSym.id) ?? this.checker.getExportsOfModule(moduleSym);
    const rank = new Map<string, number>();
    const visited = new Set<unknown>();
    const visit = (sym: any): void => {
      if (sym == null || visited.has(sym.id)) {
        return;
      }
      visited.add(sym.id);
      const stars: any[] = [];
      for (const [name, own] of sym.getExports?.() ?? []) {
        if (name === '__export') {
          stars.push(own);
        } else if (!rank.has(name)) {
          rank.set(name, rank.size);
        }
      }
      for (const star of stars) {
        for (const handle of star.declarations ?? []) {
          const specifier = handle.resolve(this.project)?.moduleSpecifier;
          visit(specifier && this.checker.getSymbolAtLocation(specifier));
        }
      }
    };
    visit(moduleSym);
    // Names not found by the walk keep their relative order, after the others.
    const rankOf = (e: any) => rank.get(e.name) ?? rank.size;
    return exports
      .map((e, index) => ({ e, index }))
      .sort((a, b) => rankOf(a.e) - rankOf(b.e) || a.index - b.index)
      .map(({ e }) => e);
  }

  /**
   * Record the submodule that exports a symbol. A symbol may be exported by only one submodule (by name); JSII3003
   * otherwise.
   */
  private _registerSubmoduleSymbol(submoduleOfSymbol: Map<unknown, any>, symbol: any, ns: any): void {
    const current = submoduleOfSymbol.get(symbol.id);
    if (current == null) {
      submoduleOfSymbol.set(symbol.id, ns);
      return;
    }
    if (current.name === ns.name) {
      return;
    }
    const declOf = (s: any) => (s.valueDeclaration ?? s.declarations?.[0])?.resolve(this.project);
    // The causes are listed in the same order every time.
    const refs = [
      { decl: declOf(current), name: current.name as string },
      { decl: declOf(ns), name: ns.name as string },
    ].sort(({ name: l }, { name: r }) => l.localeCompare(r));
    this._report(
      JsiiDiagnostic.JSII_3003_SYMBOL_IS_EXPORTED_TWICE,
      this._nameOrDeclaration(declOf(symbol)),
      refs[0].name,
      refs[1].name,
    )
      .addRelatedInformationIf(
        this._diagnosticLocation(refs[0].decl),
        `Symbol is exported under the "${refs[0].name}" submodule`,
      )
      .addRelatedInformationIf(
        this._diagnosticLocation(refs[1].decl),
        `Symbol is exported under the "${refs[1].name}" submodule`,
      );
  }

  /**
   * Walk the exports of the entry module and of its submodules, and register the types they export. The types are
   * visited in the order their exports are seen, as jsii on TypeScript 6 visits them.
   */
  private _registerModuleExports(moduleExports: any[], entryPath?: string): void {
    const walk: ExportWalk = {
      candidates: new Map(),
      foreignCandidates: [],
      visitedModules: new Set(),
      submoduleOfSymbol: new Map(),
      seq: 0,
    };
    this._collectExports(walk, moduleExports, this.assemblyName, path.dirname(this.entry), entryPath);
    this._validateSubmoduleConfigs();
    this._registerTypes(this._typeRegistrations(walk));
    // The walk is logged by position. A stable sort keeps the order in which the lines were made.
    this.walkTrace.sort((x, y) => x.pos - y.pos);
  }

  /**
   * Record the exports of one module: its types, and the exports of its submodules and namespaces. `ns` is the export
   * symbol of the submodule being walked.
   */
  private _collectExports(
    walk: ExportWalk,
    moduleExports: any[],
    prefix: string,
    moduleDir: string,
    moduleFile?: string,
    ns?: any,
  ): void {
    const { SyntaxKind, SymbolFlags } = this.ts;
    this._prefetchWalk(moduleExports);
    for (const e of moduleExports) {
      if (ns != null) {
        this._registerSubmoduleSymbol(walk.submoduleOfSymbol, e, ns);
      }
      const sym = this._resolveAlias(e);
      const declH = sym.declarations?.[0];
      if (!declH) {
        continue;
      }
      // Only types and namespaces: a class merged with a namespace also lists its static members here.
      if (e.name === sym.name && (sym.flags & EXPORTABLE_TYPE_FLAGS(SymbolFlags)) !== 0) {
        this.exportedUnderOwnName.add(sym.id);
      }
      const kind = declH.kind;
      if ([SyntaxKind.ClassDeclaration, SyntaxKind.InterfaceDeclaration, SyntaxKind.EnumDeclaration].includes(kind)) {
        this._collectTypeExport(walk, e, sym, declH, prefix, moduleDir, moduleFile);
      } else if (
        kind === SyntaxKind.SourceFile ||
        (sym.flags & SymbolFlags.ValueModule) !== 0 ||
        (sym.flags & SymbolFlags.NamespaceModule) !== 0
      ) {
        this._collectModuleExport(walk, e, sym, declH, prefix, moduleDir);
      } else {
        this._reportUnsupportedExport(sym, declH);
      }
    }
  }

  /**
   * Record the export of a type. A type of a dependency is recorded apart: references to it point at the dependency,
   * but a re-export of it is visited again as a type of this assembly.
   */
  private _collectTypeExport(
    walk: ExportWalk,
    e: any,
    sym: any,
    declH: any,
    prefix: string,
    moduleDir: string,
    moduleFile: string | undefined,
  ): void {
    const aliasDeclH = (e.flags & this.ts.SymbolFlags.Alias) !== 0 ? e.declarations?.[0] : undefined;
    if (this._dependencyOfPath(declH.path ?? '') != null) {
      walk.foreignCandidates.push({ prefix, sym, aliasDeclH, seq: walk.seq++ });
      return;
    }
    if (!walk.candidates.has(sym.id)) {
      walk.candidates.set(sym.id, []);
    }
    walk.candidates
      .get(sym.id)!
      .push({ name: e.name, prefix, moduleDir, moduleFile, sym, aliasDeclH, seq: walk.seq++ });
  }

  /** Record a submodule (a file exported as a module) or a namespace, and walk its exports. */
  private _collectModuleExport(
    walk: ExportWalk,
    e: any,
    sym: any,
    declH: any,
    prefix: string,
    moduleDir: string,
  ): void {
    const { SyntaxKind, SymbolFlags } = this.ts;
    const isSubmodule = declH.kind === SyntaxKind.SourceFile;
    if (!isSubmodule && this._isIgnored(sym)) {
      return; // `@jsii ignore` on a namespace hides all of its nested declarations
    }
    const exportDeclH = e.declarations?.[0];
    if (isSubmodule && (e.flags & SymbolFlags.Alias) !== 0 && exportDeclH?.kind === SyntaxKind.ExportSpecifier) {
      // `import * as A from '...'; export { A };` is not a submodule. jsii on TypeScript 6 resolves it to the import,
      // which its visitor does not handle.
      return;
    }
    if (isSubmodule && exportDeclH?.kind === SyntaxKind.NamespaceExport) {
      this._checkSubmoduleName(e, declH, exportDeclH);
    }
    const subFqn = `${prefix}.${e.name}`;
    const key = `${sym.id}:${subFqn}`;
    if (walk.visitedModules.has(key)) {
      return;
    }
    walk.visitedModules.add(key);
    // A dependency re-exported as a namespace (`export * as ns from 'dependency'`) is not a submodule.
    if (!isSubmodule || this._dependencyOfPath(declH.path ?? '') == null) {
      this.submoduleSymbols.set(subFqn, e);
      this.submodules[subFqn] = this._submoduleSpec(e, sym, isSubmodule);
    }
    const subDir = path.dirname(sym.declarations?.[0]?.path ?? moduleDir);
    const subFile = isSubmodule ? sym.declarations?.[0]?.path : undefined;
    const name = isSubmodule ? sym.name : e.name;
    this._traceWalk(walk.seq, isSubmodule ? 'Entering submodule: ' : 'Entering namespace: ', prefix, name);
    this._collectExports(walk, this._exportsOfModule(sym), subFqn, subDir, subFile, e);
    this._traceWalk(walk.seq, isSubmodule ? 'Leaving submodule: ' : 'Leaving namespace:  ', prefix, name);
  }

  /** JSII8004: a submodule of this assembly (`export * as name from './file'`) is named in camelCase or snake_case. */
  private _checkSubmoduleName(e: any, declH: any, exportDeclH: any): void {
    if (
      this._dependencyOfPath(declH.path ?? '') == null &&
      e.name !== Case.camel(e.name) &&
      e.name !== Case.snake(e.name)
    ) {
      this._report(JsiiDiagnostic.JSII_8004_SUBMOULE_NAME_CASING, exportDeclH.resolve(this.project)?.name, e.name);
    }
  }

  /**
   * The fqns to register each exported type under. A type of this assembly gets its canonical fqn first, and then an
   * entry for each other module that exports it. A type of a dependency that a module re-exports (`export * from
   * 'dependency'`) is registered under that module's fqn. References to it point at the dependency, unless
   * `_submoduleOwnsForeignType` says they resolve to that entry.
   */
  private _typeRegistrations(walk: ExportWalk): TypeRegistration[] {
    const registrations: TypeRegistration[] = [];
    for (const exports of walk.candidates.values()) {
      registrations.push(...this._registrationsOfType(exports));
    }
    // @TODO(NEXT): the assembly declares the dependency's type a second time, as on main
    // (https://github.com/aws/jsii-compiler/issues/2951). After 7.1's first release: leave re-exported dependency
    // types out of the assembly.
    for (const c of walk.foreignCandidates) {
      const fqn = `${c.prefix}.${c.sym.name}`;
      if (this._isVisitedExport(c.aliasDeclH) && !registrations.some((r) => r.fqn === fqn)) {
        const foreign = !this._submoduleOwnsForeignType(c);
        registrations.push({ sym: c.sym, name: c.sym.name, fqn, seq: c.seq, foreign });
      }
    }
    return registrations;
  }

  /**
   * Whether references to a dependency's type resolve to its entry in a submodule of this assembly. jsii on TypeScript
   * 6 does this for a type that a submodule re-exports with `export * from 'dependency'` (aws-cdk-lib's
   * `cloud_assembly_schema`), but not for `export { X } from 'dependency'` or for a re-export from the entry point.
   */
  private _submoduleOwnsForeignType(c: TypeExport): boolean {
    return c.aliasDeclH == null && this.submoduleSymbols.has(c.prefix);
  }

  /**
   * The registrations of one type of this assembly: its canonical fqn, then one entry for each other module that
   * exports it, as jsii on TypeScript 6 gives (for example `aws_docdb` re-exporting `aws_rds.CaCertificate`). A type
   * is named after its declaration, also when it is exported under another name (`export { X as Y }` gives `X`).
   */
  private _registrationsOfType(exports: readonly LocalTypeExport[]): TypeRegistration[] {
    const best = this._canonicalExport(exports);
    // @TODO(NEXT): after `export { X as Y }`, the package does not export `X`, so bindings cannot load it
    // (https://github.com/aws/jsii-compiler/issues/3033). After 7.1's first release, name the entry after the
    // export (`best.name`, `c.name`) or report renamed re-exports as an error.
    const name = best.sym.name;
    const bestFqn = `${best.prefix}.${name}`;
    const registrations: TypeRegistration[] = [{ sym: best.sym, name, fqn: bestFqn, seq: best.seq }];
    const fqns = new Set<string>([bestFqn]);
    for (const c of exports) {
      // @TODO(NEXT): copies of one class under several fqns share one runtime class, which carries only one fqn.
      // After 7.1's first release, keep one entry per type at its canonical fqn, and treat every re-export (through a
      // local import or with a module specifier) the same way.
      if (c === best || !this._isVisitedExport(c.aliasDeclH)) {
        continue;
      }
      const fqn = `${c.prefix}.${name}`;
      // A type exported more than once under one fqn is visited once (main visits it once per export, and logs it
      // each time: https://github.com/aws/jsii-compiler/issues/3151). Only the verbose log differs.
      if (fqns.has(fqn)) {
        continue;
      }
      fqns.add(fqn);
      registrations.push({ sym: c.sym, name, fqn, seq: c.seq });
    }
    return registrations;
  }

  /**
   * The export that gives a type its canonical fqn: the export from the module whose directory holds the declaration,
   * the deepest one when there are several. A file that is itself a submodule (`export * as ns from './file'`) gives
   * its types that submodule's fqn, even when another module in the same directory exports them too.
   */
  private _canonicalExport(exports: readonly LocalTypeExport[]): LocalTypeExport {
    let best = exports[0];
    let bestLen = -1;
    for (const c of exports) {
      const declPath = c.sym.declarations?.[0]?.path ?? '';
      const dir = c.moduleDir.endsWith('/') ? c.moduleDir : c.moduleDir + '/';
      const len = declPath.startsWith(dir) ? dir.length : -1;
      if (len > bestLen) {
        bestLen = len;
        best = c;
      }
    }
    return exports.find((c) => c.moduleFile != null && c.moduleFile === c.sym.declarations?.[0]?.path) ?? best;
  }

  /**
   * Whether jsii on TypeScript 6 visits an export: a direct export, or `export { X } from '...'`. It drops an export
   * through a local import (`import { X } ...; export { X };`), because that export resolves to an import specifier,
   * which its visitor does not handle.
   */
  private _isVisitedExport(aliasDeclH: any): boolean {
    if (aliasDeclH == null) {
      return true;
    }
    if (aliasDeclH.kind !== this.ts.SyntaxKind.ExportSpecifier) {
      return false;
    }
    return aliasDeclH.resolve(this.project)?.parent?.parent?.moduleSpecifier != null;
  }

  /**
   * Register the types. A type's canonical fqn is registered before its other fqns, because references resolve to the
   * first registration of a symbol. Then the types are put in the order their exports were seen, and nested types stay
   * right after their parent.
   */
  private _registerTypes(registrations: readonly TypeRegistration[]): void {
    // Read the docs and the nested types of all the types in a few requests. `_registerType` needs them.
    this._prefetchDocs(registrations.map((r) => r.sym));
    this._prefetchNestedTypes(registrations.map((r) => r.sym));
    for (const r of registrations) {
      const start = this.exported.length;
      this.registeringSeq = r.seq;
      this._registerType(r.sym, r.name, r.fqn, r.foreign);
      for (const entry of this.exported.slice(start)) {
        this.exportedSeq.set(entry, r.seq);
      }
    }
    const visitOrder = this.exported
      .map((entry, index) => ({ entry, index }))
      .sort((x, y) => (this.exportedSeq.get(x.entry) ?? 0) - (this.exportedSeq.get(y.entry) ?? 0) || x.index - y.index)
      .map(({ entry }) => entry);
    this.exported.splice(0, this.exported.length, ...visitOrder);
  }

  /** A line of the walk over the exports, in the namespace `prefix` (an fqn prefix) at position `pos`. */
  private _traceWalk(pos: number, what: string, prefix: string, name: string): void {
    if (LOG.isTraceEnabled()) {
      const namespace = prefix.slice(this.assemblyName.length + 1);
      this.walkTrace.push({
        pos,
        text: `${what}${chalk.cyan([...(namespace ? namespace.split('.') : []), name].join('.'))}`,
      });
    }
  }

  /** The line logged when a type is visited: its namespace (the fqn between the assembly and the type) and name. */
  private _processingText(kind: string, fqn: string, name: string): string {
    const namespace = fqn
      .slice(this.assemblyName.length + 1)
      .split('.')
      .slice(0, -1)
      .join('.');
    return `Processing ${kind}: ${chalk.gray(namespace)}.${chalk.cyan(name)}`;
  }

  /**
   * Log a line about a member of the type being visited. The lines are logged once the type is done
   * (`_flushMemberTrace`): the members in the order of their declarations, then the constructor.
   */
  private _traceMember(text: string): void {
    if (this.memberTrace != null) {
      this.memberTrace.push({ order: this.memberTraceOrder, text });
    } else {
      LOG.trace(text);
    }
  }

  private _flushMemberTrace(): void {
    const lines = this.memberTrace;
    this.memberTrace = undefined;
    // A stable sort keeps the order of the lines of one member.
    for (const { text } of (lines ?? []).sort((x, y) => x.order - y.order)) {
      LOG.trace(text);
    }
  }

  /** Log that a symbol is private (or a non-exported type). */
  private _traceIfPrivate(sym: any): void {
    if (LOG.isTraceEnabled() && this._isPrivateType(sym)) {
      this._traceMember(`${chalk.cyan(sym.name)} is marked "private", or is an unexported type declaration`);
    }
  }

  /**
   * Read ahead what walking the exports of a module asks for, one batch for each kind of read: the symbol each alias
   * stands for, then the exports of each module among them (the list `_exportsOfModule` starts from, and the table the
   * walk of its `export *` declarations reads). `_resolveAlias` and `_exportsOfModule` find the answers in their
   * caches, and ask as before for what was not read ahead.
   */
  private _prefetchWalk(exports: any[]): void {
    const { SymbolFlags, SyntaxKind } = this.ts;
    const { api } = this.project;
    try {
      const aliases = exports.filter((e) => (e.flags & SymbolFlags.Alias) !== 0 && !this.aliasedSymbols.has(e.id));
      if (aliases.length > 1) {
        const targets = api.batch(...aliases.map((a) => this.checker.getAliasedSymbol.gen(a)));
        for (const [i, a] of aliases.entries()) {
          this.aliasedSymbols.set(a.id, targets[i]);
        }
      }
      const modules = new Map<unknown, any>();
      for (const e of exports) {
        const target = this._resolveAlias(e);
        const kind = target.declarations?.[0]?.kind;
        if (
          (kind === SyntaxKind.SourceFile ||
            (target.flags & SymbolFlags.ValueModule) !== 0 ||
            (target.flags & SymbolFlags.NamespaceModule) !== 0) &&
          !this.exportsOfModules.has(target.id)
        ) {
          modules.set(target.id, target);
        }
      }
      if (modules.size > 1) {
        const all = [...modules.values()];
        const answers = api.batch(...all.flatMap((m) => [this.checker.getExportsOfModule.gen(m), m.getExports.gen()]));
        for (const [i, m] of all.entries()) {
          this.exportsOfModules.set(m.id, answers[2 * i]);
        }
        this._prefetchExportStars(all);
      }
    } catch {
      // shortcut: a failed batch reads nothing ahead; each answer is then asked for on its own, as before.
    }
  }

  /**
   * Read ahead the modules that the `export * from` declarations of the modules lead to, and their exports, one level
   * of the chain per round, instead of two requests per module when `_exportsOfModule` follows the chain.
   */
  private _prefetchExportStars(modules: any[]): void {
    const seen = new Set<unknown>(modules.map((m) => m.id));
    let level = modules;
    while (level.length > 0) {
      const specifiers = level.flatMap((sym) =>
        [...(sym.getExports() ?? [])]
          .filter(([name]) => name === '__export')
          .flatMap(([, star]) => star.declarations ?? [])
          .map((handle) => handle.resolve(this.project)?.moduleSpecifier)
          .filter((specifier) => specifier != null),
      );
      this.checker.getSymbolAtLocation.readAhead(specifiers.map((s) => [s]));
      level = specifiers
        .map((s) => this.checker.getSymbolAtLocation(s))
        .filter((sym) => sym != null && !seen.has(sym.id) && seen.add(sym.id));
      this.project.api.batch(...level.map((sym) => sym.getExports.gen()));
    }
  }

  /** Whether a namespace is merged with the symbol: only then does it export types. */
  private _hasNamespace(sym: any): boolean {
    const { SymbolFlags } = this.ts;
    return (sym.flags & (SymbolFlags.ValueModule | SymbolFlags.NamespaceModule)) !== 0;
  }

  /**
   * Read ahead the exports and the docs of the types nested in the given types (the classes, interfaces and enums a
   * namespace merged with a type exports), level by level, in a batch each, so `_registerType` finds them cached.
   */
  private _prefetchNestedTypes(types: any[]): void {
    const { SymbolFlags, SyntaxKind } = this.ts;
    const typeKinds = [SyntaxKind.ClassDeclaration, SyntaxKind.InterfaceDeclaration, SyntaxKind.EnumDeclaration];
    const seen = new Set<unknown>();
    let level = types.filter((t) => this._hasNamespace(t) && !seen.has(t.id) && seen.add(t.id));
    try {
      while (level.length > 0) {
        for (let i = 0; i < level.length; i += PREFETCH_CHUNK) {
          this.project.api.batch(...level.slice(i, i + PREFETCH_CHUNK).map((t) => t.getExports.gen()));
        }
        const next: any[] = [];
        for (const t of level) {
          for (const [, n] of t.getExports() ?? []) {
            if (
              (n.flags & SymbolFlags.Alias) === 0 &&
              typeKinds.includes(n.declarations?.[0]?.kind) &&
              !seen.has(n.id)
            ) {
              seen.add(n.id);
              next.push(n);
            }
          }
        }
        for (let i = 0; i < next.length; i += PREFETCH_CHUNK) {
          this._prefetchDocs(next.slice(i, i + PREFETCH_CHUNK));
        }
        level = next.filter((t) => this._hasNamespace(t));
      }
    } catch {
      // shortcut: a failed batch reads nothing more ahead; each type is then read when it is registered, as before.
    }
  }

  /**
   * Register a type to visit under `fqn`, and its nested types under `fqn` too. A type registered again under another
   * fqn, re-exported from another submodule, gets a second entry, but references resolve to its first fqn.
   *
   * A declaration is visited when it has an `export` modifier, or when the entry point exports it under its own name
   * (`class X {} export { X };`, or a member of an exported ambient namespace). A type exported only under another
   * name (`export { X as Z }`) is left out.
   *
   * @param foreign whether the type is a dependency's type that references do not resolve to this entry for.
   */
  private _registerType(sym: any, name: string, fqn: string, foreign = false): void {
    const isFirst = !this.typeFqnBySymbolId.has(sym.id);
    if (!isFirst && (this.typeFqnBySymbolId.get(sym.id) === fqn || this.exported.some((e) => e.fqn === fqn))) {
      return;
    }
    const decl = sym.declarations?.[0]?.resolve(this.project);
    const exported =
      (decl?.modifiers ?? []).some((m: any) => m.kind === this.ts.SyntaxKind.ExportKeyword) ||
      this.exportedUnderOwnName.has(sym.id);
    if (!decl || !exported) {
      return;
    }
    if (this._skipsInternalType(sym, fqn)) {
      return;
    }
    if (this._shouldStrip(sym, fqn, this.defaultStability)) {
      this._recordStrippedType(sym, decl, name, fqn);
    }
    // A type with an underscored name is visited, and reported as JSII8000, but references do not resolve to it. A
    // stripped type is visited too, then removed from the assembly, so references do not resolve to it either.
    if (isFirst && !foreign && !sym.name.startsWith('_') && !this.strippedTypeSymIds.has(sym.id)) {
      this.typeFqnBySymbolId.set(sym.id, fqn);
    }
    this.exported.push({ name, sym, decl, fqn });
    this._registerNestedTypes(sym, fqn, foreign);
  }

  /**
   * Whether a type is left out for being `@internal` or `@jsii ignore`. jsii on TypeScript 6 logs an `@internal` type
   * before it finds the tag, so its trace line is kept.
   */
  private _skipsInternalType(sym: any, fqn: string): boolean {
    const { SyntaxKind } = this.ts;
    const internal = this._jsDocTags(sym).some((t: any) => t.name === 'internal');
    if (!internal && !this._isIgnored(sym)) {
      return false;
    }
    if (internal && LOG.isTraceEnabled()) {
      const kind = { [SyntaxKind.EnumDeclaration]: 'enum', [SyntaxKind.InterfaceDeclaration]: 'interface' }[
        sym.declarations?.[0]?.kind as number
      ];
      this.walkTrace.push({ pos: this.registeringSeq, text: this._processingText(kind ?? 'class', fqn, sym.name) });
    }
    return true;
  }

  /** Record a type that --strip-deprecated removes. Its class code is still emitted, and gets rtti. */
  private _recordStrippedType(sym: any, decl: any, name: string, fqn: string): void {
    this.strippedTypeSymIds.add(sym.id);
    this.strippedTypeDecls.set(fqn, decl);
    if (!this.strippedFqnBySymbolId.has(sym.id)) {
      this.strippedFqnBySymbolId.set(sym.id, fqn);
    }
    this.strippedSymbolIdByFqn.set(fqn, sym.id);
    this.strippedDeclarations.push(sym.declarations?.[0]);
    if (decl.kind === this.ts.SyntaxKind.ClassDeclaration) {
      this.strippedClasses.push({
        assembly: this.assemblyName,
        fqn,
        kind: spec.TypeKind.Class,
        name,
        symbolId: this._symbolIdOf(sym),
        locationInModule: this._locationOf(decl),
      });
    }
  }

  /**
   * Register the types nested in a type, under the type's fqn. Only a type merged with a namespace has nested types:
   * the exports of any other type are its static members.
   */
  private _registerNestedTypes(sym: any, fqn: string, foreign: boolean): void {
    const { SyntaxKind } = this.ts;
    const nested = this._hasNamespace(sym) ? sym.getExports?.() : undefined;
    for (const [, nsym0] of nested?.size ? nested : []) {
      const nsym = this._resolveAlias(nsym0);
      const nDeclH = nsym.declarations?.[0];
      if (
        nDeclH &&
        [SyntaxKind.ClassDeclaration, SyntaxKind.InterfaceDeclaration, SyntaxKind.EnumDeclaration].includes(nDeclH.kind)
      ) {
        this._registerType(nsym, nsym.name, `${fqn}.${nsym.name}`, foreign);
      }
    }
  }

  /**
   * Report JSII9998 for an exported declaration that is not a class, interface, enum or namespace (a function, a
   * variable, a type alias, ...): it is not part of the jsii type model.
   */
  private _reportUnsupportedExport(sym: any, declH: any): void {
    const { SyntaxKind } = this.ts;
    const decl = declH.resolve(this.project);
    const modifiersOwner = decl?.kind === SyntaxKind.VariableDeclaration ? decl.parent?.parent : decl;
    if (!(modifiersOwner?.modifiers ?? []).some((m: any) => m.kind === SyntaxKind.ExportKeyword)) {
      return;
    }
    if (this._isIgnored(sym)) {
      return;
    }
    this._report(JsiiDiagnostic.JSII_9998_UNSUPPORTED_NODE, this._nameOrDeclaration(decl), SyntaxKind[decl.kind]);
  }

  /**
   * The assembly entry for a submodule: the location of the `export * as ns from '...'` (or `export namespace ns`)
   * declaration, its symbolId and, for module-file submodules, the targets configured in the module's
   * `.jsiirc.json` and its README.
   *
   * @param exportSym the (alias) symbol the submodule is exported as
   * @param moduleSym the resolved module-like symbol
   * @param isModuleFile whether the submodule is a source file (vs an inline namespace)
   */
  private _submoduleSpec(exportSym: any, moduleSym: any, isModuleFile: boolean): spec.Submodule {
    // Namespace exports (`export * as ns`) and inline namespaces carry their own
    // declaration; a plain module file (SourceFile) has no meaningful position.
    const declH = exportSym.declarations?.[0] ?? moduleSym.declarations?.[0];
    const decl = declH && declH.kind !== this.ts.SyntaxKind.SourceFile ? declH.resolve(this.project) : undefined;
    const result: spec.Submodule = {
      ...(decl ? { locationInModule: this._locationOf(decl) } : {}),
      ...(isModuleFile ? { symbolId: this._symbolIdOf(moduleSym) } : { symbolId: this._symbolIdOf(exportSym) }),
    };
    if (!isModuleFile) {
      return result;
    }
    // The declaration handle's path is lowercased on case-insensitive file systems; the
    // source file's name keeps the case, so paths derived from it stay relative to the root.
    const submoduleMain: string | undefined = moduleSym.declarations?.[0]?.resolve(this.project)?.fileName;
    if (submoduleMain == null) {
      return result;
    }
    const targets = loadSubmoduleTargetConfig(submoduleMain);
    const readme = loadSubmoduleReadMe(submoduleMain, this.root);
    return { ...result, ...(targets ? { targets } : {}), ...(readme ? { readme } : {}) };
  }

  /**
   * Make sure that no 2 submodules are emitting into the same target namespaces.
   */
  private _validateSubmoduleConfigs(): void {
    const byLanguage: Record<string, Record<string, string[]>> = { dotnet: {}, java: {}, python: {}, go: {} };
    const pick: Record<string, (targets: any) => string | undefined> = {
      dotnet: (t) => t?.dotnet?.namespace,
      java: (t) => t?.java?.package,
      python: (t) => t?.python?.module,
      go: (t) => t?.go?.packageName,
    };
    for (const [fqn, submodule] of Object.entries(this.submodules)) {
      for (const language of Object.keys(byLanguage)) {
        const key = pick[language](submodule.targets);
        if (key) {
          (byLanguage[language][key] ??= []).push(fqn);
        }
      }
    }
    for (const [language, namespaces] of Object.entries(byLanguage)) {
      for (const [namespace, modules] of Object.entries(namespaces)) {
        if (modules.length > 1) {
          this._diagnostics.push(
            JsiiDiagnostic.JSII_4010_SUBMODULE_NAMESPACE_CONFLICT.create(undefined, language, namespace, modules),
          );
        }
      }
    }
  }

  /**
   * Gives each class without its own constructor the initializer of its base type. Base types get theirs first, so
   * a chain of such classes resolves. Main does this while it assembles, so later checks, such as
   * `_validateTypesAgainstPositions`, see these initializers.
   */
  private _resolveInheritedInitializers(): void {
    const dereference = this._typeResolver();
    const resolveInitializer = (fqn: string, seen = new Set<string>()): void => {
      const type = this.types[fqn] as spec.ClassType | undefined;
      if (type == null || !this.inheritsInitializer.has(fqn) || seen.has(fqn)) {
        return;
      }
      seen.add(fqn);
      this.inheritsInitializer.delete(fqn);
      if (type.base != null && this.inheritsInitializer.has(type.base)) {
        resolveInitializer(type.base, seen);
      }
      const baseType = type.base != null ? (dereference(type.base) as spec.ClassType | undefined) : undefined;
      if (baseType?.initializer != null) {
        (type as any).initializer = JSON.parse(JSON.stringify(baseType.initializer));
      } else {
        delete (type as any).initializer;
      }
    };
    for (const fqn of [...this.inheritsInitializer]) {
      resolveInitializer(fqn);
    }
  }

  /** Resolves an fqn to its type, in this assembly or in a dependency. */
  private _typeResolver(): TypeResolver {
    const assembly = { name: this.assemblyName, types: this.types } as unknown as spec.Assembly;
    return createTypeResolver(assembly, [
      ...this.options.projectInfo.dependencyClosure,
      ...this.externalAssemblies.values(),
    ]);
  }

  /**
   * Record which member each member overrides, and return the sorted jsii features the assembly uses, or `undefined`
   * when it uses none (main's `_assemblyFeatures`). This is the part of main's `_inheritanceDoesNotChangeContracts`
   * check that writes data. Its diagnostics, for contracts that change, come from the validator.
   */
  private _finalizeInheritance(): spec.JsiiFeature[] | undefined {
    const dereference = this._typeResolver();
    for (const type of Object.values(this.types) as spec.Type[]) {
      if (spec.isClassType(type) && recordClassOverrides(type, dereference)) {
        this.usedFeatures.add('class-covariant-overrides');
      }
      if (spec.isClassOrInterfaceType(type) && (type.interfaces?.length ?? 0) > 0) {
        recordInterfaceImplementations(type, dereference);
      }
      if (spec.isInterfaceType(type) && this._redeclaresInterfaceMember(type, dereference, sameJson)) {
        this.usedFeatures.add('interface-member-doc-overrides');
      }
    }
    return this.usedFeatures.size > 0 ? Array.from(this.usedFeatures).sort() : undefined;
  }

  /**
   * Whether an interface re-declares an inherited member with exactly the same
   * shape, so that only its documentation differs. `overrides` already points
   * at the nearest base interface that declares the member.
   */
  private _redeclaresInterfaceMember(
    type: spec.InterfaceType,
    dereference: (fqn: string) => spec.Type | undefined,
    same: (a: unknown, b: unknown) => boolean,
  ): boolean {
    const baseMember = <T extends spec.Method | spec.Property>(
      member: T,
      pick: (t: spec.InterfaceType) => readonly T[] | undefined,
    ): T | undefined => {
      const base = member.overrides != null ? dereference(member.overrides) : undefined;
      return base != null && spec.isInterfaceType(base) ? pick(base)?.find((m) => m.name === member.name) : undefined;
    };
    const sameMethod = (member: spec.Method, base: spec.Method) => {
      const params = member.parameters ?? [];
      const baseParams = base.parameters ?? [];
      return (
        !!member.static === !!base.static &&
        !!member.async === !!base.async &&
        same(member.returns, base.returns) &&
        params.length === baseParams.length &&
        params.every(
          (param, i) =>
            same(param.type, baseParams[i].type) &&
            !!param.optional === !!baseParams[i].optional &&
            !!param.variadic === !!baseParams[i].variadic,
        )
      );
    };
    const sameProperty = (member: spec.Property, base: spec.Property) =>
      !!member.static === !!base.static &&
      !!member.optional === !!base.optional &&
      !!member.immutable === !!base.immutable &&
      same(member.type, base.type);

    return (
      (type.methods ?? []).some((m) => {
        const base = baseMember(m, (t) => t.methods);
        return base != null && sameMethod(m, base);
      }) ||
      (type.properties ?? []).some((p) => {
        const base = baseMember(p, (t) => t.properties);
        return base != null && sameProperty(p, base);
      })
    );
  }

  /**
   * The symbolId of a symbol, computed by the `symbolIdentifier` that
   * jsii-rosetta uses too: the path is made relative to the
   * package the declaration lives in, with the package's `jsii.outdir` and, when
   * an assembly is given, its tscOutDir -> tscRootDir mapping applied.
   */
  private _symbolIdOf(sym: any, assembly?: spec.Assembly): string | undefined {
    return symbolIdentifier(this.symbolIdChecker, sym, { assembly });
  }

  /**
   * TypeScript's fully qualified name of a symbol, such as `"/path/to/file".Name.space.Class`, as main gives it.
   * TypeScript leaves out the file when the declaration has no `export` modifier, as in `class X {} export { X };`.
   * For a declaration at the top level of a module, or a member of one, the file is added then.
   */
  private _fullyQualifiedName(sym: any): string {
    const tsName: string = this.checker.getFullyQualifiedName(sym);
    if (tsName.startsWith('"')) {
      return tsName;
    }
    const decl = sym.declarations?.[0]?.resolve(this.project);
    const sourceFile = decl?.getSourceFile();
    if (sourceFile?.externalModuleIndicator == null || !this._isInModuleScope(decl)) {
      return tsName;
    }
    return `"${sourceFile.fileName.replace(/\.(d\.)?[cm]?tsx?$/, '')}".${tsName}`;
  }

  /** Whether a declaration is at the top level of its file, or only nested in types and namespaces declared there. */
  private _isInModuleScope(decl: any): boolean {
    const { SyntaxKind } = this.ts;
    const scopes = [
      SyntaxKind.ClassDeclaration,
      SyntaxKind.InterfaceDeclaration,
      SyntaxKind.EnumDeclaration,
      SyntaxKind.ModuleBlock,
      SyntaxKind.ModuleDeclaration,
    ];
    for (let node = decl.parent; node.kind !== SyntaxKind.SourceFile; node = node.parent) {
      if (!scopes.includes(node.kind)) {
        return false;
      }
    }
    return true;
  }

  // -------------------------------------------------------------------------
  // per-type dispatch (strada: _visitNode)
  // -------------------------------------------------------------------------

  private _visitNode(name: string, sym: any, decl: any, fqn: string): void {
    const { SyntaxKind } = this.ts;
    const jsiiType: any = {
      assembly: this.assemblyName,
      fqn,
      kind: '',
      locationInModule: this._locationOf(decl),
      name,
    };
    // The namespace is the FQN between the assembly name and the type
    // name (submodules and enclosing types), absent for top-level types.
    const namespace = fqn
      .slice(this.assemblyName.length + 1)
      .split('.')
      .slice(0, -1)
      .join('.');
    if (namespace) {
      jsiiType.namespace = namespace;
    }
    const docs = this._visitDocumentation(sym);
    if (docs) {
      jsiiType.docs = docs;
    }
    this.currentStability = docs?.stability ?? this.defaultStability;
    this._warnAboutReservedWords(name, decl);
    this._withDefaultDocs(jsiiType);
    const symbolId = this._symbolIdOf(sym);
    if (symbolId) {
      jsiiType.symbolId = symbolId;
    }

    if (decl.kind === SyntaxKind.EnumDeclaration) {
      this._visitEnum(sym, decl, fqn, jsiiType);
    } else if (decl.kind === SyntaxKind.InterfaceDeclaration) {
      this._visitInterface(sym, decl, name, jsiiType);
    } else {
      this._visitClass(sym, decl, jsiiType);
    }
    this.relatedNodes.set(jsiiType, decl);
    this._validateSubmoduleNameConflicts(name, fqn, decl);
    this._validateNoNamespaceInType(sym, decl, fqn);
    if (LOG.isInfoEnabled()) {
      LOG.info(`Registering JSII ${chalk.magenta(jsiiType.kind)}: ${chalk.green(jsiiType.fqn)}`);
    }
    this.types[fqn] = jsiiType as spec.Type;
  }

  /**
   * A type must not have the name of a submodule declared next to it, in any of
   * the casings target languages may give the submodule.
   * Submodules may be renamed by `.jsiirc.json`; that is not considered.
   */
  private _validateSubmoduleNameConflicts(name: string, fqn: string, decl: any): void {
    // The submodules are all registered before the first type is visited: index them by parent once, in their order.
    if (this.submodulesByParent == null) {
      this.submodulesByParent = new Map();
      for (const [submoduleFqn, submodule] of this.submoduleSymbols) {
        const parent = parentFqn(submoduleFqn);
        const siblings = this.submodulesByParent.get(parent);
        if (siblings) {
          siblings.push(submodule);
        } else {
          this.submodulesByParent.set(parent, [submodule]);
        }
      }
    }
    for (const submodule of this.submodulesByParent.get(parentFqn(fqn)) ?? []) {
      const candidates = Array.from(
        new Set([submodule.name, Case.camel(submodule.name), Case.pascal(submodule.name), Case.snake(submodule.name)]),
      );
      if (candidates.some((candidate) => candidate === name)) {
        const submoduleDecl = (submodule.valueDeclaration ?? submodule.declarations?.[0])?.resolve(this.project);
        this._report(
          JsiiDiagnostic.JSII_5011_SUBMODULE_NAME_CONFLICT,
          this._nameOrDeclaration(decl),
          submodule.name,
          name,
          candidates,
        ).addRelatedInformationIf(
          this._diagnosticLocation(this._nameOrDeclaration(submoduleDecl)),
          'This is the conflicting submodule declaration',
        );
      }
    }
  }

  /**
   * Everything nested under a type must be a type: a namespace merged into a
   * type must not declare more namespaces with types in them. One error per
   * such namespace that declares types.
   */
  private _validateNoNamespaceInType(sym: any, decl: any, fqn: string): void {
    const { SyntaxKind, SymbolFlags } = this.ts;
    if (decl.kind === SyntaxKind.EnumDeclaration) {
      return;
    }
    // Without a namespace merged into the type, its exports are its static members, which are neither namespaces
    // nor types. Reading them is a round trip to the TypeScript 7 process per type (aws-cdk-lib: 18,786 of 20,433).
    if ((sym.flags & SymbolFlags.Module) === 0) {
      return;
    }
    const typeKinds = [SyntaxKind.ClassDeclaration, SyntaxKind.InterfaceDeclaration, SyntaxKind.EnumDeclaration];
    const typeNamespace = fqn.slice(this.assemblyName.length + 1);
    // One error per namespace, since the compiler drops duplicate diagnostics (same node and message).
    const reported = new Set<string>();
    const visit = (nsym: any, namespace: string): void => {
      for (const [, member0] of nsym.getExports?.() ?? []) {
        const member = this._resolveAlias(member0);
        const kind = member.declarations?.[0]?.kind;
        if (kind === SyntaxKind.ModuleDeclaration) {
          visit(member, `${namespace}.${member.name}`);
        } else if (
          typeKinds.includes(kind) &&
          namespace !== typeNamespace &&
          !this._jsDocTags(member).some((t: any) => t.name === 'internal') &&
          !this._isIgnored(member) &&
          !reported.has(namespace)
        ) {
          reported.add(namespace);
          this._report(JsiiDiagnostic.JSII_5012_NAMESPACE_IN_TYPE, this._nameOrDeclaration(decl), fqn, namespace);
        }
      }
    };
    visit(sym, typeNamespace);
  }

  private _visitEnum(sym: any, decl: any, fqn: string, jsiiType: any): void {
    jsiiType.kind = 'enum';
    if (LOG.isTraceEnabled()) {
      // TypeScript reduces a single-valued enum to its only member, so the log names that member.
      const members = decl.members ?? [];
      LOG.trace(this._processingText('enum', fqn, members.length === 1 ? members[0].name?.text ?? sym.name : sym.name));
    }

    this._validateEnumDeclaration(decl);
    const enumMembers = this._enumMemberSymbols(sym, decl);
    this._prefetchDocs(enumMembers);
    jsiiType.members = this._visitEnumMembers(enumMembers, fqn, jsiiType);

    if (Case.pascal(sym.name) !== sym.name) {
      this._report(JsiiDiagnostic.JSII_8000_PASCAL_CASED_TYPE_NAMES, decl.name, sym.name);
    }
  }

  /** Report a `const` enum, a member without a constant value, and members that share a value. */
  private _validateEnumDeclaration(decl: any): void {
    const { SyntaxKind } = this.ts;
    const memberNodes: any[] = decl.members ?? [];
    const values = this._constantValues(memberNodes);
    this._assertNoDuplicateEnumValues(decl, values);
    const constModifier = (decl.modifiers ?? []).find((mod: any) => mod.kind === SyntaxKind.ConstKeyword);
    if (constModifier) {
      this._report(JsiiDiagnostic.JSII_1000_NO_CONST_ENUM, constModifier);
    }
    for (const [i, memberDecl] of memberNodes.entries()) {
      if (values[i] === undefined) {
        this._report(JsiiDiagnostic.JSII_1012_ONLY_CONST_ENUM_MEMBERS, memberDecl);
      }
    }
  }

  /**
   * The symbols of an enum's members. They come from the enum type's union members, not from the declaration. An
   * alias member (`COLD_HDD = SC1`) has the same literal type as the member it names, so only that member is listed.
   */
  private _enumMemberSymbols(sym: any, decl: any): any[] {
    const { SyntaxKind } = this.ts;
    const enumMembers: any[] = [];
    const type = this.checker.getTypeAtLocation(decl);
    const constituents = typeof type?.isUnionType === 'function' && type.isUnionType() ? type.getTypes() : [type];
    const seen = new Set<unknown>();
    for (const c of constituents) {
      const ms = c?.getSymbol?.() ?? c?.symbol;
      if (!ms || ms.declarations?.[0]?.kind !== SyntaxKind.EnumMember || seen.has(ms.id)) {
        continue;
      }
      seen.add(ms.id);
      enumMembers.push(ms);
    }
    if (enumMembers.length === 0) {
      // Fallback (single-valued or fully-computed enums where the declared type
      // is not a union of member literals): walk the declaration's exports.
      for (const [, m] of sym.getExports()) {
        enumMembers.push(m);
      }
    }
    return enumMembers;
  }

  /**
   * Read ahead the type of each exported enum, the types of its union members, their symbols and the docs of those,
   * in a few requests instead of several per enum. `_enumMemberSymbols` and `_prefetchDocs` then find them cached.
   */
  private _prefetchEnumMembers(entries: readonly RegisteredType[]): void {
    const { SyntaxKind } = this.ts;
    const decls = entries.map((e) => e.decl).filter((d) => d?.kind === SyntaxKind.EnumDeclaration);
    try {
      const types: any[] = this.checker.getTypeAtLocation(decls).filter((t: any) => t != null);
      const isUnion = (t: any) => typeof t.isUnionType === 'function' && t.isUnionType();
      const unions: any[] = types.filter(isUnion);
      const unionMembers: any[][] = this.project.api.batch(...unions.map((t) => t.getTypes.gen()));
      const constituents = [...types.filter((t) => !isUnion(t)), ...unionMembers.flat()].filter((c) => c != null);
      const symbols: any[] = this.project.api.batch(...constituents.map((c) => c.getSymbol.gen()));
      const members = symbols.filter((s) => s?.declarations?.[0]?.kind === SyntaxKind.EnumMember);
      for (let i = 0; i < members.length; i += PREFETCH_CHUNK) {
        this._prefetchDocs(members.slice(i, i + PREFETCH_CHUNK));
      }
    } catch {
      // shortcut: a failed request reads nothing more ahead; each enum is then read when it is visited, as before.
    }
  }

  /** The jsii members of an enum, without the stripped ones. Their declarations are kept for the validator. */
  private _visitEnumMembers(enumMembers: readonly any[], fqn: string, jsiiType: any): any[] {
    const { SyntaxKind } = this.ts;
    const members: any[] = [];
    const memberDecls = new Map<string, any>();
    this.enumMemberDeclarations.set(fqn, memberDecls);
    for (const msym of enumMembers) {
      if (msym.declarations?.[0]?.kind !== SyntaxKind.EnumMember) {
        continue;
      }
      // Enum members that are `@internal`, `_`-prefixed or `@jsii ignore`d are not hidden.
      if (this._shouldStrip(msym, `${fqn}#${msym.name}`, jsiiType.docs?.stability)) {
        this.strippedDeclarations.push(msym.declarations?.[0]);
        continue;
      }
      const member: any = { name: msym.name };
      const md = this._visitDocumentation(msym);
      if (md) {
        member.docs = md;
      }
      // The validator reports at the member's own declaration, which can be in a later merged `enum` block.
      this.relatedNodes.set(member, msym.declarations[0].resolve(this.project));
      members.push(this._withDefaultDocs(member));
      memberDecls.set(msym.name, msym.declarations[0]);
    }
    return members;
  }

  /** The constant value of each enum member, in one request (each on its own when the batch fails). */
  private _constantValues(members: readonly any[]): Array<string | number | undefined> {
    if (members.length > 1) {
      try {
        return this.project.api.batch(...members.map((m) => this.checker.getConstantValue.gen(m)));
      } catch {
        // shortcut: a failed batch reads nothing ahead; each member is then read on its own.
      }
    }
    return members.map((m) => this.checker.getConstantValue(m));
  }

  /**
   * The enum members that share a value (`values`, their constant values): TypeScript merges them into one, so only
   * the first makes it into the assembly. The same initializer text twice is an error (JSII1004); other ways to write
   * the same value (`1` and `0x1`, an implicit `0` and `= 0`, `ALIAS = OTHER`) are a warning (JSII1013), since
   * libraries use them for aliases.
   */
  private _assertNoDuplicateEnumValues(decl: any, values: ReadonlyArray<string | number | undefined>): void {
    const sf = decl.getSourceFile();
    const text = this._sourceTextOf(sf);
    const textOf = (node: any) => text.slice(node.getStart(sf), node.end);
    const membersByValue = new Map<string | number, any[]>();
    for (const [i, member] of (decl.members ?? []).entries()) {
      const value = values[i];
      // A member without a constant value is reported as JSII1012.
      if (value !== undefined) {
        membersByValue.set(value, [...(membersByValue.get(value) ?? []), member]);
      }
    }
    for (const [value, members] of membersByValue) {
      if (members.length < 2) {
        continue;
      }
      const texts = members.filter((m) => m.initializer != null).map((m) => textOf(m.initializer));
      const err = this._report(
        new Set(texts).size < texts.length
          ? JsiiDiagnostic.JSII_1004_DUPLICATE_ENUM_VALUE
          : JsiiDiagnostic.JSII_1013_ENUM_VALUE_ALIAS,
        members[0].name,
        typeof value === 'string' ? `'${value}'` : `${value}`,
        members.map((m) => textOf(m.name)),
      );
      for (const member of members.slice(1)) {
        err.addRelatedInformationIf(this._diagnosticLocation(member.name), 'The conflicting declaration is here');
      }
    }
  }

  /** Report JSII_1006 for each type parameter of a class or interface declaration. */
  private _reportTypeParameters(decl: any): void {
    for (const typeParam of decl.typeParameters ?? []) {
      this._report(JsiiDiagnostic.JSII_1006_GENERIC_TYPE, typeParam);
    }
  }

  /**
   * Whether the index signature of a type is hidden from jsii (`@internal` or `@jsii ignore`). This looks up the
   * `__index` symbol of the type being visited (instance first, then static).
   */
  private _isHiddenIndexSignature(typeSym: any): boolean {
    const indexSym = typeSym.getMembers?.()?.get('__index') ?? typeSym.getExports?.()?.get('__index');
    return (
      indexSym != null &&
      (this._jsDocTags(indexSym).some((t: any) => t.name === 'internal') || this._isIgnored(indexSym))
    );
  }

  private _visitInterface(sym: any, decl: any, name: string, jsiiType: any): void {
    jsiiType.kind = 'interface';
    if (LOG.isTraceEnabled()) {
      LOG.trace(this._processingText('interface', jsiiType.fqn, sym.name));
    }
    const type = this.checker.getTypeAtLocation(decl);
    const baseTypes = type.getBaseTypes();
    const unstripped: string[] | undefined = this.stripDeprecated ? [] : undefined;
    const { interfaces, erasedBases } = this._processBaseInterfaces(baseTypes, unstripped);
    if (unstripped != null) {
      this.unstrippedHeritage.set(jsiiType.fqn, { interfaces: unstripped });
    }
    if (interfaces.length) {
      const rewrittenByStrip = erasedBases.some((b) => this.strippedTypeSymIds.has((b.getSymbol?.() ?? b.symbol)?.id));
      jsiiType.interfaces = rewrittenByStrip ? [...interfaces].sort() : interfaces;
    }

    const heritageNodes = (decl.heritageClauses ?? []).flatMap((h: any) => h.types);
    if (
      heritageNodes.length !== (baseTypes ?? []).length ||
      (baseTypes ?? []).some((t: any) => !this._isValidSupertypeSymbol(t.getSymbol?.()))
    ) {
      // Only when a base can be invalid: the check asks TypeScript for the type of each heritage clause.
      this._validateHeritageClauses(decl, () => undefined);
    }
    this._reportUnresolvedInterfaceBases(sym, decl, baseTypes?.length ?? 0);
    this._verifySupertypes(jsiiType);

    this._reportTypeParameters(decl);
    for (const memberDecl of decl.members ?? []) {
      if (memberDecl.kind === this.ts.SyntaxKind.IndexSignature && !this._isHiddenIndexSignature(sym)) {
        this._report(JsiiDiagnostic.JSII_1999_UNSUPPORTED, memberDecl, {
          what: 'Index signatures',
          suggestInternal: true,
        });
      }
    }

    this.memberTrace = LOG.isTraceEnabled() ? [] : undefined;
    this._visitMembers(sym, decl, jsiiType, true, erasedBases);
    this._flushMemberTrace();

    // An interface with no methods is a struct, unless its name is behavioral (`isInterfaceName`). The `@struct`
    // hint or the `@jsii struct` directive makes it a struct anyway. `_propagateDatatype` later drops it again when
    // a base is not a struct, and `_validateInterfaceName` checks the struct rules.
    const hintsStruct =
      this._jsDocTags(sym).some((t: any) => t.name === 'struct') ||
      (this._hasJsiiTag(sym) &&
        declarationsOf(sym, decl, this.project).some((d) => this._directivesOf(d).struct != null));
    if ((jsiiType.methods ?? []).length === 0) {
      if (!isInterfaceName(name) || hintsStruct) {
        jsiiType.datatype = true;
      }
    } else if (hintsStruct) {
      // The hint cannot make an interface with methods a struct (JSII7001).
      // Reported at the `@struct` hint if there is one, else at the `@jsii struct` directive, on any merged declaration.
      const declarations = declarationsOf(sym, decl, this.project);
      const hintNode = firstDefined(declarations, (d) => this._jsDocTagNode(d, 'struct'));
      const directiveNode = hintNode ? undefined : firstDefined(declarations, (d) => this._structDirectiveNode(d));
      let diag = this._report(
        JsiiDiagnostic.JSII_7001_ILLEGAL_HINT,
        hintNode ?? directiveNode,
        directiveNode ? 'jsii struct' : 'struct',
        'interfaces with only readonly properties',
      ).addRelatedInformationIf(
        this._diagnosticLocation(this._nameOrDeclaration(decl)),
        'The annotated declartion is here',
      );
      for (const method of jsiiType.methods ?? []) {
        const methodDecl = this.relatedNodes.get(method);
        if (methodDecl != null) {
          diag = diag.addRelatedInformationIf(
            this._diagnosticLocation(this._nameOrDeclaration(methodDecl)),
            'A method is declared here',
          );
        }
      }
    }

    // Checked once it is known whether the bases are structs, right away when there are none.
    const validateName = () => this._validateInterfaceName(sym, decl, jsiiType);
    if ((jsiiType.interfaces ?? []).length === 0) {
      validateName();
    } else {
      this._defer(validateName);
    }
    this._verifyRedeclaredInterfaceMembers(decl, jsiiType);
  }

  /**
   * An interface that re-declares a member of a base interface must keep its exact shape (JSII5015), as C#
   * interfaces cannot narrow inherited members. Checked against every base interface, nearest first, once all types
   * are known.
   */
  private _verifyRedeclaredInterfaceMembers(decl: any, jsiiType: spec.InterfaceType): void {
    if ((jsiiType.interfaces ?? []).length === 0) {
      return;
    }
    this._defer(() => {
      const members = typeMembers(jsiiType);
      const check = (baseFqns: readonly string[]) => {
        for (const base of baseFqns.map((fqn) => this._dereferenceType(fqn))) {
          if (base == null || !spec.isInterfaceType(base)) {
            continue;
          }
          const baseMembers = typeMembers(base);
          for (const [memberName, member] of Object.entries(members)) {
            const baseMember = baseMembers[memberName];
            if (memberName === '' || baseMember == null || isIdenticalRedeclaration(member, baseMember)) {
              continue;
            }
            this._report(JsiiDiagnostic.JSII_5015_REDECLARED_INTERFACE_MEMBER, decl, memberName, jsiiType);
          }
          check(base.interfaces ?? []);
        }
      };
      check(jsiiType.interfaces ?? []);
    });
  }

  /**
   * Checks run once it is known whether the bases are structs: behavioral interfaces need an `I` prefix, all
   * interface names are PascalCased, struct properties are readonly (JSII3008) and behavioral interfaces do not
   * extend structs (JSII3007).
   */
  private _validateInterfaceName(sym: any, decl: any, jsiiType: any): void {
    const interfaceName = isInterfaceName(jsiiType.name);
    if (!jsiiType.datatype && !interfaceName) {
      this._report(JsiiDiagnostic.JSII_8007_BEHAVIORAL_INTERFACE_NAME, this._nameOrDeclaration(decl), jsiiType.name);
    }
    // NOTE: We need to be careful with the `I` prefix for behavioral interfaces, as this can mess with PascalCase
    // transformations, especially with short names such as `IA`, ...
    const expectedName = interfaceName ? `I${Case.pascal(sym.name.slice(1))}` : Case.pascal(sym.name);
    if (expectedName !== sym.name) {
      this._report(JsiiDiagnostic.JSII_8000_PASCAL_CASED_TYPE_NAMES, decl.name, sym.name, expectedName);
    }

    if (jsiiType.datatype) {
      // A struct's properties must be readonly; they are made readonly, since jsii languages pass structs by value.
      for (const prop of jsiiType.properties ?? []) {
        if (!prop.immutable) {
          this._report(
            JsiiDiagnostic.JSII_3008_STRUCT_PROPS_MUST_BE_READONLY,
            this._nameOrDeclaration(this.relatedNodes.get(prop)),
            prop.name,
            jsiiType,
          );
          prop.immutable = true;
        }
      }
    } else {
      // A behavioral interface may not extend a struct.
      for (const baseFqn of jsiiType.interfaces ?? []) {
        const base = this._dereferenceType(baseFqn);
        if (base != null && spec.isInterfaceType(base) && base.datatype) {
          this._report(JsiiDiagnostic.JSII_3007_ILLEGAL_STRUCT_EXTENSION, decl, jsiiType, base);
        }
      }
    }
  }

  /**
   * Run once all types are visited, until nothing changes: an interface loses
   * `datatype` when any of its base interfaces is not a datatype. External
   * bases are looked up in the loaded dependency assemblies.
   */
  private _propagateDatatype(): void {
    const isDatatypeBase = (fqn: string): boolean => {
      const own = this.types[fqn];
      if (own) {
        return own.kind !== 'interface' || own.datatype === true;
      }
      const ext = this.externalTypeByFqn.get(fqn);
      if (ext) {
        return ext.kind !== 'interface' || ext.datatype === true;
      }
      return true; // unknown base: leave the flag alone
    };
    let changed = true;
    while (changed) {
      changed = false;
      for (const type of Object.values(this.types) as any[]) {
        if (type.kind !== 'interface' || type.datatype !== true) {
          continue;
        }
        if ((type.interfaces ?? []).some((base: string) => !isDatatypeBase(base))) {
          delete type.datatype;
          changed = true;
        }
      }
    }
  }

  /**
   * Flatten a type's base interfaces the way strada's `_processBaseInterfaces`
   * does: keep public/exported base interfaces as `interfaces` entries, but for
   * private/internal bases, erase them and recurse into *their* bases (so their
   * public ancestors surface, and their members get re-listed on this type).
   *
   * `getBaseTypes()` alone under-reports for interfaces whose heritage goes
   * through erased/aliased/multi-`extends` chains — recursion fixes that.
   */
  /** With `unstripped`, also lists the interfaces as if no type was stripped (a stripped type is listed, not erased). */
  private _processBaseInterfaces(
    baseTypes?: any[],
    unstripped?: string[],
  ): { interfaces: string[]; erasedBases: any[] } {
    const erasedBases: any[] = [];
    const interfaces: string[] = [];
    const seen = new Set<string>();
    const visitedErased = new Set<unknown>();
    if (!baseTypes) {
      return { interfaces, erasedBases };
    }

    const listUnstripped = (raw: string[] | undefined, fqn: string) => {
      if (raw != null && !raw.includes(fqn)) {
        raw.push(fqn);
      }
    };
    /** Add a base to `interfaces`, once; returns whether it was new. */
    const addInterface = (fqn: string): boolean => {
      if (seen.has(fqn)) {
        return false;
      }
      seen.add(fqn);
      interfaces.push(fqn);
      return true;
    };
    const process = (types: any[], raw: string[] | undefined): void => {
      for (const iface of types) {
        const s = iface.getSymbol?.() ?? iface.symbol;
        const fqn = this._jsiiBaseFqn(s);
        if (fqn) {
          addInterface(fqn);
          listUnstripped(raw, fqn);
          continue;
        }
        // A base that is neither hidden (internal, unexported, an anonymous type) nor a jsii type is not erased.
        if (s != null && !s.name.startsWith('__') && !this._isHiddenType(s) && !this._isLocalSourceDecl(s)) {
          const foreignFqn = this._foreignBaseFqn(iface, s);
          if (foreignFqn != null) {
            listUnstripped(raw, foreignFqn);
            // A named type that is not a jsii type stays a base (reported when it is looked up, JSII9002).
            if (addInterface(foreignFqn)) {
              this.unregisteredInterfaceDecls.set(foreignFqn, s.valueDeclaration?.resolve?.(this.project));
            }
          }
          continue;
        }
        const strippedFqn: string | undefined = s && this.strippedFqnBySymbolId.get(s.id);
        if (strippedFqn != null) {
          listUnstripped(raw, strippedFqn);
        }
        // Not an exported/foreign type: erase it and descend into its own bases,
        // so its public ancestors surface and its members get re-listed here.
        // Guard against heritage cycles / repeated visits (RPC-cost + safety).
        if (s && s.id != null) {
          if (visitedErased.has(s.id)) {
            continue;
          }
          visitedErased.add(s.id);
        }
        this._traceIfPrivate(s);
        erasedBases.push(iface);
        const bases = iface.getBaseTypes?.();
        if (bases && bases.length) {
          process(bases, strippedFqn != null ? undefined : raw);
        }
      }
    };
    process(baseTypes, unstripped);
    return { interfaces, erasedBases };
  }

  /** The jsii fqn of a base type's symbol: a type of this assembly, or one of a dependency (checked as a peer). */
  private _jsiiBaseFqn(sym: any): string | undefined {
    const ownFqn = sym && this.typeFqnBySymbolId.get(sym.id);
    if (ownFqn) {
      return ownFqn;
    }
    const fqn = sym && this._externalFqnOf(sym);
    if (fqn) {
      this._checkPeerDependency(fqn, () => this._valueDeclarationOf(sym));
    }
    return fqn;
  }

  /**
   * The fqn of a base that is a named type but not a jsii type. A base that is not a named type is reported
   * (JSII3005, e.g. `extends Array<string>`), and gives `undefined`.
   */
  private _foreignBaseFqn(baseType: any, sym: any): string | undefined {
    this.typeUse = 'base interface';
    const ref = this._typeReference(baseType);
    if (spec.isNamedTypeReference(ref)) {
      return ref.fqn;
    }
    this._report(
      JsiiDiagnostic.JSII_3005_TYPE_USED_AS_INTERFACE,
      sym.valueDeclaration?.resolve?.(this.project) ?? sym.declarations?.[0]?.resolve(this.project),
      ref,
    );
    return undefined;
  }

  /** The type reference of a class's base class type, from `getBaseTypes` rather than the heritage expression. */
  private _baseClassReference(classDecl: any): any {
    const baseType = this.checker.getTypeAtLocation(classDecl)?.getBaseTypes?.()?.[0];
    this.typeUse = 'base class';
    return baseType ? this._typeReference(baseType, undefined, undefined, classDecl) : undefined;
  }

  /**
   * Whether a symbol is declared in the project's own source files (not in a declaration file, the standard library
   * or a dependency). For a type with no jsii fqn, this means the type is local and not exported.
   */
  private _isLocalSourceDecl(sym: any): boolean {
    const declPath: string = sym.declarations?.[0]?.path ?? '';
    return (
      !declPath.endsWith('.d.ts') &&
      !this._isStdlibDecl(sym) &&
      this._dependencyOfPath(declPath) == null &&
      !declPath.includes('/node_modules/')
    );
  }

  /** Whether all declarations of a supertype's symbol are classes, interfaces or modules. */
  private _isValidSupertypeSymbol(sym: any): boolean {
    const { SyntaxKind } = this.ts;
    const valid = [SyntaxKind.ClassDeclaration, SyntaxKind.InterfaceDeclaration, SyntaxKind.ModuleDeclaration];
    return sym != null && (sym.declarations ?? []).every((d: any) => valid.includes(d.kind));
  }

  /**
   * The types a class or interface extends or implements must be classes or
   * interfaces (JSII3004). `symbolHint` gives a symbol already known for a heritage type; TypeScript is asked for the
   * type only when that symbol is missing or invalid.
   */
  private _validateHeritageClauses(decl: any, symbolHint: (node: any) => any): void {
    const { SyntaxKind } = this.ts;
    for (const clause of decl.heritageClauses ?? []) {
      for (const node of clause.types) {
        if (this._isValidSupertypeSymbol(symbolHint(node))) {
          continue;
        }
        const parentSym = this.checker.getTypeAtLocation(node)?.getSymbol?.();
        if (parentSym == null || this._isValidSupertypeSymbol(parentSym)) {
          // No symbol: an error type, TypeScript already reported the code.
          continue;
        }
        const valid = [SyntaxKind.ClassDeclaration, SyntaxKind.InterfaceDeclaration, SyntaxKind.ModuleDeclaration];
        const badHandle = (parentSym.declarations ?? []).find((d: any) => !valid.includes(d.kind));
        const clauseType = clause.token === SyntaxKind.ExtendsKeyword ? 'extends' : 'implements';
        this._report(
          JsiiDiagnostic.JSII_3004_INVALID_SUPERTYPE,
          node,
          clauseType,
          SyntaxKind[badHandle.kind],
        ).addRelatedInformationIf(
          this._diagnosticLocation(badHandle.resolve(this.project)),
          'The invalid super type is declared here.',
        );
      }
    }
  }

  /**
   * Checks run once all types are known: the base class of a class is a class (JSII3006), the interfaces of a class or
   * interface are interfaces (JSII3005), and a class does not implement a struct (JSII3007).
   */
  private _verifySupertypes(jsiiType: spec.ClassType | spec.InterfaceType): void {
    const declOf = (t: spec.Type) => this.relatedNodes.get(this.types[t.fqn]);
    this._defer(() => {
      this._checkSupertypePeerDependencies(jsiiType);
      if (spec.isClassType(jsiiType) && jsiiType.base != null) {
        const base = this._dereferenceType(jsiiType.base);
        const externalBase = this.externalBaseSymbols.get(jsiiType.fqn);
        if (base == null && (this.unregisteredBaseDecls.has(jsiiType.fqn) || externalBase != null)) {
          // As on main, a base class that is not found is reported for the base class check and, when the class has
          // no constructor of its own, again for the inherited initializer. This includes a dependency's type that
          // its assembly does not have.
          this._report(
            JsiiDiagnostic.JSII_9002_UNRESOLVEABLE_TYPE,
            externalBase != null
              ? this._valueDeclarationOf(externalBase)
              : this.unregisteredBaseDecls.get(jsiiType.fqn),
            jsiiType.base,
          );
          if (this.inheritsInitializer.has(jsiiType.fqn)) {
            this._report(JsiiDiagnostic.JSII_9002_UNRESOLVEABLE_TYPE, this.relatedNodes.get(jsiiType), jsiiType.base);
          }
        }
        if (base != null && !spec.isClassType(base)) {
          this._report(JsiiDiagnostic.JSII_3006_TYPE_USED_AS_CLASS, declOf(base), { fqn: base.fqn });
          if (this.inheritsInitializer.has(jsiiType.fqn)) {
            // Without a constructor of its own, the class takes the initializer of its base class, which is no class.
            this._report(
              JsiiDiagnostic.JSII_3999_INCOHERENT_TYPE_MODEL,
              this.relatedNodes.get(jsiiType),
              `Base type of ${jsiiType.fqn} (${jsiiType.base}) is not a class`,
            );
          }
        }
      }
      for (const fqn of jsiiType.interfaces ?? []) {
        const iface = this._dereferenceType(fqn);
        if (iface == null) {
          // As on main, an interface that is not found is reported by the interface check (at the interface's value
          // declaration, none for an interface) and by the struct checks (at the type's own declaration).
          if (this.unregisteredInterfaceDecls.has(fqn)) {
            this._report(JsiiDiagnostic.JSII_9002_UNRESOLVEABLE_TYPE, this.unregisteredInterfaceDecls.get(fqn), fqn);
          } else if (spec.isInterfaceType(jsiiType) && !fqn.startsWith(`${this.assemblyName}.`)) {
            // A dependency's type that its assembly does not have is also reported by the intersection check of an
            // interface, with no location. shortcut: also with no location for an interface merged with a value.
            this._report(JsiiDiagnostic.JSII_9002_UNRESOLVEABLE_TYPE, undefined, fqn);
          }
          this._report(JsiiDiagnostic.JSII_9002_UNRESOLVEABLE_TYPE, this.relatedNodes.get(jsiiType), fqn);
          continue;
        }
        if (!spec.isInterfaceType(iface)) {
          this._report(JsiiDiagnostic.JSII_3005_TYPE_USED_AS_INTERFACE, declOf(iface), { fqn });
        } else if (spec.isClassType(jsiiType) && iface.datatype) {
          this._report(
            JsiiDiagnostic.JSII_3007_ILLEGAL_STRUCT_EXTENSION,
            this.relatedNodes.get(jsiiType),
            jsiiType,
            iface,
          );
        }
      }
    });
  }

  /**
   * JSII0005 (a type of a dependency that is not a peer dependency) for these supertypes: the base classes of a class,
   * up the chain, and the direct interfaces of a class or interface, at its declaration; and, for an interface, the
   * interfaces of those bases, up the chain, with no location.
   */
  private _checkSupertypePeerDependencies(jsiiType: spec.ClassType | spec.InterfaceType): void {
    const decl = () => this.relatedNodes.get(jsiiType);
    if (spec.isClassType(jsiiType)) {
      const seen = new Set<string>();
      for (let fqn = jsiiType.base; fqn != null && !seen.has(fqn); ) {
        seen.add(fqn);
        this._checkPeerDependency(fqn, decl);
        const base = this._dereferenceType(fqn);
        fqn = base != null && spec.isClassType(base) ? base.base : undefined;
      }
    }
    for (const fqn of jsiiType.interfaces ?? []) {
      this._checkPeerDependency(fqn, decl);
    }
    if (spec.isInterfaceType(jsiiType)) {
      const seen = new Set<string>();
      const ancestors = (fqns: readonly string[] | undefined): void => {
        for (const fqn of fqns ?? []) {
          const base = this._dereferenceType(fqn);
          if (base == null || !spec.isInterfaceType(base) || seen.has(fqn)) {
            continue;
          }
          seen.add(fqn);
          for (const ancestor of base.interfaces ?? []) {
            this._checkPeerDependency(ancestor);
          }
          ancestors(base.interfaces);
        }
      };
      ancestors(jsiiType.interfaces);
    }
  }

  private _visitClass(sym: any, decl: any, jsiiType: any): void {
    const { SyntaxKind } = this.ts;
    jsiiType.kind = 'class';
    if (LOG.isTraceEnabled()) {
      LOG.trace(this._processingText('class', jsiiType.fqn, sym.name));
    }
    if (Case.pascal(sym.name) !== sym.name) {
      this._report(JsiiDiagnostic.JSII_8000_PASCAL_CASED_TYPE_NAMES, this._nameOrDeclaration(decl), sym.name);
    }
    this._reportTypeParameters(decl);
    const mods = decl.modifiers ?? [];
    if (mods.some((x: any) => x.kind === SyntaxKind.AbstractKeyword)) {
      jsiiType.abstract = true;
    }

    const heritage: HeritageWalk = {
      decl,
      jsiiType,
      interfaces: new Set(),
      erasedClassBases: [],
      erasedDecls: [],
      interfacesRewrittenByStrip: false,
      ownHeritageSymbols: new Map(),
    };
    const unstripped: UnstrippedHeritage | undefined = this.stripDeprecated ? { interfaces: new Set() } : undefined;
    this._collectHeritage(heritage, decl, unstripped);
    const { interfaces, erasedClassBases, erasedDecls, ownHeritageSymbols } = heritage;
    if (unstripped != null && unstripped.base == null && (sym.declarations?.length ?? 0) > 1) {
      // As on main, the base classes of a class include those that an interface merged with it extends.
      for (const handle of sym.declarations) {
        if (handle.kind !== SyntaxKind.InterfaceDeclaration) {
          continue;
        }
        for (const t of (handle.resolve(this.project)?.heritageClauses ?? []).flatMap((h: any) => h.types)) {
          const s = this._heritageBaseSymbol(t);
          if (s?.declarations?.[0]?.kind === SyntaxKind.ClassDeclaration) {
            unstripped.base ??= this.strippedFqnBySymbolId.get(s.id) ?? this.typeFqnBySymbolId.get(s.id);
          }
        }
      }
    }
    if (unstripped != null) {
      this.unstrippedHeritage.set(jsiiType.fqn, { base: unstripped.base, interfaces: [...unstripped.interfaces] });
    }
    this._validateHeritageClauses(decl, (t) => ownHeritageSymbols.get(t));
    this._verifySupertypes(jsiiType);
    // The member declarations of the class are checked first, then those of its erased base classes.
    for (const memberOwner of [decl, ...erasedDecls]) {
      for (const memberDecl of memberOwner.members ?? []) {
        if (memberDecl.kind === SyntaxKind.SemicolonClassElement) {
          this._report(JsiiDiagnostic.JSII_9996_UNNECESSARY_TOKEN, memberDecl);
        } else if (memberDecl.kind === SyntaxKind.ClassStaticBlockDeclaration) {
          this._report(JsiiDiagnostic.JSII_9998_UNSUPPORTED_NODE, memberDecl, SyntaxKind[memberDecl.kind]);
        } else if (memberDecl.kind === SyntaxKind.IndexSignature && !this._isHiddenIndexSignature(sym)) {
          this._report(JsiiDiagnostic.JSII_1999_UNSUPPORTED, memberDecl, {
            what: 'Index signatures',
            suggestInternal: true,
          });
        }
      }
    }
    if (heritage.base) {
      jsiiType.base = heritage.base;
    }
    if (interfaces.size) {
      jsiiType.interfaces = heritage.interfacesRewrittenByStrip ? [...interfaces].sort() : [...interfaces];
    }

    // initializer (constructor)
    this.memberTrace = LOG.isTraceEnabled() ? [] : undefined;
    this.memberTraceOrder = CONSTRUCTOR_TRACE_ORDER;
    // The initializer is the first constructor declared by the class or by one
    // of its erased base classes (in erasure order).
    const findCtor = (d: any) => d.members?.find((m: any) => m.kind === SyntaxKind.Constructor);
    const ctorOwners = [
      { decl, sym },
      ...erasedClassBases.map((b, i) => ({ decl: erasedDecls[i], sym: b.symbol })),
    ].filter((o) => o.decl?.kind === SyntaxKind.ClassDeclaration);
    const ctorOwner = ctorOwners.find((o) => findCtor(o.decl) != null);
    const effectiveCtor = ctorOwner && findCtor(ctorOwner.decl);
    // The constructor's own symbol carries its documentation.
    const ctorSym = ctorOwner?.sym?.getMembers?.()?.get?.('__constructor');
    const ctorPrivate =
      effectiveCtor && (effectiveCtor.modifiers ?? []).some((x: any) => x.kind === SyntaxKind.PrivateKeyword);
    if (ctorPrivate) {
      // private constructor: jsii omits the initializer
    } else if (effectiveCtor) {
      const sig = this._signatureOf(effectiveCtor);
      const initializer: any = { locationInModule: this._locationOf(effectiveCtor) };
      if ((effectiveCtor.modifiers ?? []).some((x: any) => x.kind === SyntaxKind.ProtectedKeyword)) {
        initializer.protected = true;
      }
      if (sig) {
        const params = sig.getParameters().map((p: any) => {
          const param = this._visitParameter(p);
          if (containsIntersection(param.type)) {
            this._report(JsiiDiagnostic.JSII_1010_INTERSECTION_NOT_IN_CTOR, p.declarations?.[0]?.resolve(this.project));
          }
          return param;
        });
        if (params.length) {
          initializer.parameters = params;
          if (params.some((p: any) => p.variadic)) {
            initializer.variadic = true;
          }
        }
        this._verifyConsecutiveOptionals(effectiveCtor, initializer.parameters);
      }
      // strada: initializer docs come from the constructor symbol's JSDoc
      // (summary/remarks + tags like @default), same as any member.
      const ctorDocs = this._visitDocumentation(ctorSym);
      if (ctorDocs) {
        initializer.docs = ctorDocs;
      }
      jsiiType.initializer = this._withDefaultDocs(initializer);
    } else if (jsiiType.base) {
      // A class without its own constructor takes the initializer recorded for
      // its base type (own or foreign), verbatim. Resolved once all types are
      // assembled, see _resolveInheritedInitializers.
      this.inheritsInitializer.add(jsiiType.fqn);
    } else {
      // A class with no constructor and no base gets an empty initializer, with the package's stability.
      const init: any = {};
      if (this.defaultStability) {
        init.docs = { stability: this.defaultStability };
      }
      jsiiType.initializer = init;
    }

    this._visitMembers(sym, decl, jsiiType, false, erasedClassBases);
    this._flushMemberTrace();
    this._verifyNoStaticMixing(jsiiType, decl);
  }

  /**
   * Collect the base class and the interfaces of a class from the heritage clauses of `classDecl`: first the class
   * itself, then each erased base. An erased interface is walked in place, so its own interfaces take its position. An
   * erased base class is walked after the other clauses of the declaration that names it.
   *
   * @param raw the heritage as if no type was stripped, with --strip-deprecated
   */
  private _collectHeritage(walk: HeritageWalk, classDecl: any, raw: UnstrippedHeritage | undefined): void {
    const { SyntaxKind } = this.ts;
    const deferredBases: Array<{ decl: any; raw?: UnstrippedHeritage }> = [];
    const own = classDecl === walk.decl;
    for (const h of classDecl.heritageClauses ?? []) {
      const isExt = h.token === SyntaxKind.ExtendsKeyword && classDecl.kind !== SyntaxKind.InterfaceDeclaration;
      for (const t of h.types) {
        const s = this._heritageBaseSymbol(t);
        if (own) {
          walk.ownHeritageSymbols.set(t, s);
        }
        if (!s) {
          const isErrorType = !!this.checker.getTypeAtLocation(t)?.isErrorType?.();
          if (own && isExt && !isErrorType) {
            // A base class without a symbol (`extends make()`) cannot be named.
            this._report(JsiiDiagnostic.JSII_3004_INVALID_SUPERTYPE, t, 'extends', 'unnamed base type');
          } else if (own && (isExt || isErrorType)) {
            this._reportUnresolvedHeritage(t);
          }
          continue;
        }
        if (own && !s.declarations?.length) {
          // An export that cannot be resolved (hidden by `skipLibCheck`) resolves to a symbol with no declaration.
          this._reportUnresolvedHeritage(t);
        }
        const ownFqnRef = this.typeFqnBySymbolId.get(s.id);
        const fqnRef = ownFqnRef ?? this._externalFqnOf(s);
        if (fqnRef && !ownFqnRef) {
          this._checkPeerDependency(fqnRef, () => this._valueDeclarationOf(s));
        }
        if (!isExt) {
          this._collectInterface(walk, t, s, fqnRef, raw);
          continue;
        }
        const deferred = this._collectBaseClass(walk, own, s, fqnRef, !ownFqnRef, raw);
        if (deferred != null) {
          deferredBases.push(deferred);
        }
      }
    }
    for (const d0 of deferredBases) {
      this._collectHeritage(walk, d0.decl, d0.raw);
    }
  }

  /**
   * Report an `extends` or `implements` type that TypeScript cannot resolve. It would otherwise be dropped from the
   * assembly without a trace when its error is suppressed or hidden by `skipLibCheck`. Any TypeScript error fails the
   * build already, and is often not at this node (a missing module is reported at the import).
   */
  private _reportUnresolvedHeritage(node: any): void {
    // `extends null` declares a class without a base class.
    let expression = node.expression;
    while (expression?.kind === this.ts.SyntaxKind.ParenthesizedExpression) {
      expression = expression.expression;
    }
    if (expression?.kind === this.ts.SyntaxKind.NullKeyword) {
      return;
    }
    if (!this.options.hasTypeScriptErrors()) {
      const typeText = this._sourceTextOf(node.getSourceFile()).slice(node.getStart(), node.end);
      this._report(
        JsiiDiagnostic.JSII_9997_UNKNOWN_ERROR,
        node,
        new Error(
          `Unable to resolve type: ${typeText}. This typically happens if something is wrong with your dependency closure.`,
        ),
      );
    }
  }

  /** An unresolved base is missing from `getBaseTypes()`, so only an interface with fewer bases than `extends` types is asked. */
  private _reportUnresolvedInterfaceBases(sym: any, decl: any, baseCount: number): void {
    const extendsNodes = declarationsOf(sym, decl, this.project)
      .filter((d) => d.kind === this.ts.SyntaxKind.InterfaceDeclaration)
      .flatMap((d) => (d.heritageClauses ?? []).flatMap((h: any) => h.types));
    if (extendsNodes.length === baseCount) {
      return;
    }
    for (const node of extendsNodes) {
      if (this.checker.getTypeAtLocation(node)?.isErrorType?.()) {
        this._reportUnresolvedHeritage(node);
      }
    }
  }

  /**
   * Collect a base class: a jsii type, a type that is not one, or an erased base class. An erased base class is
   * returned, to be walked after the other heritage clauses.
   *
   * @param own whether the base class is named by the class itself
   * @param foreign whether the base class is not a type of this assembly
   */
  private _collectBaseClass(
    walk: HeritageWalk,
    own: boolean,
    s: any,
    fqnRef: string | undefined,
    foreign: boolean,
    raw: UnstrippedHeritage | undefined,
  ): { decl: any; raw?: UnstrippedHeritage } | undefined {
    const { SyntaxKind } = this.ts;
    if (fqnRef) {
      if (own && foreign && walk.base == null) {
        this.externalBaseSymbols.set(walk.jsiiType.fqn, s);
      }
      setHeritageBase(walk, raw, fqnRef);
      return undefined;
    }
    if (own && !s.name.startsWith('__') && !this._isHiddenType(s) && !this._isLocalSourceDecl(s)) {
      this._collectNonJsiiBaseClass(walk, s, raw);
      return undefined;
    }
    const d0 = s.declarations?.[0]?.resolve(this.project);
    if (d0 && (d0.kind === SyntaxKind.ClassDeclaration || d0.kind === SyntaxKind.InterfaceDeclaration)) {
      return this._eraseBaseClass(walk, s, d0, raw);
    }
    if (own) {
      this._collectConstructedBaseClass(walk, raw);
    }
    return undefined;
  }

  /**
   * A base class from the standard library or a dependency that is not a jsii type is not erased. A named one, such
   * as `extends Error` (JSII3001), stays the base class. Another one, such as `extends Array<string>`, is reported.
   */
  private _collectNonJsiiBaseClass(walk: HeritageWalk, s: any, raw: UnstrippedHeritage | undefined): void {
    walk.unnamedBaseRef ??= this._baseClassReference(walk.decl);
    const ref = walk.unnamedBaseRef;
    const declaration = () => (s.valueDeclaration ?? s.declarations?.[0])?.resolve(this.project);
    if (ref != null && spec.isNamedTypeReference(ref)) {
      setHeritageBase(walk, raw, ref.fqn);
      this.unregisteredBaseDecls.set(walk.jsiiType.fqn, declaration());
    }
    if (
      ref != null &&
      !spec.isNamedTypeReference(ref) &&
      !(spec.isPrimitiveTypeReference(ref) && ref.primitive === spec.PrimitiveType.Any)
    ) {
      this._report(JsiiDiagnostic.JSII_3006_TYPE_USED_AS_CLASS, declaration(), ref);
    }
  }

  /** Erase a base class that is not exported: its members and interfaces go to the class. */
  private _eraseBaseClass(
    walk: HeritageWalk,
    s: any,
    d0: any,
    raw: UnstrippedHeritage | undefined,
  ): { decl: any; raw?: UnstrippedHeritage } {
    const { SyntaxKind } = this.ts;
    const strippedFqn: string | undefined = this.strippedFqnBySymbolId.get(s.id);
    if (
      this.strippedTypeSymIds.has(s.id) &&
      (d0.heritageClauses ?? []).some((hc: any) => hc.token === SyntaxKind.ImplementsKeyword)
    ) {
      walk.interfacesRewrittenByStrip = true;
    }
    if (LOG.isDebugEnabled()) {
      this._traceIfPrivate(s);
      LOG.debug(
        `Base class of ${chalk.green(walk.jsiiType.fqn)} named ${chalk.green(s.name)} is not exported, erasing it...`,
      );
    }
    walk.erasedClassBases.push({ getSymbol: () => s, symbol: s });
    walk.erasedDecls.push(d0);
    if (raw && strippedFqn) {
      raw.base ??= strippedFqn;
    }
    return { decl: d0, raw: strippedFqn ? undefined : raw };
  }

  /**
   * The base class of a class that extends a value of a constructor type, as in `declare const Base: { new (): IFoo }`.
   * As on main, it is the type that the value constructs, when that is a jsii type (JSII3006 when it is not a class).
   * When it is a hidden interface, it cannot be erased like a class, so this is JSII3004
   * (https://github.com/aws/jsii-compiler/issues/3265).
   */
  private _collectConstructedBaseClass(walk: HeritageWalk, raw: UnstrippedHeritage | undefined): void {
    const { SymbolFlags, SyntaxKind } = this.ts;
    const constructedType = this.checker.getTypeAtLocation(walk.decl)?.getBaseTypes?.()?.[0];
    const constructed = constructedType?.symbol;
    const constructedFqn =
      constructed != null ? this.typeFqnBySymbolId.get(constructed.id) ?? this._externalFqnOf(constructed) : undefined;
    if (constructedFqn != null) {
      setHeritageBase(walk, raw, constructedFqn);
      return;
    }
    const constructedSym = typeSymbol(constructedType);
    if (constructedSym != null && (constructedSym.flags & SymbolFlags.Class) === 0) {
      // shortcut: main also leaves the rest of the class unvisited, so it reports none of its members' diagnostics;
      // this keeps visiting. Stop the visit too if a test pins that.
      const extendsClause = walk.decl.heritageClauses?.find((c: any) => c.token === SyntaxKind.ExtendsKeyword);
      const baseDecl = constructedSym.declarations?.[0]?.resolve(this.project);
      this._report(
        JsiiDiagnostic.JSII_3004_INVALID_SUPERTYPE,
        extendsClause?.types[0],
        'extends',
        baseDecl != null ? SyntaxKind[baseDecl.kind] : 'unnamed base type',
      ).addRelatedInformationIf(this._diagnosticLocation(baseDecl), 'The invalid super type is declared here.');
    }
  }

  /**
   * Collect an interface of an `implements` or interface `extends` clause: a jsii type, a type that is not one, or an
   * erased interface, whose own interfaces are collected in its place.
   */
  private _collectInterface(
    walk: HeritageWalk,
    t: any,
    s: any,
    fqnRef: string | undefined,
    raw: UnstrippedHeritage | undefined,
  ): void {
    if (fqnRef) {
      addHeritageInterface(walk, raw, fqnRef);
      return;
    }
    if (!s.name.startsWith('__') && !this._isHiddenType(s) && !this._isLocalSourceDecl(s)) {
      // A type that is neither hidden nor local is not erased. A named one stays an interface (JSII9002 when it is
      // looked up), and another one is reported (JSII3005).
      this.typeUse = 'base interface';
      const ref = this._typeReference(this.checker.getTypeAtLocation(t), undefined, undefined, undefined);
      if (spec.isNamedTypeReference(ref)) {
        addHeritageInterface(walk, raw, ref.fqn);
        this.unregisteredInterfaceDecls.set(ref.fqn, s.valueDeclaration?.resolve?.(this.project));
      } else {
        this._report(
          JsiiDiagnostic.JSII_3005_TYPE_USED_AS_INTERFACE,
          (s.valueDeclaration ?? s.declarations?.[0])?.resolve(this.project),
          ref,
        );
      }
      return;
    }
    const d0 = s.declarations?.[0]?.resolve(this.project);
    if (d0 && d0.kind === this.ts.SyntaxKind.InterfaceDeclaration) {
      const strippedFqn: string | undefined = this.strippedFqnBySymbolId.get(s.id);
      if (this.strippedTypeSymIds.has(s.id)) {
        walk.interfacesRewrittenByStrip = true;
      }
      if (strippedFqn) {
        raw?.interfaces.add(strippedFqn);
      }
      this._traceIfPrivate(s);
      walk.erasedClassBases.push({ getSymbol: () => s, symbol: s });
      this._collectHeritage(walk, d0, strippedFqn ? undefined : raw);
    }
  }

  /** Report JSII3009 for an optional parameter followed by a required one (the parameter becomes required). */
  private _verifyConsecutiveOptionals(node: any, parameters?: spec.Parameter[]): void {
    if (!parameters) {
      return;
    }
    const remaining = [...parameters].reverse();
    while (remaining.length > 0) {
      const current = remaining.pop()!;
      if (current.optional) {
        const offender = remaining.find((p) => !p.optional && !p.variadic);
        if (offender == null) {
          continue;
        }
        this._report(JsiiDiagnostic.JSII_3009_OPTIONAL_PARAMETER_BEFORE_REQUIRED, node, current, offender);
        delete (current as any).optional;
      }
    }
  }

  /**
   * A class may not declare a member both static and not (JSII5013), nor with a
   * staticness that differs from a member of the same name in a base class (JSII5014, once all types are known).
   */
  private _verifyNoStaticMixing(klass: spec.ClassType, decl: any): void {
    const members = [...(klass.methods ?? []), ...(klass.properties ?? [])];
    const nonStatics = new Set(members.filter((x) => !x.static).map((x) => x.name));
    for (const name of new Set(members.filter((x) => x.static).map((x) => x.name))) {
      if (nonStatics.has(name)) {
        this._report(JsiiDiagnostic.JSII_5013_STATIC_INSTANCE_CONFLICT, decl, name, klass);
      }
    }
    if (klass.base == null) {
      return;
    }
    this._defer(() => {
      const classMembers = typeMembers(klass);
      for (let base = this._dereferenceType(klass.base!); base != null && spec.isClassType(base); ) {
        for (const [name, baseMember] of Object.entries(typeMembers(base))) {
          const member = classMembers[name];
          if (member != null && !!baseMember.static !== !!member.static) {
            this._report(JsiiDiagnostic.JSII_5014_INHERITED_STATIC_CONFLICT, decl, member, klass, baseMember, base);
          }
        }
        base = base.base != null ? this._dereferenceType(base.base) : undefined;
      }
    });
  }

  // -------------------------------------------------------------------------
  // members
  // -------------------------------------------------------------------------

  /**
   * List the properties and methods of a class or interface on its jsii type. The members of its erased bases (private,
   * internal or unexported base types) are listed too, because jsii folds those bases into the type.
   */
  private _visitMembers(sym: any, decl: any, jsiiType: any, isInterface: boolean, erasedBases: any[] = []): void {
    const type = this.checker.getTypeAtLocation(decl);
    const erasedBaseSymIds = this._erasedBaseSymbolIds(erasedBases);
    const instanceProps = this.checker.getPropertiesOfType(type);
    const staticType = !isInterface ? this.checker.getTypeOfSymbol(sym) : undefined;
    const staticProps = staticType ? this.checker.getPropertiesOfType(staticType) : [];

    // Read the docs and types of all members in a few requests, before they are visited one by one. The signatures of
    // the methods were read ahead for all types at once (`_prefetchMembersOfTypes`).
    const allProps = [...instanceProps, ...staticProps];
    this._prefetchDocs(allProps);
    this._prefetchPropertyTypes(allProps, new Set([decl]));
    this._validateInternalMembers(sym, decl, erasedBases, isInterface, instanceProps, staticProps);

    const walk: MemberWalk = {
      sym,
      decl,
      jsiiType,
      isInterface,
      erasedBaseSymIds,
      effectiveCtorOwnerId: isInterface ? undefined : this._effectiveConstructorOwnerId(sym, decl, erasedBases),
      traceOrderOf: this._memberTraceOrder(sym, erasedBases),
      props: [],
      methods: [],
      strippedProps: false,
      strippedMethods: false,
    };
    if (this.memberTrace != null && !isInterface) {
      this._traceUnlistedPrivateMembers(sym, erasedBases, walk.traceOrderOf);
    }
    for (const p of instanceProps) {
      this._visitInstanceMember(walk, p);
    }
    if (!isInterface) {
      for (const sp of staticProps) {
        this._visitStaticMember(walk, sp);
      }
    }
    if (this.memberTrace != null) {
      this._traceDroppedRedeclarations(erasedBases, jsiiType, walk.props, walk.methods, walk.traceOrderOf);
    }

    if (walk.props.length || walk.strippedProps) {
      jsiiType.properties = walk.props.sort(compareMembers);
    }
    if (walk.methods.length || walk.strippedMethods) {
      jsiiType.methods = walk.methods.sort(compareMembers);
    }
  }

  /** The symbol ids of the erased bases whose members are listed on the type. Stripped bases are left out. */
  private _erasedBaseSymbolIds(erasedBases: readonly any[]): Set<unknown> {
    const ids = new Set<unknown>();
    for (const base of erasedBases) {
      const s = typeSymbol(base);
      if (s?.id != null && !this.strippedTypeSymIds.has(s.id)) {
        ids.add(s.id);
      }
    }
    return ids;
  }

  /**
   * The symbol id of the type whose constructor's parameter properties are listed: the first type with a constructor,
   * looking at the class itself and then along its erased bases. The parameter properties of the other constructors
   * are not listed, for example those of an erased base when the class declares its own constructor.
   */
  private _effectiveConstructorOwnerId(sym: any, decl: any, erasedBases: readonly any[]): unknown {
    const { SyntaxKind } = this.ts;
    const hasConstructor = (d: any) => (d.members ?? []).some((m: any) => m.kind === SyntaxKind.Constructor);
    if (hasConstructor(decl)) {
      return sym?.id;
    }
    for (const base of erasedBases) {
      const s = typeSymbol(base);
      const baseDecl = s?.declarations?.[0]?.resolve(this.project);
      if (baseDecl && hasConstructor(baseDecl)) {
        return s.id;
      }
    }
    return undefined;
  }

  /**
   * The order of a member's trace lines, as jsii on TypeScript 6 logs them: the members of the type's declarations,
   * then those of its erased bases, each in source order. The lines of parameter properties come last.
   */
  private _memberTraceOrder(sym: any, erasedBases: readonly any[]): (memberDecl: any) => number {
    const { SyntaxKind } = this.ts;
    const ownerIds = LOG.isTraceEnabled()
      ? [sym, ...erasedBases.map(typeSymbol)].flatMap((s) =>
          (s?.declarations ?? []).map((h: any) => h.resolve(this.project)?.id),
        )
      : [];
    return (memberDecl: any): number =>
      memberDecl.kind === SyntaxKind.Parameter
        ? PARAMETER_PROPERTY_TRACE_ORDER + memberDecl.pos
        : ownerIds.indexOf(memberDecl.parent?.id) * 1e12 + memberDecl.pos;
  }

  /**
   * Trace the private constructors and `#private` members of a class and of its erased bases, which the member walk
   * skips without a trace line.
   */
  private _traceUnlistedPrivateMembers(
    sym: any,
    erasedBases: readonly any[],
    traceOrderOf: (memberDecl: any) => number,
  ): void {
    const { SyntaxKind } = this.ts;
    for (const owner of [sym, ...erasedBases.map(typeSymbol)]) {
      for (const handle of owner?.declarations ?? []) {
        if (handle.kind === SyntaxKind.InterfaceDeclaration) {
          continue;
        }
        for (const member of handle.resolve(this.project)?.members ?? []) {
          const privateName =
            member.kind === SyntaxKind.Constructor && this._hasPrivateModifier(member)
              ? '__constructor'
              : member.name?.kind === SyntaxKind.PrivateIdentifier
              ? member.name.text
              : undefined;
          if (privateName != null) {
            this.memberTraceOrder = traceOrderOf(member);
            this._traceMember(`${chalk.cyan(privateName)} is marked "private", or is an unexported type declaration`);
          }
        }
      }
    }
  }

  /**
   * Trace an internal member that is not listed. jsii on TypeScript 6 checks whether a member is private before it
   * checks whether it is internal, so a private member gets the "private" line.
   */
  private _traceSkippedMember(member: any, traceOrderOf: (memberDecl: any) => number): void {
    const memberDecl = this.memberTrace != null ? member.declarations?.[0]?.resolve(this.project) : undefined;
    if (memberDecl != null) {
      this.memberTraceOrder = traceOrderOf(memberDecl);
      this._traceIfPrivate(member);
    }
  }

  /**
   * List an instance member on the type. It is left out when it is internal, private or stripped, when it is a
   * parameter property of a constructor other than the effective one, or when it is declared on a type that is not
   * folded into this one.
   */
  private _visitInstanceMember(walk: MemberWalk, p: any): void {
    const { SyntaxKind } = this.ts;
    if (isPrivateName(p)) {
      return;
    }
    if (this._isInternal(p)) {
      this._traceSkippedMember(p, walk.traceOrderOf);
      return;
    }
    const pDecl = p.declarations?.[0]?.resolve(this.project);
    if (!pDecl) {
      return;
    }
    if (this.memberTrace != null) {
      this.memberTraceOrder = walk.traceOrderOf(pDecl);
    }
    if (this._hasPrivateModifier(pDecl)) {
      this._traceIfPrivate(p);
      return;
    }
    const isParamProp = pDecl.kind === SyntaxKind.Parameter;
    const owner = isParamProp ? pDecl.parent?.parent : pDecl.parent;
    const listed = isParamProp
      ? this._isEffectiveConstructor(walk, owner)
      : owner === walk.decl || this._isDeclaredOnTypeOrErasedBase(walk, owner);
    // Only a member listed on this type is stripped.
    if (!listed || this._stripMember(walk, p)) {
      return;
    }
    // The declaring type of a class member is the declaration that holds it. For a parameter property, that is the
    // class with the constructor. The declaring type of an interface member is the interface.
    const declaringTypeDecl = walk.isInterface ? walk.decl : owner;
    const member = this._isMethod(p)
      ? this._visitMethod(p, pDecl, false, walk.jsiiType, declaringTypeDecl)
      : this._visitProperty(p, pDecl, false, walk.jsiiType, declaringTypeDecl);
    if (member == null) {
      return;
    }
    if (walk.isInterface) {
      member.abstract = true;
    }
    (this._isMethod(p) ? walk.methods : walk.props).push(member);
  }

  /** List a static member on the class. It is left out on the same terms as an instance member. */
  private _visitStaticMember(walk: MemberWalk, sp: any): void {
    if (sp.name === 'prototype') {
      return;
    }
    if (isPrivateName(sp)) {
      return;
    }
    if (this._isInternal(sp)) {
      this._traceSkippedMember(sp, walk.traceOrderOf);
      return;
    }
    if (this._stripMember(walk, sp)) {
      return;
    }
    const spDecl = sp.declarations?.[0]?.resolve(this.project);
    if (!spDecl) {
      return;
    }
    if (spDecl.parent !== walk.decl && !this._isDeclaredOnTypeOrErasedBase(walk, spDecl.parent)) {
      return;
    }
    if (this.memberTrace != null) {
      this.memberTraceOrder = walk.traceOrderOf(spDecl);
    }
    if (this._hasPrivateModifier(spDecl)) {
      this._traceIfPrivate(sp);
      return;
    }
    const member = this._isMethod(sp)
      ? this._visitMethod(sp, spDecl, true, walk.jsiiType, spDecl.parent)
      : this._visitProperty(sp, spDecl, true, walk.jsiiType, spDecl.parent);
    if (member == null) {
      return;
    }
    (this._isMethod(sp) ? walk.methods : walk.props).push(member);
  }

  /** Whether a parameter property of the constructor in `classDecl` is listed: only those of the effective one are. */
  private _isEffectiveConstructor(walk: MemberWalk, classDecl: any): boolean {
    const ownerId =
      classDecl === walk.decl ? walk.sym?.id : this.checker.getTypeAtLocation(classDecl)?.getSymbol?.()?.id;
    return ownerId != null && ownerId === walk.effectiveCtorOwnerId;
  }

  /**
   * Whether a member declared in `ownerDecl` is listed on the type: when `ownerDecl` is the type itself or one of its
   * erased bases. A member declared on an unexported type that is only reached through an exported base is not
   * listed, because that base lists it (for example `FileOptions` behind `FingerprintOptions`).
   *
   * The declaring type comes from the type of `ownerDecl`. `getParent()` cannot be used: for a member from
   * `getPropertiesOfType`, it returns the type that was asked for, so inherited members look like own members.
   */
  private _isDeclaredOnTypeOrErasedBase(walk: MemberWalk, ownerDecl: any): boolean {
    const ownerId = ownerDecl ? this.checker.getTypeAtLocation(ownerDecl)?.getSymbol?.()?.id : undefined;
    return ownerId != null && (ownerId === walk.sym?.id || walk.erasedBaseSymIds.has(ownerId));
  }

  /** With `--strip-deprecated`, strip a deprecated member, and record that the type had a member of its kind. */
  private _stripMember(walk: MemberWalk, member: any): boolean {
    if (!this._shouldStrip(member, `${walk.jsiiType.fqn}#${member.name}`, walk.jsiiType.docs?.stability)) {
      return false;
    }
    this.strippedDeclarations.push(member.declarations?.[0]);
    if (this._isMethod(member)) {
      walk.strippedMethods = true;
    } else {
      walk.strippedProps = true;
    }
    return true;
  }

  private _isMethod(sym: any): boolean {
    return (sym.flags & this.ts.SymbolFlags.Method) !== 0;
  }
  /**
   * Log the members of the erased bases that a closer type declares under the same name (an override), as main logs
   * them. Only the log lines are made here; the members themselves are not visited.
   */
  private _traceDroppedRedeclarations(
    erasedBases: any[],
    jsiiType: any,
    props: any[],
    methods: any[],
    traceOrderOf: (memberDecl: any) => number,
  ): void {
    const { SyntaxKind } = this.ts;
    for (const base of erasedBases) {
      for (const handle of (base.getSymbol?.() ?? base.symbol)?.declarations ?? []) {
        if (jsiiType.kind === 'class' && handle.kind === SyntaxKind.InterfaceDeclaration) {
          continue; // a class takes in only the members of its erased base classes, not of erased interfaces
        }
        for (const member of handle.resolve(this.project)?.members ?? []) {
          const dropped = this._droppedRedeclaration(member, props, methods);
          if (dropped == null) {
            continue;
          }
          const name = `${chalk.green(jsiiType.fqn)}#${chalk.cyan(dropped.name)}`;
          this.memberTraceOrder = traceOrderOf(member);
          this._traceMember(`Processing ${dropped.kind}: ${name}`);
          if (dropped.kind === 'method') {
            for (const param of this.checker.getSignatureFromDeclaration(member)?.getParameters() ?? []) {
              this._traceMember(`Processing parameter: ${chalk.cyan(param.name)}`);
            }
          }
          this._traceMember(`Dropping re-declaration of ${name}`);
        }
      }
    }
  }

  /**
   * The kind and name of an erased base's member when a closer type declares a member of the same name and kind,
   * which is kept instead. `undefined` for other members, and for hidden ones.
   */
  private _droppedRedeclaration(
    member: any,
    props: readonly any[],
    methods: readonly any[],
  ): { kind: 'method' | 'property'; name: string } | undefined {
    const kind = this._memberKind(member);
    const msym = kind && member.name ? this.checker.getSymbolAtLocation(member.name) : undefined;
    if (msym == null || msym.declarations?.[0]?.resolve(this.project)?.id !== member.id) {
      return undefined; // not a member, or the second declaration of an accessor
    }
    if (this._isInternal(msym) || this._isPrivateType(msym)) {
      return undefined;
    }
    const { SyntaxKind } = this.ts;
    const isStatic = (member.modifiers ?? []).some((m: any) => m.kind === SyntaxKind.StaticKeyword);
    const kept = (kind === 'method' ? methods : props).find(
      (m) => m.name === msym.name && (m.static ?? false) === isStatic,
    );
    if (kept == null || this.relatedNodes.get(kept)?.id === member.id) {
      return undefined;
    }
    return { kind: kind!, name: msym.name };
  }

  /** Whether a member declaration of a class or interface is a method or a property (accessors included). */
  private _memberKind(member: any): 'method' | 'property' | undefined {
    const { SyntaxKind } = this.ts;
    switch (member.kind) {
      case SyntaxKind.MethodDeclaration:
      case SyntaxKind.MethodSignature:
        return 'method';
      case SyntaxKind.PropertyDeclaration:
      case SyntaxKind.PropertySignature:
      case SyntaxKind.GetAccessor:
      case SyntaxKind.SetAccessor:
        return 'property';
      default:
        return undefined;
    }
  }

  /**
   * A member left out of the type model for being `@internal` or `_`-prefixed
   * must be both. This looks at the members declared by the type and by
   * its erased bases, overridden ones included: for a class at each member
   * declaration (a getter and its setter both count), for an interface at each
   * member of the type and of each erased base interface.
   */
  private _validateInternalMembers(
    sym: any,
    decl: any,
    erasedBases: any[],
    isInterface: boolean,
    instanceProps: readonly any[],
    staticProps: readonly any[],
  ): void {
    const baseSyms = erasedBases.map((b) => b.getSymbol?.() ?? b.symbol).filter((s) => s != null);
    if (isInterface) {
      this._validateInternalInterfaceMembers(sym, decl, baseSyms);
    } else {
      this._validateInternalClassMembers(sym, decl, baseSyms, [...instanceProps, ...staticProps]);
    }
  }

  /** `_validateInternalMembers` for an interface: each member of the type and of each erased base interface. */
  private _validateInternalInterfaceMembers(sym: any, decl: any, baseSyms: readonly any[]): void {
    for (const declaringSym of [sym, ...baseSyms]) {
      // The type of an interface declaration is the declared type of its symbol. `_visitMembers` already read it,
      // so this saves a round trip to the TypeScript 7 process per interface (aws-cdk-lib: 16,669).
      const declaringType =
        declaringSym === sym
          ? this.checker.getTypeAtLocation(decl)
          : this.checker.getDeclaredTypeOfSymbol(declaringSym);
      for (const member of declaringType ? this.checker.getPropertiesOfType(declaringType) : []) {
        const memberDecl = (member.valueDeclaration ?? member.declarations?.[0])?.resolve(this.project);
        const ownerId =
          memberDecl?.parent != null ? this.checker.getTypeAtLocation(memberDecl.parent)?.getSymbol?.()?.id : undefined;
        if (ownerId != null && ownerId === declaringSym.id && this._isInternal(member)) {
          this._validateInternalMember(member, memberDecl);
        }
      }
    }
  }

  /**
   * `_validateInternalMembers` for a class: each member declaration of the class and of its erased base classes (not
   * of the erased interfaces it implements). `members` are the members `_visitMembers` already read.
   */
  private _validateInternalClassMembers(sym: any, decl: any, baseSyms: readonly any[], members: readonly any[]): void {
    const { SyntaxKind } = this.ts;
    const erasedClasses = baseSyms.filter((s) => s.declarations?.[0]?.kind === SyntaxKind.ClassDeclaration);
    const typeHandles: any[] = [sym, ...erasedClasses].flatMap((s) => s.declarations ?? []);
    const typeDecls: any[] = typeHandles.map((h: any) => h.resolve(this.project)).filter((d: any) => d != null);
    const symbolsByDecl = this._memberSymbolsByDeclaration(members, new Set(typeHandles.map((h: any) => h.path)));
    for (const typeDecl of [decl, ...typeDecls.filter((d) => d !== decl)]) {
      if (typeDecl.kind !== SyntaxKind.ClassDeclaration && typeDecl.kind !== SyntaxKind.InterfaceDeclaration) {
        continue;
      }
      for (const memberDecl of typeDecl.members ?? []) {
        if (
          memberDecl.name == null ||
          memberDecl.kind === SyntaxKind.Constructor ||
          memberDecl.kind === SyntaxKind.IndexSignature
        ) {
          continue;
        }
        const member =
          (memberDecl.name.kind === SyntaxKind.Identifier ? symbolsByDecl.get(memberDecl) : undefined) ??
          this._symbolAtNodeSafe(memberDecl.name);
        if (member != null && this._isInternal(member)) {
          this._validateInternalMember(member, memberDecl);
        }
      }
    }
  }

  /**
   * The symbol of each declaration of `members` in the files at `paths`. A member named by an identifier is then
   * found without a request; a declaration not found here, such as a base member the type overrides, is looked up.
   */
  private _memberSymbolsByDeclaration(members: readonly any[], paths: ReadonlySet<string>): Map<any, any> {
    const symbolsByDecl = new Map<any, any>();
    for (const member of members) {
      for (const h of member.declarations ?? []) {
        const memberDecl = paths.has(h.path) ? h.resolve(this.project) : undefined;
        if (memberDecl != null && !symbolsByDecl.has(memberDecl)) {
          symbolsByDecl.set(memberDecl, member);
        }
      }
    }
    return symbolsByDecl;
  }

  private _validateInternalMember(msym: any, memberDecl: any): void {
    const { SyntaxKind } = this.ts;
    const name: string = msym.name;
    if (TS_INTERNAL_SYMBOL_NAMES.has(name) || this._isIgnored(msym)) {
      return;
    }
    // Private identifiers (`#name`) and `private` members.
    const first = (msym.valueDeclaration ?? msym.declarations?.[0])?.resolve(this.project) ?? memberDecl;
    if (
      name.startsWith('#') ||
      first?.name?.kind === SyntaxKind.PrivateIdentifier ||
      (first?.modifiers ?? []).some((x: any) => x.kind === SyntaxKind.PrivateKeyword)
    ) {
      return;
    }
    if (!name.startsWith('_')) {
      this._report(JsiiDiagnostic.JSII_8005_INTERNAL_UNDERSCORE, this._nameOrDeclaration(memberDecl), name);
    }
    if (!this._jsDocTags(msym).some((t: any) => t.name === 'internal')) {
      this._report(JsiiDiagnostic.JSII_8006_UNDERSCORE_INTERNAL, this._nameOrDeclaration(memberDecl), name);
    }
  }

  /**
   * Documentation of a class/interface member, inherited as TypeScript 6
   * services did it (`findBaseOfDeclaration`): a member without JSDoc of its own
   * takes the documentation of the same-named member of the first super type
   * (`extends` then `implements`, recursively) that documents it. The TypeScript 7
   * checker already follows base classes, but not implemented interfaces, so the
   * walk is done here when the checker returns nothing. A member with an `@inheritDoc` tag takes it before its own.
   */
  private _visitMemberDocumentation(msym: any, decl: any): any | undefined {
    const own = this._visitDocumentation(msym) ?? {};
    const ownText = own.summary != null || own.remarks != null;
    if (ownText && !this._hasInheritDocTag(msym)) {
      return own;
    }
    const { SyntaxKind } = this.ts;
    const seen = new Set<unknown>();
    const inherited = (typeDecl: any): { prop: any; docs: any } | undefined => {
      if (typeDecl == null || seen.has(typeDecl)) {
        return undefined;
      }
      seen.add(typeDecl);
      for (const t of this._superTypeNodes(typeDecl)) {
        const baseType = this.checker.getTypeAtLocation(t);
        const prop = baseType && this.checker.getPropertyOfType(baseType, msym.name);
        if (!prop) {
          continue;
        }
        const docs = this._visitDocumentation(prop, false);
        if (docs?.summary != null || docs?.remarks != null) {
          return { prop, docs };
        }
        const propDecl = prop.declarations?.[0]?.resolve(this.project);
        const found = inherited(propDecl?.parent);
        if (found != null) {
          return found;
        }
      }
      return undefined;
    };
    // Only the summary and remarks are inherited, not the tags.
    // A parameter property is declared in the constructor; its type is the class.
    const base = inherited(decl?.kind === SyntaxKind.Parameter ? decl.parent?.parent : decl?.parent);
    if (ownText) {
      return base == null ? own : this._withInheritedDocText(own, base.prop, msym);
    }
    const result = {
      ...(base?.docs.summary != null ? { summary: base.docs.summary } : {}),
      ...(base?.docs.remarks != null ? { remarks: base.docs.remarks } : {}),
      ...own,
    };
    return Object.keys(result).length ? result : undefined;
  }

  /** Whether a symbol has an `@inheritDoc` tag, which TypeScript 6 also accepts as `@inheritdoc`. */
  private _hasInheritDocTag(sym: any): boolean {
    return this._jsDocTags(sym).some((t: any) => t.name === 'inheritDoc' || t.name === 'inheritdoc');
  }

  /**
   * The docs of a member with an `@inheritDoc` tag and a doc of its own. As TypeScript 6 did, its doc comment is the
   * doc comment of the base member, then a line break, then its own.
   */
  private _withInheritedDocText(own: any, baseSym: any, sym: any): any {
    const baseText = String(this._docCommentWithLinks(baseSym) ?? '').trim();
    const ownText = String(this._docCommentWithLinks(sym) ?? '').trim();
    const { summary, remarks } = this._splitSummary(`${baseText}\n${ownText}`);
    const { summary: _summary, remarks: _remarks, ...tags } = own;
    return { ...(remarks ? { remarks } : {}), summary, ...tags };
  }

  /** The type nodes of the `extends` clauses of a class or interface declaration, then those of `implements`. */
  private _superTypeNodes(typeDecl: any): any[] {
    const { SyntaxKind } = this.ts;
    const clauses: any[] = typeDecl?.heritageClauses ?? [];
    return [
      ...clauses.filter((h: any) => h.token === SyntaxKind.ExtendsKeyword),
      ...clauses.filter((h: any) => h.token !== SyntaxKind.ExtendsKeyword),
    ].flatMap((h: any) => h.types);
  }

  /**
   * Read ahead, in a few batched requests, the super type members that `_visitMemberDocumentation` looks up for the
   * members without a summary of their own: one level of the type hierarchy per round, until no member is left.
   */
  private _prefetchInheritedDocs(members: any[]): void {
    const { SyntaxKind } = this.ts;
    const asked = new Set<string>();
    // A parameter property is declared in the constructor; its type is the class.
    let todo = members.map((sym) => {
      const decl = sym.declarations?.[0]?.resolve(this.project);
      return { sym, typeDecl: decl?.kind === SyntaxKind.Parameter ? decl.parent?.parent : decl?.parent };
    });
    while (todo.length > 0) {
      const lookups: Array<{ node: any; name: string }> = [];
      for (const { sym, typeDecl } of todo) {
        const doc = this._docComment(sym);
        if (typeof doc === 'string' && doc.trim() !== '' && !this._hasInheritDocTag(sym)) {
          continue;
        }
        for (const node of this._superTypeNodes(typeDecl)) {
          const key = `${node.id}|${sym.name}`;
          if (!asked.has(key)) {
            asked.add(key);
            lookups.push({ node, name: sym.name });
          }
        }
      }
      if (lookups.length === 0) {
        return;
      }
      const types: any[] = this.checker.getTypeAtLocation(lookups.map((l) => l.node));
      const argLists = lookups.flatMap((l, i) => (types[i] != null ? [[types[i], l.name]] : []));
      this.checker.getPropertyOfType.readAhead(argLists);
      const props = argLists.map(([type, name]) => this.checker.getPropertyOfType(type, name)).filter((p) => p != null);
      for (let i = 0; i < props.length; i += PREFETCH_CHUNK) {
        this._prefetchDocs(props.slice(i, i + PREFETCH_CHUNK));
      }
      todo = props.map((sym) => ({ sym, typeDecl: sym.declarations?.[0]?.resolve(this.project)?.parent }));
    }
  }

  /**
   * A member named like its declaring type.
   * @returns `false` when the member has a prohibited name and is left out of the type model.
   */
  private _validateMemberName(
    kind: 'method' | 'property',
    msym: any,
    decl: any,
    jsiiType: any,
    declaringTypeDecl: any,
  ): boolean {
    if (jsiiType.name === Case.pascal(msym.name)) {
      this._report(
        JsiiDiagnostic.JSII_5019_MEMBER_TYPE_NAME_CONFLICT,
        decl.name,
        kind,
        msym.name,
        jsiiType,
      ).addRelatedInformationIf(
        this._diagnosticLocation(this._nameOrDeclaration(declaringTypeDecl)),
        `The declaring ${jsiiType.kind} is introduced here`,
      );
    }
    if (isProhibitedMemberName(msym.name)) {
      // Reported at the name of a method, at the whole declaration of a property.
      this._report(JsiiDiagnostic.JSII_5016_PROHIBITED_MEMBER_NAME, kind === 'method' ? decl.name : decl, msym.name);
      return false;
    }
    return true;
  }

  private _visitMethod(msym: any, decl: any, isStatic: boolean, jsiiType: any, declaringTypeDecl: any): any {
    const { SyntaxKind } = this.ts;
    if (LOG.isTraceEnabled()) {
      this._traceMember(`Processing method: ${chalk.green(jsiiType.fqn)}#${chalk.cyan(msym.name)}`);
    }
    const sig = this._signatureOf(decl);
    if (!sig) {
      this._report(JsiiDiagnostic.JSII_9004_UNABLE_TO_COMPUTE_SIGNATURE, decl, msym.name, jsiiType);
      return undefined;
    }
    if (!this._validateMemberName('method', msym, decl, jsiiType, declaringTypeDecl)) {
      return undefined;
    }
    const m: any = { locationInModule: this._locationOf(decl), name: msym.name };
    this.relatedNodes.set(m, decl);
    this._warnAboutReservedWords(msym.name, decl);
    if (isStatic) {
      m.static = true;
    }
    const mods = decl.modifiers ?? [];
    if (mods.some((x: any) => x.kind === SyntaxKind.AbstractKeyword)) {
      m.abstract = true;
    }
    if (mods.some((x: any) => x.kind === SyntaxKind.ProtectedKeyword)) {
      m.protected = true;
    }
    if (sig) {
      const params = sig.getParameters().map((p: any) => this._visitParameter(p));
      if (params.length) {
        m.parameters = params;
      }
      if (params.some((p: any) => p.variadic)) {
        m.variadic = true;
      }
      this._verifyConsecutiveOptionals(decl, m.parameters);
      this._validateReferencedDocParams(msym, decl, m);
      const opt: { optional?: boolean } = {};
      const retType = this._returnTypeCache.has(sig.id)
        ? this._returnTypeCache.get(sig.id)
        : this.checker.getReturnTypeOfSignature(sig);
      // Promise-returning methods: jsii marks them `async`; `_typeReference` models
      // the resolved type (Promise<string> -> string), like strada.
      if (retType?.getSymbol?.()?.name === 'Promise') {
        m.async = true;
      }
      this.typeUse = 'return type';
      const ret = this._typeReference(retType, opt, decl.type, decl.type ?? decl.name);
      if (ret) {
        m.returns = opt.optional ? { optional: true, type: ret } : { type: ret };
      }
    }
    this._validatePositionalKeywordConflicts(decl, m.parameters ?? []);
    const d = this._visitMemberDocumentation(msym, decl);
    if (d) {
      m.docs = d;
    }
    return this._withDefaultDocs(m);
  }

  /**
   * When the last parameter is a struct, no other parameter may be named like one
   * of its properties, so that it can be turned into keyword arguments.
   */
  private _validatePositionalKeywordConflicts(decl: any, parameters: any[]): void {
    const lastParamType = parameters[parameters.length - 1]?.type;
    if (lastParamType == null || !spec.isNamedTypeReference(lastParamType)) {
      return;
    }
    this._defer(() => {
      this._checkPeerDependency(lastParamType.fqn, () => this.relatedNodes.get(parameters[parameters.length - 1]));
      const struct = this._dereferenceType(lastParamType.fqn);
      if (struct == null) {
        // A last parameter type that is not found is reported here too, as on main.
        this._report(
          JsiiDiagnostic.JSII_9002_UNRESOLVEABLE_TYPE,
          this.relatedNodes.get(parameters[parameters.length - 1]),
          lastParamType.fqn,
        );
        return;
      }
      if (!spec.isInterfaceType(struct) || !struct.datatype) {
        return;
      }
      const propNames = new Set<string>();
      const seen = new Set<string>();
      const collect = (iface: spec.InterfaceType) => {
        for (const p of iface.properties ?? []) {
          propNames.add(p.name);
        }
        for (const baseFqn of iface.interfaces ?? []) {
          this._checkPeerDependency(baseFqn);
          const base = this._dereferenceType(baseFqn);
          if (base != null && spec.isInterfaceType(base) && !seen.has(baseFqn)) {
            seen.add(baseFqn);
            collect(base);
          }
        }
      };
      collect(struct);
      const paramNames = new Set(parameters.slice(0, parameters.length - 1).map((x) => x.name));
      for (const badName of propNames) {
        if (paramNames.has(badName)) {
          this._report(JsiiDiagnostic.JSII_5017_POSITIONAL_KEYWORD_CONFLICT, decl, badName);
        }
      }
    });
  }

  /**
   * A type of a dependency that the public API uses must come from a peer dependency (JSII0005). This is checked
   * each time such a type is looked up, at the node of that look-up (`nodeOf`; none means no location). Duplicates
   * collapse when the diagnostics are de-duplicated.
   */
  private _checkPeerDependency(fqn: string, nodeOf?: () => any): void {
    const [assm] = fqn.split('.');
    const { projectInfo } = this.options;
    if (
      assm === this.assemblyName ||
      assm in projectInfo.peerDependencies ||
      !projectInfo.dependencyClosure.some((dep) => dep.name === assm)
    ) {
      return;
    }
    this._report(JsiiDiagnostic.JSII_0005_MISSING_PEER_DEPENDENCY, nodeOf?.(), assm, fqn);
  }

  /** The value declaration of a symbol (a class or an enum has one, an interface does not). */
  private _valueDeclarationOf(sym: any): any {
    return sym.valueDeclaration?.resolve?.(this.project);
  }

  /** A type of this assembly or of a dependency, by fqn. */
  private _dereferenceType(fqn: string): spec.Type | undefined {
    return this.types[fqn] ?? this.externalTypeByFqn.get(fqn);
  }

  private _visitProperty(psym: any, decl: any, isStatic: boolean, jsiiType: any, declaringTypeDecl: any): any {
    const { SyntaxKind } = this.ts;
    if (LOG.isTraceEnabled()) {
      this._traceMember(`Processing property: ${chalk.green(jsiiType.fqn)}#${chalk.cyan(psym.name)}`);
    }
    if (!this._validateMemberName('property', psym, decl, jsiiType, declaringTypeDecl)) {
      return undefined;
    }
    this._warnAboutReservedWords(psym.name, decl);
    const t = this._typeOfSymbolAt(psym, decl);
    const opt: { optional?: boolean } = {};
    this.typeUse = 'property type';
    const p: any = {
      locationInModule: this._locationOf(decl),
      name: psym.name,
      type: this._typeReference(t, opt, decl.type, decl.type ?? decl.name),
    };
    this.relatedNodes.set(p, decl);
    const mods = decl.modifiers ?? [];
    const hasSetter = psym.declarations?.some((h: any) => h.kind === SyntaxKind.SetAccessor);
    if (decl.kind === SyntaxKind.GetAccessor && hasSetter) {
      this._checkSeparateWriteType(psym, decl, p.type, opt.optional);
    }
    if (
      mods.some((x: any) => x.kind === SyntaxKind.ReadonlyKeyword) ||
      (decl.kind === SyntaxKind.GetAccessor && !hasSetter)
    ) {
      p.immutable = true;
    }
    if (mods.some((x: any) => x.kind === SyntaxKind.ProtectedKeyword)) {
      p.protected = true;
    }
    if (mods.some((x: any) => x.kind === SyntaxKind.AbstractKeyword)) {
      p.abstract = true;
    }
    if (isStatic) {
      p.static = true;
      if (mods.some((x: any) => x.kind === SyntaxKind.ReadonlyKeyword)) {
        p.const = true;
      }
    }
    const q =
      decl.questionToken ?? (decl.postfixToken?.kind === SyntaxKind.QuestionToken ? decl.postfixToken : undefined);
    if (q != null || opt.optional) {
      p.optional = true;
    }
    const d = this._visitMemberDocumentation(psym, decl) ?? {};
    if (decl.kind === SyntaxKind.Parameter) {
      // The documentation comment of a parameter property is its own JSDoc,
      // followed by the constructor's `@param <name>` text when there is one.
      const paramText = this._paramDocComment(psym, decl);
      const own = this._docCommentWithLinks(psym);
      const ownText = typeof own === 'string' ? own.trim() : '';
      // TypeScript 7 gives the `@param` text only when the parameter has no JSDoc of its own, with `{@link}` as plain
      // text. So the `@param` text is added here: after an own comment, after a block of only tags, or on its own
      // when it has a `{@link}`.
      const paramOnly = paramText != null && /\{@link/.test(paramText) && this._leadingJsDocBlock(decl) == null;
      if (paramText && (paramOnly || !ownText.includes(paramText.trim()))) {
        const combined = [paramOnly ? '' : ownText, paramText.trim()].filter(Boolean).join('\n');
        const { summary, remarks } = this._splitSummary(combined);
        delete d.remarks;
        if (remarks) {
          d.remarks = remarks;
        }
        d.summary = summary;
      }
    }
    if (Object.keys(d).length) {
      p.docs = d;
    }
    return this._withDefaultDocs(p);
  }

  /**
   * Report JSII_1005 when a setter's value type (or optionality) differs from the type of its getter. The setter
   * type is converted like any other type reference, so it reports its own diagnostics too.
   */
  private _checkSeparateWriteType(psym: any, getterDecl: any, getterType: any, getterOptional?: boolean): void {
    for (const handle of psym.declarations ?? []) {
      const setterDecl = handle.kind === this.ts.SyntaxKind.SetAccessor ? handle.resolve(this.project) : undefined;
      const valueTypeNode = setterDecl?.parameters?.[0]?.type;
      if (valueTypeNode == null) {
        continue;
      }
      const opt: { optional?: boolean } = {};
      this.typeUse = 'parameter type';
      const valueType = this._typeReference(
        this.checker.getTypeFromTypeNode(valueTypeNode),
        opt,
        valueTypeNode,
        valueTypeNode,
      );
      if (
        getterOptional !== opt.optional ||
        spec.describeTypeReference(getterType) !== spec.describeTypeReference(valueType)
      ) {
        this._report(JsiiDiagnostic.JSII_1005_SEPARATE_WRITE_TYPE, valueTypeNode).addRelatedInformationIf(
          this._diagnosticLocation(getterDecl.type ?? getterDecl.name),
          'The getter signature is declared here',
        );
      }
    }
  }

  private _visitParameter(prm: any): any {
    if (LOG.isTraceEnabled()) {
      this._traceMember(`Processing parameter: ${chalk.cyan(prm.name)}`);
    }
    const decl = prm.declarations?.[0]?.resolve(this.project);
    this._warnAboutReservedWords(prm.name, decl);
    const t = decl ? this._typeOfSymbolAt(prm, decl) : undefined;
    const opt: { optional?: boolean } = {};
    this.typeUse = 'parameter type';
    const p: any = { name: prm.name, type: this._typeReference(t, opt, decl?.type, decl?.type ?? decl?.name) };
    this.relatedNodes.set(p, decl);
    if (decl?.dotDotDotToken) {
      p.variadic = true;
      p.type = p.type?.collection?.elementtype ?? p.type;
    } else if (decl?.questionToken != null || decl?.initializer != null || opt.optional) {
      p.optional = true;
    }
    // A parameter's docs are its own JSDoc, then the `@param` text of the function that declares it. A constructor
    // parameter with neither takes the docs of a same-named property of a super type. TypeScript 7's doc APIs
    // inherit docs another way, so the JSDoc source text is read directly.
    if (decl != null && this._leadingJsDocBlock(decl)?.includes('@')) {
      // A parameter's own doc tags are checked too (JSII7999, JSII7001); only read when it has a tag.
      this._visitDocumentation(prm);
    }
    const inline = this._inlineJsDocText(decl);
    const tagText = this._paramDocComment(prm, decl);
    let comments = inline != null && tagText != null ? `${inline}\n${tagText}` : inline ?? tagText;
    if (comments === undefined && decl?.parent?.kind === this.ts.SyntaxKind.Constructor) {
      comments = this._inheritedCtorParamDoc(prm, decl);
    }
    if (comments) {
      const { summary, remarks } = this._splitSummary(comments);
      const docs: any = {};
      if (remarks) {
        docs.remarks = remarks;
      }
      if (summary) {
        docs.summary = summary;
      }
      if (Object.keys(docs).length) {
        p.docs = docs;
      }
    }
    return p;
  }

  /**
   * Extract the `@param <name>` description for a parameter from the JSDoc
   * block that immediately precedes its owning function declaration. Returns
   * undefined when the declaration has no JSDoc or no matching @param tag.
   */
  private _paramDocComment(prm: any, paramDecl: any): string | undefined {
    const funcDecl = paramDecl?.parent;
    const block = funcDecl ? this._leadingJsDocBlock(funcDecl) : undefined;
    if (!block) {
      return undefined;
    }
    const out: string[] = [];
    let capturing = false;
    let done = false;
    // A new `@tag` starts even MID-LINE in the TS JSDoc parser (e.g.
    // "...Lambda function. @see Permission for details." ends the @param text
    // before "@see"), except inside an inline `{@link ...}`.
    const cutInlineTag = (s: string): { text: string; cut: boolean } => {
      const m = /(?:^|[^{\S])@[A-Za-z]/.exec(s);
      if (!m) {
        return { text: s, cut: false };
      }
      const at = s.indexOf('@', m.index);
      return { text: s.slice(0, at).replace(/\s+$/, ''), cut: true };
    };
    for (const line of this._jsDocLines(block)) {
      if (done) {
        break;
      }
      if (capturing) {
        if (/^@/.test(line)) {
          break;
        }
        const { text, cut } = cutInlineTag(line);
        out.push(text);
        done = cut;
        continue;
      }
      // Accepts `@param name`, `@param [name]` and `@param [name=default]`, with an optional `{type}` prefix. The text
      // after the name is kept as written, a leading `- ` included, since main keeps it in the summary.
      const m = /^@param\s+(?:\{[^}]*\}\s+)?(?:\[([\w$]+)(?:=[^\]]*)?\]|([\w$]+))\s*(.*)$/.exec(line);
      if (m && (m[1] ?? m[2]) === prm.name) {
        capturing = true;
        const { text, cut } = cutInlineTag(m[3]);
        out.push(text);
        done = cut;
      }
    }
    if (!capturing) {
      return undefined;
    }
    const result = out.join('\n').trim();
    return result === '' ? undefined : result;
  }

  /** Source text of a declaration's file (client-side cache; no RPC). */
  private _sourceTextOf(sf: any): string {
    if (typeof sf?.text === 'string') {
      return sf.text;
    }
    let text = this._sourceTextCache.get(sf?.fileName);
    if (text === undefined) {
      try {
        text = fs.readFileSync(sf.fileName, 'utf8');
      } catch {
        text = '';
      }
      this._sourceTextCache.set(sf.fileName, text);
    }
    return text;
  }

  /** The last JSDoc block in a node's leading trivia, or undefined. */
  private _leadingJsDocBlock(node: any): string | undefined {
    const sf = node?.getSourceFile?.();
    if (!sf) {
      return undefined;
    }
    const text = this._sourceTextOf(sf);
    if (!text) {
      return undefined;
    }
    const leading = text.slice(node.pos, node.getStart(sf));
    const blocks = leading.match(/\/\*\*[\s\S]*?\*\//g);
    return blocks && blocks.length ? blocks[blocks.length - 1] : undefined;
  }

  /** Margin-stripped lines of a JSDoc block. */
  private _jsDocLines(block: string): string[] {
    return block
      .replace(/^\/\*\*/, '')
      .replace(/\*\/$/, '')
      .split('\n')
      .map((l) => l.replace(/^\s*\*?\s*/, '').replace(/\s+$/, ''));
  }

  /** Full text of an inline JSDoc block attached to a declaration, or undefined. */
  private _inlineJsDocText(decl: any): string | undefined {
    const block = decl ? this._leadingJsDocBlock(decl) : undefined;
    if (!block) {
      return undefined;
    }
    const textLines: string[] = [];
    for (const line of this._jsDocLines(block)) {
      if (/^@/.test(line)) {
        break;
      }
      textLines.push(line);
    }
    const result = textLines.join('\n').trim();
    return result === '' ? undefined : result;
  }

  /**
   * TS5 `findBaseOfDeclaration` fallback for constructor parameters: the first
   * super type (extends/implements, in source order) that has a PROPERTY named
   * like the parameter contributes that property's documentation; the search
   * stops at the first super type owning such a property even when its docs
   * are empty. Method parameters have no such fallback.
   */
  private _inheritedCtorParamDoc(prm: any, paramDecl: any): string | undefined {
    return this._inheritedPropDocFromBases(paramDecl.parent?.parent, prm.name, new Set());
  }

  /**
   * TS5 `findBaseOfDeclaration` search: the first super type (extends /
   * implements, in source order) of a class/interface declaration that has a
   * property with the given name contributes that property's documentation —
   * even when empty (the search stops there). Doc resolution for the found
   * property is itself recursive: a class element with no own JSDoc inherits
   * from ITS super types (e.g. a getter overriding an interface property).
   */
  private _inheritedPropDocFromBases(classOrIfaceDecl: any, name: string, seen: Set<string>): string | undefined {
    for (const h of classOrIfaceDecl?.heritageClauses ?? []) {
      for (const t of h.types ?? []) {
        const s = this._heritageBaseSymbol(t);
        const baseDecl = s?.declarations?.[0]?.resolve(this.project);
        const baseType = baseDecl ? this.checker.getTypeAtLocation(baseDecl) : undefined;
        const psym = baseType ? this.checker.getPropertyOfType(baseType, name) : undefined;
        if (psym) {
          return this._symbolDocTextFromSource(psym, seen);
        }
      }
    }
    return undefined;
  }

  /**
   * Documentation text of a member symbol, read from source (the tsgo doc APIs
   * return an empty comment for several of these members — one of the JSDoc
   * behaviour gaps this backend works around). A constructor parameter
   * property's docs come from an inline JSDoc on the parameter or the
   * constructor's `@param` tag; other members use their leading JSDoc. Empty
   * own docs recurse into the owner's super types.
   */
  private _symbolDocTextFromSource(psym: any, seen: Set<string>): string | undefined {
    const { SyntaxKind } = this.ts;
    const d0 = psym.declarations?.[0];
    const key = `${d0?.path}:${d0?.index}`;
    if (!d0 || seen.has(key)) {
      return undefined;
    }
    seen.add(key);
    const pd = d0.resolve(this.project);
    if (!pd) {
      return undefined;
    }
    const own =
      pd.kind === SyntaxKind.Parameter
        ? this._inlineJsDocText(pd) ?? this._paramDocComment(psym, pd)
        : this._inlineJsDocText(pd);
    if (own !== undefined) {
      return own;
    }
    const owner = pd.parent?.kind === SyntaxKind.Constructor ? pd.parent.parent : pd.parent;
    return this._inheritedPropDocFromBases(owner, psym.name, seen);
  }

  // -------------------------------------------------------------------------
  // type references (strada: _typeReference / _optionalValue)
  // -------------------------------------------------------------------------

  private _unionNodeOf(typeNode: any): any {
    const { SyntaxKind } = this.ts;
    if (!typeNode) {
      return undefined;
    }
    if (typeNode.kind === SyntaxKind.UnionType) {
      return typeNode;
    }
    if (typeNode.kind === SyntaxKind.TypeReference) {
      const s0 = this._symbolAtNodeSafe(typeNode.typeName) ?? this._aliasSymbolAt(typeNode);
      const s = s0 ? this._resolveAlias(s0) : undefined;
      const d = s?.declarations?.[0]?.resolve(this.project);
      if (d?.kind === SyntaxKind.TypeAliasDeclaration && d.type?.kind === SyntaxKind.UnionType) {
        return d.type;
      }
    }
    return undefined;
  }

  /**
   * Client-side array-type check to avoid an out-of-process `checker.isArrayType`
   * RPC on every type reference (~85k on aws-cdk-lib). `type.isTypeReference()`
   * is a local objectFlags bit; the target's symbol name (`Array`/`ReadonlyArray`
   * from a `lib.*.d.ts`) is resolved client-side after the global Array type is
   * fetched once. Verified to produce identical `.jsii` vs `checker.isArrayType`.
   */
  private _isArrayType(type: any): boolean {
    if (typeof type.isTypeReference !== 'function' || !type.isTypeReference()) {
      return false;
    }
    const target = type.getTarget?.() ?? type;
    const tsym = target?.getSymbol?.();
    const name = tsym?.name;
    if (name !== 'Array' && name !== 'ReadonlyArray') {
      return false;
    }
    // must be the built-in Array from the standard library (not a user type)
    return this._isStdlibDecl(tsym);
  }

  /** Whether the symbol's first declaration lives in a standard-library lib.*.d.ts. */
  private _isStdlibDecl(sym: any): boolean {
    return isStdlibDeclPath(sym?.declarations?.[0]?.path ?? '');
  }

  /**
   * The jsii type reference of a TypeScript type, or `undefined` for `void`.
   *
   * `typeNode` is the syntax of the type, which gives the order of union members. `declaration` is the node that jsii
   * diagnostics about the type point at: the type node of the member, or its name.
   */
  private _typeReference(type: any, optionalOut?: { optional?: boolean }, typeNode?: any, declaration?: any): any {
    const { TypeFlags } = this.ts;
    if (!type) {
      return { primitive: 'any' };
    }
    const f = type.flags;
    if (f & TypeFlags.EnumLike) {
      const enumRef = this._enumTypeReference(type);
      if (enumRef != null) {
        return enumRef;
      }
    }
    const primitive = primitiveOfFlags(f, TypeFlags);
    if (primitive != null) {
      return { primitive };
    }
    if (f & TypeFlags.Void) {
      return undefined;
    }
    if (typeof type.isTupleType === 'function' && type.isTupleType()) {
      // A tuple type has no symbol, so jsii on TypeScript 6 models it as `json`.
      this._report(JsiiDiagnostic.JSII_1999_UNSUPPORTED, declaration, { what: 'Tuple types', alternative: 'arrays' });
      return { primitive: 'json' };
    }
    if (type.isUnionType()) {
      return this._unionTypeReference(type, optionalOut, typeNode, declaration);
    }
    if (typeof type.isIntersectionType === 'function' && type.isIntersectionType()) {
      return this._intersectionTypeReference(type, declaration);
    }
    if (f & TypeFlags.Never) {
      this._report(JsiiDiagnostic.JSII_1007_NEVER_TYPE, declaration);
      return { primitive: 'any' };
    }
    const sym = type.getSymbol();
    if (!sym) {
      return this._symbolLessTypeReference(type, declaration);
    }
    if (this._isArrayType(type)) {
      return this._arrayTypeReference(type, declaration);
    }
    if (sym.name === '__type') {
      return this._withTypeUse('map element type', () => ({
        collection: { elementtype: this._mapElementType(type, sym, declaration), kind: 'map' },
      }));
    }
    if (sym.name === 'Promise') {
      return this._promiseTypeReference(type, typeNode, declaration);
    }
    const boxed = this._isStdlibDecl(sym) ? boxedPrimitive(sym.name) : undefined;
    if (boxed != null) {
      return { primitive: boxed };
    }
    return this._namedTypeReference(type, sym, declaration);
  }

  /** The reference of an enum type, or of an enum member's type through its enum. `undefined` when it is neither. */
  private _enumTypeReference(type: any): spec.NamedTypeReference | undefined {
    const s = type.getSymbol();
    for (const enumSym of s ? [s, s.getParent()] : []) {
      const fqn = enumSym && this._jsiiFqnOf(enumSym);
      if (fqn) {
        return { fqn };
      }
    }
    return undefined;
  }

  /** The fqn of a type of this assembly, or of a dependency. A dependency's type must come from a peer dependency. */
  private _jsiiFqnOf(sym: any): string | undefined {
    const ownFqn = this.typeFqnBySymbolId.get(sym.id) ?? this.strippedFqnBySymbolId.get(sym.id);
    if (ownFqn) {
      return ownFqn;
    }
    const externalFqn = this._externalFqnOf(sym);
    if (externalFqn) {
      this._checkPeerDependency(externalFqn, () => this._valueDeclarationOf(sym));
    }
    return externalFqn;
  }

  /**
   * The reference of a type without a symbol. An object type is `json`, and `Symbol` and `BigInt` are named after
   * their global types. Anything else, such as `null` or `undefined`, cannot be modeled.
   */
  private _symbolLessTypeReference(type: any, declaration: any): any {
    const { TypeFlags } = this.ts;
    if (type.flags & TypeFlags.Object) {
      return { primitive: 'json' };
    }
    if (type.flags & (TypeFlags.ESSymbolLike | TypeFlags.BigIntLike)) {
      const apparent = this.checker.getApparentType(type);
      return { fqn: this._unregisteredTypeFqn(apparent, apparent.getSymbol(), declaration) };
    }
    this._report(JsiiDiagnostic.JSII_1001_TYPE_HAS_NO_SYMBOL, declaration);
    return { primitive: 'any' };
  }

  /** The reference of an array type. An array inside an intersection has the intersection as a second type argument. */
  private _arrayTypeReference(type: any, declaration: any): any {
    const args = type.isTypeReference() ? this.checker.getTypeArguments(type) : [];
    if (args.length !== 1) {
      this._report(
        JsiiDiagnostic.JSII_1003_UNSUPPORTED_TYPE,
        declaration,
        `Array references must have exactly one type argument (found ${args.length || 'none'})`,
      );
      return { collection: { elementtype: { primitive: 'any' }, kind: 'array' } };
    }
    return this._withTypeUse('list element type', () => ({
      collection: { elementtype: this._plainTypeReference(args[0], declaration), kind: 'array' },
    }));
  }

  /** A `Promise<T>` is the reference of `T`. */
  private _promiseTypeReference(type: any, typeNode: any, declaration: any): any {
    const args = type.isTypeReference() ? this.checker.getTypeArguments(type) : [];
    if (args.length !== 1) {
      this._report(JsiiDiagnostic.JSII_1002_UNSPECIFIED_PROMISE, declaration);
      return { primitive: 'any' };
    }
    const argNode = typeNode?.kind === this.ts.SyntaxKind.TypeReference ? typeNode.typeArguments?.[0] : undefined;
    return this._plainTypeReference(args[0], declaration, argNode);
  }

  /** Run `make` with `typeUse` set to `use`, which diagnostics name as the place of the type. */
  private _withTypeUse<T>(use: string, make: () => T): T {
    const outer = this.typeUse;
    this.typeUse = use;
    try {
      return make();
    } finally {
      this.typeUse = outer;
    }
  }

  /**
   * The reference of a named type: a jsii type of this assembly or a dependency, or else a type jsii cannot use, which
   * is reported. A type parameter was already reported as JSII1006.
   */
  private _namedTypeReference(type: any, sym: any, declaration: any): any {
    const target = type.isTypeReference() ? type.getTarget() : type;
    const tsym = target.getSymbol() ?? sym;
    const fqn = this._jsiiFqnOf(tsym);
    if (fqn) {
      return { fqn };
    }
    if ((tsym.flags & this.ts.SymbolFlags.TypeParameter) === 0) {
      return { fqn: this._unregisteredTypeFqn(type, tsym, declaration) };
    }
    // shortcut: jsii on TypeScript 6 models the apparent type (the constraint); this keeps the previous approximation.
    const indexInfos = this.checker.getIndexInfosOfType(type);
    if (indexInfos.length) {
      return {
        collection: {
          elementtype: this._typeReference(indexInfos[0].valueType, undefined, undefined, declaration),
          kind: 'map',
        },
      };
    }
    return { primitive: 'any' };
  }

  /**
   * The fqn of a named type that is not a jsii type of this assembly or of a dependency. This reports why
   * (JSII3001 hidden or global type, JSII9003 no package, JSII9000 undeclared dependency, JSII3002/JSII9002 not in the
   * dependency's assembly) and returns the fqn main writes. Only reached for such types, so the requests it makes
   * (the type's fully qualified name) are not made for valid code.
   */
  private _unregisteredTypeFqn(type: any, sym: any, declaration: any): string {
    const typeHandle = sym.valueDeclaration ?? sym.declarations?.[0];
    const typeDecl = typeHandle?.resolve(this.project);
    const related = (d: JsiiDiagnostic) =>
      d.addRelatedInformationIf(this._diagnosticLocation(typeDecl), 'The referenced type is declared here');
    const reportInternal = () => {
      const isThisType =
        this.checker.typeToTypeNode(type, declaration?.parent, 0)?.kind === this.ts.SyntaxKind.ThisKeyword;
      related(
        this._report(JsiiDiagnostic.JSII_3001_EXPOSED_INTERNAL_TYPE, declaration, sym.name, isThisType, this.typeUse),
      );
    };
    let hasError = false;
    if (this._isPrivateType(sym) || this._isInternal(sym)) {
      reportInternal();
      hasError = true;
    }
    const tsName: string = this.exportedUnderOwnName.has(sym.id)
      ? this._fullyQualifiedName(sym)
      : this.checker.getFullyQualifiedName(sym);
    const groups = /^"([^"]+)"\.(.*)$/.exec(tsName);
    if (!groups) {
      if (!hasError) {
        reportInternal();
      }
      return tsName;
    }
    const [, modulePath, typeName] = groups;
    const pkg = this._findPackageInfo(modulePath);
    if (!pkg) {
      if (!hasError) {
        related(this._report(JsiiDiagnostic.JSII_9003_UNRESOLVEABLE_MODULE, declaration, modulePath));
      }
      return `unknown.${typeName}`;
    }
    const fallbackFqn = `${pkg.name}.${typeName}`;
    if (pkg.name === this.assemblyName) {
      return fallbackFqn;
    }
    if (!this.options.projectInfo.dependencyClosure.some((d) => d.name === pkg.name)) {
      this._report(JsiiDiagnostic.JSII_9000_UNKNOWN_MODULE, declaration, pkg.name);
      return fallbackFqn;
    }
    // As in main, the type is looked up in the dependency's assembly at its value declaration (an interface has none):
    // JSII0005 when the dependency is not a peer dependency, then JSII9002 since the type is not there.
    const valueDecl = this._valueDeclarationOf(sym);
    this._checkPeerDependency(fallbackFqn, () => valueDecl);
    this._report(JsiiDiagnostic.JSII_9002_UNRESOLVEABLE_TYPE, valueDecl, fallbackFqn);
    if (!hasError) {
      related(
        this._report(
          JsiiDiagnostic.JSII_3002_USE_OF_UNEXPORTED_FOREIGN_TYPE,
          declaration,
          fallbackFqn,
          this.typeUse,
          pkg,
        ),
      );
    }
    return fallbackFqn;
  }

  /** Whether a type is hidden: private (see `_isPrivateType`), `@internal`, underscored or `@jsii ignore`d. */
  private _isHiddenType(sym: any): boolean {
    return this._isPrivateType(sym) || this._isInternal(sym);
  }

  /**
   * Whether a symbol is private: a `#name`, a type declaration without an `export` modifier (or in an exported ambient
   * module), or a `private` member.
   */
  private _isPrivateType(sym: any): boolean {
    const { SyntaxKind } = this.ts;
    if (sym.name.startsWith('#')) {
      return true;
    }
    if (this.exportedUnderOwnName.has(sym.id)) {
      return false;
    }
    const typeKinds = [SyntaxKind.ClassDeclaration, SyntaxKind.InterfaceDeclaration, SyntaxKind.EnumDeclaration];
    const hasModifier = (node: any, kind: number) => (node?.modifiers ?? []).some((m: any) => m.kind === kind);
    const valueDecl = sym.valueDeclaration;
    if (!sym.name.startsWith('__') && (valueDecl == null || typeKinds.includes(valueDecl.kind))) {
      return !(sym.declarations ?? []).some((handle: any) => {
        const decl = handle.resolve(this.project);
        if (hasModifier(decl, SyntaxKind.ExportKeyword)) {
          return true;
        }
        // Nested classes from project references: an exported ambient module
        const moduleDecl = decl?.parent?.kind === SyntaxKind.ModuleBlock ? decl.parent.parent : undefined;
        return hasModifier(moduleDecl, SyntaxKind.DeclareKeyword) && hasModifier(moduleDecl, SyntaxKind.ExportKeyword);
      });
    }
    const decl = (valueDecl ?? sym.declarations?.[0])?.resolve(this.project);
    return hasModifier(decl, SyntaxKind.PrivateKeyword);
  }

  /** The package.json of the package that contains `dir`. */
  private _findPackageInfo(dir: string): any {
    if (!this.packageInfoCache.has(dir)) {
      const file = path.join(dir, 'package.json');
      const parent = path.dirname(dir);
      this.packageInfoCache.set(
        dir,
        fs.existsSync(file)
          ? JSON.parse(fs.readFileSync(file, 'utf-8'))
          : parent === dir
          ? undefined
          : this._findPackageInfo(parent),
      );
    }
    return this.packageInfoCache.get(dir);
  }

  /**
   * The jsii type reference for a type where jsii expects a plain one (array and map elements, the type of a
   * promise), so `undefined` in it is a JSII_3999 error rather than an optional value.
   */
  private _plainTypeReference(type: any, declaration: any, typeNode?: any): any {
    const opt: { optional?: boolean } = {};
    const ref = this._typeReference(type, opt, typeNode, declaration);
    if (opt.optional) {
      this._report(
        JsiiDiagnostic.JSII_3999_INCOHERENT_TYPE_MODEL,
        declaration,
        'Encountered optional value in location where a plain type reference is expected',
      );
    }
    return ref;
  }

  /**
   * The element type of an anonymous object type modeled as a map: its string index type, or
   * the value type of a lone template-literal index signature. Anything else is a JSII_1003 error.
   */
  private _mapElementType(type: any, sym: any, declaration: any): any {
    const { SyntaxKind } = this.ts;
    const stringIndexType = type.getStringIndexType();
    if (stringIndexType) {
      return this._plainTypeReference(stringIndexType, declaration);
    }
    const typeDecl = sym.declarations?.[0]?.resolve(this.project);
    const member =
      typeDecl?.kind === SyntaxKind.TypeLiteral && typeDecl.members.length === 1 ? typeDecl.members[0] : undefined;
    if (
      member?.kind === SyntaxKind.IndexSignature &&
      member.parameters[0]?.type?.kind === SyntaxKind.TemplateLiteralType
    ) {
      return this._plainTypeReference(this.checker.getTypeFromTypeNode(member.type), member.type, member.type);
    }
    this._report(JsiiDiagnostic.JSII_1003_UNSUPPORTED_TYPE, declaration, 'Only string-indexed map types are supported');
    return { primitive: 'any' };
  }

  private _unionTypeReference(type: any, optionalOut?: { optional?: boolean }, typeNode?: any, declaration?: any): any {
    const { TypeFlags } = this.ts;
    const all = type.getTypes();
    const parts = all.filter((t: any) => !(t.flags & (TypeFlags.Undefined | TypeFlags.Null)));
    if (optionalOut && parts.length !== all.length) {
      optionalOut.optional = true;
    }
    const un = this._unionNodeOf(typeNode);
    if (un) {
      const refs: any[] = [];
      const seen = new Set<string>();
      const pushFlat = (r: any): void => {
        if (!r) {
          return;
        }
        if (r.union) {
          for (const inner of r.union.types) {
            pushFlat(inner);
          }
          return;
        }
        const key = JSON.stringify(r);
        if (!seen.has(key)) {
          seen.add(key);
          refs.push(r);
        }
      };
      // The types of all members of the union, in one request unless `_prefetchUnionMemberTypes` read them already.
      const memberNodes: any[] = [...un.types];
      this.checker.getTypeFromTypeNode.readAhead(memberNodes.map((tn) => [tn]));
      const memberTypes: any[] = memberNodes.map((tn) => this.checker.getTypeFromTypeNode(tn));
      for (const [i, tn] of memberNodes.entries()) {
        const tt = memberTypes[i];
        if (tt && tt.flags & (TypeFlags.Undefined | TypeFlags.Null)) {
          if (optionalOut) {
            optionalOut.optional = true;
          }
          continue;
        }
        pushFlat(this._typeReference(tt, optionalOut, tn, declaration));
      }
      if (refs.length === 1) {
        return refs[0];
      }
      if (refs.length > 1) {
        return { union: { types: refs.sort(compareUnionMembers) } };
      }
    }
    const refs: any[] = [];
    const seen = new Set<string>();
    for (const p of parts) {
      const r = this._typeReference(p, optionalOut, undefined, declaration);
      const key = JSON.stringify(r);
      if (r && !seen.has(key)) {
        seen.add(key);
        refs.push(r);
      }
    }
    if (refs.length === 1) {
      return refs[0];
    }
    return { union: { types: refs.sort(compareUnionMembers) } };
  }

  /**
   * Build an intersection type reference (`A & B`), e.g. jsii models
   * `IFooRef & IGrantable` as `{ intersection: { types: [...] } }`. Mirrors
   * strada's `type.isIntersection()` branch: each constituent is turned into a
   * type reference, deduplicated.
   */
  private _intersectionTypeReference(type: any, declaration?: any): any {
    const refs: any[] = [];
    const seen = new Set<string>();
    // The types of the apparent type of the intersection, which carry the intersection as `this` type argument.
    for (const t of this.checker.getApparentType(type).getTypes()) {
      const r = this._typeReference(t, undefined, undefined, declaration);
      if (!r) {
        continue;
      }
      const key = JSON.stringify(r);
      if (!seen.has(key)) {
        seen.add(key);
        refs.push(r);
      }
    }
    if (refs.length === 1) {
      return refs[0];
    }
    this.usedFeatures.add('intersection-types');
    const ref = { intersection: { types: refs } };
    this._validateIntersectionType(ref, declaration);
    return ref;
  }

  /**
   * Checked once all types are known: an intersection may only combine behavioral
   * interfaces (JSII1008), and members they share must be declared the same way (JSII1011).
   */
  private _validateIntersectionType(ref: spec.IntersectionTypeReference, declaration: any): void {
    this._defer(() => {
      const elementTypes = ref.intersection.types
        .filter(spec.isNamedTypeReference)
        .map((t) => this._dereferenceType(t.fqn))
        .filter((t): t is spec.Type => t != null);
      // Nothing is checked when no element is a known named type.
      if (elementTypes.length === 0) {
        return;
      }
      const resolvedFqns = new Set(elementTypes.map((t) => t.fqn));
      const unresolved = [...new Set(ref.intersection.types.map(typeReferenceToString))].filter(
        (x) => !resolvedFqns.has(x),
      );
      if (unresolved.length > 0) {
        this._report(JsiiDiagnostic.JSII_1008_ONLY_INTERFACE_INTERSECTION, declaration, unresolved.join(', '));
      }
      const nonBehavioral = elementTypes.filter((t) => !isBehavioralInterfaceType(t));
      if (nonBehavioral.length > 0) {
        this._report(
          JsiiDiagnostic.JSII_1008_ONLY_INTERFACE_INTERSECTION,
          declaration,
          nonBehavioral.map((t) => t.fqn).join(', '),
        );
      }

      const interfaces = elementTypes.filter(isBehavioralInterfaceType);
      const allProps = new Set(interfaces.flatMap((int) => [...this._allInterfaceMembers(int, 'properties')]));
      const allMethods = new Set(interfaces.flatMap((int) => [...this._allInterfaceMembers(int, 'methods')]));
      for (let i = 1; i < interfaces.length; i++) {
        const int0 = interfaces[0];
        const int1 = interfaces[i];
        for (const prop of allProps) {
          const diff = comparePropForIntersection(
            int0.properties?.find((p) => p.name === prop),
            int1.properties?.find((p) => p.name === prop),
          );
          if (diff) {
            this._report(
              JsiiDiagnostic.JSII_1011_INTERSECTION_MEMBER_DIFFERENT,
              declaration,
              prop,
              int0.name,
              diff[0],
              int1.name,
              diff[1],
            );
          }
        }
        for (const meth of allMethods) {
          const diff = compareMethodForIntersection(
            int0.methods?.find((m) => m.name === meth),
            int1.methods?.find((m) => m.name === meth),
          );
          if (diff) {
            this._report(
              JsiiDiagnostic.JSII_1011_INTERSECTION_MEMBER_DIFFERENT,
              declaration,
              meth,
              int0.name,
              diff[0],
              int1.name,
              diff[1],
            );
          }
        }
      }
    });
  }

  /** The names of the properties or methods of an interface and its base interfaces. */
  private _allInterfaceMembers(root: spec.InterfaceType, kind: 'properties' | 'methods'): Set<string> {
    const names = new Set<string>();
    const recurse = (int: spec.InterfaceType) => {
      for (const member of int[kind] ?? []) {
        names.add(member.name);
      }
      for (const baseFqn of int.interfaces ?? []) {
        const base = this._dereferenceType(baseFqn);
        if (base != null && spec.isInterfaceType(base)) {
          recurse(base);
        }
      }
    };
    recurse(root);
    return names;
  }

  /**
   * Intersection types may only be used as inputs (JSII1009). Constructor
   * and method parameters are inputs; properties and method return types are outputs, and so are the properties of
   * the structs they reference.
   */
  private _validateTypesAgainstPositions(): void {
    const validatedFqns = { in: new Set<string>(), out: new Set<string>() };
    const validateRefFor = (dir: 'in' | 'out', typeRef: spec.TypeReference, reason: string): void => {
      visitTypeReference(typeRef, {
        named: (ref) => {
          // Named types are only validated once for every direction
          if (validatedFqns[dir].has(ref.fqn)) {
            return;
          }
          validatedFqns[dir].add(ref.fqn);
          this._checkPeerDependency(ref.fqn);
          const type = this._dereferenceType(ref.fqn);
          if (type != null && isDataType(type)) {
            for (const prop of type.properties ?? []) {
              validateRefFor(dir, prop.type, `type of property ${type.name}.${prop.name}, ${reason}`);
            }
          }
        },
        primitive: () => {},
        collection: (ref) => validateRefFor(dir, ref.collection.elementtype, reason),
        union: (ref) => {
          for (const t of ref.union.types) {
            validateRefFor(dir, t, reason);
          }
        },
        intersection: (ref) => {
          if (dir === 'out') {
            this._diagnostics.push(JsiiDiagnostic.JSII_1009_INTERSECTION_ONLY_INPUT.createDetached(reason));
          }
          for (const t of ref.intersection.types) {
            validateRefFor(dir, t, reason);
          }
        },
      });
    };

    for (const type of Object.values(this.types)) {
      if (spec.isClassType(type)) {
        for (const ctorParam of type.initializer?.parameters ?? []) {
          validateRefFor('in', ctorParam.type, `a constructor parameter of ${type.name}`);
        }
      }
      if (spec.isClassType(type) || isBehavioralInterfaceType(type)) {
        for (const property of type.properties ?? []) {
          validateRefFor('out', property.type, `type of property ${type.name}.${property.name}`);
        }
        for (const method of type.methods ?? []) {
          for (const param of method.parameters ?? []) {
            validateRefFor('in', param.type, `a parameter of method ${type.name}.${method.name}()`);
          }
          if (method.returns) {
            validateRefFor('out', method.returns.type, `return type of method ${type.name}.${method.name}()`);
          }
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // documentation (strada: _visitDocumentation)
  // -------------------------------------------------------------------------

  /**
   * Every `@param` of a method's docs must name one of its parameters (JSII7000).
   */
  private _validateReferencedDocParams(msym: any, decl: any, method: spec.Method): void {
    const actualNames = new Set((method.parameters ?? []).map((p) => p.name));
    for (const tag of this._jsDocTags(msym)) {
      if (tag.name !== 'param') {
        continue;
      }
      const text: string = typeof tag.text === 'string' ? tag.text : (tag.text ?? []).map((p: any) => p.text).join('');
      const param = text.split(' ')[0];
      if (!actualNames.has(param)) {
        this._report(JsiiDiagnostic.JSII_7000_NON_EXISTENT_PARAMETER, decl, method, param);
      }
    }
  }

  /**
   * The JSDoc tag `@<name>` of a declaration, as a node for a diagnostic: from its `@` to the next tag or the end of
   * the comment, like TypeScript's tag nodes. Read from the source text; no request.
   */
  private _jsDocTagNode(decl: any, name: string): any {
    const sf = decl?.getSourceFile?.();
    if (sf == null) {
      return undefined;
    }
    const text = this._sourceTextOf(sf);
    const leading = text.slice(decl.pos, decl.getStart(sf));
    const blockStart = leading.lastIndexOf('/**');
    const blockEnd = blockStart < 0 ? -1 : leading.indexOf('*/', blockStart);
    if (blockStart < 0 || blockEnd < 0) {
      return undefined;
    }
    const block = leading.slice(blockStart, blockEnd);
    const m = new RegExp(`(^/\\*\\*|\\n)[\\s*]*(@${name})(?![\\w-])`).exec(block);
    if (m == null) {
      return undefined;
    }
    const start = m.index + m[0].length - m[2].length;
    const next = /\n[\s*]*@/.exec(block.slice(start));
    const end = next != null ? start + next.index + next[0].length - 1 : block.length;
    const offset = decl.pos + blockStart;
    return { getSourceFile: () => sf, getStart: () => offset + start, end: offset + end };
  }

  /**
   * The tags after an `@example` that jsii does not know (a decorator in the example
   * code, such as `@decorator`) are put back in the example, on a line of their own, as written in the source.
   */
  private _reabsorbExampleTags(tags: any[], sym: any): any[] {
    const recognized = new Set([
      'param',
      'default',
      'defaultValue',
      'deprecated',
      'returns',
      'return',
      'stable',
      'experimental',
      'see',
      'subclassable',
      'example',
      'stability',
      'struct',
      'jsii',
    ]);
    const result: any[] = [];
    let sourceTags: string[] | undefined;
    for (const [index, tag] of tags.entries()) {
      const previous = result[result.length - 1];
      if (previous?.name !== 'example' || recognized.has(tag.name)) {
        result.push(tag);
        continue;
      }
      // The tag's text has lost the whitespace between the tag name and its body: take it from the source.
      sourceTags ??= this._jsDocTagSources(sym);
      const source = sourceTags.length === tags.length ? sourceTags[index] : undefined;
      // The source text keeps its `{@link}` tags as written; the tag texts get them rendered (see `renderTagLinks`).
      const body = renderTagLinks(typeof tag.text === 'string' ? tag.text : '');
      const text =
        source != null && new RegExp(`^@${tag.name}(?![\\w-])`).test(source)
          ? source.replace(/\r?\n[ \t]*\* ?/g, '\n').trimEnd()
          : `@${tag.name}${body && !body.startsWith('(') ? '\n' : ''}${body}`;
      const example = previous.renderedText ?? renderTagLinks(typeof previous.text === 'string' ? previous.text : '');
      result[result.length - 1] = { ...previous, renderedText: `${example}${example ? '\n' : ''}${text}` };
    }
    return result;
  }

  /**
   * The source text of each tag of the JSDoc block of `sym`'s first declaration, from its `@` to the next tag. Like
   * TypeScript, a tag starts at an `@` at the start of a line or after whitespace.
   */
  private _jsDocTagSources(sym: any): string[] {
    const decl = sym.declarations?.[0]?.resolve(this.project);
    const block = decl ? this._leadingJsDocBlock(decl) : undefined;
    if (block == null) {
      return [];
    }
    const inner = block.slice(3, -2);
    const starts = [...inner.matchAll(/(?:^[ \t]*|\n[ \t]*(?:\*[ \t]*)?|[ \t]+)(?=@)/g)];
    return starts.map((m, i) => inner.slice(m.index + m[0].length, starts[i + 1]?.index ?? inner.length));
  }

  /**
   * `diagnose`: report the problems of the docs (JSII7999, JSII7001), which is wanted for the symbol being visited
   * but not when its docs are only read for documentation inheritance.
   */
  private _visitDocumentation(sym: any, diagnose = true): any | undefined {
    const summaryRaw = this._docCommentWithLinks(sym);
    const docs: any = {};
    if (summaryRaw) {
      const text = typeof summaryRaw === 'string' ? summaryRaw.trim() : String(summaryRaw).trim();
      const { summary, remarks } = this._splitSummary(text);
      if (remarks) {
        docs.remarks = remarks;
      }
      docs.summary = summary;
    }
    const tagValues = docTagValues(this._reabsorbExampleTags(this._jsDocTags(sym), sym));
    // `@struct` is a hint for the datatype detection, not documentation.
    if (takeTag(tagValues, 'struct') !== undefined && diagnose) {
      this._checkStructHint(sym);
    }
    if (diagnose) {
      this._checkStructDirective(sym);
    }
    const docDiagnostics = readDocTags(docs, tagValues);
    if (diagnose && docDiagnostics.length > 0) {
      const decl = (sym.valueDeclaration ?? sym.declarations?.[0])?.resolve(this.project);
      for (const message of docDiagnostics) {
        this._report(JsiiDiagnostic.JSII_7999_DOCUMENTATION_ERROR, decl, message);
      }
    }
    if (tagValues.size > 0) {
      docs.custom = {};
      for (const [key, value] of tagValues.entries()) {
        // A key without a value would be stripped from the assembly.
        docs.custom[key] = value === '' ? 'true' : value;
      }
    }
    return Object.keys(docs).length ? docs : undefined;
  }

  /**
   * JSII7001 when `@struct` is on a declaration that is not an interface: once at the hint of each overload or merged
   * declaration that has one, or at the primary declaration when the hint is on none of them.
   */
  private _checkStructHint(sym: any): void {
    const decl = (sym.valueDeclaration ?? sym.declarations?.[0])?.resolve(this.project);
    if (decl == null || decl.kind === this.ts.SyntaxKind.InterfaceDeclaration) {
      return;
    }
    const annotated = declarationsOf(sym, decl, this.project).filter((d) => this._jsDocTagNode(d, 'struct') != null);
    for (const d of annotated.length > 0 ? annotated : [decl]) {
      this._report(
        JsiiDiagnostic.JSII_7001_ILLEGAL_HINT,
        this._jsDocTagNode(d, 'struct'),
        'struct',
        'interfaces with only readonly properties',
      ).addRelatedInformationIf(
        this._diagnosticLocation(this._nameOrDeclaration(d)),
        'The annotated declaration is here',
      );
    }
  }

  /**
   * JSII7001 when the `@jsii struct` directive is on a declaration that is not an interface, at the directive of each
   * overload or merged declaration that has one. On an interface, the directive works like the `@struct` hint (see
   * `_visitInterface`). Reading the directives of every declaration also reports their unknown directives (JSII2999).
   */
  private _checkStructDirective(sym: any): void {
    if (!this._hasJsiiTag(sym)) {
      return;
    }
    const decl = (sym.valueDeclaration ?? sym.declarations?.[0])?.resolve(this.project);
    if (decl == null) {
      return;
    }
    for (const d of declarationsOf(sym, decl, this.project)) {
      const directive = this._structDirectiveNode(d);
      if (directive != null && decl.kind !== this.ts.SyntaxKind.InterfaceDeclaration) {
        this._report(
          JsiiDiagnostic.JSII_7001_ILLEGAL_HINT,
          directive,
          'jsii struct',
          'interfaces with only readonly properties',
        ).addRelatedInformationIf(
          this._diagnosticLocation(this._nameOrDeclaration(d)),
          'The annotated declaration is here',
        );
      }
    }
  }

  /** Whether a symbol has a `@jsii` tag. The cached tags say so without reading the declaration's directives. */
  private _hasJsiiTag(sym: any): boolean {
    return this._jsDocTags(sym).some((t: any) => t.name === 'jsii');
  }

  /** The `@jsii struct` directive on a declaration, as a node to report at, or `undefined` when it has none. */
  private _structDirectiveNode(decl: any): any {
    const directive = this._directivesOf(decl).struct;
    if (directive == null) {
      return undefined;
    }
    const sf = decl.getSourceFile();
    return { getSourceFile: () => sf, getStart: () => directive.pos, end: directive.end };
  }

  // Exact port of jsii's summary/remarks split (src/docs.ts splitSummary /
  // summaryLine / endWithPeriod / noNewlines / uberTrim); the regex constants
  // are declared at the top of the class (member-ordering).
  private _splitSummary(docBlock: string): { summary?: string; remarks?: string } {
    return splitSummary(docBlock);
  }

  private _withDefaultDocs(obj: any): any {
    if (!this.currentStability) {
      return obj;
    }
    if (!obj.docs) {
      obj.docs = { stability: this.currentStability };
    } else if (!obj.docs.stability) {
      obj.docs.stability = this.currentStability;
    }
    return obj;
  }

  private _locationOf(decl: any): spec.SourceLocation {
    const sf = decl.getSourceFile();
    const { line } = sf.getLineAndCharacterOfPosition(decl.getStart(sf));
    // The file name is decoded and made relative once per source file, not once per location.
    let filename = this._relativeFileNames.get(sf);
    if (filename == null) {
      filename = path.relative(this.root, sf.fileName);
      this._relativeFileNames.set(sf, filename);
    }
    return { filename, line: line + 1 };
  }

  /**
   * Report a jsii diagnostic, pointing at `node` (or at no location when
   * `node` is undefined). Pass the name node where one exists. Returns the
   * diagnostic so that related information can be added to it.
   */
  private _report<T extends DiagnosticMessageFormatter>(
    code: Code<T>,
    node: any | undefined,
    ...args: Parameters<T>
  ): JsiiDiagnostic {
    const diagnostic = this._createDiagnostic(code, node, ...args);
    this._diagnostics.push(diagnostic);
    return diagnostic;
  }

  /** The diagnostic `_report` reports, with inline suppressions applied, without reporting it. */
  private _createDiagnostic<T extends DiagnosticMessageFormatter>(
    code: Code<T>,
    node: any | undefined,
    ...args: Parameters<T>
  ): JsiiDiagnostic {
    const diagnostic = code.create(this._diagnosticLocation(node), ...args);
    const suppression =
      diagnostic.category === DiagnosticCategory.Warning ? this._suppressionOf(node, diagnostic.jsiiCode) : undefined;
    if (suppression != null) {
      suppressInline(diagnostic);
      this.suppressionOfDiagnostic.set(diagnostic, suppression);
    }
    if (node != null) {
      this.nodeOfDiagnostic.set(diagnostic, node);
    }
    return diagnostic;
  }

  /** The source range of `node`, for use as a related-information location. */
  private _diagnosticLocation(node: any | undefined): DiagnosticLocation | undefined {
    const sf = node?.getSourceFile?.();
    if (sf == null) {
      return undefined;
    }
    const start: number = node.getStart(sf);
    const program = this.program;
    return {
      file: new DiagnosticLocationFile(sf.fileName, this._sourceTextOf(sf)),
      start,
      length: node.end - start,
      // Asked only for related information, so a diagnostic without any makes no request.
      get isDefaultLibrary() {
        return program.isSourceFileDefaultLibrary(sf) as boolean;
      },
    };
  }

  /** The name node of a declaration, or the declaration itself when it has none. */
  private _nameOrDeclaration(decl: any): any {
    return decl?.name ?? decl;
  }

  private _warnAboutReservedWords(name: string, decl: any) {
    const reservingLanguages = isReservedName(name);
    if (reservingLanguages) {
      // A parameter property is visited as a parameter and as a property, at the same node. The warning is
      // reported once, as the compiler drops a duplicate diagnostic (same node and message).
      const node = this._nameOrDeclaration(decl);
      const location = this._diagnosticLocation(node);
      const key = location && `${location.file.fileName}:${location.start}:${name}`;
      if (key != null && this.reservedWordReports.has(key)) {
        return;
      }
      if (key != null) {
        this.reservedWordReports.add(key);
      }
      this._report(JsiiDiagnostic.JSII_5018_RESERVED_WORD, node, name, reservingLanguages);
    }
  }

  // -------------------------------------------------------------------------
  // assembly header assembly (strada: emit() tail)
  // -------------------------------------------------------------------------

  private _buildAssembly(): spec.Assembly {
    const info = this.options.projectInfo;
    // The assembly's header fields come from the project info.
    const jsiiVersion = info.jsiiVersionFormat === 'short' ? SHORT_VERSION : VERSION;

    const docs =
      info.stability || info.deprecated
        ? {
            ...(info.deprecated ? { deprecated: info.deprecated } : {}),
            ...(info.stability ? { stability: info.stability } : {}),
          }
        : undefined;

    const assembly: any = {
      schema: spec.SchemaVersion.LATEST,
      name: this.assemblyName,
      version: info.version,
      description: info.description ?? this.assemblyName,
      license: info.license,
      keywords: info.keywords && Array.from(info.keywords),
      homepage: info.homepage ?? info.repository.url,
      author: info.author,
      contributors: info.contributors && [...info.contributors],
      repository: info.repository,
      dependencies: noEmptyDict({ ...info.dependencies, ...info.peerDependencies }),
      dependencyClosure: noEmptyDict(toDependencyClosure(info.dependencyClosure)),
      bundled: info.bundleDependencies,
      types: this.types,
      ...(Object.keys(this.submodules).length ? { submodules: this.submodules } : {}),
      usedFeatures: this._finalizeInheritance(),
      targets: info.targets as spec.Assembly['targets'],
      metadata: {
        ...info.metadata,
        // Consumers use these to map a symbolId in the outDir to one in the rootDir. They are made relative to the
        // package root, so no absolute path gets into the assembly and breaks consumers' reproducibility checks.
        ...(this.options.tscRootDir != null
          ? { tscRootDir: normalizeConfigPath(this.options.projectRoot, this.options.tscRootDir) }
          : {}),
        ...(this.options.tscOutDir != null
          ? { tscOutDir: normalizeConfigPath(this.options.projectRoot, this.options.tscOutDir) }
          : {}),
      },
      ...(docs ? { docs } : {}),
      ...(this.options.readme ? { readme: this.options.readme } : {}),
      jsiiVersion,
      bin: info.bin,
    };
    return assembly as spec.Assembly;
  }
}

/** The values of TypeScript's `InternalSymbolName`. */
const TS_INTERNAL_SYMBOL_NAMES = new Set([
  '__call',
  '__constructor',
  '__new',
  '__index',
  '__export',
  '__global',
  '__missing',
  '__type',
  '__object',
  '__jsxAttributes',
  '__class',
  '__function',
  '__computed',
  '__resolving__',
  'export=',
  'default',
  'this',
  '__instantiationExpression',
  '__importAttributes',
]);

/** Member names that conflict with synthetic declarations in some languages. */
const PROHIBITED_MEMBER_NAMES = ['build', 'equals', 'hashcode'];

/** Whether a member name is one of `PROHIBITED_MEMBER_NAMES`, in any casing. */
function isProhibitedMemberName(name: string) {
  return PROHIBITED_MEMBER_NAMES.includes(name.toLowerCase());
}

/** The members of a type by name; a method wins over a property of the same name. */
function typeMembers(jsiiType: spec.InterfaceType | spec.ClassType): Record<string, spec.Property | spec.Method> {
  const ret: Record<string, spec.Property | spec.Method> = {};
  for (const prop of jsiiType.properties ?? []) {
    ret[prop.name] = prop;
  }
  for (const method of jsiiType.methods ?? []) {
    ret[method.name ?? ''] = method;
  }
  return ret;
}

/** Whether an interface member re-declares a base member with exactly the same shape. */
function isIdenticalRedeclaration(
  member: spec.Property | spec.Method,
  baseMember: spec.Property | spec.Method,
): boolean {
  // Not `spec.isMethod`: it only tells methods from initializers and is true for properties too.
  if (!spec.isProperty(member) && !spec.isProperty(baseMember)) {
    const params = member.parameters ?? [];
    const baseParams = baseMember.parameters ?? [];
    return (
      !!member.static === !!baseMember.static &&
      !!member.async === !!baseMember.async &&
      deepEqual(member.returns, baseMember.returns) &&
      params.length === baseParams.length &&
      params.every(
        (param, i) =>
          deepEqual(param.type, baseParams[i].type) &&
          !!param.optional === !!baseParams[i].optional &&
          !!param.variadic === !!baseParams[i].variadic,
      )
    );
  }
  if (spec.isProperty(member) && spec.isProperty(baseMember)) {
    return (
      !!member.static === !!baseMember.static &&
      !!member.optional === !!baseMember.optional &&
      !!member.immutable === !!baseMember.immutable &&
      deepEqual(member.type, baseMember.type)
    );
  }
  return false;
}

function containsIntersection(type: spec.TypeReference): boolean {
  if (spec.isIntersectionTypeReference(type)) {
    return true;
  }
  if (spec.isUnionTypeReference(type)) {
    return type.union.types.some(containsIntersection);
  }
  if (spec.isCollectionTypeReference(type)) {
    return containsIntersection(type.collection.elementtype);
  }
  return false;
}

function comparePropForIntersection(
  a: spec.Property | undefined,
  b: spec.Property | undefined,
): [string, string] | undefined {
  if (!a || !b) {
    return undefined;
  }
  if (!typeReferenceEqual(a.type, b.type)) {
    return [typeReferenceToString(a.type), typeReferenceToString(b.type)];
  }
  return (
    cmpDesc(a.static, b.static, (s) => (s ? 'static' : 'instance member')) ??
    cmpDesc(a.optional, b.optional, (o) => (o ? 'optional' : 'required')) ??
    cmpDesc(a.abstract, b.abstract, (s) => (s ? 'abstract' : 'concrete'))
  );
}

function compareMethodForIntersection(
  a: spec.Method | undefined,
  b: spec.Method | undefined,
): [string, string] | undefined {
  if (!a || !b) {
    return undefined;
  }
  if (a.returns && b.returns) {
    if (!typeReferenceEqual(a.returns.type, b.returns.type)) {
      return [typeReferenceToString(a.returns.type), typeReferenceToString(b.returns.type)];
    }
    const x = cmpDesc(a.returns.optional, b.returns.optional, (o) =>
      o ? 'return type optional' : 'return type required',
    );
    if (x) {
      return x;
    }
  }
  const paramsA = a.parameters ?? [];
  const paramsB = b.parameters ?? [];
  if (paramsA.length !== paramsB.length) {
    return [`${paramsA.length} parameters`, `${paramsB.length} parameters`];
  }
  for (let i = 0; i < paramsA.length; i++) {
    const p1 = paramsA[i];
    const p2 = paramsB[i];
    if (!typeReferenceEqual(p1.type, p2.type)) {
      return [typeReferenceToString(p1.type), typeReferenceToString(p2.type)];
    }
    const x =
      cmpDesc(p1.optional, p2.optional, (o) => (o ? `parameter ${i + 1} optional` : `parameter ${i + 1} required`)) ??
      cmpDesc(p1.variadic, p2.variadic, (v) => (v ? `parameter ${i + 1} variadic` : `parameter ${i + 1} not variadic`));
    if (x) {
      return x;
    }
  }
  return (
    cmpDesc(a.abstract, b.abstract, (s) => (s ? 'abstract' : 'concrete')) ??
    cmpDesc(a.async, b.async, (s) => (s ? 'async' : 'not async')) ??
    cmpDesc(a.protected, b.protected, (p) => (p ? 'protected' : 'public')) ??
    cmpDesc(a.variadic, b.variadic, (v) => (v ? 'variadic' : 'non-variadic')) ??
    cmpDesc(a.static, b.static, (s) => (s ? 'static' : 'instance member'))
  );
}

function cmpDesc<T>(a: T, b: T, desc: (x: T) => string): [string, string] | undefined {
  const desc1 = desc(a);
  const desc2 = desc(b);
  return desc1 !== desc2 ? [desc1, desc2] : undefined;
}

/** The record, or `undefined` when it is empty, so that an empty record is left out of the assembly. */
function noEmptyDict<T extends Record<string, unknown>>(xs: T): T | undefined {
  return Object.keys(xs).length === 0 ? undefined : xs;
}

/**
 * The `dependencyClosure` of the assembly: for each assembly in the closure,
 * only its `targets` and its `submodules` without readme and locationInModule.
 */
function toDependencyClosure(assemblies: readonly spec.Assembly[]): Record<string, spec.DependencyConfiguration> {
  const result: Record<string, spec.DependencyConfiguration> = {};
  for (const assembly of assemblies) {
    if (!assembly.targets) {
      continue;
    }
    const submodules =
      assembly.submodules &&
      Object.fromEntries(Object.entries(assembly.submodules).map(([fqn, { targets }]) => [fqn, { targets }]));
    result[assembly.name] = { submodules, targets: assembly.targets };
  }
  return result;
}

// ---------------------------------------------------------------------------
// Pure helpers (exported for unit tests)
// ---------------------------------------------------------------------------

/**
 * Whether a name denotes a
 * behavioral interface when it starts with `I` and the second character is
 * uppercase (so `IonicColumnProps` is not treated as one).
 */
export function isInterfaceName(name: string): boolean {
  return name.length >= 2 && name.startsWith('I') && name.charAt(1).toUpperCase() === name.charAt(1);
}

/** Whether a declaration path points into a TypeScript standard-library `lib.*.d.ts`. */
/** Where a declaration is: its file and its index in that file, as the TypeScript 7 API gives them. */
interface DeclarationHandle {
  readonly path: string;
  readonly index: number;
}

/**
 * A map keyed by a declaration: its file, then its index in the file. It finds a declaration without building a string
 * key from its long file path each time, which the doc caches would do for every member of every type.
 */
class DeclarationMap<T> {
  private readonly byFile = new Map<string, Map<number, T>>();

  public get(decl: DeclarationHandle): T | undefined {
    return this.byFile.get(decl.path)?.get(decl.index);
  }

  public has(decl: DeclarationHandle): boolean {
    return this.byFile.get(decl.path)?.has(decl.index) ?? false;
  }

  public set(decl: DeclarationHandle, value: T): void {
    let inFile = this.byFile.get(decl.path);
    if (inFile == null) {
      inFile = new Map();
      this.byFile.set(decl.path, inFile);
    }
    inFile.set(decl.index, value);
  }
}

export function isStdlibDeclPath(declPath: string): boolean {
  return /(^|\/)lib\.[^/]+\.d\.ts$/.test(declPath);
}

// The summary is the first sentence of a comment, the rest is the remarks. A sentence ends with punctuation and
// whitespace, and ';' counts as punctuation, so "the resource type;\nex: ..." splits into summary and remarks.
const PUNCTUATION = ['!', '?', '.', ';'].map((s) => `\\${s}`).join('');
const ENDS_WITH_PUNCTUATION_REGEX = new RegExp(`[${PUNCTUATION}]$`);
const FIRST_SENTENCE_REGEX = new RegExp(`^([^${PUNCTUATION}]+[${PUNCTUATION}][ \\n\\r])`);
const SUMMARY_MAX_WORDS = 20;

/** Split a doc comment block into the summary sentence and the remaining remarks. */
export function splitSummary(docBlock: string): { summary?: string; remarks?: string } {
  if (!docBlock) {
    return {};
  }
  const summary = summaryLine(docBlock);
  const rest = docBlock.slice(summary.length).trim();
  const s = summary.trim().replace(/\r?\n/g, ' ');
  return {
    summary: ENDS_WITH_PUNCTUATION_REGEX.test(s) ? s : `${s}.`,
    remarks: rest === '' ? undefined : rest,
  };
}

function summaryLine(str: string): string {
  const paras = str.split(/(\r?\n){2}/);
  if (paras.length > 1 && paras[0].split(' ').length < SUMMARY_MAX_WORDS) {
    return paras[0];
  }
  const m = FIRST_SENTENCE_REGEX.exec(str);
  return m ? m[1] : paras[0];
}
