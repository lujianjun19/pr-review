import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../util/proc.ts";
import { otherChangedFiles } from "../core/payload.ts";
import { locate } from "../core/locate.ts";
import { prepare } from "./prepare.ts";
import { changedFileDiff, parseSide, readContext, searchRevision } from "./inspect.ts";
import type { Batch, ChangedFile } from "../types.ts";

// Isolate from the developer's own rule file, which loadRules reads as the user layer.
process.env.XDG_CONFIG_HOME = join(tmpdir(), "prr-test-config-does-not-exist");

function file(path: string, overrides: Partial<ChangedFile> = {}): ChangedFile {
  return {
    path,
    status: "edit",
    adds: 3,
    dels: 1,
    binary: false,
    category: "source",
    decision: "review",
    reason: "in-scope",
    risk: 1,
    tokens: 10,
    ...overrides,
  };
}

function batch(id: number, files: string[]): Batch {
  return { id, label: files[0], files, estTokens: 10, risk: 1, needsPlan: false, payload: `payload/b0${id}.md` };
}

test("other changed files: related first, with where each one is reviewed", () => {
  const files = [
    file("src/api/client.ts"),
    file("src/api/client.test.ts"),
    file("src/api/types.ts", { risk: 2 }),
    file("lib/client.ts", { status: "rename", oldPath: "lib/http.ts" }),
    file("docs/guide.md", { risk: 9 }),
    file("package-lock.json", { decision: "stat-only", reason: "lock-file", risk: 0 }),
  ];
  const batches = [
    batch(1, ["src/api/client.ts"]),
    batch(2, ["src/api/client.test.ts", "src/api/types.ts", "lib/client.ts", "docs/guide.md"]),
  ];
  const lines = otherChangedFiles(batches[0], files, batches);
  const entries = lines.filter((line) => line.startsWith("- "));
  assert.deepEqual(entries, [
    // Same stem and directory, then same stem elsewhere, then same directory.
    "- `src/api/client.test.ts` edit +3 -1 · batch 2",
    "- `lib/client.ts` (from `lib/http.ts`) rename +3 -1 · batch 2",
    "- `src/api/types.ts` edit +3 -1 · batch 2",
    "- `docs/guide.md` edit +3 -1 · batch 2",
    "- `package-lock.json` edit +3 -1 · not reviewed (lock-file)",
  ]);
  assert.match(lines.join("\n"), /prr diff --path <path>/);

  const capped = otherChangedFiles(batches[0], files, batches, 2).filter((l) => l.startsWith("- "));
  assert.equal(capped.length, 3);
  assert.equal(capped[2], "- … and 3 more (files.json)");

  assert.deepEqual(otherChangedFiles(batch(1, files.map((f) => f.path)), files, batches), []);
});

async function fixture(t: { after: (fn: () => Promise<void>) => void }) {
  const root = await mkdtemp(join(tmpdir(), "prr-inspect-"));
  const cache = await mkdtemp(join(tmpdir(), "prr-inspect-cache-"));
  const oldHome = process.env.PR_REVIEW_HOME;
  process.env.PR_REVIEW_HOME = cache;
  t.after(async () => {
    if (oldHome === undefined) delete process.env.PR_REVIEW_HOME;
    else process.env.PR_REVIEW_HOME = oldHome;
    await rm(root, { recursive: true, force: true });
    await rm(cache, { recursive: true, force: true });
  });
  const git = (args: string[]) => run("git", args, { cwd: root });
  const put = async (path: string, content: string) => {
    const full = join(root, path);
    await mkdir(full.slice(0, full.lastIndexOf("/")), { recursive: true });
    await writeFile(full, content, "utf8");
  };
  await git(["init", "-q", "-b", "main"]);
  await git(["config", "user.email", "e@x"]);
  await git(["config", "user.name", "E"]);
  await put("src/page.ts", "export interface Page {\n  size: number;\n}\nexport function legacyPage() {}\n");
  await put("src/old-cache.ts", "export const ttl = 60;\n");
  await git(["add", "."]);
  await git(["commit", "-q", "-m", "init"]);
  await git(["checkout", "-q", "-b", "feature"]);
  await put("src/page.ts", "export interface Page {\n  size: number;\n  cursor?: string;\n}\n");
  await put("src/list.ts", "import type { Page } from './page';\nexport const first = (p: Page) => p.cursor;\n");
  await put(".ssh/id_rsa", "not a real key\n");
  await git(["mv", "src/old-cache.ts", "src/cache.ts"]);
  await git(["add", "."]);
  await git(["commit", "-q", "-m", "cursor"]);
  const out = await prepare({ branch: "main", repo: root, maxFiles: 1 });
  const dir = /^run dir: (.+)$/m.exec(out)![1];
  return { root, dir };
}

test("payloads list the changed files of other batches, and prr diff shows them", async (t) => {
  const { dir } = await fixture(t);
  const batches = JSON.parse(await readFile(join(dir, "batches.json"), "utf8")) as Batch[];
  assert.ok(batches.length >= 2, "one file per batch");
  const listBatch = batches.find((b) => b.files.includes("src/list.ts"))!;
  const pageBatch = batches.find((b) => b.files.includes("src/page.ts"))!;
  const payload = await readFile(join(dir, listBatch.payload), "utf8");
  assert.match(payload, /## Other changed files in this review/);
  assert.match(payload, new RegExp(`- \`src/page\\.ts\` edit \\+1 -1 · batch ${pageBatch.id}`));
  assert.match(payload, /- `\.ssh\/id_rsa` add \+1 -0 · not reviewed \(secret-path\)/);

  const diff = await changedFileDiff({ path: "src/page.ts", dir });
  assert.match(diff, new RegExp(`^src/page\\.ts · edit \\+1 -1 · batch ${pageBatch.id}`));
  assert.match(diff, /3\+ {2}cursor\?: string;/);
  assert.match(diff, /-\|export function legacyPage\(\) \{\}/);

  await assert.rejects(() => changedFileDiff({ path: ".ssh/id_rsa", dir }), /withheld from review \(secret-path\)/);
  await assert.rejects(() => changedFileDiff({ path: "src/unchanged.ts", dir }), /not a changed file/);
});

test("context and grep read the base revision on request", async (t) => {
  const { dir } = await fixture(t);

  const before = await readContext({ path: "src/page.ts", side: "base", dir });
  assert.match(before, /^src\/page\.ts @ base [0-9a-f]{10} \(pre-change; not an anchor\) lines/);
  assert.match(before, / {4}4 export function legacyPage\(\) \{\}/);
  const after = await readContext({ path: "src/page.ts", dir });
  assert.doesNotMatch(after, /legacyPage/);

  // A renamed file is found under its old name on the base side.
  const renamed = await readContext({ path: "src/cache.ts", side: "base", dir });
  assert.match(renamed, /^src\/old-cache\.ts @ base/);

  await assert.rejects(() => readContext({ path: "src/list.ts", side: "base", dir }), /does not exist at base/);

  assert.match(await searchRevision({ pattern: "legacyPage", side: "base", dir }), /src\/page\.ts:4:/);
  assert.match(await searchRevision({ pattern: "legacyPage", dir }), /^no literal match/);

  assert.equal(parseSide(undefined), "source");
  assert.throws(() => parseSide("head"), /--rev must be "source" or "base"/);
});

test("context reads are bounded in characters and name directories as such", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "prr-inspect-long-"));
  const cache = await mkdtemp(join(tmpdir(), "prr-inspect-long-cache-"));
  const oldHome = process.env.PR_REVIEW_HOME;
  process.env.PR_REVIEW_HOME = cache;
  t.after(async () => {
    if (oldHome === undefined) delete process.env.PR_REVIEW_HOME;
    else process.env.PR_REVIEW_HOME = oldHome;
    await rm(root, { recursive: true, force: true });
    await rm(cache, { recursive: true, force: true });
  });
  const git = (args: string[]) => run("git", args, { cwd: root });
  await git(["init", "-q", "-b", "main"]);
  await git(["config", "user.email", "e@x"]);
  await git(["config", "user.name", "E"]);
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "src/a.ts"), "export const a = 1;\n", "utf8");
  await git(["add", "."]);
  await git(["commit", "-q", "-m", "init"]);
  await git(["checkout", "-q", "-b", "feature"]);
  const minified = `var x=${"1+".repeat(50_000)}1;`;
  await writeFile(join(root, "src/bundle.js"), `${minified}\n${"x;\n".repeat(400)}`, "utf8");
  await writeFile(join(root, "src/wide.ts"), `const value = '${"x".repeat(180)}';\n`.repeat(480), "utf8");
  await git(["add", "."]);
  await git(["commit", "-q", "-m", "bundle"]);
  const out = await prepare({ branch: "main", repo: root });
  const dir = /^run dir: (.+)$/m.exec(out)![1];

  const bundle = await readContext({ path: "src/bundle.js", dir });
  assert.ok(bundle.length < 10_000, `read ${bundle.length} characters`);
  assert.match(bundle, /… \[\d+ more chars\]/);
  assert.match(bundle, /1 long line\(s\) shortened/);

  const wide = await readContext({ path: "src/wide.ts", start: 1, end: 480, dir });
  assert.ok(wide.length <= 41_000, `read ${wide.length} characters`);
  const shownEnd = Number(/lines 1-(\d+) of/.exec(wide)![1]);
  assert.ok(shownEnd < 480);
  assert.match(wide, new RegExp(`continue with --start ${shownEnd + 1}`));

  await assert.rejects(() => readContext({ path: "src", dir }), /src is a directory/);
});

test("a match deep in a long line is shown, and the line can be read on from its column", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "prr-inspect-match-"));
  const cache = await mkdtemp(join(tmpdir(), "prr-inspect-match-cache-"));
  const oldHome = process.env.PR_REVIEW_HOME;
  process.env.PR_REVIEW_HOME = cache;
  t.after(async () => {
    if (oldHome === undefined) delete process.env.PR_REVIEW_HOME;
    else process.env.PR_REVIEW_HOME = oldHome;
    await rm(root, { recursive: true, force: true });
    await rm(cache, { recursive: true, force: true });
  });
  const git = (args: string[]) => run("git", args, { cwd: root });
  await git(["init", "-q", "-b", "main"]);
  await git(["config", "user.email", "e@x"]);
  await git(["config", "user.name", "E"]);
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "src/a.ts"), "export const a = 1;\n", "utf8");
  await git(["add", "."]);
  await git(["commit", "-q", "-m", "init"]);
  await git(["checkout", "-q", "-b", "feature"]);
  const prefix = `  var x=${"1+".repeat(5_000)}`;
  const line = `${prefix}retryLimit(7);${"2+".repeat(5_000)}0;`;
  await writeFile(join(root, "src/bundle.js"), `${line}\n`, "utf8");
  await git(["add", "."]);
  await git(["commit", "-q", "-m", "bundle"]);
  const out = await prepare({ branch: "main", repo: root });
  const dir = /^run dir: (.+)$/m.exec(out)![1];
  const column = prefix.length + 1;

  for (const regex of [false, true]) {
    const found = await searchRevision({ pattern: regex ? "retryLimit\\([0-9]+\\)" : "retryLimit(7)", regex, dir });
    assert.match(found, /src\/bundle\.js:1: \[… \d+ chars\] [12+]*retryLimit\(7\);[02+]* \[… \d+ chars\]/);
    assert.match(found, new RegExp(`match at column ${column} of ${line.length}`));
    assert.match(found, /--column <n>/);
    assert.ok(found.length < 1_000, `printed ${found.length} characters`);
  }

  const part = await readContext({ path: "src/bundle.js", start: 1, column, dir });
  assert.match(part, new RegExp(`line 1 columns ${column}-${column + 3_999} of `));
  assert.match(part, /^ {4}1 retryLimit\(7\);2\+/m);
  assert.match(part, new RegExp(`continue with --start 1 --column ${column + 4_000}`));
  // A quote taken from a column read anchors like any other evidence.
  const quoted = /^ {4}1 (retryLimit\(7\);2\+2\+)/m.exec(part)![1];
  assert.deepEqual(locate(`${line}\n`, quoted), { startLine: 1, endLine: 1 });

  const shortened = await readContext({ path: "src/bundle.js", dir });
  assert.match(shortened, /read on with --start <line> --column 401/);

  await assert.rejects(() => readContext({ path: "src/bundle.js", column: 5, dir }), /--column needs --start/);
  await assert.rejects(
    () => readContext({ path: "src/bundle.js", start: 1, end: 2, column: 5, dir }),
    /omit --end/,
  );
  await assert.rejects(
    () => readContext({ path: "src/bundle.js", start: 1, column: 999_999, dir }),
    /past its end/,
  );
});
