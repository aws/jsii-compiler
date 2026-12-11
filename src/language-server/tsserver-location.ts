/*
 * ---------------------------------------------------------------------------
 * Finds the `tsserver.js` of TypeScript 6 (or older) that the jsii language
 * server for VS Code's built-in TypeScript support wraps (`tsserver-main.ts`).
 * ---------------------------------------------------------------------------
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

/** Where a `tsserver.js` was found. */
export interface TsServerLocation {
  readonly tsserver: string;
  /** `project` for the project's own `typescript`, `editor` for the copy that ships with VS Code. */
  readonly source: 'project' | 'editor';
}

/**
 * The `tsserver.js` to wrap: the one of the project's own `typescript` when that is older than TypeScript 7, which has
 * no `tsserver.js`, else the one that ships with VS Code, found from the executable that runs this process. Gives
 * `undefined` when there is neither.
 *
 * @param packageRoot the directory of the jsii package; `typescript` is resolved from there, as the project's files do.
 * @param execPath the executable that runs this process. VS Code starts the server with its own executable.
 */
export function findTsServer(packageRoot: string, execPath: string): TsServerLocation | undefined {
  const projectTsServer = projectTypeScriptServer(packageRoot);
  if (projectTsServer != null) {
    return { tsserver: projectTsServer, source: 'project' };
  }
  const editorTsServer = editorTypeScriptServer(execPath);
  return editorTsServer != null ? { tsserver: editorTsServer, source: 'editor' } : undefined;
}

function projectTypeScriptServer(packageRoot: string): string | undefined {
  try {
    const packageJson = require.resolve('typescript/package.json', { paths: [packageRoot] });
    const major = Number(/^(\d+)\./.exec(JSON.parse(fs.readFileSync(packageJson, 'utf8')).version)?.[1]);
    const tsserver = path.join(path.dirname(packageJson), 'lib', 'tsserver.js');
    return major < 7 && fs.existsSync(tsserver) ? tsserver : undefined;
  } catch {
    return undefined;
  }
}

/** Where VS Code keeps the TypeScript it ships with, inside its `resources/app` directory. */
const EDITOR_TSSERVER = path.join('extensions', 'node_modules', 'typescript', 'lib', 'tsserver.js');

/**
 * The `tsserver.js` that ships with the VS Code whose executable is `execPath`. The `resources` directory is next to
 * the executable on Linux and on Windows, or in a directory named after the commit on newer Windows builds. On macOS
 * it is `Contents/Resources` of the outermost `.app`, while the executable is in a helper app inside it.
 */
function editorTypeScriptServer(execPath: string): string | undefined {
  const candidates: string[] = [];
  const executableDir = path.dirname(execPath);
  candidates.push(path.join(executableDir, 'resources', 'app', EDITOR_TSSERVER));
  // The VS Code server of a remote window has its `node` next to `extensions`, without `resources/app`.
  candidates.push(path.join(executableDir, EDITOR_TSSERVER));
  for (const entry of readDirectories(executableDir)) {
    candidates.push(path.join(executableDir, entry, 'resources', 'app', EDITOR_TSSERVER));
  }
  const app = /^(.*?\.app)[/\\]Contents[/\\]/.exec(execPath)?.[1];
  if (app != null) {
    candidates.push(path.join(app, 'Contents', 'Resources', 'app', EDITOR_TSSERVER));
  }
  return candidates.find((candidate) => fs.existsSync(candidate));
}

function readDirectories(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    return [];
  }
}
