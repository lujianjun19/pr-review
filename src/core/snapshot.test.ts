import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../util/proc.ts";
import { captureWorktree, matchesSnapshot, snapshotDrift } from "./snapshot.ts";
import { listChanges, objectEnv, objectStoreOf, useSnapshotObjects } from "./git.ts";
import { prepare } from "../commands/prepare.ts";
import { recordExec } from "../commands/recordExec.ts";
import type { ChangedFile } from "../types.ts";

process.env.XDG_CONFIG_HOME = join(tmpdir(), "prr-test-config-does-not-exist");

async function repo(t: { after: (fn: () => Promise<void>) => void }) {
  const root = await mkdtemp(join(tmpdir(), "prr-snapshot-test-"));
  const cache = await mkdtemp(join(tmpdir(), "prr-snapshot-cache-"));
  const oldHome = process.env.PR_REVIEW_HOME;
  process.env.PR_REVIEW_HOME = cache;
  t.after(async () => {
    if (oldHome === undefined) delete process.env.PR_REVIEW_HOME;
    else process.env.PR_REVIEW_HOME = oldHome;
    await rm(root, { recursive: true, force: true });
    await rm(cache, { recursive: true, force: true });
  });
  const git = (args: string[]) => run("git", args, { cwd: root });
  const put = async (path: string, content: string | Buffer) => {
    const full = join(root, path);
    await mkdir(full.slice(0, full.lastIndexOf("/")), { recursive: true });
    await writeFile(full, content);
  };
  await git(["init", "-q", "-b", "main"]);
  await git(["config", "user.email", "e@x"]);
  await git(["config", "user.name", "E"]);
  await put(".gitignore", "build/\n");
  await put("src/a.ts", "export const a = 1;\n");
  await put("src/b.ts", "export const b = 1;\n");
  await git(["add", "."]);
  await git(["commit", "-q", "-m", "init"]);
  const head = await git(["rev-parse", "HEAD"]);
  return { root, cache, git, put, head };
}

/** Changes between HEAD and a captured tree, read through the snapshot's objects. */
async function changesOf(root: string, head: string, objects: string, tree: string) {
  const env = objectEnv(objects, [await objectStoreOf(root)]);
  const out = await run("git", ["diff", "--name-status", "--no-renames", head, tree], { cwd: root, env });
  return out.split("\n").filter(Boolean).map((line) => line.split("\t"));
}

test("snapshot: captures edits, deletions, untracked and staged-then-edited files, never ignored ones", async (t) => {
  const { root, git, put, head } = await repo(t);
  await put("src/a.ts", "export const a = 2;\n");
  await git(["rm", "-q", "src/b.ts"]);
  await put("src/new.ts", "export const n = 1;\n");
  await put("build/out.js", "generated\n");
  await put("src/staged.ts", "staged\n");
  await git(["add", "src/staged.ts"]);
  await put("src/staged.ts", "edited after staging\n");
  await symlink("a.ts", join(root, "src/link.ts"));
  const statusBefore = await git(["status", "--porcelain"]);

  const objects = join(root, "..", `${root.slice(root.lastIndexOf("/") + 1)}-objects`);
  t.after(() => rm(objects, { recursive: true, force: true }));
  const { tree, omitted } = await captureWorktree(root, head, objects);
  assert.deepEqual(omitted, []);
  assert.deepEqual(await changesOf(root, head, objects, tree), [
    ["M", "src/a.ts"],
    ["D", "src/b.ts"],
    ["A", "src/link.ts"],
    ["A", "src/new.ts"],
    ["A", "src/staged.ts"],
  ]);
  const env = objectEnv(objects, [await objectStoreOf(root)]);
  assert.equal(await run("git", ["show", `${tree}:src/staged.ts`], { cwd: root, env }), "edited after staging");
  // The user's index still holds what they staged, and git sees no new objects.
  assert.equal(await git(["status", "--porcelain"]), statusBefore);
  assert.equal(await git(["cat-file", "-t", tree]).catch(() => "missing"), "missing");
});

test("snapshot: oversized untracked files are listed as not captured", async (t) => {
  const { root, put, head } = await repo(t);
  await put("src/a.ts", "export const a = 2;\n");
  await put("data/huge.bin", Buffer.alloc(64, 1));
  const objects = join(root, "..", `${root.slice(root.lastIndexOf("/") + 1)}-objects`);
  t.after(() => rm(objects, { recursive: true, force: true }));
  const { tree, omitted } = await captureWorktree(root, head, objects, { limit: 32 });
  assert.deepEqual(omitted, ["data/huge.bin"]);
  assert.deepEqual(await changesOf(root, head, objects, tree), [["M", "src/a.ts"]]);

  // Through prepare, with the real limit: the file is a skipped entry, not missing.
  await put("data/huge.bin", Buffer.alloc(8 * 1024 * 1024 + 1, 1));
  const out = await prepare({ workingTree: true, repo: root });
  assert.match(out, /not captured \(untracked, over 8 MiB\): data\/huge\.bin/);
  assert.match(out, /not reviewed: not-captured-size-limit x1/);
  const dir = /^run dir: (.+)$/m.exec(out)![1];
  const files = JSON.parse(await readFile(join(dir, "files.json"), "utf8")) as ChangedFile[];
  assert.deepEqual(
    files.filter((f) => f.path === "data/huge.bin").map((f) => [f.decision, f.reason]),
    [["skip", "not-captured-size-limit"]],
  );
});

test("snapshot: unresolved merge conflicts stop the capture", async (t) => {
  const { root, git, put, head } = await repo(t);
  await git(["checkout", "-q", "-b", "other"]);
  await put("src/a.ts", "export const a = 'other';\n");
  await git(["commit", "-q", "-am", "other"]);
  await git(["checkout", "-q", "main"]);
  await put("src/a.ts", "export const a = 'main';\n");
  await git(["commit", "-q", "-am", "main"]);
  await git(["merge", "-q", "other"]).catch(() => "conflict");
  await assert.rejects(
    () => captureWorktree(root, head, join(root, "..", "unused-objects")),
    /unresolved merge conflicts/,
  );
  await assert.rejects(() => prepare({ workingTree: true, repo: root }), /unresolved merge conflicts/);
});

test("snapshot: drift names changed, new and undone files, and exec records whether it ran on the snapshot", async (t) => {
  const { root, put, head } = await repo(t);
  await put("src/a.ts", "export const a = 2;\n");
  await put("src/b.ts", "export const b = 2;\n");
  const out = await prepare({ workingTree: true, repo: root });
  const dir = /^run dir: (.+)$/m.exec(out)![1];
  const meta = JSON.parse(await readFile(join(dir, "run.json"), "utf8"));
  const files = JSON.parse(await readFile(join(dir, "files.json"), "utf8")) as ChangedFile[];
  assert.ok(await matchesSnapshot(root, head, meta.snapshot));

  await recordExec({ command: ["git", "--version"], dir });
  await put("src/a.ts", "export const a = 3;\n");
  await put("src/b.ts", "export const b = 1;\n");
  await put("src/c.ts", "export const c = 1;\n");
  assert.deepEqual(await snapshotDrift(root, head, meta.snapshot, files), {
    added: ["src/c.ts"],
    removed: ["src/b.ts"],
    changed: ["src/a.ts"],
  });
  assert.equal(await matchesSnapshot(root, head, meta.snapshot), false);
  await recordExec({ command: ["git", "--version"], dir });
  const records = (await readFile(join(dir, "validations.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(records.map((r) => r.checkout.matchesSource), [true, false]);

  // The snapshot's own diff is unaffected by the later edits.
  await useSnapshotObjects(root, meta.snapshot.objects);
  const changes = await listChanges(root, head, meta.sourceSHA);
  assert.deepEqual(changes.map((c) => [c.path, c.status]), [["src/a.ts", "edit"], ["src/b.ts", "edit"]]);
});
