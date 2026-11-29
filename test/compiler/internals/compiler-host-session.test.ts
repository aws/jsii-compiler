import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { CompilerHost, loadTypeScriptApi, resolveTypeScript7PackageDir } from '../../../src/compiler-host';

// The session with the TypeScript 7 process: the host that owns it, its timing, and the checker it hands out.

let projectRoot: string;
let host: CompilerHost | undefined;

beforeEach(() => {
  projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jsii-compiler-host-'));
  fs.writeFileSync(
    path.join(projectRoot, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { target: 'es2022', module: 'node20', strict: true }, include: ['*.ts'] }),
  );
  fs.writeFileSync(path.join(projectRoot, 'a.ts'), 'export class A { public readonly x = 1; }\nexport const b = 2;\n');
});

afterEach(() => {
  host?.close();
  host = undefined;
  fs.rmSync(projectRoot, { recursive: true, force: true });
});

describe('loadTypeScriptApi', () => {
  test('is loaded once', () => {
    expect(loadTypeScriptApi()).toBe(loadTypeScriptApi());
    expect(loadTypeScriptApi().version).toBe(
      JSON.parse(fs.readFileSync(path.join(resolveTypeScript7PackageDir(), 'package.json'), 'utf8')).version,
    );
  });
});

describe('CompilerHost', () => {
  test('hands out the program and the checker of the project', () => {
    host = CompilerHost.open(projectRoot);
    const project = host.getProject();
    expect(project.rootFileNames).toEqual([path.join(projectRoot, 'a.ts')]);
    expect(project.parsedCommandLine.options.strict).toBe(true);
    expect(project.program.getSourceFile(path.join(projectRoot, 'a.ts'))).toBeDefined();
  });

  test('fails when the configuration is not a project it opened', () => {
    host = CompilerHost.open(projectRoot);
    (host as any).tsconfigPath = path.join(projectRoot, 'other.json');
    expect(() => host!.getProject()).toThrow(
      `TypeScript project not found for ${path.join(projectRoot, 'other.json')}`,
    );
  });

  test('answers the type of a node once, and the types of several nodes in one request', () => {
    host = CompilerHost.open(projectRoot);
    const { program, checker } = host.getProject();
    const file = program.getSourceFile(path.join(projectRoot, 'a.ts'));
    const [classDecl, constStatement] = file.statements;

    const first = checker.getTypeAtLocation(classDecl);
    expect(checker.getTypeAtLocation(classDecl)).toBe(first);

    const [again, other] = checker.getTypeAtLocation([classDecl, constStatement, classDecl]);
    expect(again).toBe(first);
    expect(other).toBeDefined();
    // Everything is cached now.
    expect(checker.getTypeAtLocation([classDecl, constStatement])).toEqual([first, other]);
  });

  test('passes on nodes that have no id', () => {
    host = CompilerHost.open(projectRoot);
    const { checker } = host.getProject();
    // A node without an id is passed on to the checker as it is, alone or in a list (which then refuses it).
    expect(() => checker.getTypeAtLocation({})).toThrow();
    expect(() => checker.getTypeAtLocation([{}])).toThrow();
  });

  test('does not collect timing unless it was asked to', () => {
    host = CompilerHost.open(projectRoot);
    expect(host.getTimingInfo()?.enabled).toBe(false);
  });

  test('has no timing when its process cannot tell', () => {
    host = CompilerHost.open(projectRoot);
    const real = (host as any).api;
    (host as any).api = {
      getTimingInfo: () => {
        throw new Error('gone');
      },
    };
    expect(host.getTimingInfo()).toBeUndefined();
    (host as any).api = real;
  });

  test('reports its timing when it collects it', () => {
    process.env.JSII_TS7_TIMING = '1';
    try {
      host = CompilerHost.open(projectRoot);
    } finally {
      delete process.env.JSII_TS7_TIMING;
    }
    host.getProject().program.getSourceFile(path.join(projectRoot, 'a.ts'));
    expect(host.getTimingInfo()?.totals?.requestCount).toBeGreaterThan(0);
  });

  test('closes more than once, and when its process is gone', () => {
    host = CompilerHost.open(projectRoot);
    host.close();
    expect(() => host!.close()).not.toThrow();
  });

  test('closes when the snapshot and the process cannot be closed any more', () => {
    host = CompilerHost.open(projectRoot);
    const gone = () => {
      throw new Error('EPIPE');
    };
    const real = { snapshot: (host as any).snapshot, api: (host as any).api };
    (host as any).snapshot = { dispose: gone };
    (host as any).api = { close: gone };
    expect(() => host!.close()).not.toThrow();
    // Close the real ones, so the process does not outlive the test.
    real.snapshot.dispose();
    real.api.close();
  });
});
