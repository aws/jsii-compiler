/*
 * ---------------------------------------------------------------------------
 * What a check of jsii can keep from the run before it. An edit changes the
 * types declared in the edited files, and through them the types that extend
 * or use those types. Only the files of these types are checked again; the
 * types and diagnostics of all other files are kept from the last run.
 * ---------------------------------------------------------------------------
 */
import * as spec from '@jsii/spec';

import type { WalkedExports } from '../assembler';
import { LspDiagnostic, LspRange } from './lsp-protocol';

/**
 * Above this many types to visit again, a run visits all types: visiting a few thousand types takes as long as the
 * full pass, which does not need the reuse checks.
 */
const MAX_TYPES_TO_REVISIT = 3_000;

/** A diagnostic of a run, as far as the next run needs to know where it came from. */
export interface RunDiagnostic {
  /** The file of the type whose visit reported it. The diagnostics of the exports and of the validator have none. */
  readonly ownerFile?: string;
  /** The file it is in, if it has a location. */
  readonly file?: string;
  readonly isError: boolean;
  /** Whether the checks of the finished assembly reported it. They run only when the type model has no error. */
  readonly fromValidation: boolean;
}

/** A diagnostic of a run of the language server, with what the editor shows. */
export interface CheckedDiagnostic extends RunDiagnostic {
  /** The diagnostic for the editor, with the URI of its file, if it has a location. */
  readonly lsp?: { readonly uri: string; readonly diagnostic: LspDiagnostic };
  /** Set on a suppressed warning: by a `@jsii suppress` directive (its key), else by `--silence-warnings`. */
  readonly suppressed?: { readonly directive?: string; readonly reason?: string };
}

/** A `@jsii suppress` directive that a run read, for the editor. */
export interface ReadSuppression {
  /** Its file and offset, which the diagnostics it suppresses name. */
  readonly key: string;
  readonly code: string;
  readonly uri: string;
  readonly range: LspRange;
}

/** What a run of the assembler found, as far as the next run can keep it: the language server's, or a build's. */
export interface ReusableRun {
  /** Whether the assembler finished. */
  readonly assembled: boolean;
  /** The types of the assembly, by fqn. */
  readonly types: Readonly<Record<string, spec.Type>>;
  /** The fqns of the submodules. */
  readonly submodules: readonly string[];
  /** The file that declares each type, by fqn. */
  readonly fileOfType: ReadonlyMap<string, string>;
  /** The names of the declarations of the jsii types at the top level of each file. */
  readonly typeNames: ReadonlyMap<string, ReadonlySet<string>>;
  readonly diagnostics: readonly RunDiagnostic[];
  /** Whether the checks of the finished assembly ran. */
  readonly validated: boolean;
  /** What the walk over the exports found, for the next run. A run read from the cache has none. */
  readonly exportWalk?: WalkedExports;
}

/** What a run of the language server found. */
export interface RunResult extends ReusableRun {
  readonly diagnostics: readonly CheckedDiagnostic[];
  /** The `@jsii suppress` directives the run read, by file. */
  readonly suppressions: ReadonlyMap<string, readonly ReadSuppression[]>;
  /** The shape of each file as the run read it. Only a run read from the cache has them; else they are read again. */
  readonly shapes?: ReadonlyMap<string, FileShape>;
}

/** What a partial run compares in an edited file, before and after the edit, as hashes of the text. */
export interface FileShape {
  /** The text that the walk over the exports reads: the statements, but the members of the types. */
  readonly heads: string;
  /** The statements that are no import or export, with the name of the type each declares, if any. */
  readonly statements: ReadonlyArray<{ readonly typeName?: string; readonly hash: string }>;
}

export function typeNamesIn(run: ReusableRun, file: string): ReadonlySet<string> {
  return run.typeNames.get(file) ?? new Set();
}

/**
 * The files to check again after `changedFiles` changed, now that the types are declared as in `fileOfType`: the
 * changed files, and the files of the types that extend, use or are extended by their types. A type exported now and
 * not before, or the other way round, counts as changed. A newly exported type can also be the hidden base of a type
 * whose types do not name it, or share its name with another type: `filesUsing` gives the files that refer to it.
 * Gives `undefined` when that is so many types that all of them are better visited.
 */
export function filesToRevisit(
  last: ReusableRun,
  changedFiles: readonly string[],
  fileOfType: ReadonlyMap<string, string>,
  filesUsing: (fqns: readonly string[]) => Iterable<string>,
): Set<string> | undefined {
  const exportsChanged = (from: ReadonlyMap<string, string>, to: ReadonlyMap<string, string>) =>
    [...from].filter(([fqn, file]) => to.get(fqn) !== file).map(([fqn]) => fqn);
  const removed = exportsChanged(last.fileOfType, fileOfType);
  const added = exportsChanged(fileOfType, last.fileOfType);
  const changedTypes = [...typesInFiles(last.fileOfType, new Set(changedFiles)), ...removed, ...added];

  const { parents, children, users } = typeLinks(last.types);
  const descendants = closure(changedTypes, children);
  const affected = new Set([...descendants, ...closure(changedTypes, parents)]);
  for (const fqn of descendants) {
    for (const user of users.get(fqn) ?? []) {
      affected.add(user);
    }
  }
  const addedNames = new Set(added.map(typeName));
  for (const fqn of fileOfType.keys()) {
    if (addedNames.has(typeName(fqn))) {
      affected.add(fqn);
    }
  }
  const files = new Set([...changedFiles, ...(added.length > 0 ? filesUsing(added) : [])]);
  for (const fqn of affected) {
    for (const file of [last.fileOfType.get(fqn), fileOfType.get(fqn)]) {
      if (file != null) {
        files.add(file);
      }
    }
  }
  return typesInFiles(fileOfType, files).length > MAX_TYPES_TO_REVISIT ? undefined : files;
}

/** The fqns of the types declared in `files`. */
export function typesInFiles(fileOfType: ReadonlyMap<string, string>, files: ReadonlySet<string>): string[] {
  return [...fileOfType].filter(([, file]) => files.has(file)).map(([fqn]) => fqn);
}

function typeName(fqn: string): string {
  return fqn.slice(fqn.lastIndexOf('.') + 1);
}

/** Whether a type kept from `last` had an error that its visit reported. The validator does not run then. */
export function hasErrorsOutside(last: ReusableRun, revisitFiles: ReadonlySet<string>): boolean {
  return last.diagnostics.some((d) => d.isError && d.ownerFile != null && !revisitFiles.has(d.ownerFile));
}

/**
 * The diagnostics of a full pass, from the run before and a run that visited only the types of `revisitFiles`. A
 * diagnostic that a type's visit reported is kept from the run that visited the type. Any other one is kept from the
 * run that checked its file: such diagnostics without a location come from the new run, which makes all of them again.
 * When the new run did not validate the assembly, no diagnostic of the validation is kept.
 *
 * The new run must not validate when `last` did not: the diagnostics of the validation in the other files are missing.
 */
export function mergeDiagnostics<D extends RunDiagnostic>(
  last: { readonly diagnostics: readonly D[] },
  fresh: { readonly diagnostics: readonly D[]; readonly validated: boolean },
  revisitFiles: ReadonlySet<string>,
): D[] {
  const fromNewRun = (d: D) =>
    d.ownerFile != null ? revisitFiles.has(d.ownerFile) : d.file == null || revisitFiles.has(d.file);
  const kept = last.diagnostics.filter((d) => !fromNewRun(d) && (fresh.validated || !d.fromValidation));
  return [...kept, ...fresh.diagnostics.filter(fromNewRun)];
}

/** The `@jsii suppress` directives of a full pass: those of `revisitFiles` from the new run, the others from the last. */
export function mergeSuppressions(
  last: RunResult,
  fresh: RunResult,
  revisitFiles: ReadonlySet<string>,
): Map<string, readonly ReadSuppression[]> {
  const kept = [...last.suppressions].filter(([file]) => !revisitFiles.has(file));
  return new Map([...kept, ...[...fresh.suppressions].filter(([file]) => revisitFiles.has(file))]);
}

/**
 * The fields of `package.json` that the type model depends on: the name and entry point, the jsii settings, the
 * dependencies (their assemblies) and the default stability. The other fields only go into the header of the
 * assembly and the checks of the package, which a partial run makes again.
 */
const TYPE_MODEL_FIELDS = [
  'name',
  'main',
  'types',
  'jsii',
  'dependencies',
  'peerDependencies',
  'devDependencies',
  'bundleDependencies',
  'bundledDependencies',
  'stability',
  'deprecated',
];

/** What a change of `package.json` needs: nothing, a partial run, or a full pass. */
export type PackageJsonChange = 'none' | 'metadata' | 'full';

export function packageJsonChange(before: Record<string, unknown>, after: Record<string, unknown>): PackageJsonChange {
  if (sameJson(before, after)) {
    return 'none';
  }
  return sameJson(typeModelFields(before), typeModelFields(after)) ? 'metadata' : 'full';
}

/** The fields of `package.json` that the type model depends on. */
export function typeModelFields(packageJson: Record<string, unknown>): unknown[] {
  return TYPE_MODEL_FIELDS.map((name) => packageJson[name]);
}

export function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** For each type, the types it extends or implements, the types that extend or implement it, and the types using it. */
function typeLinks(types: Readonly<Record<string, spec.Type>>) {
  const parents = new Map<string, string[]>();
  const children = new Map<string, string[]>();
  const users = new Map<string, string[]>();
  const add = (map: Map<string, string[]>, key: string, value: string) =>
    map.set(key, [...(map.get(key) ?? []), value]);
  for (const type of Object.values(types)) {
    const supertypes = spec.isClassOrInterfaceType(type)
      ? [...(spec.isClassType(type) && type.base != null ? [type.base] : []), ...(type.interfaces ?? [])]
      : [];
    for (const supertype of supertypes) {
      add(parents, type.fqn, supertype);
      add(children, supertype, type.fqn);
    }
    for (const used of new Set(usedTypes(type))) {
      add(users, used, type.fqn);
    }
  }
  return { parents, children, users };
}

/** The fqns of the types that the members of a class or interface refer to. */
function usedTypes(type: spec.Type): string[] {
  if (!spec.isClassOrInterfaceType(type)) {
    return [];
  }
  const callables = [
    ...(type.methods ?? []),
    ...(spec.isClassType(type) && type.initializer ? [type.initializer] : []),
  ];
  const references = [
    ...(type.properties ?? []).map((p) => p.type),
    ...callables.flatMap((c) => (c.parameters ?? []).map((p) => p.type)),
    ...(type.methods ?? []).flatMap((m) => (m.returns != null ? [m.returns.type] : [])),
  ];
  return references.flatMap(namedTypes);
}

function namedTypes(ref: spec.TypeReference): string[] {
  if (spec.isNamedTypeReference(ref)) {
    return [ref.fqn];
  }
  if (spec.isCollectionTypeReference(ref)) {
    return namedTypes(ref.collection.elementtype);
  }
  if (spec.isUnionTypeReference(ref)) {
    return ref.union.types.flatMap(namedTypes);
  }
  if (spec.isIntersectionTypeReference(ref)) {
    return ref.intersection.types.flatMap(namedTypes);
  }
  return [];
}

/** `start` and every type reached from it through `links`. */
function closure(start: readonly string[], links: ReadonlyMap<string, readonly string[]>): Set<string> {
  const reached = new Set(start);
  const pending = [...start];
  for (let fqn = pending.pop(); fqn != null; fqn = pending.pop()) {
    for (const next of links.get(fqn) ?? []) {
      if (!reached.has(next)) {
        reached.add(next);
        pending.push(next);
      }
    }
  }
  return reached;
}
