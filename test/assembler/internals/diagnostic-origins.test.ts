import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { Assembler } from '../../../src/assembler';
import { outputLayout } from '../../../src/compiler';
import { CompilerHost } from '../../../src/compiler-host';
import { JsiiDiagnostic } from '../../../src/jsii-diagnostic';
import { loadProjectInfo } from '../../../src/project-info';

// What the assembler knows about each diagnostic it reports, which the jsii language server shows: the node it points
// at, the type whose visit reported it, the `@jsii suppress` that suppressed it, and whether the validator reported it.

let projectRoot: string;
let host: CompilerHost | undefined;

beforeEach(() => {
  projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jsii-diagnostic-origins-')));
  fs.writeFileSync(
    path.join(projectRoot, 'package.json'),
    JSON.stringify({
      name: 'origins',
      version: '0.0.1',
      license: 'Apache-2.0',
      author: { name: 'John Doe' },
      repository: { type: 'git', url: 'https://github.com/aws/jsii.git' },
      main: 'index.js',
      types: 'index.d.ts',
      jsii: {},
    }),
  );
  fs.writeFileSync(
    path.join(projectRoot, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { target: 'es2022', module: 'node20', strict: true, lib: ['es2022'], declaration: true },
      include: ['**/*.ts'],
      exclude: ['node_modules'],
    }),
  );
});

afterEach(() => {
  host?.close();
  host = undefined;
  fs.rmSync(projectRoot, { recursive: true, force: true });
});

/** The assembler of the project with `source` as its `index.ts`, after it assembled it. */
function assembled(source: string): Assembler {
  fs.writeFileSync(path.join(projectRoot, 'index.ts'), source);
  const projectInfo = loadProjectInfo(projectRoot);
  host?.close();
  host = CompilerHost.open(projectRoot);
  const project = host.getProject();
  const layout = outputLayout({ projectRoot, projectInfo }, project);
  const assembler = new Assembler(host.ts, project, {
    packageJson: projectInfo.packageJson,
    projectInfo,
    projectRoot,
    entry: layout.entry,
    assemblyName: projectInfo.name,
    stripDeprecated: false,
    tscRootDir: layout.tscRootDir,
    tscOutDir: layout.tscOutDir,
    hasTypeScriptErrors: () => false,
  });
  assembler.assemble();
  return assembler;
}

function byCode(assembler: Assembler, code: number): JsiiDiagnostic[] {
  return assembler.diagnostics.filter(
    (d) => JsiiDiagnostic.isJsiiDiagnostic(d) && d.jsiiCode === code,
  ) as JsiiDiagnostic[];
}

test('a warning knows its node, its type, and the @jsii suppress that suppressed it', () => {
  const assembler = assembled(
    [
      'export class Greeter {',
      '  /** @jsii suppress JSII5018 the name is intentional */',
      '  public readonly default = 1;',
      '  public readonly package = 2;',
      '}',
      '',
    ].join('\n'),
  );
  const [suppressed, open] = byCode(assembler, 5018);

  expect(assembler.ownerOf(suppressed)).toBe('origins.Greeter');
  expect(assembler.nodeOf(open).getText()).toBe('package');
  expect(assembler.suppressionOf(suppressed)).toMatchObject({ code: 'JSII5018', reason: 'the name is intentional' });
  expect(assembler.suppressionOf(open)).toBeUndefined();
  expect(assembler.suppressionDirectives().map((d) => d.code)).toEqual(['JSII5018']);
  expect(assembler.isFromValidation(open)).toBe(false);
});

test('the reason of a @jsii suppress keeps its commas and the lines it wraps onto', () => {
  const assembler = assembled(
    [
      'export class Greeter {',
      '  /**',
      '   * @jsii suppress JSII5018 the name is intentional, it mirrors',
      '   * the upstream API',
      '   */',
      '  public readonly default = 1;',
      '}',
      '',
    ].join('\n'),
  );
  const [suppressed] = byCode(assembler, 5018);

  expect(assembler.suppressionOf(suppressed)).toMatchObject({
    code: 'JSII5018',
    reason: 'the name is intentional, it mirrors the upstream API',
  });
});

test('a diagnostic of a deferred check belongs to the type that deferred it, and the validator says so', () => {
  const assembler = assembled(
    ['export interface IBase {', '  greet(): void;', '}', 'export interface Greeter extends IBase {}', ''].join('\n'),
  );
  // An interface that has behavior only through its base: its name is checked once all types are visited.
  const [deferred] = byCode(assembler, 8007);
  expect(assembler.ownerOf(deferred)).toBe('origins.Greeter');
  expect(assembler.isFromValidation(deferred)).toBe(false);
  // A member name that is not camelCase: reported by the validator, when the type model has no error.
  const assemblerWithoutErrors = assembled('export class Foo {\n  public Bar = 1;\n}\n');
  const [validation] = byCode(assemblerWithoutErrors, 8002);
  expect(assemblerWithoutErrors.isFromValidation(validation)).toBe(true);
  expect(assemblerWithoutErrors.nodeOf(validation).getText()).toBe('Bar');
});
