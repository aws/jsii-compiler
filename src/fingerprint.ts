import * as crypto from 'node:crypto';
import * as zlib from 'node:zlib';
import * as spec from '@jsii/spec';

/** Mirror of strada `_fingerprint`: sort keys, hash, stamp `fingerprint`. */
export function fingerprint(assembly: spec.Assembly): spec.Assembly {
  delete (assembly as any).fingerprint;
  const sorted = sortJson(assembly);
  const hash = crypto.createHash('sha256').update(JSON.stringify(sorted)).digest('base64');
  return { ...sorted, fingerprint: hash };
}

/** A file of an assembly, and its content. */
export interface AssemblyFile {
  readonly name: string;
  readonly data: Uint8Array;
}

/**
 * The files `writeAssembly` of `@jsii/spec` writes for an assembly, in the order it writes them: `.jsii`, or the
 * `.jsii` that points to the compressed file and then `.jsii.gz`. Each `data` has an `ArrayBuffer` of its own, so it can
 * be transferred to another thread. The compressed text is made of several gzip members (see `textPieces`).
 */
export function assemblyFiles(assembly: spec.Assembly, compress: boolean): AssemblyFile[] {
  const text = (value: string) => new TextEncoder().encode(value);
  if (!compress) {
    return [{ name: spec.SPEC_FILE_NAME, data: text(JSON.stringify(assembly, null, 2)) }];
  }
  return compressedFiles(textPieces(assembly));
}

/**
 * The files of `fingerprint(assembly)`, as `assemblyFiles` makes them. The sorted assembly is turned into text once,
 * for its hash and for the compressed file: the fingerprint is its last key, so it is added at the end of that text.
 */
export function fingerprintedFiles(assembly: spec.Assembly, compress: boolean): AssemblyFile[] {
  if (!compress) {
    return assemblyFiles(fingerprint(assembly), false);
  }
  delete (assembly as any).fingerprint;
  const pieces = textPieces(sortJson(assembly));
  const hash = crypto.createHash('sha256');
  for (const piece of pieces) {
    hash.update(piece);
  }
  const last = pieces.length - 1;
  pieces[last] = `${pieces[last].slice(0, -1)},"fingerprint":${JSON.stringify(hash.digest('base64'))}}`;
  return compressedFiles(pieces);
}

/**
 * `JSON.stringify(assembly)`, in pieces that are compressed as separate gzip members: the keys before the types, the
 * types of each submodule, and the keys after the types. A gzip reader joins the members into one text. A build can
 * then compress again only the pieces that changed since the last build.
 */
function textPieces(assembly: spec.Assembly, typeText: (type: spec.Type) => string = JSON.stringify): string[] {
  const before: string[] = [];
  const after: string[] = [];
  let types: string[] | undefined;
  for (const [key, value] of Object.entries(assembly)) {
    if (value === undefined) {
      continue;
    }
    if (key === 'types') {
      types = typePieces(assembly, typeText);
    } else {
      (types == null ? before : after).push(`${JSON.stringify(key)}:${JSON.stringify(value)}`);
    }
  }
  if (types == null) {
    return [`{${before.join(',')}}`];
  }
  return [`{${[...before, '"types":{'].join(',')}`, ...types, `}${after.map((entry) => `,${entry}`).join('')}}`];
}

/**
 * The text of the types of an assembly, one piece for each run of types of the same submodule, with the comma between
 * two types at the start of the later piece. A type that is in no submodule belongs to the assembly itself.
 */
function typePieces(assembly: spec.Assembly, typeText: (type: spec.Type) => string): string[] {
  const groupOf = (fqn: string) => {
    const topLevel = fqn.split('.').slice(0, 2).join('.');
    return assembly.submodules?.[topLevel] != null ? topLevel : assembly.name;
  };
  const pieces: Array<{ group: string; entries: string[] }> = [];
  for (const [fqn, type] of Object.entries(assembly.types ?? {})) {
    const group = groupOf(fqn);
    if (pieces.length === 0 || pieces[pieces.length - 1].group !== group) {
      pieces.push({ group, entries: [] });
    }
    pieces[pieces.length - 1].entries.push(`${JSON.stringify(fqn)}:${typeText(type)}`);
  }
  return pieces.map(({ entries }, i) => `${i > 0 ? ',' : ''}${entries.join(',')}`);
}

/**
 * The compressed files of `fingerprint(assembly)` in watch mode, where each build changes only a few types. The text
 * of each type is made once and kept, a piece of the text is compressed again only when it changed, and the files are
 * not made again for an assembly that did not change.
 *
 * @internal for watch mode.
 */
export class AssemblyFiles {
  /** The text of each type as `fingerprint` sorts it. A type is frozen once its text is kept, so it cannot change. */
  private readonly typeTexts = new WeakMap<spec.Type, string>();
  /** The last text of each piece, by its place in the text, and that text compressed. */
  private members: Array<{ readonly text: string; readonly gzipped: Uint8Array }> = [];
  private lastHash?: string;

  /** The files, or `undefined` when they are the same as those of the last call. */
  public compressed(assembly: spec.Assembly): AssemblyFile[] | undefined {
    delete (assembly as any).fingerprint;
    const pieces = textPieces(sortedOnTop(assembly), (type) => this.typeText(type));
    const hash = crypto.createHash('sha256');
    for (const piece of pieces) {
      hash.update(piece);
    }
    const fingerprintText = hash.digest('base64');
    if (fingerprintText === this.lastHash) {
      return undefined;
    }
    this.lastHash = fingerprintText;
    // The fingerprint is the last key of `fingerprint(assembly)`, so its text goes at the end of the last piece.
    const last = pieces.length - 1;
    pieces[last] = `${pieces[last].slice(0, -1)},"fingerprint":${JSON.stringify(fingerprintText)}}`;
    // A piece is compressed again only when its text differs from the piece at its place in the last call.
    const previous = this.members;
    this.members = [];
    return compressedFiles(pieces, (text) => {
      const i = this.members.length;
      const member = previous[i]?.text === text ? previous[i] : { text, gzipped: zlib.gzipSync(text) };
      this.members.push(member);
      return member.gzipped;
    });
  }

  private typeText(type: spec.Type): string {
    let text = this.typeTexts.get(type);
    if (text == null) {
      text = JSON.stringify(sortJson(type));
      this.typeTexts.set(deepFreeze(type), text);
    }
    return text;
  }
}

/**
 * The assembly with its keys sorted, and the values of the keys sorted inside, like `sortJson`, except for the types:
 * those are only put in the order of their fqns, since `AssemblyFiles` keeps the sorted text of each.
 */
function sortedOnTop(assembly: spec.Assembly): spec.Assembly {
  const sorted: any = {};
  for (const key of Object.keys(assembly).sort()) {
    const value = (assembly as any)[key];
    sorted[key] = key === 'types' ? sortKeys(value) : sortJson(value);
  }
  return sorted;
}

function sortKeys<T>(value: Readonly<Record<string, T>>): Record<string, T> {
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, value[key]]),
  );
}

/** Freeze an object and everything in it. */
function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) {
      deepFreeze(child);
    }
  }
  return value;
}

/** The `.jsii` file that points to the compressed file, and the compressed file: one gzip member for each piece. */
function compressedFiles(
  pieces: readonly string[],
  gzip: (piece: string) => Uint8Array = (piece) => zlib.gzipSync(piece),
): AssemblyFile[] {
  const text = (value: string) => new TextEncoder().encode(value);
  const gzipped = Buffer.concat(pieces.map(gzip));
  return [
    {
      name: spec.SPEC_FILE_NAME,
      data: text(
        JSON.stringify({
          schema: 'jsii/file-redirect',
          compression: 'gzip',
          filename: spec.SPEC_FILE_NAME_COMPRESSED,
        }),
      ),
    },
    { name: spec.SPEC_FILE_NAME_COMPRESSED, data: new Uint8Array(gzipped) },
  ];
}

/**
 * A copy of `value` with the keys of every object sorted, like `sort-json`. That one copies its options for every node
 * and sorts the indices of every array as text, filling the copy out of order (it took 4s of the 5s of the fingerprint
 * of aws-cdk-lib's assembly). The arrays here keep their order, which is all its result is for them.
 */
function sortJson(value: any): any {
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(sortJson);
  }
  const copy: any = {};
  for (const key of Object.keys(value).sort()) {
    copy[key] = sortJson(value[key]);
  }
  return copy;
}
