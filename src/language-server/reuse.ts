/*
 * ---------------------------------------------------------------------------
 * What a check of jsii can keep from the run before it. An edit changes the
 * types declared in the edited files, and through them the types that extend
 * or use those types. Only the files of these types are checked again; the
 * types and diagnostics of all other files are kept from the last run.
 * ---------------------------------------------------------------------------
 */
import * as spec from '@jsii/spec';

import { LspDiagnostic } from './lsp-protocol';

/**
 * Above this many types to visit again, a run visits all types: visiting a few thousand types takes as long as the
 * full pass, which does not need the reuse checks.
 */
const MAX_TYPES_TO_REVISIT = 3_000;

/** A diagnostic of a run, with what is needed to tell whether the next run makes it again. */
export interface CheckedDiagnostic {
  /** The file of the type whose visit reported it. The diagnostics of the exports and of the validator have none. */
  readonly ownerFile?: string;
  /** The file it is in, if it has a location. */
  readonly file?: string;
  readonly isError: boolean;
  /** Whether the checks of the finished assembly reported it. They run only when the type model has no error. */
  readonly fromValidation: boolean;
  /** The diagnostic for the editor, with the URI of its file, if it has a location. */
  readonly lsp?: { readonly uri: string; readonly diagnostic: LspDiagnostic };
}

/** What a run found. */
export interface RunResult {
  /** The types of the assembly, by fqn. */
  readonly types: Readonly<Record<string, spec.Type>>;
  /** The file that declares each type, by fqn. */
  readonly fileOfType: ReadonlyMap<string, string>;
  readonly diagnostics: readonly CheckedDiagnostic[];
  /** Whether the checks of the finished assembly ran. */
  readonly validated: boolean;
}

/**
 * The files to check again after `changedFiles` changed: these files, and the files of the types that extend, use or
 * are extended by their types. Gives `undefined` when that is so many types that all of them are better visited.
 */
export function filesToRevisit(last: RunResult, changedFiles: readonly string[]): Set<string> | undefined {
  const changedTypes = typesInFiles(last, new Set(changedFiles));
  const { parents, children, users } = typeLinks(last.types);
  const descendants = closure(changedTypes, children);
  const affected = new Set([...descendants, ...closure(changedTypes, parents)]);
  for (const fqn of descendants) {
    for (const user of users.get(fqn) ?? []) {
      affected.add(user);
    }
  }
  const files = new Set(changedFiles);
  for (const fqn of affected) {
    const file = last.fileOfType.get(fqn);
    if (file != null) {
      files.add(file);
    }
  }
  return typesInFiles(last, files).length > MAX_TYPES_TO_REVISIT ? undefined : files;
}

/** The fqns of the types declared in `files`. */
export function typesInFiles(run: RunResult, files: ReadonlySet<string>): string[] {
  return [...run.fileOfType].filter(([, file]) => files.has(file)).map(([fqn]) => fqn);
}

/** Whether a type kept from `last` had an error that its visit reported. The validator does not run then. */
export function hasErrorsOutside(last: RunResult, revisitFiles: ReadonlySet<string>): boolean {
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
export function mergeDiagnostics(
  last: RunResult,
  fresh: RunResult,
  revisitFiles: ReadonlySet<string>,
): CheckedDiagnostic[] {
  const fromNewRun = (d: CheckedDiagnostic) =>
    d.ownerFile != null ? revisitFiles.has(d.ownerFile) : d.file == null || revisitFiles.has(d.file);
  const kept = last.diagnostics.filter((d) => !fromNewRun(d) && (fresh.validated || !d.fromValidation));
  return [...kept, ...fresh.diagnostics.filter(fromNewRun)];
}

/** Whether two runs declare the same types in the same files. */
export function sameTypeFiles(a: RunResult, b: RunResult): boolean {
  return (
    a.fileOfType.size === b.fileOfType.size && [...a.fileOfType].every(([fqn, file]) => b.fileOfType.get(fqn) === file)
  );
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
