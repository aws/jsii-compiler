import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { findTsServer } from '../../../src/language-server/tsserver-location';

// The lookup of tsserver.js, on fake layouts of a project and of VS Code.

let root: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jsii-tsserver-location-')));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function write(file: string, content = '') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/** A project with its own `typescript` of `version`, with or without `lib/tsserver.js`. */
function project(version?: string, withTsServer = true): string {
  const dir = path.join(root, 'project');
  write(path.join(dir, 'package.json'), '{}');
  if (version != null) {
    const typescript = path.join(dir, 'node_modules', 'typescript');
    write(path.join(typescript, 'package.json'), JSON.stringify({ name: 'typescript', version }));
    if (withTsServer) {
      write(path.join(typescript, 'lib', 'tsserver.js'));
    }
  }
  return dir;
}

/** The `tsserver.js` that ships with VS Code, below `appDir` (its `resources/app` or its like). */
function editorTsServer(appDir: string): string {
  const tsserver = path.join(appDir, 'extensions', 'node_modules', 'typescript', 'lib', 'tsserver.js');
  write(tsserver);
  return tsserver;
}

const LINUX = () => {
  const exec = path.join(root, 'usr', 'share', 'code', 'code');
  return { exec, tsserver: editorTsServer(path.join(root, 'usr', 'share', 'code', 'resources', 'app')) };
};

test("the project's own TypeScript 6 comes first", () => {
  const dir = project('6.0.3');
  expect(findTsServer(dir, LINUX().exec)).toEqual({
    tsserver: path.join(dir, 'node_modules', 'typescript', 'lib', 'tsserver.js'),
    source: 'project',
  });
});

test.each([
  ['TypeScript 7', project.bind(undefined, '7.1.1-rc', false)],
  ['TypeScript 7 with a tsserver.js', project.bind(undefined, '7.0.0', true)],
  ['no TypeScript', project.bind(undefined, undefined, true)],
])("with %s in the project, VS Code's copy is next", (_, makeProject) => {
  const dir = makeProject();
  const { exec, tsserver } = LINUX();
  expect(findTsServer(dir, exec)).toEqual({ tsserver, source: 'editor' });
});

test('VS Code on Windows, with the resources next to the executable or in a directory of the commit', () => {
  const dir = project();
  const install = path.join(root, 'Microsoft VS Code');
  const exec = path.join(install, 'Code.exe');
  write(exec);
  const tsserver = editorTsServer(path.join(install, '1a2b3c4d5e', 'resources', 'app'));
  expect(findTsServer(dir, exec)).toEqual({ tsserver, source: 'editor' });

  const nextTo = editorTsServer(path.join(install, 'resources', 'app'));
  expect(findTsServer(dir, exec)).toEqual({ tsserver: nextTo, source: 'editor' });
});

test('VS Code on macOS, run by a helper app inside the bundle', () => {
  const dir = project();
  const contents = path.join(root, 'Applications', 'Visual Studio Code.app', 'Contents');
  const exec = path.join(
    contents,
    'Frameworks',
    'Code Helper (Plugin).app',
    'Contents',
    'MacOS',
    'Code Helper (Plugin)',
  );
  const tsserver = editorTsServer(path.join(contents, 'Resources', 'app'));
  expect(findTsServer(dir, exec)).toEqual({ tsserver, source: 'editor' });
});

test('the VS Code server of a remote window', () => {
  const dir = project();
  const server = path.join(root, '.vscode-server', 'cli', 'servers', 'Stable-1a2b', 'server');
  const tsserver = editorTsServer(server);
  expect(findTsServer(dir, path.join(server, 'node'))).toEqual({ tsserver, source: 'editor' });
});

test('neither the project nor the editor has one', () => {
  expect(findTsServer(project('7.1.1-rc', false), path.join(root, 'bin', 'node'))).toBeUndefined();
});
