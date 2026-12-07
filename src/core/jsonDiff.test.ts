import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../util/proc.ts";
import { diffJson, parseJson, summarizeJsonChange } from "./jsonDiff.ts";
import { LARGE_JSON_DIFF_TOKENS, renderPayload } from "./payload.ts";
import type { Batch, ChangedFile } from "../types.ts";

test("json diff: key order is ignored and real changes are listed", () => {
  const a = parseJson('{"b": 1, "a": {"x": "old", "keep": true}, "gone": 1, "list": [1, 2]}');
  const b = parseJson('\uFEFF{"a": {"keep": true, "x": "new"}, "b": 1, "added": [1], "list": [2, 3]}');
  assert.deepEqual(diffJson(a, b), [
    "~ a.x: \"old\" → \"new\"",
    "+ added = [1]",
    "- gone (was 1)",
    "+ list gains 3",
    "- list loses 1",
  ]);
  assert.deepEqual(diffJson(parseJson('{"a":1,"b":2}'), parseJson('{"b":2,"a":1}')), []);
});

test("json diff: an inserted array element does not read as every later element changing", () => {
  const before = parseJson('{"tags": [{"name": "a"}, {"name": "b"}, {"name": "c"}]}');
  const after = parseJson('{"tags": [{"name": "a"}, {"name": "new"}, {"name": "b"}, {"name": "c"}]}');
  assert.deepEqual(diffJson(before, after), ['+ tags gains {"name":"new"}']);
  assert.deepEqual(diffJson(parseJson("[1,2,3]"), parseJson("[3,2,1]")), ["~ (root): order changed"]);
  assert.deepEqual(diffJson(parseJson('{"k": ["a/b"]}'), parseJson('{"k": ["c"]}')), ['+ k gains "c"', '- k loses "a/b"']);
  // Objects edited in place are compared by position.
  assert.deepEqual(diffJson(parseJson('{"k": [{"v": 1}]}'), parseJson('{"k": [{"v": 2}]}')), ["~ k[0].v: 1 → 2"]);
});

const BASE_SPEC = {
  openapi: "3.1.1",
  paths: {
    "/items": {
      get: {
        parameters: [
          { name: "page", in: "query", schema: { type: "integer" } },
          { name: "legacy", in: "query", schema: { type: "string" } },
        ],
        responses: { "200": { content: { "application/json": { schema: { $ref: "#/components/schemas/ItemPage" } } } } },
      },
    },
    "/old": { get: { responses: { "200": {} } } },
  },
  components: {
    schemas: {
      ItemPage: {
        required: ["items"],
        properties: { items: { type: "array", items: { $ref: "#/components/schemas/Item" } }, total: { type: "integer" } },
      },
      Item: { properties: { id: { type: "string" } } },
    },
  },
};

const HEAD_SPEC = {
  components: {
    schemas: {
      Item: { properties: { id: { type: "string" } } },
      ItemPage: {
        properties: {
          items: { type: "array", items: { $ref: "#/components/schemas/Item" } },
          total: { type: ["null", "integer"] },
          cursor: { type: "string" },
        },
        required: ["items", "cursor", "total"],
      },
      Cursor: { required: ["value"], properties: { value: { type: "string", format: "byte" } } },
    },
  },
  paths: {
    "/items": {
      get: {
        responses: { "200": { content: { "application/json": { schema: { $ref: "#/components/schemas/ItemPage" } } } } },
        parameters: [
          { name: "page", in: "query", schema: { type: "integer" } },
          { name: "cursor", in: "query", required: true, schema: { type: "string" } },
        ],
      },
    },
    "/cursors/{id}": {
      get: {
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: { "200": { content: { "application/json": { schema: { $ref: "#/components/schemas/Cursor" } } } } },
      },
    },
  },
  openapi: "3.1.1",
};

test("json diff: OpenAPI documents are summarized by operation and schema", () => {
  const head = JSON.stringify(HEAD_SPEC, null, 2);
  const lines = summarizeJsonChange(JSON.stringify(BASE_SPEC, null, 2), head)!;
  const text = lines.join("\n");
  assert.equal(lines[0], "OpenAPI document; key order ignored.");
  assert.match(text, /\+ GET \/cursors\/\{id\} \(line \d+\) · params: id in path: string \(required\) · responses: 200: Cursor/);
  assert.match(text, /- \/old \(GET\)/);
  assert.match(text, /~ GET \/items \+ param cursor in query: string \(required\)/);
  assert.match(text, /~ GET \/items - param legacy in query: string/);
  assert.match(text, /\+ Cursor \(line \d+\) · required: value\n {4}value: string\(byte\)/);
  assert.match(text, /~ ItemPage \+ cursor: string\n/, "a new required property has no ? marker");
  assert.match(text, /~ ItemPage ~ total: integer → null\|integer/);
  assert.match(text, /~ ItemPage now requires total/);
  assert.match(text, /Other: unchanged/);
  assert.doesNotMatch(text, /Item:|~ Item /, "an unchanged schema is not listed");

  const line = Number(/\+ Cursor \(line (\d+)\)/.exec(text)![1]);
  assert.match(head.split("\n")[line - 1], /"Cursor": \{/);
});

test("json diff: added files, invalid JSON and the line cap", () => {
  assert.deepEqual(summarizeJsonChange(undefined, '{"a": 1}'), ["JSON document; key order ignored.", "+ a = 1"]);
  assert.equal(summarizeJsonChange("{", '{"a": 1}'), undefined);
  assert.equal(summarizeJsonChange("{}", "not json"), undefined);
  const big = JSON.stringify(Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`k${i}`, i])));
  const capped = summarizeJsonChange("{}", big, 10)!;
  assert.equal(capped.length, 11);
  assert.match(capped[10], /^… 41 more line\(s\)/);
});

test("payload: a large JSON diff is replaced by its structural summary, a small one is not", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "prr-jsondiff-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (args: string[]) => run("git", args, { cwd: root });
  await git(["init", "-q", "-b", "main"]);
  await git(["config", "user.email", "e@x"]);
  await git(["config", "user.name", "E"]);

  // Many schemas whose keys a generator reorders: a long line diff, no real change.
  const schemas = Object.fromEntries(
    Array.from({ length: 400 }, (_, i) => [`Model${i}`, { properties: { id: { type: "string" }, n: { type: "integer" } } }]),
  );
  const reordered = Object.fromEntries(
    Object.entries(schemas).map(([k, v]) => [k, { properties: { n: v.properties.n, id: v.properties.id } }]),
  );
  await writeFile(join(root, "api.json"), JSON.stringify({ ...BASE_SPEC, components: { schemas: { ...BASE_SPEC.components.schemas, ...schemas } } }, null, 2));
  await writeFile(join(root, "small.json"), '{"a": 1}\n');
  await git(["add", "."]);
  await git(["commit", "-qm", "base"]);
  const base = await git(["rev-parse", "HEAD"]);
  await writeFile(join(root, "api.json"), JSON.stringify({ ...HEAD_SPEC, components: { schemas: { ...HEAD_SPEC.components.schemas, ...reordered } } }, null, 2));
  await writeFile(join(root, "small.json"), '{"a": 2}\n');
  await git(["commit", "-qam", "head"]);
  const head = await git(["rev-parse", "HEAD"]);

  const file = (path: string): ChangedFile => ({
    path, status: "edit", adds: 1, dels: 1, binary: false, category: "config",
    decision: "review", reason: "in-scope", risk: 1, tokens: 10,
  });
  const batch: Batch = { id: 1, label: "api", files: ["api.json", "small.json"], estTokens: 99999, risk: 1, needsPlan: false, payload: "payload/b01.md" };
  const payload = await renderPayload(batch, {
    repoRoot: root, baseSHA: base, sourceSHA: head,
    files: new Map([["api.json", file("api.json")], ["small.json", file("small.json")]]),
    threads: [],
  });

  assert.ok(LARGE_JSON_DIFF_TOKENS > 0);
  assert.match(payload, /<file path="api\.json"[^]*Structural summary instead of the \d+-line diff/);
  assert.match(payload, /\+ GET \/cursors\/\{id\}/);
  assert.doesNotMatch(payload, /Model17/, "reordered schemas are not reported as changes");
  assert.match(payload, /<file path="small\.json"[^]*```diff\n[^]*1\+\{"a": 2\}/);
  const tokens = Number(/payload tokens: ~(\d+)/.exec(payload)![1]);
  assert.ok(tokens < 5000, `payload size reflects the summary, not the batch estimate (${tokens})`);
});
