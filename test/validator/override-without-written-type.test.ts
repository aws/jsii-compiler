import { compileJsiiForTest, JsiiDiagnostic } from '../../src';

jest.setTimeout(60_000);

// An override is checked against the member it overrides. When a member has no type written in the source
// (the type is inferred), there is no type node to report the diagnostic at, so the validator falls back to the name
// of the declaration. Each case below gives the member without a written type on one side, and its counterpart on
// the other side, and checks where the diagnostic is reported.

interface Reported {
  readonly code: number;
  readonly text: string;
  readonly related: string[];
}

async function overrideDiagnostics(source: string, code: number): Promise<Reported[]> {
  const result = await compileJsiiForTest(source, { captureDiagnostics: true });
  // The sources are valid TypeScript
  expect(result.diagnostics.filter((d) => !JsiiDiagnostic.isJsiiDiagnostic(d)).map((d) => d.code)).toEqual([]);
  return result.diagnostics
    .filter(JsiiDiagnostic.isJsiiDiagnostic)
    .filter((d) => d.jsiiCode === code)
    .map((d) => ({
      code: d.jsiiCode,
      text: source.slice(d.start, d.start! + d.length!),
      related: (d.relatedInformation ?? []).map((r) => source.slice(r.start, r.start! + r.length!)),
    }));
}

describe('JSII5003: return type', () => {
  test('derived method without a written return type', async () => {
    const source = `
      export class Base { public m(): string | number { return 1; } }
      export class Derived extends Base { public m() { return 1; } }
    `;
    expect(await overrideDiagnostics(source, 5003)).toEqual([{ code: 5003, text: 'm', related: ['string | number'] }]);
  });

  test('base method without a written return type', async () => {
    const source = `
      export class Base { public m() { return Math.random() > 0.5 ? 'a' as string : 1; } }
      export class Derived extends Base { public m(): string { return 'a'; } }
    `;
    expect(await overrideDiagnostics(source, 5003)).toEqual([{ code: 5003, text: 'string', related: ['m'] }]);
  });
});

describe('JSII5006 and JSII5008: parameters', () => {
  test('derived parameter without a written type changes the type', async () => {
    const source = `
      export class Parent {}
      export class Child extends Parent {}
      export class Base { public m(x: Child): void { void x; } }
      export class Derived extends Base { public m(x = new Parent()): void { void x; } }
    `;
    expect(await overrideDiagnostics(source, 5006)).toEqual([{ code: 5006, text: 'x', related: ['Child'] }]);
  });

  test('base parameter without a written type changes the type', async () => {
    const source = `
      export class Parent {}
      export class Child extends Parent {}
      export class Base { public m(x = new Child()): void { void x; } }
      export class Derived extends Base { public m(x: Parent): void { void x; } }
    `;
    expect(await overrideDiagnostics(source, 5006)).toEqual([{ code: 5006, text: 'Parent', related: ['x'] }]);
  });

  test('derived parameter without a written type becomes optional', async () => {
    const source = `
      export class Base { public m(x: number): void { void x; } }
      export class Derived extends Base { public m(x = 1): void { void x; } }
    `;
    expect(await overrideDiagnostics(source, 5008)).toEqual([{ code: 5008, text: 'x', related: ['number'] }]);
  });

  test('base parameter without a written type becomes required', async () => {
    const source = `
      export class Base { public m(x = 1): void { void x; } }
      export class Derived extends Base { public m(x: number): void { void x; } }
    `;
    expect(await overrideDiagnostics(source, 5008)).toEqual([{ code: 5008, text: 'number', related: ['x'] }]);
  });
});

describe('JSII5004: property type', () => {
  test('derived property without a written type', async () => {
    const source = `
      export class Base { public readonly p: string | number = 1; }
      export class Derived extends Base { public readonly p = 'x'; }
    `;
    expect(await overrideDiagnostics(source, 5004)).toEqual([{ code: 5004, text: 'p', related: ['string | number'] }]);
  });

  test('derived accessor without a written type', async () => {
    const source = `
      export class Base { public get p(): string | number { return 1; } }
      export class Derived extends Base { public get p() { return 1; } }
    `;
    expect(await overrideDiagnostics(source, 5004)).toEqual([{ code: 5004, text: 'p', related: ['string | number'] }]);
  });

  test('base accessor without a written type', async () => {
    const source = `
      export class Base { public get p() { return Math.random() > 0.5 ? 'a' as string : 1; } }
      export class Derived extends Base { public get p(): string { return 'a'; } }
    `;
    expect(await overrideDiagnostics(source, 5004)).toEqual([{ code: 5004, text: 'string', related: ['p'] }]);
  });
});

describe('JSII5009: property optionality', () => {
  test('derived property without a written type becomes required', async () => {
    const source = `
      export class Base { public readonly p?: string; }
      export class Derived extends Base { public readonly p = 'x'; }
    `;
    expect(await overrideDiagnostics(source, 5009)).toEqual([{ code: 5009, text: 'p', related: ['?'] }]);
  });

  test('base property without a written type is optional', async () => {
    const source = `
      export class Base { public readonly p = 'x' as string | undefined; }
      export class Derived extends Base { public readonly p: string = 'x'; }
    `;
    expect(await overrideDiagnostics(source, 5009)).toEqual([{ code: 5009, text: 'string', related: ['p'] }]);
  });
});
