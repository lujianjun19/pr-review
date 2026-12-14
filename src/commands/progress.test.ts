import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../util/proc.ts";
import { WORKTREE, fileDiff, listChanges } from "../core/git.ts";
import { annotateDiff } from "../core/payload.ts";
import { currentVerdicts, RunStore } from "../core/store.ts";
import { prepare } from "./prepare.ts";
import { noteBatch } from "./note.ts";
import { finalize } from "./finalize.ts";
import { readContext, searchRevision } from "./inspect.ts";
import type { ChangedFile, FileVerdict } from "../types.ts";

// Isolate from the developer's own rule file, which loadRules reads as the user layer.
process.env.XDG_CONFIG_HOME = join(tmpdir(), "prr-test-config-does-not-exist");

interface Fixture {
  root: string;
  git: (args: string[]) => Promise<string>;
  put: (path: string, content: string) => Promise<void>;
}

/** A repository with two committed files, plus an isolated run cache. */
async function fixture(t: { after: (fn: () => Promise<void>) => void }): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "prr-progress-"));
  const cache = await mkdtemp(join(tmpdir(), "prr-progress-cache-"));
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
  await put("src/page.ts", "export const size = 10;\nexport const first = 1;\n");
  await put("src/cache.ts", "export const ttl = 60;\n");
  await git(["add", "."]);
  await git(["commit", "-q", "-m", "init"]);
  return { root, git, put };
}

function runDirOf(output: string): string {
  const match = /^run dir: (.+)$/m.exec(output);
  assert.ok(match, `prepare output names its run dir:\n${output}`);
  return match[1];
}

test("working tree: a file removed from the index but recreated is one reviewable edit", async (t) => {
  const { root, git, put } = await fixture(t);
  const head = await git(["rev-parse", "HEAD"]);
  await git(["rm", "-q", "--cached", "src/page.ts"]);
  await put("src/page.ts", "export const size = 10;\nexport const first = 0;\n");
  // Recreated byte for byte: nothing on disk changed, so there is nothing to review.
  await git(["rm", "-q", "--cached", "src/cache.ts"]);

  const changes = await listChanges(root, head, WORKTREE);
  assert.deepEqual(
    changes.map((c) => [c.path, c.status, c.adds, c.dels]),
    [["src/page.ts", "edit", 1, 1]],
  );

  const diff = await fileDiff(root, head, WORKTREE, "src/page.ts");
  assert.match(diff, /^diff --git a\/src\/page\.ts b\/src\/page\.ts$/m);
  assert.doesNotMatch(diff, /prr-base-/, "the temporary base copy never leaks into the diff");
  const annotated = annotateDiff(diff);
  assert.match(annotated, /2\+export const first = 0;/);
  assert.match(annotated, /-\|export const first = 1;/);

  const dir = runDirOf(await prepare({ workingTree: true, repo: root }));
  const payload = await readFile(join(dir, "payload", "b01.md"), "utf8");
  assert.match(payload, /<file path="src\/page\.ts" status="edit"/);
  assert.match(payload, /2\+export const first = 0;/);
});

test("working tree: the review reads its snapshot, and later edits are reported, not reviewed", async (t) => {
  const { root, git, put } = await fixture(t);
  await put("src/page.ts", "export const size = 20;\nexport const first = 1;\n");
  await put("src/cache.ts", "export const ttl = 120;\n");
  const indexBefore = await readFile(join(root, ".git", "index"));
  const objectsBefore = await git(["count-objects"]);

  const prepared = await prepare({ workingTree: true, repo: root });
  const dir = runDirOf(prepared);
  assert.match(prepared, /^snapshot [0-9a-f]{10} · base/m);
  await noteBatch({ dir, batch: 1, allClean: true, exceptions: new Map() });
  // The capture never touches the user's index, refs or object store.
  assert.deepEqual(await readFile(join(root, ".git", "index")), indexBefore);
  assert.equal(await git(["status", "--porcelain"]), " M src/cache.ts\n M src/page.ts");
  assert.equal(await git(["count-objects"]), objectsBefore);

  // Edited after the reviewer read the payload, without preparing again.
  await put("src/page.ts", "export const size = 20;\nexport const first = 1;\nexport const last = -1;\n");
  await put("src/extra.ts", "export const extra = true;\n");
  await put("src/cache.ts", "export const ttl = 60;\n");

  // Reads still show the snapshot, so a quote from the payload still verifies.
  assert.doesNotMatch(await readContext({ path: "src/page.ts", dir }), /last/);
  assert.match(await readContext({ path: "src/cache.ts", dir }), /ttl = 120/);
  assert.match(await searchRevision({ pattern: "ttl = 120", dir }), /src\/cache\.ts:1:/);
  await assert.rejects(() => readContext({ path: "src/extra.ts", dir }), /does not exist/);

  const finished = await finalize({ dir });
  assert.equal(finished.ok, true, finished.output);
  assert.match(finished.output, /NOTE: 3 file\(s\) changed after the snapshot/);
  assert.match(finished.output, /^ {2}src\/extra\.ts$/m);
  const result = JSON.parse(await readFile(join(dir, "result.json"), "utf8"));
  assert.deepEqual(result.changedSinceSnapshot, ["src/cache.ts", "src/extra.ts", "src/page.ts"]);
  assert.equal(result.suggestedVerdict, "approve");

  // Preparing again captures the new state and discards every verdict: an
  // unchanged diff was still judged next to files that changed.
  await put("src/cache.ts", "export const ttl = 120;\n");
  const again = await prepare({ workingTree: true, repo: root });
  assert.equal(runDirOf(again), dir, "same HEAD, same run directory");
  assert.match(again, /review input changed since the earlier pass \(changes\)/);
  assert.match(again, /discarded: 2 earlier verdict/);
  assert.doesNotMatch(again, /carried over/);
  const blocked = await finalize({ dir });
  assert.equal(blocked.ok, false);
  assert.match(blocked.output, /BLOCKED: 3 reviewable file\(s\) have no verdict/);
});

test("working tree: --keep-unchanged keeps verdicts whose own diff is unchanged, with a warning", async (t) => {
  const { root, put } = await fixture(t);
  await put("src/page.ts", "export const size = 20;\nexport const first = 1;\n");
  await put("src/cache.ts", "export const ttl = 120;\n");
  const dir = runDirOf(await prepare({ workingTree: true, repo: root }));
  await noteBatch({ dir, batch: 1, allClean: true, exceptions: new Map() });

  await put("src/page.ts", "export const size = 20;\nexport const first = 1;\nexport const last = -1;\n");
  await put("src/extra.ts", "export const extra = true;\n");
  const again = await prepare({ workingTree: true, repo: root, keepUnchanged: true });
  assert.match(again, /WARNING: the review input changed since the earlier pass \(changes\); --keep-unchanged/);
  assert.match(again, /carried over: 1 verdict/);
  assert.match(again, /discarded: 1 earlier verdict/);
  const blocked = await finalize({ dir });
  assert.equal(blocked.ok, false);
  assert.match(blocked.output, /BLOCKED: 2 reviewable file\(s\) have no verdict/);
  assert.match(blocked.output, /src\/page\.ts/);
  assert.match(blocked.output, /src\/extra\.ts/);
});

test("prepare resumes an unchanged review input in full", async (t) => {
  const { root, put } = await fixture(t);
  await put("src/page.ts", "export const size = 20;\nexport const first = 1;\n");
  await put("src/cache.ts", "export const ttl = 120;\n");
  const dir = runDirOf(await prepare({ workingTree: true, repo: root }));
  await noteBatch({ dir, batch: 1, allClean: true, exceptions: new Map() });

  const again = await prepare({ workingTree: true, repo: root });
  assert.match(again, /carried over: 2 verdict/);
  assert.doesNotMatch(again, /discarded|review input changed/);
  assert.equal((await finalize({ dir })).ok, true);
});

test("a different depth, intent or legacy run discards verdicts and checked claims", async (t) => {
  const { root, put } = await fixture(t);
  await put("src/page.ts", "export const size = 20;\nexport const first = 1;\n");
  const spec = join(root, "..", `${root.slice(root.lastIndexOf("/") + 1)}-intent.md`);
  t.after(() => rm(spec, { force: true }));
  await writeFile(spec, "- The default page size is 20.\n", "utf8");

  const dir = runDirOf(await prepare({ workingTree: true, repo: root, intentFile: spec }));
  const record = async () => {
    await noteBatch({ dir, batch: 1, allClean: true, exceptions: new Map() });
    await writeFile(join(dir, "claims.json"), JSON.stringify({ claims: [], none: { reason: "test" } }), "utf8");
  };
  await record();

  const deeper = await prepare({ workingTree: true, repo: root, intentFile: spec, depth: "deep" });
  assert.match(deeper, /review input changed since the earlier pass \(depth\)/);
  assert.match(deeper, /discarded: 1 earlier verdict/);
  assert.match(deeper, /discarded: 1 checked claim record/);
  await record();

  // The intent changes; --keep-unchanged keeps the file verdict, never the claims.
  await writeFile(spec, "- The default page size is 25.\n", "utf8");
  const reworded = await prepare({ workingTree: true, repo: root, intentFile: spec, depth: "deep", keepUnchanged: true });
  assert.match(reworded, /\(intent\); --keep-unchanged/);
  assert.match(reworded, /carried over: 1 verdict/);
  assert.match(reworded, /discarded: 1 checked claim record/);
  await record();

  // A run prepared before input identities existed cannot vouch for itself.
  const meta = JSON.parse(await readFile(join(dir, "run.json"), "utf8"));
  delete meta.inputIdentity;
  await writeFile(join(dir, "run.json"), JSON.stringify(meta), "utf8");
  const legacy = await prepare({ workingTree: true, repo: root, intentFile: spec, depth: "deep" });
  assert.match(legacy, /the earlier pass did not record its review input/);
  assert.match(legacy, /discarded: 1 earlier verdict/);
});

test("branch: a moved base at the same source revision discards verdicts for changed diffs", async (t) => {
  const { root, git, put } = await fixture(t);
  await git(["checkout", "-q", "-b", "feature"]);
  await put("src/page.ts", "export const size = 20;\nexport const first = 1;\n");
  await git(["commit", "-q", "-am", "size"]);
  await put("src/page.ts", "export const size = 20;\nexport const first = 2;\n");
  await put("src/cache.ts", "export const ttl = 120;\n");
  await git(["commit", "-q", "-am", "first and ttl"]);

  const dir = runDirOf(await prepare({ branch: "main", repo: root }));
  await noteBatch({ dir, batch: 1, allClean: true, exceptions: new Map() });

  // Same source revision, narrower comparison: page.ts now shows a different
  // diff, cache.ts the same one. The review input changed, so neither stands
  // unless asked for.
  const again = await prepare({ branch: "HEAD~1", repo: root });
  assert.equal(runDirOf(again), dir);
  assert.match(again, /review input changed since the earlier pass \(revisions, changes, intent\)/);
  assert.match(again, /discarded: 2 earlier verdict/);

  await prepare({ branch: "main", repo: root });
  await noteBatch({ dir, batch: 1, allClean: true, exceptions: new Map() });
  const kept = await prepare({ branch: "HEAD~1", repo: root, keepUnchanged: true });
  assert.match(kept, /carried over: 1 verdict/);
  assert.match(kept, /discarded: 1 earlier verdict/);
  const blocked = await finalize({ dir });
  assert.equal(blocked.ok, false);
  assert.match(blocked.output, /BLOCKED: 1 reviewable file\(s\) have no verdict:\n {2}src\/page\.ts/);
});

test("currentVerdicts ignores verdicts recorded against another diff", () => {
  const file = (path: string, diffHash?: string): ChangedFile => ({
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
    ...(diffHash ? { diffHash } : {}),
  });
  const verdict = (path: string, diffHash?: string): FileVerdict => ({
    path,
    batch: 1,
    verdict: "clean",
    at: "2026-01-01T00:00:00.000Z",
    ...(diffHash ? { diffHash } : {}),
  });
  const current = currentVerdicts(
    [file("a.ts", "new"), file("b.ts", "same"), file("legacy.ts")],
    [verdict("a.ts", "old"), verdict("b.ts", "same"), verdict("legacy.ts")],
  );
  assert.deepEqual([...current.keys()].sort(), ["b.ts", "legacy.ts"]);
});

test("reconcileProgress keeps unchanged verdicts and moves them to their new batch", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "prr-reconcile-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = await RunStore.create({
    toolVersion: "test",
    createdAt: new Date().toISOString(),
    scope: "branch",
    repo: "repo",
    title: "test",
    sourceBranch: "feature",
    targetBranch: "main",
    sourceSHA: "a".repeat(40),
    targetSHA: "b".repeat(40),
    baseSHA: "c".repeat(40),
    repoRoot: dir,
    runDir: dir,
  });
  await store.appendVerdicts([
    { path: "keep.ts", batch: 1, verdict: "clean", diffHash: "h1", at: "t" },
    { path: "changed.ts", batch: 1, verdict: "clean", diffHash: "h2", at: "t" },
    { path: "legacy.ts", batch: 1, verdict: "clean", at: "t" },
    { path: "gone.ts", batch: 1, verdict: "clean", diffHash: "h4", at: "t" },
  ]);
  const files: ChangedFile[] = ["keep.ts", "changed.ts", "legacy.ts"].map((path, i) => ({
    path,
    status: "edit",
    adds: 1,
    dels: 0,
    binary: false,
    category: "source",
    decision: "review",
    reason: "in-scope",
    risk: 1,
    tokens: 10,
    diffHash: ["h1", "h2-new", "h3"][i],
  }));
  const counts = await store.reconcileProgress(files, [
    { id: 3, label: "src", files: ["keep.ts", "changed.ts", "legacy.ts"], estTokens: 30, risk: 1, needsPlan: false, payload: "payload/b03.md" },
  ]);
  assert.deepEqual(counts, { kept: 1, dropped: 3, claimsCleared: 0 });
  const remaining = await store.readVerdicts();
  assert.deepEqual(remaining.map((v) => [v.path, v.batch]), [["keep.ts", 3]]);

  // A changed review input discards even the verdict whose own diff matches.
  const changed = await store.reconcileProgress(files, [], { inputChanged: true });
  assert.deepEqual(changed, { kept: 0, dropped: 1, claimsCleared: 0 });
  assert.deepEqual(await store.readVerdicts(), []);
});

test("--intent-file gives a working-tree review requirements to check against", async (t) => {
  const { root, put } = await fixture(t);
  await put("src/page.ts", "export const size = 20;\nexport const first = 1;\n");
  const spec = join(root, "..", `${root.slice(root.lastIndexOf("/") + 1)}-requirements.md`);
  await writeFile(spec, "# Paging\n\n- PAGE-1: The default page size is 25.\n", "utf8");
  t.after(() => rm(spec, { force: true }));

  const out = await prepare({ workingTree: true, repo: root, intentFile: spec });
  assert.match(out, /intent: requirements from .*-requirements\.md \(intent\.md\)/);
  const dir = runDirOf(out);
  const intent = await readFile(join(dir, "intent.md"), "utf8");
  assert.match(intent, /## Requirements supplied by the reviewer/);
  assert.match(intent, /PAGE-1: The default page size is 25\./);
  // The file is a heading inside intent.md, not a second document title.
  assert.doesNotMatch(intent, /^# Paging$/m);
  const payload = await readFile(join(dir, "payload", "b01.md"), "utf8");
  assert.match(payload, /PAGE-1/);

  await writeFile(spec, "   \n", "utf8");
  await assert.rejects(() => prepare({ workingTree: true, repo: root, intentFile: spec }), /is empty/);
  await writeFile(spec, "x".repeat(20_000), "utf8");
  await assert.rejects(() => prepare({ workingTree: true, repo: root, intentFile: spec }), /at most 16000/);
});
