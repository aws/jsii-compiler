import * as spec from '@jsii/spec';

import { isAllowedCovariantSubtype } from '../../../src/type-analysis';
import { createTypeResolver } from '../../../src/type-reference';

const named = (fqn: string): spec.NamedTypeReference => ({ fqn });
const primitive = (p: spec.PrimitiveType): spec.PrimitiveTypeReference => ({ primitive: p });

function classType(name: string, base?: string, interfaces?: string[]): spec.ClassType {
  return {
    assembly: 'test',
    fqn: `test.${name}`,
    kind: spec.TypeKind.Class,
    name,
    base: base ? `test.${base}` : undefined,
    interfaces: interfaces?.map((i) => `test.${i}`),
  };
}

function interfaceType(name: string, interfaces?: string[]): spec.InterfaceType {
  return {
    assembly: 'test',
    fqn: `test.${name}`,
    kind: spec.TypeKind.Interface,
    name,
    interfaces: interfaces?.map((i) => `test.${i}`),
  };
}

function enumType(name: string): spec.EnumType {
  return { assembly: 'test', fqn: `test.${name}`, kind: spec.TypeKind.Enum, name, members: [] };
}

/**
 * Hierarchy used by the tests:
 *
 *   Base <- Middle <- Leaf                    (classes)
 *   IRoot <- IMid <- ILeaf                    (interfaces)
 *   Middle implements IMid; Leaf implements IOther
 *   Implementer extends Middle  (inherits IMid via its base class)
 *   Unrelated, Color (enum)
 */
const types: Record<string, spec.Type> = Object.fromEntries(
  [
    classType('Base'),
    classType('Middle', 'Base', ['IMid']),
    classType('Leaf', 'Middle', ['IOther']),
    classType('Inheritor', 'Middle'),
    classType('Unrelated'),
    classType('ExtendsEnum', 'Color'),
    interfaceType('IRoot'),
    interfaceType('IMid', ['IRoot']),
    interfaceType('ILeaf', ['IMid']),
    interfaceType('IOther'),
    interfaceType('IUnrelated'),
    enumType('Color'),
  ].map((t) => [t.fqn, t]),
);

const assembly = {
  name: 'test',
  types,
} as unknown as spec.Assembly;

const dereference = createTypeResolver(assembly, []);

function isCovariant(sub: spec.TypeReference | undefined, sup: spec.TypeReference | undefined) {
  return isAllowedCovariantSubtype(sub, sup, dereference);
}

// Over hand-made assemblies, the cases of `isAllowedCovariantSubtype` that a build does not reach: the checks of the
// assembler and the validator compare primitive types before they call it, and a build only makes named references
// that are deeply equal when they resolve to the same type. The covariance rules as a build applies them are in
// test/class-covariance-rules.test.ts.
describe('isAllowedCovariantSubtype', () => {
  test('different primitives are not covariant', () => {
    expect(isCovariant(primitive(spec.PrimitiveType.String), primitive(spec.PrimitiveType.Number))).toBe(false);
  });

  test('a primitive is not covariant to a named type, nor the other way around', () => {
    expect(isCovariant(primitive(spec.PrimitiveType.Any), named('test.Base'))).toBe(false);
    expect(isCovariant(named('test.Base'), primitive(spec.PrimitiveType.Any))).toBe(false);
  });

  test('two references that resolve to the same interface are covariant', () => {
    // The references are not deeply equal, but both resolve to the same interface type
    const withExtraProperty = { fqn: 'test.IMid', extra: true } as spec.NamedTypeReference;
    expect(isCovariant(withExtraProperty, named('test.IMid'))).toBe(true);
  });
});
