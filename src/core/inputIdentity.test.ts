import { test } from "node:test";
import assert from "node:assert/strict";
import { changedInputParts, computeInputIdentity, hashFields } from "./inputIdentity.ts";
import type { IdentityInput } from "./inputIdentity.ts";
import type { ChangedFile } from "../types.ts";

function file(path: string, overrides: Partial<ChangedFile> = {}): ChangedFile {
  return {
    path,
    status: "edit",
    adds: 1,
    dels: 1,
    binary: false,
    category: "source",
    decision: "review",
    reason: "in-scope",
    risk: 1,
    tokens: 10,
    diffHash: `h-${path}`,
    ...overrides,
  };
}

function input(overrides: Partial<IdentityInput> = {}): IdentityInput {
  return {
    scope: "branch",
    baseSHA: "b".repeat(40),
    sourceSHA: "s".repeat(40),
    files: [file("src/a.ts"), file("src/b.ts")],
    rules: { entries: [], exclude: [], sources: [], alwaysHuman: [], riskPaths: [] },
    guidance: [{ path: "AGENTS.md", content: "Run the tests." }],
    intent: "# Title\n",
    depth: "standard",
    ...overrides,
  };
}

test("hashFields frames every field, so shifted boundaries never collide", () => {
  assert.notEqual(hashFields(["ab", "c"]), hashFields(["a", "bc"]));
  assert.notEqual(hashFields(["", "x"]), hashFields(["x", ""]));
  assert.equal(hashFields(["a", "b"]), hashFields(["a", "b"]));
});

test("input identity ignores file order and rule source paths", () => {
  const base = computeInputIdentity(input());
  const reordered = computeInputIdentity(input({ files: [file("src/b.ts"), file("src/a.ts")] }));
  assert.equal(reordered.digest, base.digest);
  const moved = computeInputIdentity(
    input({ rules: { entries: [], exclude: [], sources: ["elsewhere.json"], alwaysHuman: [], riskPaths: [] } }),
  );
  assert.equal(moved.digest, base.digest);
  assert.deepEqual(changedInputParts(base, reordered), []);
});

test("input identity names the part that changed", () => {
  const base = computeInputIdentity(input());
  const cases: [Partial<IdentityInput>, string[]][] = [
    [{ files: [file("src/a.ts"), file("src/b.ts", { diffHash: "other" })] }, ["changes"]],
    // A deletion gets no verdict of its own, but it changes what the others were read against.
    [{ files: [file("src/a.ts"), file("src/b.ts"), file("src/gone.ts", { status: "delete", decision: "stat-only", diffHash: undefined })] }, ["changes"]],
    [{ intent: "# Title\n\nNow with a description.\n" }, ["intent"]],
    [{ depth: "deep" }, ["depth"]],
    [{ guidance: [{ path: "AGENTS.md", content: "Run the linter." }] }, ["guidance"]],
    [{ rules: { entries: [], exclude: ["docs/**"], sources: [], alwaysHuman: [], riskPaths: [] } }, ["rules"]],
    [{ baseSHA: "c".repeat(40) }, ["revisions"]],
  ];
  for (const [overrides, expected] of cases) {
    assert.deepEqual(changedInputParts(base, computeInputIdentity(input(overrides))), expected, JSON.stringify(overrides));
  }
});

test("an earlier pass without a comparable identity is unknown", () => {
  const current = computeInputIdentity(input());
  assert.equal(changedInputParts(undefined, current), "unknown");
  assert.equal(changedInputParts({ ...current, version: 2 as 1 }, current), "unknown");
});
