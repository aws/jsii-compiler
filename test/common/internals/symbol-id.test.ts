import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Assembly } from '@jsii/spec';

import { SymbolIdChecker, symbolIdentifier, SymbolIdSymbol } from '../../../src/common/symbol-id';

// `symbolIdentifier` only reads the symbol flags and two checker methods, so the TypeScript 7 checker can drive it.
describe('symbolIdentifier with a structural checker', () => {
  let packageDir: string;

  beforeEach(() => {
    packageDir = mkdtempSync(join(tmpdir(), 'jsii-symbolid-'));
    mkdirSync(join(packageDir, 'lib'), { recursive: true });
    writeFileSync(join(packageDir, 'lib', 'index.d.ts'), 'export declare class Foo {}\n');
    writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ name: 'testpkg', jsii: {} }));
  });

  afterEach(() => {
    rmSync(packageDir, { force: true, recursive: true });
  });

  interface FakeSymbol extends SymbolIdSymbol {
    readonly qualifiedName: string;
    readonly target?: FakeSymbol;
  }

  const checker: SymbolIdChecker<FakeSymbol> = {
    getAliasedSymbol: (sym) => sym.target ?? sym,
    getFullyQualifiedName: (sym) => sym.qualifiedName,
  };

  test('resolves aliases, and names members with the # separator', () => {
    const target: FakeSymbol = {
      flags: 8192 /* Method */,
      qualifiedName: `"${join(packageDir, 'lib', 'index')}".Foo.bar`,
    };
    const alias: FakeSymbol = { flags: 2097152 /* Alias */, qualifiedName: 'unused', target };

    expect(symbolIdentifier(checker, alias, { assembly: { metadata: {} } as unknown as Assembly })).toEqual(
      'lib/index:Foo#bar',
    );
  });
});
