/*
 * ---------------------------------------------------------------------------
 * The data of the quick fixes of a jsii item, made by the checks from the
 * node the diagnostic points at. A warning gets where `@jsii suppress` goes.
 * An error whose code is in `FIXES` gets its fixes, with the positions of
 * their edits. The language server turns them into code actions
 * (`quick-fixes.ts`) and moves their positions with the edits of the file.
 * ---------------------------------------------------------------------------
 */
import { pathToFileURL } from 'node:url';

import { TypeScriptApi, TypeScriptProject } from '../compiler-host';
import { DiagnosticCategory } from '../diagnostic';
import { JsiiDiagnostic } from '../jsii-diagnostic';
import { posixPath } from '../utils';
import { FixData, JsiiItemData, LspRange, positionAt } from './lsp-protocol';
import { docCommentBefore } from './quick-fixes';

/** What the fixes of a diagnostic are made from. */
export interface FixContext {
  readonly diagnostic: JsiiDiagnostic;
  /** The node the diagnostic points at. */
  readonly node: any;
  /** The text of the file of the node. */
  readonly text: string;
  readonly ts: TypeScriptApi;
  readonly project: TypeScriptProject;
  readonly projectRoot: string;
}

/** The fixes of each code that has some. */
const FIXES: Record<number, (context: FixContext) => FixData[] | Promise<FixData[]>> = {
  1000: removeConstOfEnum,
  7001: removeStructMarker,
  3000: exportHiddenType,
  3001: exportHiddenType,
  3008: makePropertyReadonly,
  7000: fixParamTag,
  8000: renameAsSuggested,
  8001: renameAsSuggested,
  8002: renameAsSuggested,
  8003: renameAsSuggested,
  8006: markInternal,
  8007: renameAsSuggested,
};

/**
 * The data of the quick fixes of a diagnostic that was not suppressed and points at a node, if it has any: where
 * `@jsii suppress` goes for a warning, and the fixes of its code.
 */
export async function quickFixData(context: Omit<FixContext, 'text'>): Promise<JsiiItemData | undefined> {
  const { diagnostic, node } = context;
  const file = diagnostic.file;
  if (node == null || file == null || node.getSourceFile?.()?.fileName !== file.fileName) {
    return undefined;
  }
  const declaration =
    diagnostic.category === DiagnosticCategory.Warning ? declarationAround(node, context.ts) : undefined;
  const declarationStart = declaration != null ? positionAt(file.text, startOf(declaration)) : undefined;
  let fixes: FixData[] = [];
  try {
    fixes = (await FIXES[diagnostic.jsiiCode]?.({ ...context, text: file.text })) ?? [];
  } catch {
    // A fix that cannot be made, such as when TypeScript's process is gone, is left out.
  }
  if (declarationStart == null && fixes.length === 0) {
    return undefined;
  }
  return { ...(declarationStart != null ? { declarationStart } : {}), ...(fixes.length > 0 ? { fixes } : {}) };
}

/** The declarations that can have a doc comment of their own, from which `@jsii suppress` directives are read. */
function documentedKinds({ SyntaxKind }: TypeScriptApi): ReadonlySet<number> {
  return new Set([
    SyntaxKind.ClassDeclaration,
    SyntaxKind.InterfaceDeclaration,
    SyntaxKind.EnumDeclaration,
    SyntaxKind.EnumMember,
    SyntaxKind.ModuleDeclaration,
    SyntaxKind.TypeAliasDeclaration,
    SyntaxKind.FunctionDeclaration,
    SyntaxKind.VariableStatement,
    SyntaxKind.Constructor,
    SyntaxKind.MethodDeclaration,
    SyntaxKind.MethodSignature,
    SyntaxKind.PropertyDeclaration,
    SyntaxKind.PropertySignature,
    SyntaxKind.GetAccessor,
    SyntaxKind.SetAccessor,
  ]);
}

/** The innermost declaration around `node` (or `node` itself) that can have a doc comment of its own. */
function declarationAround(node: any, ts: TypeScriptApi): any {
  const kinds = documentedKinds(ts);
  let current = node;
  while (current != null && !kinds.has(current.kind)) {
    current = current.parent;
  }
  return current;
}

function startOf(node: any): number {
  return node.getStart(node.getSourceFile());
}

function rangeOfOffsets(text: string, start: number, end: number): LspRange {
  return { start: positionAt(text, start), end: positionAt(text, end) };
}

/** JSII8000-8003 and JSII8007: rename the name to the one the message suggests, in every file. */
function renameAsSuggested({ diagnostic, node, text, ts }: FixContext): FixData[] {
  const newName = /Rename "[^"]*" to "([^"]+)"/.exec(diagnostic.messageText)?.[1];
  if (newName == null || node.kind !== ts.SyntaxKind.Identifier) {
    return [];
  }
  return [
    {
      title: `Rename to "${newName}"`,
      isPreferred: true,
      rename: { position: positionAt(text, startOf(node)), newName },
    },
  ];
}

/** JSII8006: mark the member `@internal` in its doc comment. */
function markInternal({ node, text, ts }: FixContext): FixData[] {
  const declaration = declarationAround(node, ts);
  return declaration == null
    ? []
    : [
        {
          title: 'Mark as @internal',
          isPreferred: true,
          docTag: { declarationStart: positionAt(text, startOf(declaration)), tag: '@internal' },
        },
      ];
}

/** JSII3008: make the property of the struct `readonly`. */
function makePropertyReadonly({ node, text, ts }: FixContext): FixData[] {
  const { SyntaxKind } = ts;
  if (node.kind !== SyntaxKind.Identifier || node.parent?.kind !== SyntaxKind.PropertySignature) {
    return [];
  }
  const at = positionAt(text, startOf(node));
  return [
    {
      title: 'Make the property readonly',
      isPreferred: true,
      edits: [{ range: { start: at, end: at }, newText: 'readonly ' }],
    },
  ];
}

/** JSII1000: make the `const enum` a plain `enum`. */
function removeConstOfEnum({ node, text }: FixContext): FixData[] {
  const start = startOf(node);
  const end = node.end + (/^\s*/.exec(text.slice(node.end))?.[0].length ?? 0);
  return [
    { title: 'Remove "const"', isPreferred: true, edits: [{ range: rangeOfOffsets(text, start, end), newText: '' }] },
  ];
}

/** The two ways to ask for a struct, as JSII7001 names them, and how each is written. */
const STRUCT_MARKERS = [
  {
    message: '"@jsii struct" directive',
    tag: '@jsii',
    written: /^@jsii\s+struct\b[ \t]*/,
    title: 'Remove "@jsii struct"',
  },
  { message: '"@struct" hint', tag: '@struct', written: /^@struct(?![\w-])[ \t]*/, title: 'Remove @struct' },
];

/**
 * JSII7001 on `@jsii struct` or `@struct` where it cannot make a struct: remove what the message names, with its
 * line when nothing else is on it.
 */
function removeStructMarker({ diagnostic, node, text }: FixContext): FixData[] {
  const marker = STRUCT_MARKERS.find((m) => diagnostic.messageText.includes(m.message));
  const tag = marker != null ? text.lastIndexOf(marker.tag, startOf(node)) : -1;
  const written = tag >= 0 ? marker!.written.exec(text.slice(tag))?.[0] : undefined;
  if (written == null) {
    return [];
  }
  const lineStart = text.lastIndexOf('\n', tag - 1) + 1;
  const newline = text.indexOf('\n', tag);
  const lineEnd = newline < 0 ? text.length : newline + 1;
  const rest = text.slice(lineStart, tag) + text.slice(tag + written.length, lineEnd);
  const alone = /^\s*(\/\*\*|\*)?\s*(\*\/)?\s*$/.test(rest);
  const [start, end] = alone ? [lineStart, lineEnd] : [tag, tag + written.length];
  return [
    { title: marker!.title, isPreferred: true, edits: [{ range: rangeOfOffsets(text, start, end), newText: '' }] },
  ];
}

/**
 * JSII3000 and JSII3001: export the type the API uses, when it is a top-level declaration of a source file of the
 * project without `export` and without `@internal`. In a file that the entry point does not export, the type stays
 * unexported from the package, and the item stays too.
 */
async function exportHiddenType({ node, ts, project, projectRoot }: FixContext): Promise<FixData[]> {
  const { SyntaxKind } = ts;
  const symbol = await project.checker.getSymbolAtLocation(node.typeName ?? node);
  const declaration = await symbol?.declarations?.[0]?.resolve(project);
  const sourceFile = declaration?.getSourceFile();
  const fileName: string | undefined = sourceFile?.fileName;
  const exportable = [
    SyntaxKind.ClassDeclaration,
    SyntaxKind.InterfaceDeclaration,
    SyntaxKind.EnumDeclaration,
    SyntaxKind.TypeAliasDeclaration,
  ];
  if (
    declaration == null ||
    fileName == null ||
    fileName.endsWith('.d.ts') ||
    !fileName.startsWith(`${posixPath(projectRoot)}/`) ||
    fileName.includes('/node_modules/') ||
    declaration.parent?.kind !== SyntaxKind.SourceFile ||
    !exportable.includes(declaration.kind) ||
    (declaration.modifiers ?? []).some(
      (m: any) => m.kind === SyntaxKind.ExportKeyword || m.kind === SyntaxKind.Decorator,
    )
  ) {
    return [];
  }
  const text: string = sourceFile.text;
  const docs = docCommentBefore(text, startOf(declaration));
  if (docs != null && /@internal\b/.test(text.slice(docs.start, docs.end))) {
    return [];
  }
  const at = positionAt(text, startOf(declaration));
  const edit = { range: { start: at, end: at }, newText: 'export ' };
  const name = declaration.name?.text ?? 'the type';
  const title = `Export "${name}"`;
  return fileName === node.getSourceFile().fileName
    ? [{ title, isPreferred: true, edits: [edit] }]
    : [{ title, isPreferred: true, external: { uri: pathToFileURL(fileName).href, edits: [edit] } }];
}

/**
 * JSII7000: an `@param` names no parameter of the method. With exactly one parameter that no `@param` names, rename
 * the tag to it; else remove the tag.
 */
function fixParamTag({ diagnostic, node, text }: FixContext): FixData[] {
  const name = /non-existent @param "([^"]*)"/.exec(diagnostic.messageText)?.[1];
  const comment = docCommentBefore(text, startOf(node));
  if (name == null || comment == null) {
    return [];
  }
  const docs = text.slice(comment.start, comment.end);
  const tags = [...docs.matchAll(/@param\s+(?:\{[^}]*\}\s*)?([\w$]+)/g)];
  const tag = tags.find((m) => m[1] === name);
  if (tag == null) {
    return [];
  }
  const documented = new Set(tags.map((m) => m[1]));
  const undocumented = (node.parameters ?? [])
    .map((p: any) => text.slice(startOf(p.name), p.name.end))
    .filter((p: string) => !documented.has(p));
  const nameStart = comment.start + tag.index! + tag[0].length - name.length;
  if (undocumented.length === 1) {
    const range = rangeOfOffsets(text, nameStart, nameStart + name.length);
    return [
      {
        title: `Rename @param "${name}" to "${undocumented[0]}"`,
        isPreferred: true,
        edits: [{ range, newText: undocumented[0] }],
      },
    ];
  }
  return [
    {
      title: `Remove @param "${name}"`,
      edits: [{ range: paramTagRange(text, comment, comment.start + tag.index!), newText: '' }],
    },
  ];
}

/**
 * The text of the tag that starts at `tagStart`: its lines up to the next tag or the end of the comment, or only the
 * tag when it shares its line with other text.
 */
function paramTagRange(text: string, comment: { start: number; end: number }, tagStart: number): LspRange {
  const lineStart = text.lastIndexOf('\n', tagStart - 1) + 1;
  const ownLine = /^\s*\*\s*$/.test(text.slice(lineStart, tagStart)) && lineStart > comment.start;
  const rest = text.slice(tagStart, comment.end - 2);
  // The tag ends where the next tag starts, or at the end of the comment.
  const next = /\n[ \t]*\*[ \t]*@/.exec(rest);
  if (ownLine) {
    const end = next != null ? tagStart + next.index + 1 : text.lastIndexOf('\n', comment.end - 2) + 1;
    return rangeOfOffsets(text, lineStart, Math.max(end, lineStart));
  }
  const tagEnd = tagStart + (next?.index ?? rest.trimEnd().length);
  return rangeOfOffsets(text, tagStart, tagEnd);
}
