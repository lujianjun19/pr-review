import { test } from "node:test";
import assert from "node:assert/strict";
import { rangeInclusive } from "./range";

test("rangeInclusive includes both ends", () => {
  assert.deepEqual(rangeInclusive(1, 3), [1, 2, 3]);
  assert.deepEqual(rangeInclusive(2, 2), [2]);
  assert.deepEqual(rangeInclusive(3, 1), []);
});
