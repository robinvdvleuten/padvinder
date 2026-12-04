import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";
import { isDiagnostic, query } from "../lib/index.js";

// The official JSONPath Compliance Test Suite, vendored from
// https://github.com/jsonpath-standard/jsonpath-compliance-test-suite
// under the BSD-2 license retained in ./cts.LICENSE. Refresh both with
// `npm run cts:update`.
const cts = JSON.parse(readFileSync(new URL("./cts.json", import.meta.url)));

const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const run = (c) => {
  try {
    return query(c.selector)(c.document);
  } catch (e) {
    assert.fail(c.name + " | " + c.selector + " threw " + e);
  }
};
const rejects = (selector) => {
  try {
    query(selector);
    return false;
  } catch (e) {
    assert.ok(e instanceof SyntaxError && isDiagnostic(e), selector);
    return true;
  }
};

test("compliance: valid selectors", () => {
  for (const c of cts.tests.filter((c) => !c.invalid_selector)) {
    const out = run(c);
    assert.ok(c.results ? c.results.some((r) => eq(out, r)) : eq(out, c.result), c.name);
  }
});

test("compliance: invalid selectors", () => {
  // padvinder accepts a superset of the RFC grammar: leading zeros, integers
  // past the I-JSON range, blank space before a function's `(`, and blank space
  // around the whole query. Pinned exactly, so a change either way is deliberate.
  assert.strictEqual(
    cts.tests.filter((c) => c.invalid_selector && rejects(c.selector)).length,
    212,
  );
});
