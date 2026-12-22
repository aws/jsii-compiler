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
function textPieces(assembly: spec.Assembly): string[] {
  const before: string[] = [];
  const after: string[] = [];
  let types: string[] | undefined;
  for (const [key, value] of Object.entries(assembly)) {
    if (value === undefined) {
      continue;
    }
    if (key === 'types') {
      types = typePieces(assembly);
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
function typePieces(assembly: spec.Assembly): string[] {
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
    pieces[pieces.length - 1].entries.push(`${JSON.stringify(fqn)}:${JSON.stringify(type)}`);
  }
  return pieces.map(({ entries }, i) => `${i > 0 ? ',' : ''}${entries.join(',')}`);
}

/** The `.jsii` file that points to the compressed file, and the compressed file: one gzip member for each piece. */
function compressedFiles(pieces: readonly string[]): AssemblyFile[] {
  const text = (value: string) => new TextEncoder().encode(value);
  const gzipped = Buffer.concat(pieces.map((piece) => zlib.gzipSync(piece)));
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
