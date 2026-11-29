import assert from "node:assert/strict";

const ASYMMETRIC = Symbol("asymmetric");

type AsymmetricMatcher = {
  [ASYMMETRIC]: true;
  matches: (actual: unknown) => boolean;
  describe: () => string;
};

function isAsymmetric(v: unknown): v is AsymmetricMatcher {
  return typeof v === "object" && v !== null && ASYMMETRIC in v;
}

function stripUndefined(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stripUndefined);
  if (v !== null && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) {
      if (val !== undefined) out[k] = stripUndefined(val);
    }
    return out;
  }
  return v;
}

function deepMatches(actual: unknown, expected: unknown, subset: boolean): boolean {
  if (isAsymmetric(expected)) return expected.matches(actual);
  if (Object.is(actual, expected)) return true;
  if (actual === null || expected === null || typeof actual !== "object" || typeof expected !== "object") {
    return false;
  }
  if (actual instanceof Date && expected instanceof Date) {
    return actual.getTime() === expected.getTime();
  }
  if (actual instanceof RegExp && expected instanceof RegExp) {
    return actual.source === expected.source && actual.flags === expected.flags;
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return false;
    if (actual.length !== expected.length) return false;
    return expected.every((item, i) => deepMatches(actual[i], item, subset));
  }
  if (Array.isArray(actual)) return false;

  const aObj = actual as Record<string, unknown>;
  const eObj = expected as Record<string, unknown>;
  const eKeys = Object.keys(eObj).filter((k) => eObj[k] !== undefined);
  if (!subset) {
    const aKeys = Object.keys(aObj).filter((k) => aObj[k] !== undefined);
    if (aKeys.length !== eKeys.length) return false;
  }
  for (const k of eKeys) {
    if (!(k in aObj)) return false;
    if (!deepMatches(aObj[k], eObj[k], subset)) return false;
  }
  return true;
}

function check(pass: boolean, invert: boolean, message: string): void {
  if (invert ? pass : !pass) {
    assert.fail(message);
  }
}

function formatVal(v: unknown): string {
  if (isAsymmetric(v)) return v.describe();
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

function makeMatchers(actual: unknown, invert: boolean) {
  const neg = invert ? "not " : "";
  const api = {
    toBe(expected: unknown) {
      check(Object.is(actual, expected), invert, `Expected ${formatVal(actual)} ${neg}to be ${formatVal(expected)}`);
    },
    toEqual(expected: unknown) {
      const pass = deepMatches(stripUndefined(actual), expected, false);
      if (!invert && !pass && !containsAsymmetric(expected)) {
        assert.deepStrictEqual(stripUndefined(actual), stripUndefined(expected));
      }
      check(pass, invert, `Expected ${formatVal(actual)} ${neg}to equal ${formatVal(expected)}`);
    },
    toStrictEqual(expected: unknown) {
      if (!invert) {
        assert.deepStrictEqual(actual, expected);
      } else {
        let eq = true;
        try {
          assert.deepStrictEqual(actual, expected);
        } catch {
          eq = false;
        }
        check(eq, true, `Expected ${formatVal(actual)} not to strictly equal ${formatVal(expected)}`);
      }
    },
    toMatchObject(expected: Record<string, unknown>) {
      const pass = deepMatches(actual, expected, true);
      check(pass, invert, `Expected ${formatVal(actual)} ${neg}to match object ${formatVal(expected)}`);
    },
    toContain(expected: unknown) {
      let pass = false;
      if (typeof actual === "string") pass = actual.includes(String(expected));
      else if (Array.isArray(actual)) pass = actual.includes(expected);
      else if (actual instanceof Set) pass = actual.has(expected);
      check(pass, invert, `Expected ${formatVal(actual)} ${neg}to contain ${formatVal(expected)}`);
    },
    toStartWith(prefix: string) {
      const pass = typeof actual === "string" && actual.startsWith(prefix);
      check(pass, invert, `Expected ${formatVal(actual)} ${neg}to start with ${formatVal(prefix)}`);
    },
    toBeNull() {
      check(actual === null, invert, `Expected ${formatVal(actual)} ${neg}to be null`);
    },
    toBeUndefined() {
      check(actual === undefined, invert, `Expected ${formatVal(actual)} ${neg}to be undefined`);
    },
    toBeDefined() {
      check(actual !== undefined, invert, `Expected value ${neg}to be defined`);
    },
    toBeTruthy() {
      check(Boolean(actual), invert, `Expected ${formatVal(actual)} ${neg}to be truthy`);
    },
    toBeFalsy() {
      check(!actual, invert, `Expected ${formatVal(actual)} ${neg}to be falsy`);
    },
    toHaveLength(n: number) {
      const len = (actual as { length?: number } | null | undefined)?.length;
      check(len === n, invert, `Expected length ${len} ${neg}to be ${n}`);
    },
    toMatch(pattern: string | RegExp) {
      const pass =
        typeof actual === "string" && (typeof pattern === "string" ? actual.includes(pattern) : pattern.test(actual));
      check(pass, invert, `Expected ${formatVal(actual)} ${neg}to match ${String(pattern)}`);
    },
    toBeCloseTo(expected: number, digits = 2) {
      const pass = typeof actual === "number" && Math.abs(actual - expected) < 10 ** -digits / 2;
      check(pass, invert, `Expected ${actual} ${neg}to be close to ${expected} (digits=${digits})`);
    },
    toBeGreaterThan(n: number) {
      check(typeof actual === "number" && actual > n, invert, `Expected ${actual} ${neg}to be > ${n}`);
    },
    toBeGreaterThanOrEqual(n: number) {
      check(typeof actual === "number" && actual >= n, invert, `Expected ${actual} ${neg}to be >= ${n}`);
    },
    toBeLessThan(n: number) {
      check(typeof actual === "number" && actual < n, invert, `Expected ${actual} ${neg}to be < ${n}`);
    },
    toBeLessThanOrEqual(n: number) {
      check(typeof actual === "number" && actual <= n, invert, `Expected ${actual} ${neg}to be <= ${n}`);
    },
    toBeInstanceOf(ctor: new (...args: never[]) => unknown) {
      check(actual instanceof ctor, invert, `Expected ${formatVal(actual)} ${neg}to be instance of ${ctor.name}`);
    },
    toThrow(expected?: string | RegExp | (new (...args: never[]) => Error)) {
      let threw = false;
      let err: unknown;
      try {
        (actual as () => unknown)();
      } catch (e) {
        threw = true;
        err = e;
      }
      if (!threw) {
        check(false, invert, `Expected function ${neg}to throw`);
        return;
      }
      if (expected === undefined) {
        check(true, invert, `Expected function ${neg}to throw`);
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      let pass = false;
      if (typeof expected === "string") pass = msg.includes(expected);
      else if (expected instanceof RegExp) pass = expected.test(msg);
      else pass = err instanceof expected;
      check(pass, invert, `Expected thrown error "${msg}" ${neg}to match ${String(expected)}`);
    },
  };
  return api;
}

function containsAsymmetric(v: unknown): boolean {
  if (isAsymmetric(v)) return true;
  if (Array.isArray(v)) return v.some(containsAsymmetric);
  if (v !== null && typeof v === "object") return Object.values(v).some(containsAsymmetric);
  return false;
}

type Matchers = ReturnType<typeof makeMatchers>;
type ExpectResult = Matchers & {
  not: Matchers;
  rejects: {
    toThrow: (expected?: string | RegExp | (new (...args: never[]) => Error)) => Promise<void>;
    toMatchObject: (expected: Record<string, unknown>) => Promise<void>;
    toBeInstanceOf: (ctor: new (...args: never[]) => unknown) => Promise<void>;
  };
};

async function catchRejection(p: unknown): Promise<unknown> {
  let threw = false;
  let err: unknown;
  try {
    await (p as Promise<unknown>);
  } catch (e) {
    threw = true;
    err = e;
  }
  if (!threw) assert.fail("Expected promise to reject");
  return err;
}

export function expect(actual: unknown): ExpectResult {
  const base = makeMatchers(actual, false);
  return {
    ...base,
    not: makeMatchers(actual, true),
    rejects: {
      async toThrow(expected?: string | RegExp | (new (...args: never[]) => Error)) {
        const err = await catchRejection(actual);
        if (expected === undefined) return;
        const msg = err instanceof Error ? err.message : String(err);
        let pass = false;
        if (typeof expected === "string") pass = msg.includes(expected);
        else if (expected instanceof RegExp) pass = expected.test(msg);
        else pass = err instanceof expected;
        if (!pass) assert.fail(`Expected rejected error "${msg}" to match ${String(expected)}`);
      },
      async toMatchObject(expected: Record<string, unknown>) {
        const err = await catchRejection(actual);
        const pass = deepMatches(err, expected, true);
        if (!pass) assert.fail(`Expected rejected error ${formatVal(err)} to match object ${formatVal(expected)}`);
      },
      async toBeInstanceOf(ctor: new (...args: never[]) => unknown) {
        const err = await catchRejection(actual);
        if (!(err instanceof ctor)) assert.fail(`Expected rejected error ${formatVal(err)} to be instance of ${ctor.name}`);
      },
    },
  };
}

expect.any = (ctor: unknown): AsymmetricMatcher => ({
  [ASYMMETRIC]: true,
  describe: () => `expect.any(${(ctor as { name?: string })?.name ?? String(ctor)})`,
  matches: (actual: unknown) => {
    if (ctor === Number) return typeof actual === "number";
    if (ctor === String) return typeof actual === "string";
    if (ctor === Boolean) return typeof actual === "boolean";
    if (ctor === Function) return typeof actual === "function";
    if (ctor === Array) return Array.isArray(actual);
    if (ctor === Object) return actual !== null && typeof actual === "object";
    return typeof ctor === "function" && actual instanceof (ctor as new (...args: never[]) => unknown);
  },
});

expect.stringMatching = (pattern: string | RegExp): AsymmetricMatcher => ({
  [ASYMMETRIC]: true,
  describe: () => `expect.stringMatching(${String(pattern)})`,
  matches: (actual: unknown) =>
    typeof actual === "string" && (typeof pattern === "string" ? actual.includes(pattern) : pattern.test(actual)),
});
