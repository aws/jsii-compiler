/*
 * ---------------------------------------------------------------------------
 * --strip-deprecated in the emitted `.d.ts` files. The previous implementation
 * changed the declarations with an `afterDeclarations` transformer (its
 * `DeprecationRemovalTransformer`); the TypeScript 7 API has no transformer
 * hook, so this is a post-emit text pass that produces the same text. The
 * `.js` files are not changed, as before.
 *
 * The assembler decides what goes (the declarations with an `@deprecated` tag
 * that it stripped from the assembly) and how heritage clauses change; this
 * file finds the same nodes in the emitted `.d.ts` and edits its text.
 * ---------------------------------------------------------------------------
 */
/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return */
import * as fs from 'node:fs';
import * as path from 'node:path';

import { Insertion, insertIntoEmittedJs } from './source-map';
import { TypeScriptApi, TypeScriptProject } from '../compiler-host';

/** A type a heritage clause refers to: one of this assembly (its declaration), or one of another assembly. */
export type HeritageReference = { readonly declaration: any } | { readonly fqn: string };

/** A change to the heritage clauses of a class or interface (`target`, its declaration). */
export type HeritageTransformation = { readonly target: any } & /**
 * `types` are the (source) types of the `extends` clauses, of the target and the declarations merged with it, that
 * are the stripped base class; each is replaced by `type`, or removed without one.
 */ (
  | { readonly kind: 'replaceBase'; readonly types: readonly any[]; readonly type?: HeritageReference }
  | { readonly kind: 'addInterface'; readonly type: HeritageReference }
  /** `types` are the (source) heritage types to remove. */
  | { readonly kind: 'removeInterface'; readonly types: readonly any[] }
);

/** What --strip-deprecated changes in the `.d.ts` files. */
export interface DeclarationsStripping {
  /** The declarations (handles) of the stripped types and members; only those with an `@deprecated` tag go. */
  readonly declarations: readonly any[];
  /** In the order they are applied. */
  readonly transformations: readonly HeritageTransformation[];
}

/** A heritage type in a rewritten clause: its text, or the generated name it starts with. */
interface HeritageEntry {
  readonly text?: string;
  /** The position of the type in the clauses of the `.d.ts`, `clause:type`. */
  readonly original?: string;
  readonly unique?: UniqueName;
  readonly tail?: string;
}

/** A name the TypeScript printer made unique in the file (`factory.createUniqueName`). */
interface UniqueName {
  readonly base: string;
  /** The module of the `import * as <name>` added for it. */
  readonly importFrom: string;
  name?: string;
}

/** A heritage clause being rewritten: its keyword (`extends` or `implements`) and its types. */
interface RewrittenClause {
  readonly token: number;
  readonly types: HeritageEntry[];
}

/** A class or interface of the `.d.ts` whose heritage clauses change. */
interface HeritageTarget {
  /** Its declaration in the `.ts` file, when it is known. */
  readonly source: any;
  /** In the order they are applied. */
  readonly transformations: HeritageTransformation[];
}

/** Add `entry` to the clause of `token`, which then comes last. A missing clause is made. */
function addToClause(clauses: readonly RewrittenClause[], token: number, entry: HeritageEntry): RewrittenClause[] {
  const existing = clauses.find((c) => c.token === token);
  return [...clauses.filter((c) => c !== existing), { token, types: [...(existing?.types ?? []), entry] }];
}

/** Remove the types at the positions `gone` (`clause:type`) of the `.ts` file, and the clauses left empty. */
function removeFromClauses(clauses: readonly RewrittenClause[], gone: Set<string | undefined>): RewrittenClause[] {
  return clauses.flatMap((c) => {
    const types = c.types.filter((t) => t.original == null || !gone.has(t.original));
    return types.length === c.types.length ? [c] : types.length === 0 ? [] : [{ ...c, types }];
  });
}

/**
 * Name the imports added for `uniqueNames`, in the order they were added, as the TypeScript printer's `makeUniqueName`
 * does: `<base>_<n>`, with the first `n` that no identifier of the source file has.
 */
function nameUniqueNames(tsSource: any, uniqueNames: readonly UniqueName[]): void {
  const taken = identifiersOf(
    typeof tsSource.text === 'string' ? tsSource.text : fs.readFileSync(tsSource.fileName, 'utf8'),
  );
  for (const unique of uniqueNames) {
    const base = unique.base.endsWith('_') ? unique.base : `${unique.base}_`;
    let n = 1;
    while (taken.has(`${base}${n}`)) {
      n++;
    }
    unique.name = `${base}${n}`;
    taken.add(unique.name);
  }
}

/**
 * The classes and interfaces of the `.d.ts` that the transformations target, in the order of the file. A
 * transformation applies to every class and interface of the same name (declaration merging), and each target gets
 * its transformations in the order they are applied, as with the TypeScript 6 transformer.
 *
 * @param locate the node of the `.d.ts` emitted for a declaration of the `.ts` file
 */
function heritageTargets(
  transformations: readonly HeritageTransformation[],
  removedHere: Set<any>,
  removed: Set<any>,
  locate: (decl: any) => any,
  k: any,
): Array<[any, HeritageTarget]> {
  const merged = (scope: any[] | undefined, name: string) =>
    (scope ?? []).filter((n) => [k.ClassDeclaration, k.InterfaceDeclaration].includes(n.kind) && n.name?.text === name);
  const targets = new Map<any, HeritageTarget>();
  for (const transformation of transformations) {
    if (removed.has(transformation.target)) {
      continue;
    }
    const located = locate(transformation.target);
    if (located == null) {
      continue;
    }
    const emitted = merged(located.parent.statements, located.name.text);
    // The source declaration of each, in the same order, because the emit keeps it.
    const sources = merged(transformation.target.parent?.statements, transformation.target.name?.text);
    for (const [i, node] of emitted.entries()) {
      if (removedHere.has(node) || [...ancestors(node)].some((a) => removedHere.has(a))) {
        continue;
      }
      if (!targets.has(node)) {
        const source =
          node === located ? transformation.target : sources.length === emitted.length ? sources[i] : undefined;
        targets.set(node, { source, transformations: [] });
      }
      targets.get(node)!.transformations.push(transformation);
    }
  }
  return [...targets.entries()].sort(([l], [r]) => l.pos - r.pos);
}

/**
 * The heritage clauses of a target of the `.d.ts` after its transformations.
 *
 * @param refer how a type is named in the clause
 */
function rewriteClauses(
  text: string,
  dts: any,
  node: any,
  target: HeritageTarget,
  k: any,
  refer: (type: HeritageReference) => HeritageEntry,
): RewrittenClause[] {
  // shortcut: the stripped interfaces are found in the targeted declaration only (their `types` are of that one);
  // find them in the merged declarations too if that ever matters.
  const sourcePositions = new Map<any, string>();
  for (const [ci, clause] of (target.source?.heritageClauses ?? []).entries()) {
    for (const [ti, t] of clause.types.entries()) {
      sourcePositions.set(t, `${ci}:${ti}`);
    }
  }
  let clauses: RewrittenClause[] = (node.heritageClauses ?? []).map((clause: any, ci: number) => ({
    token: clause.token,
    types: clause.types.map((t: any, ti: number) => ({
      text: text.slice(t.getStart(dts), t.end),
      original: `${ci}:${ti}`,
    })),
  }));
  const positionsOf = (types: readonly any[]) => new Set(types.map((t) => sourcePositions.get(t)));
  for (const transformation of target.transformations) {
    switch (transformation.kind) {
      case 'replaceBase':
        clauses = replaceBase(clauses, positionsOf(transformation.types), transformation.type, k, refer);
        break;
      case 'addInterface': {
        const token = node.kind === k.ClassDeclaration ? k.ImplementsKeyword : k.ExtendsKeyword;
        clauses = addToClause(clauses, token, refer(transformation.type));
        break;
      }
      case 'removeInterface':
        clauses = removeFromClauses(clauses, positionsOf(transformation.types));
        break;
    }
  }
  return clauses;
}

/**
 * Replace the stripped base class in the `extends` clause with `type`, or remove it without one. Only the stripped
 * base changes, in place, and the other types of the clause stay.
 */
function replaceBase(
  clauses: RewrittenClause[],
  stripped: Set<string | undefined>,
  type: HeritageReference | undefined,
  k: any,
  refer: (type: HeritageReference) => HeritageEntry,
): RewrittenClause[] {
  const clause = clauses.find((c) => c.token === k.ExtendsKeyword);
  const old = clause?.types.find((t) => t.original != null && stripped.has(t.original));
  if (clause == null || old == null) {
    return clauses;
  }
  const entry = type != null ? refer(type) : undefined;
  const types = clause.types.flatMap((t) => (t !== old ? [t] : entry != null ? [entry] : []));
  return clauses.flatMap((c) => (c !== clause ? [c] : types.length > 0 ? [{ ...c, types }] : []));
}

/** The edit that replaces the heritage clauses of `node` with `clauses`. */
function clausesEdit(text: string, node: any, clauses: readonly RewrittenClause[], k: any): Insertion {
  const printed = clauses
    .map(
      (c) =>
        `${c.token === k.ExtendsKeyword ? 'extends' : 'implements'} ${c.types
          .map((t) => t.text ?? `${t.unique!.name}${t.tail}`)
          .join(', ')}`,
    )
    .join(' ');
  const typeParameters: any[] = node.typeParameters ?? [];
  const start =
    typeParameters.length > 0 ? text.indexOf('>', typeParameters[typeParameters.length - 1].end) + 1 : node.name.end;
  const existing: any[] = node.heritageClauses ?? [];
  const end = existing.length > 0 ? existing[existing.length - 1].end : start;
  return { offset: start, length: end - start, text: printed !== '' ? ` ${printed}` : '' };
}

/** Applies a `DeclarationsStripping` to the emitted `.d.ts` files. */
export class DeclarationsStripper {
  private prepared?: {
    readonly removed: Set<any>;
    readonly removedKeys: Set<string>;
    readonly byFile: Map<string, { removed: any[]; transformations: HeritageTransformation[] }>;
  };

  public constructor(
    private readonly ts: TypeScriptApi,
    private readonly project: TypeScriptProject,
    private readonly stripping: DeclarationsStripping,
  ) {}

  /** Rewrites the `.d.ts` file emitted for `tsFile` on disk. */
  public apply(dtsFile: string, tsFile: string): void {
    const { removed, removedKeys, byFile } = this.prepare();
    const own = byFile.get(path.resolve(tsFile));
    const dtsText = fs.readFileSync(dtsFile, 'utf8');
    const reExports = /^export\b[^;]*\bfrom\b/m.test(dtsText);
    const imports = removedKeys.size > 0 && /^import\b[^;]*\{/m.test(dtsText);
    if (own == null && !reExports && !imports) {
      return;
    }
    const mapComment = /\n\/\/# sourceMappingURL=[^\n]*\s*$/.exec(dtsText);
    const retained = this.project.api.createSourceFile(
      dtsFile,
      mapComment != null ? dtsText.slice(0, mapComment.index) : dtsText,
    );
    try {
      const dts = retained.sourceFile;
      const tsSource = this.project.program.getSourceFile(tsFile);
      if (tsSource == null) {
        return;
      }
      const edits: Insertion[] = [];
      const removedHere = new Set<any>();
      for (const decl of own?.removed ?? []) {
        const node = this.locate(dts, decl);
        if (node != null) {
          removedHere.add(node);
        }
      }
      edits.push(...this.removals(dtsText, dts, removedHere));
      edits.push(...this.heritage(dtsText, dts, tsSource, own?.transformations ?? [], removedHere, removed));
      if (imports) {
        edits.push(...this.imports(dtsText, dts, tsSource, removedKeys));
      }
      if (reExports) {
        edits.push(...this.reExports(dtsText, dts, tsSource, removedKeys));
      }
      if (edits.length > 0) {
        fs.writeFileSync(dtsFile, insertIntoEmittedJs(dtsFile, dtsText, edits), 'utf8');
      }
    } finally {
      retained.dispose();
    }
  }

  private prepare(): NonNullable<DeclarationsStripper['prepared']> {
    if (this.prepared != null) {
      return this.prepared;
    }
    const removed = new Set<any>();
    const removedKeys = new Set<string>();
    const byFile = new Map<string, { removed: any[]; transformations: HeritageTransformation[] }>();
    const forFile = (node: any) => {
      const fileName = path.resolve(node.getSourceFile().fileName);
      if (!byFile.has(fileName)) {
        byFile.set(fileName, { removed: [], transformations: [] });
      }
      return byFile.get(fileName)!;
    };
    const seen = new Set<string>();
    for (const handle of this.stripping.declarations) {
      const key = `${handle.path}:${handle.index}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      const node = handle.resolve(this.project);
      // Classic: only a declaration with an `@deprecated` tag of its own is removed.
      if (node == null || !hasDeprecatedTag(node)) {
        continue;
      }
      removed.add(node);
      removedKeys.add(key);
      forFile(node).removed.push(node);
    }
    for (const transformation of this.stripping.transformations) {
      forFile(transformation.target).transformations.push(transformation);
    }
    this.prepared = { removed, removedKeys, byFile };
    return this.prepared;
  }

  /**
   * The node of the `.d.ts` emitted for a declaration of the `.ts` file: the declaration of the same kind and name,
   * in the namespaces, classes and interfaces of the same names.
   */
  private locate(dts: any, decl: any): any {
    const k = this.ts.SyntaxKind;
    const chain: any[] = [];
    for (let node = decl; node != null && node.kind !== k.SourceFile; node = node.parent) {
      if (node.kind !== k.ModuleBlock) {
        chain.unshift(node);
      }
    }
    let scope: any = dts;
    for (const node of chain) {
      const children: any[] =
        scope.kind === k.SourceFile
          ? scope.statements
          : scope.kind === k.ModuleDeclaration
          ? scope.body?.statements ?? []
          : scope.members ?? [];
      scope = children.find((child) => sameDeclaration(child, node, k));
      if (scope == null) {
        return undefined;
      }
    }
    return scope;
  }

  /** Removes the nodes (whole lines, with their leading JSDoc), and the separator of a removed enum member. */
  private removals(text: string, dts: any, nodes: Set<any>): Insertion[] {
    const k = this.ts.SyntaxKind;
    const edits: Insertion[] = [];
    const enums = new Set<any>();
    for (const node of nodes) {
      if (node.kind === k.EnumMember) {
        enums.add(node.parent);
        continue;
      }
      if ([...ancestors(node)].some((a) => nodes.has(a))) {
        continue;
      }
      const start = lineStart(text, leadingStart(text, node, dts));
      const end = lineEnd(text, node.end);
      edits.push({ offset: start, length: end - start, text: '' });
    }
    for (const decl of enums) {
      if ([...ancestors(decl)].some((a) => nodes.has(a)) || nodes.has(decl)) {
        continue;
      }
      const members: any[] = [...decl.members];
      const kept = members.filter((m) => !nodes.has(m));
      const start = members[0].pos;
      const end = members[members.length - 1].end;
      const printed = kept.map((m) => `\n${text.slice(lineStart(text, leadingStart(text, m, dts)), m.end)}`).join(',');
      edits.push({ offset: start, length: end - start, text: printed });
    }
    return edits;
  }

  /** Rewrites the heritage clauses of the classes and interfaces the transformations target. */
  private heritage(
    text: string,
    dts: any,
    tsSource: any,
    transformations: readonly HeritageTransformation[],
    removedHere: Set<any>,
    removed: Set<any>,
  ): Insertion[] {
    if (transformations.length === 0) {
      return [];
    }
    const k = this.ts.SyntaxKind;
    const contextModule = withoutExtension(path.resolve(tsSource.fileName));
    const uniqueNames: UniqueName[] = [];
    // A reference to a type of another module needs an `import * as`, whose name is made unique once all are known.
    const refer = (type: HeritageReference): HeritageEntry => {
      const entry = this.reference(type, contextModule);
      if (entry.unique != null) {
        uniqueNames.push(entry.unique);
      }
      return entry;
    };
    const locate = (decl: any) => this.locate(dts, decl);
    const rewritten = heritageTargets(transformations, removedHere, removed, locate, k).map(([node, target]) => ({
      node,
      clauses: rewriteClauses(text, dts, node, target, k, refer),
    }));
    nameUniqueNames(tsSource, uniqueNames);

    const edits: Insertion[] = [];
    if (uniqueNames.length > 0) {
      edits.push({
        offset: statementsStart(text, dts),
        text: uniqueNames.map((u) => `import * as ${u.name} from ${JSON.stringify(u.importFrom)};\n`).join(''),
      });
    }
    for (const { node, clauses } of rewritten) {
      edits.push(clausesEdit(text, node, clauses, k));
    }
    return edits;
  }

  /**
   * How a type is named in a heritage clause of the context module, and the `import * as` that declares that name.
   * This is how the TypeScript 6 transformer names it (`Transformation.typeReference`).
   */
  private reference(type: HeritageReference, contextModule: string): HeritageEntry {
    if ('fqn' in type) {
      const [root, ...tail] = type.fqn.split('.');
      return {
        unique: { base: namespaceImportName(root), importFrom: root },
        tail: tail.map((t) => `.${t}`).join(''),
      };
    }
    const k = this.ts.SyntaxKind;
    const names: string[] = [];
    for (let node = type.declaration; node != null && node.kind !== k.SourceFile; node = node.parent) {
      if (node.kind !== k.ModuleBlock && node.name != null) {
        names.unshift(node.name.text);
      }
    }
    const typeModule = withoutExtension(path.resolve(type.declaration.getSourceFile().fileName));
    if (typeModule === contextModule) {
      return { text: names.join('.') };
    }
    return {
      unique: {
        base: namespaceImportName(path.basename(typeModule)),
        importFrom: `./${path.relative(path.dirname(contextModule), typeModule)}`,
      },
      tail: names.map((n) => `.${n}`).join(''),
    };
  }

  /** Classic: the named imports of a removed type are removed; an import that names nothing is kept for its effects. */
  private imports(text: string, dts: any, tsSource: any, removedKeys: Set<string>): Insertion[] {
    const k = this.ts.SyntaxKind;
    const namedImports = (statements: readonly any[]): any[] =>
      statements.flatMap((statement) => {
        const bindings = statement.kind === k.ImportDeclaration ? statement.importClause?.namedBindings : undefined;
        return bindings?.kind === k.NamedImports ? [...bindings.elements] : [];
      });
    // Only the names the `.d.ts` still imports are looked up (the emit dropped the others), through any re-export.
    const emittedNames = new Set(namedImports(dts.statements).map((e) => e.name.text));
    const candidates = namedImports(tsSource.statements).filter((e) => emittedNames.has(e.name.text));
    if (candidates.length === 0) {
      return [];
    }
    const checker = this.project.checker;
    const removedNames = new Set<string>();
    const symbols: any[] = checker.getSymbolAtLocation(candidates.map((e) => e.name));
    const resolved = candidates.flatMap((element, i) => (symbols[i] != null ? [{ element, symbol: symbols[i] }] : []));
    const targets: any[] = this.project.api.batch(...resolved.map((r) => checker.getAliasedSymbol.gen(r.symbol)));
    for (const [i, { element }] of resolved.entries()) {
      if ((targets[i]?.declarations ?? []).some((d: any) => removedKeys.has(`${d.path}:${d.index}`))) {
        removedNames.add(element.name.text);
      }
    }
    const edits: Insertion[] = [];
    for (const statement of dts.statements) {
      const clause = statement.kind === k.ImportDeclaration ? statement.importClause : undefined;
      if (clause?.namedBindings?.kind !== k.NamedImports) {
        continue;
      }
      const elements: any[] = [...clause.namedBindings.elements];
      const kept = elements.filter((e) => !removedNames.has(e.name.text));
      if (kept.length === elements.length) {
        continue;
      }
      const specifier = text.slice(statement.moduleSpecifier.getStart(dts), statement.moduleSpecifier.end);
      const printed =
        clause.name != null || kept.length > 0
          ? `import ${clause.isTypeOnly ? 'type ' : ''}${clause.name != null ? `${clause.name.text}, ` : ''}${braces(
              kept.map((e) => text.slice(e.getStart(dts), e.end)),
            )} from ${specifier};`
          : `import ${specifier};`;
      const start = statement.getStart(dts);
      edits.push({ offset: start, length: statement.end - start, text: printed });
    }
    return edits;
  }

  /**
   * Classic: an `export ... from` that exports nothing any more becomes an `import` (for its effects), and the names
   * of a removed type are removed from an `export { ... } from`.
   */
  private reExports(text: string, dts: any, tsSource: any, removedKeys: Set<string>): Insertion[] {
    const k = this.ts.SyntaxKind;
    const isReExport = (s: any) => s.kind === k.ExportDeclaration && s.moduleSpecifier != null;
    const sources: any[] = tsSource.statements.filter(isReExport);
    const emitted: any[] = dts.statements.filter(isReExport);
    if (sources.length !== emitted.length) {
      return [];
    }
    const checker = this.project.checker;
    const modules: any[] = checker.getSymbolAtLocation(sources.map((s) => s.moduleSpecifier));
    const edits: Insertion[] = [];
    for (const [i, statement] of emitted.entries()) {
      if (modules[i] == null) {
        continue;
      }
      const exports = (checker.getExportsOfModule(modules[i]) as any[]).filter(
        (sym) => !(sym.declarations ?? []).some((d: any) => removedKeys.has(`${d.path}:${d.index}`)),
      );
      const specifier = text.slice(statement.moduleSpecifier.getStart(dts), statement.moduleSpecifier.end);
      const start = statement.getStart(dts);
      const clause = statement.exportClause;
      if ((clause == null || clause.kind === k.NamespaceExport) && exports.length === 0) {
        edits.push({ offset: start, length: statement.end - start, text: `import ${specifier};` });
        continue;
      }
      if (clause?.kind !== k.NamedExports) {
        continue;
      }
      // Keep the elements by the name they export from the module (`X` of `X as Y`).
      const names = new Set(exports.map((sym) => sym.name));
      const elements: any[] = [...clause.elements];
      const kept = elements.filter((e) => names.has((e.propertyName ?? e.name).text));
      if (kept.length !== elements.length) {
        edits.push({
          offset: start,
          length: statement.end - start,
          text: `export ${statement.isTypeOnly ? 'type ' : ''}${braces(
            kept.map((e) => text.slice(e.getStart(dts), e.end)),
          )} from ${specifier};`,
        });
      }
    }
    return edits;
  }
}

/** Whether two declarations (of the `.ts` and of the `.d.ts`) are the same: same kind, name and staticness. */
function sameDeclaration(emitted: any, source: any, k: any): boolean {
  if (emitted.kind !== source.kind || emitted.name?.text == null || emitted.name.text !== source.name?.text) {
    return false;
  }
  const isStatic = (n: any) => (n.modifiers ?? []).some((m: any) => m.kind === k.StaticKeyword);
  return isStatic(emitted) === isStatic(source);
}

/** Whether a declaration has a JSDoc block of its own with an `@deprecated` tag (classic `ts.getJSDocTags`). */
function hasDeprecatedTag(node: any): boolean {
  const sf = node.getSourceFile();
  const text: string = typeof sf.text === 'string' ? sf.text : fs.readFileSync(sf.fileName, 'utf8');
  const leading = text.slice(node.pos, node.getStart(sf));
  return (leading.match(/\/\*\*[\s\S]*?\*\//g) ?? []).some((block) =>
    block
      .replace(/^\/\*\*/, '')
      .replace(/\*\/$/, '')
      .split('\n')
      .some((line) => /^\s*\*?\s*@deprecated\b/.test(line)),
  );
}

function* ancestors(node: any): Generator<any> {
  for (let parent = node.parent; parent != null; parent = parent.parent) {
    yield parent;
  }
}

/** Where the leading JSDoc of a node of the `.d.ts` starts (the node itself when it has none). */
function leadingStart(text: string, node: any, dts: any): number {
  const start = node.getStart(dts);
  const jsDoc = text.slice(node.pos, start).indexOf('/**');
  return jsDoc >= 0 ? node.pos + jsDoc : start;
}

function lineStart(text: string, offset: number): number {
  return text.lastIndexOf('\n', offset - 1) + 1;
}

/** The offset after the line break that ends the line of `offset`. */
function lineEnd(text: string, offset: number): number {
  const newline = text.indexOf('\n', offset);
  return newline < 0 ? text.length : newline + 1;
}

/** Where the statements of a `.d.ts` start: after its `/// <reference ... />` directives. */
function statementsStart(text: string, dts: any): number {
  const first = dts.statements[0];
  return first != null ? lineStart(text, leadingStart(text, first, dts)) : 0;
}

/** `{ a, b }`, or `{}`, as the printer lays out named imports and exports. */
function braces(elements: readonly string[]): string {
  return elements.length > 0 ? `{ ${elements.join(', ')} }` : '{}';
}

/** A file name without its TypeScript extension (as in the fully qualified name of a module). */
function withoutExtension(fileName: string): string {
  return fileName.replace(/(\.d)?\.[cm]?tsx?$/, '');
}

/**
 * The identifiers of a source file, which the names the printer makes up must not be.
 *
 * shortcut: every word of the text, comments and strings included, so a made-up name may skip a number the printer
 * would have used; parse the file if that ever matters.
 */
function identifiersOf(text: string): Set<string> {
  return new Set(text.match(/[A-Za-z_$][\w$]*/g) ?? []);
}

/**
 * Makes a valid identifier for a namespace import of a package or file, such as `scope_pkg` for `@scope/pkg` or
 * `my_file` for `my-file`.
 */
function namespaceImportName(moduleName: string): string {
  return moduleName.replace(/^@/, '').replace(/\W/g, '_').replace(/^(\d)/, '_$1');
}
