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
 * be transferred to another thread.
 */
export function assemblyFiles(assembly: spec.Assembly, compress: boolean): AssemblyFile[] {
  const text = (value: string) => new TextEncoder().encode(value);
  if (!compress) {
    return [{ name: spec.SPEC_FILE_NAME, data: text(JSON.stringify(assembly, null, 2)) }];
  }
  return compressedFiles(JSON.stringify(assembly));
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
  const sortedText = JSON.stringify(sortJson(assembly));
  const hash = crypto.createHash('sha256').update(sortedText).digest('base64');
  return compressedFiles(`${sortedText.slice(0, -1)},"fingerprint":${JSON.stringify(hash)}}`);
}

/** The `.jsii` file that points to the compressed file, and the compressed file of the assembly's text. */
function compressedFiles(assemblyText: string): AssemblyFile[] {
  const text = (value: string) => new TextEncoder().encode(value);
  const gzipped = zlib.gzipSync(assemblyText);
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
