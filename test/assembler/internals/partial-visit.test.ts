import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import * as spec from '@jsii/spec';

import { Assembler, AssemblerOptions } from '../../../src/assembler';
import { outputLayout } from '../../../src/compiler';
import { CompilerHost } from '../../../src/compiler-host';
import { loadProjectInfo } from '../../../src/project-info';

// A run that takes the types of an earlier run and visits again only some of them, as the jsii language server does
// after an edit, gives the same assembly as a full run.

let projectRoot: string;
const hosts: CompilerHost[] = [];

beforeEach(() => {
  projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jsii-partial-visit-')));
  fs.writeFileSync(
    path.join(projectRoot, 'package.json'),
    JSON.stringify({
      name: 'partial',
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
  fs.writeFileSync(path.join(projectRoot, 'index.ts'), "export * from './a';\nexport * from './b';\n");
  fs.writeFileSync(path.join(projectRoot, 'a.ts'), 'export class A {\n  public readonly x = 1;\n}\n');
  fs.writeFileSync(path.join(projectRoot, 'b.ts'), 'export class B {\n  public readonly y = 1;\n}\n');
});

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close();
  fs.rmSync(projectRoot, { recursive: true, force: true });
});

/** An assembler of the project as `host` sees it. */
function assemblerOf(host: CompilerHost, reuse?: AssemblerOptions['reuse']): Assembler {
  const projectInfo = loadProjectInfo(projectRoot);
  const project = host.getProject();
  const layout = outputLayout({ projectRoot, projectInfo }, project);
  return new Assembler(host.ts, project, {
    packageJson: projectInfo.packageJson,
    projectInfo,
    projectRoot,
    entry: layout.entry,
    assemblyName: projectInfo.name,
    stripDeprecated: false,
    tscRootDir: layout.tscRootDir,
    tscOutDir: layout.tscOutDir,
    hasTypeScriptErrors: () => false,
    reuse,
  });
}

async function openHost(): Promise<CompilerHost> {
  const host = await CompilerHost.open(projectRoot);
  hosts.push(host);
  return host;
}

function typesOf(assembly: spec.Assembly) {
  return JSON.parse(JSON.stringify(assembly.types));
}

const EDITED_B = 'export class B {\n  public readonly y = 1;\n  public readonly z = "z";\n}\n';

test.each([
  ['walking the exports again', false],
  ['taking the walk over the exports of the earlier run', true],
])('visiting again only the edited type, %s, gives the assembly of a full run', async (_, keepWalk) => {
  const host = await openHost();
  const first = assemblerOf(host);
  const before = await first.assemble();
  expect([...first.typeDeclarations().keys()]).toEqual(['partial.A', 'partial.B']);

  const bFile = path.join(projectRoot, 'b.ts');
  await host.update({ [bFile]: EDITED_B }, [bFile]);
  const selected: Array<ReadonlyMap<string, any>> = [];
  const partial = await assemblerOf(host, {
    types: before.types ?? {},
    select: async (declarations) => {
      selected.push(declarations);
      return { revisit: new Set(['partial.B']), errorsElsewhere: false };
    },
    exportWalk: keepWalk ? first.exportWalk() : undefined,
  }).assemble();

  fs.writeFileSync(bFile, EDITED_B);
  const full = await assemblerOf(await openHost()).assemble();
  expect(typesOf(partial)).toEqual(typesOf(full));
  expect(Object.keys(partial.types!['partial.B'] as spec.ClassType)).toContain('properties');
  expect((partial.types!['partial.B'] as spec.ClassType).properties!.map((p) => p.name)).toEqual(['y', 'z']);
  expect([...selected[0].keys()]).toEqual(['partial.A', 'partial.B']);
});

test('a type that is not visited again is taken as the earlier run gave it', async () => {
  const host = await openHost();
  const before = await assemblerOf(host).assemble();
  const marked = { ...before.types!['partial.A'], docs: { summary: 'from the earlier run' } };
  const again = await assemblerOf(host, {
    types: { ...before.types, 'partial.A': marked },
    select: async () => ({ revisit: new Set(['partial.B']), errorsElsewhere: false }),
  }).assemble();
  expect(again.types!['partial.A'].docs).toEqual({ summary: 'from the earlier run' });
});

test('a selection that gives nothing visits every type', async () => {
  const host = await openHost();
  const before = await assemblerOf(host).assemble();
  const again = await assemblerOf(host, {
    types: { 'partial.A': { ...before.types!['partial.A'], docs: { summary: 'old' } } },
    select: async () => undefined,
  }).assemble();
  expect(typesOf(again)).toEqual(typesOf(before));
});

test('an error in a type taken from the earlier run keeps the validator from running', async () => {
  fs.writeFileSync(path.join(projectRoot, 'a.ts'), 'export class A {\n  public readonly Bad = 1;\n}\n');
  const host = await openHost();
  const full = assemblerOf(host);
  await full.assemble();
  expect(full.diagnostics.map((d) => (d as any).jsiiCode)).toContain(8002);

  const partial = assemblerOf(host, {
    types: {},
    select: async () => ({ revisit: new Set(['partial.A', 'partial.B']), errorsElsewhere: true }),
  });
  await partial.assemble();
  expect(partial.diagnostics.map((d) => (d as any).jsiiCode)).not.toContain(8002);
});
