import { test } from "node:test";
import assert from "node:assert/strict";
import { excerptAround, firstMatch, renderExcerpt, sliceFromColumn } from "./excerpt.ts";

test("excerpt: a short line is shown whole", () => {
  assert.deepEqual(excerptAround("const a = 1;", 200, { index: 6, length: 1 }), {
    text: "const a = 1;",
    startColumn: 1,
    before: 0,
    after: 0,
  });
});

test("excerpt: a match far into a long line is centred in the view", () => {
  const line = `${"a".repeat(1000)}NEEDLE${"b".repeat(1000)}`;
  const view = excerptAround(line, 100, firstMatch(line, "NEEDLE", false));
  assert.equal(view.text.length, 100);
  assert.ok(view.text.includes("NEEDLE"));
  // 94 spare characters split evenly: 47 before the match.
  assert.equal(view.text.indexOf("NEEDLE"), 47);
  assert.equal(view.before, 953);
  assert.equal(view.after, line.length - 953 - 100);
  assert.match(renderExcerpt(view), /^\[… 953 chars\] a+NEEDLEb+ \[… \d+ chars\]$/);
});

test("excerpt: a match at either end keeps the view inside the line", () => {
  const line = `NEEDLE${"x".repeat(500)}END`;
  assert.equal(excerptAround(line, 50, firstMatch(line, "NEEDLE", false)).startColumn, 1);
  const tail = excerptAround(line, 50, firstMatch(line, "END", false));
  assert.equal(tail.after, 0);
  assert.ok(tail.text.endsWith("END"));
});

test("excerpt: a match wider than the view shows its start", () => {
  const line = `${"a".repeat(300)}${"M".repeat(400)}${"b".repeat(300)}`;
  const view = excerptAround(line, 100, { index: 300, length: 400 });
  assert.equal(view.startColumn, 301);
  assert.equal(view.text, "M".repeat(100));
});

test("excerpt: no match falls back to the start of the line", () => {
  const line = "z".repeat(500);
  assert.equal(excerptAround(line, 100).startColumn, 1);
  assert.equal(firstMatch(line, "missing", false), undefined);
});

test("excerpt: regular expressions, POSIX classes and invalid patterns", () => {
  const line = `${"-".repeat(400)}total=42${"-".repeat(400)}`;
  assert.deepEqual(firstMatch(line, "total=[0-9]+", true), { index: 400, length: 8 });
  assert.deepEqual(firstMatch(line, "total=[[:digit:]]+", true), { index: 400, length: 8 });
  // A pattern JavaScript cannot compile leaves the position unknown, not an error.
  assert.equal(firstMatch(line, "(?<", true), undefined);
  // A literal is never read as an expression.
  assert.equal(firstMatch(line, "total=[0-9]+", false), undefined);
});

test("excerpt: views never split a surrogate pair", () => {
  const emoji = "😀";
  const line = emoji.repeat(300);
  for (const width of [99, 100, 101]) {
    for (const index of [0, 1, 99, 100, 301]) {
      const view = excerptAround(line, width, { index, length: 2 });
      assert.doesNotMatch(view.text, /^[\udc00-\udfff]|[\ud800-\udbff]$/u, `width ${width} index ${index}`);
      assert.ok(view.text.length <= width);
    }
  }
  const slice = sliceFromColumn(line, 2, 7);
  assert.equal(slice.startColumn, 3);
  assert.equal(slice.text, emoji.repeat(3));
});

test("excerpt: reading from a column continues where the shown part ended", () => {
  const line = "0123456789".repeat(10);
  const first = sliceFromColumn(line, 1, 30);
  const second = sliceFromColumn(line, first.startColumn + first.text.length, 30);
  assert.equal(first.text + second.text, line.slice(0, 60));
  assert.equal(second.startColumn, 31);
  assert.equal(sliceFromColumn(line, 95, 30).after, 0);
});
