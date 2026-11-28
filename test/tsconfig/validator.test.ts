import fc from 'fast-check';
import { Match, ObjectValidator, RuleSet } from '../../src/tsconfig/validator';

const expectViolation = (expectedMessage: string, expected: any, actual: any) => {
  return (message: string) => {
    expect(message).toMatch(expectedMessage);
    expect(message).toContain(String(JSON.stringify(expected))); // JSON.stringify might return undefined, force it as string
    expect(message).toContain(String(JSON.stringify(actual)));
  };
};

function assertOneOfFails(params?: fc.Parameters<[Array<string | number>]>) {
  fc.assert(
    fc.property(
      fc.uniqueArray(fc.oneof(fc.string(), fc.integer(), fc.float()), {
        minLength: 1,
        // mimic what the matcher does: `includes` treats 0 and -0 as the same value
        comparator: 'SameValueZero',
      }),
      (possible) => {
        const allowed = possible.slice(0, -1);
        const actual = possible.at(-1);
        return !Match.oneOf(...allowed)(actual, {
          reporter: expectViolation('Expected value to be one of', allowed, actual),
        });
      },
    ),
    params,
  );
}

describe('Built-in matchers', () => {
  describe('Match.ANY', () => {
    test('pass', () => {
      fc.assert(
        fc.property(fc.anything(), (actual) => {
          return Match.ANY(actual);
        }),
      );
    });
  });

  describe('Match.oneOf', () => {
    test('pass', () => {
      fc.assert(
        fc.property(
          fc
            .array(fc.oneof(fc.string(), fc.integer(), fc.float()), {
              minLength: 1,
            })
            .chain((allowed) => fc.tuple(fc.constant(allowed), fc.constantFrom(...allowed))),
          ([allowed, actual]) => {
            return Match.oneOf(...allowed)(actual);
          },
        ),
      );
    });
    test('fail', () => {
      assertOneOfFails();
    });
    // Matching uses `includes`, which treats 0 and -0 as the same value.
    // See https://github.com/aws/jsii-compiler/issues/3075
    test('treats 0 and -0 as the same value', () => {
      expect(Match.oneOf(0)(-0)).toBe(true);
      expect(Match.oneOf(-0)(0)).toBe(true);
      expect(Match.oneOf(0, 1)(-0)).toBe(true);
    });
    test('fail does not flake on [0, -0]', () => {
      // The seed and path of a run that used to fail on the counterexample [0, -0]
      assertOneOfFails({ seed: 1816904244, path: '63:1:0:0' });
    });
  });

  describe('Match.eq', () => {
    test('pass', () => {
      fc.assert(
        fc.property(fc.anything(), (value) => {
          return Match.eq(value)(value);
        }),
      );
    });
    test('fail', () => {
      fc.assert(
        fc.property(
          fc.uniqueArray(
            // Need to remove empty arrays here as they are equal to each other
            fc.anything(),
            {
              minLength: 2,
              maxLength: 2,
              // mimic what the matcher does
              // this uses loose equality, while catching any not comparable values
              comparator: (a, b) => {
                try {
                  return a == b || Match.arrEq(a as any)(b);
                } catch {
                  return false;
                }
              },
            },
          ),
          ([expected, actual]) => {
            const keyword = Array.isArray(expected) ? 'array' : 'value';
            return !Match.eq(expected)(actual, { reporter: expectViolation(`Expected ${keyword}`, expected, actual) });
          },
        ),
      );
    });
  });

  describe('Match.arrEq', () => {
    const arrayEl = anythingExceptUndefined();

    test('pass', () => {
      fc.assert(
        fc.property(
          fc
            .array(arrayEl)
            .chain((expected) =>
              fc.tuple(
                fc.constant(expected),
                fc.shuffledSubarray(expected, { minLength: expected.length, maxLength: expected.length }),
              ),
            ),
          ([expected, actual]) => {
            return Match.arrEq(expected)(actual);
          },
        ),
      );
    });
    test('fail', () => {
      fc.assert(
        fc.property(
          fc.uniqueArray(arrayEl, {
            minLength: 1,
            // mimic what the matcher does: loose equality, and objects only equal to themselves
            comparator: (a, b) => {
              try {
                return Object.is(a, b) || a == b;
              } catch {
                return false;
              }
            },
          }),
          fc.array(arrayEl),
          (possible, actualBase) => {
            const expected = possible.slice(0, -1);
            const actual = [...actualBase, possible.at(-1)];
            return !Match.arrEq(expected)(actual, {
              reporter: expectViolation('Expected array matching', expected, actual),
            });
          },
        ),
      );
    });
  });

  describe('Match.strEq case sensitive', () => {
    test('pass', () => {
      fc.assert(
        fc.property(fc.string(), (value) => {
          return Match.strEq(value, true)(value);
        }),
      );
    });
    test('fail', () => {
      fc.assert(
        fc.property(
          fc.uniqueArray(fc.string(), {
            minLength: 2,
            maxLength: 2,
          }),
          ([expected, actual]) => {
            return !Match.strEq(expected, true)(actual, {
              reporter: expectViolation('Expected string', expected, actual),
            });
          },
        ),
      );
    });
  });

  describe('Match.strEq case insensitive', () => {
    test('pass', () => {
      fc.assert(
        fc.property(
          fc.string({ minLength: 1 }).chain((s) => fc.tuple(fc.constant(s), fc.mixedCase(fc.constant(s)))),
          ([expected, actual]) => {
            return Match.strEq(expected, false)(actual);
          },
        ),
      );
    });
    test('fail', () => {
      fc.assert(
        fc.property(
          fc.uniqueArray(fc.string(), {
            minLength: 2,
            maxLength: 2,
          }),
          ([expected, actual]) => {
            return !Match.strEq(expected, true)(actual, {
              reporter: expectViolation('Expected string', expected, actual),
            });
          },
        ),
      );
    });
  });

  describe('Match.TRUE', () => {
    test('pass', () => {
      expect(Match.TRUE(true)).toBe(true);
    });

    test('fail', () => {
      expect(Match.TRUE(false)).toBe(false);
    });
  });

  describe('Match.FALSE', () => {
    test('pass', () => {
      expect(Match.FALSE(false)).toBe(true);
    });

    test('fail', () => {
      expect(Match.FALSE(true)).toBe(false);
    });
  });

  describe('Match.MISSING', () => {
    test('pass', () => {
      expect(Match.MISSING(undefined)).toBe(true);
      expect(Match.MISSING(null)).toBe(true);
    });

    test('fail', () => {
      fc.assert(
        fc.property(
          fc.anything().filter((v) => !(v === undefined || v === null)),
          (actual) => {
            return !Match.MISSING(actual);
          },
        ),
      );
    });
  });
});

describe('Object Validator', () => {
  // https://github.com/aws/jsii-compiler/issues/2987
  test.each([
    [Match.eq('es5'), 'es5', 'Expected value not to be "es5", got: "es5"'],
    [Match.oneOf('amd', 'umd'), 'amd', 'Expected value not to be one of ["amd","umd"], got: "amd"'],
    [Match.TRUE, true, 'Expected value not to be true, got: true'],
  ])('describes the violation of a forbidding rule the way the rule reads (%#)', (matcher, value, message) => {
    const rules = new RuleSet();
    rules.shouldFail('option', matcher);
    const validator = new ObjectValidator(rules, 'testData');

    expect(() => validator.validate({ option: value })).toThrow(
      expect.objectContaining({ violations: [{ field: 'option', message }] }),
    );
  });

  // https://github.com/aws/jsii-compiler/issues/2987
  test('describes an option that must be absent as expected to be absent', () => {
    const rules = new RuleSet();
    rules.shouldPass('option', Match.MISSING);
    const validator = new ObjectValidator(rules, 'testData');

    expect(() => validator.validate({ option: true })).toThrow(
      expect.objectContaining({
        violations: [{ field: 'option', message: 'Expected value to be absent, got true' }],
      }),
    );
  });

  test('passes the validated object to matchers', () => {
    const rules = new RuleSet();
    rules.shouldPass('a', (_value, options) => options?.data?.b === true);
    const validator = new ObjectValidator(rules, 'testData');

    expect(() => validator.validate({ b: true })).not.toThrow();
    expect(() => validator.validate({ b: false })).toThrow(
      expect.objectContaining({ violations: [expect.objectContaining({ field: 'a' })] }),
    );
  });

  test('throws for non objects', () => {
    fc.assert(
      fc.property(fc.oneof(fc.anything({ maxDepth: 0 }), fc.array(fc.anything())), (data: any) => {
        const validator = new ObjectValidator(new RuleSet(), 'testData');
        expect(() => validator.validate(data)).toThrow('Provided data must be an object');
      }),
    );
  });
});

function anythingExceptUndefined() {
  return fc.anything().filter((x) => x !== undefined);
}
