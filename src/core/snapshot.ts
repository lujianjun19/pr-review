/**
 * Captures a working tree once, so a working-tree review reads one fixed state.
 *
 * A branch or pull request review reads pinned commits. A working tree has no
 * commit: without a capture, the payload, later context reads and searches,
 * and evidence verification would each see the files as they happen to be at
 * that moment. Here the working tree is written into a git tree object, using
 * a temporary index and a private object directory. The user's index, refs and
 * object store are never written; the tree is then read like any revision.
 */
import { copyFile, lstat, mkdir, mkdtemp, rm, stat, utimes } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { ProcError, run } from "../util/proc.ts";
import { objectEnv, objectStoreOf } from "./git.ts";
import type { ChangedFile } from "../types.ts";

/**
 * Untracked files larger than this are not captured.
 *
 * A new file of this size is rarely reviewable source, and hashing it would
 * copy it into the snapshot. It is listed as not reviewed, never dropped
 * silently.
 */
export const SNAPSHOT_FILE_LIMIT = 8 * 1024 * 1024;

export interface WorktreeSnapshot {
  /** Tree object holding the captured working tree. */
  tree: string;
  /** Private object directory the tree lives in. */
  objects: string;
  capturedAt: string;
  /** Untracked files left out because of their size. */
  omitted: string[];
}

function splitZ(out: string): string[] {
  return out.split("\0").filter((part) => part.length > 0);
}

async function gitPath(repo: string, name: string): Promise<string> {
  const path = await run("git", ["rev-parse", "--git-path", name], { cwd: repo });
  return isAbsolute(path) ? path : resolve(repo, path);
}

/**
 * Writes the working tree of `repo` into a tree object in `objects`.
 *
 * The temporary index starts as a copy of the user's index, which keeps its
 * stat cache (so unchanged files are not hashed again) and its sparse-checkout
 * entries (so files outside the checkout are not seen as deleted). `git add -A`
 * then makes it match the working tree: tracked edits and deletions, and every
 * untracked file `.gitignore` does not exclude. Unresolved merges stop the
 * capture: conflict markers are not a state anyone means to have reviewed.
 */
export async function captureWorktree(
  repo: string,
  head: string,
  objects: string,
  opts: { limit?: number } = {},
): Promise<{ tree: string; omitted: string[] }> {
  const unmerged = await run("git", ["ls-files", "-u", "-z"], { cwd: repo });
  if (unmerged) {
    throw new Error(
      "Cannot capture the working tree: it has unresolved merge conflicts. Resolve them first; " +
        "nothing was reviewed.",
    );
  }

  const limit = opts.limit ?? SNAPSHOT_FILE_LIMIT;
  const omitted: string[] = [];
  const untracked = splitZ(
    await run("git", ["-c", "core.quotepath=false", "ls-files", "--others", "--exclude-standard", "-z"], {
      cwd: repo,
    }),
  );
  for (const path of untracked) {
    try {
      if ((await lstat(join(repo, path))).size > limit) omitted.push(path);
    } catch {
      // Gone since the listing; git add sees the same.
    }
  }

  const repoObjects = await objectStoreOf(repo);
  await rm(objects, { recursive: true, force: true });
  await mkdir(objects, { recursive: true });
  const scratch = await mkdtemp(join(tmpdir(), "prr-snapshot-"));
  try {
    const index = join(scratch, "index");
    const env = { GIT_INDEX_FILE: index, ...objectEnv(objects, [repoObjects]) };
    const userIndex = await gitPath(repo, "index");
    const split = await run("git", ["config", "--bool", "core.splitIndex"], { cwd: repo, allowFailure: true });
    if (existsSync(userIndex) && split !== "true") {
      await copyFile(userIndex, index);
      // Git trusts a cached stat only for files older than the index file
      // itself ("racy git"). A fresh copy would look newer than every file and
      // hide an edit of the same size made in the same second as the index.
      const { atime, mtime } = await stat(userIndex);
      await utimes(index, atime, mtime);
    } else {
      // Without a usable index, start from HEAD. Sparse entries would then
      // look deleted, so that state cannot be captured this way.
      const sparse = await run("git", ["ls-files", "-t", "-z"], { cwd: repo });
      if (splitZ(sparse).some((entry) => entry.startsWith("S "))) {
        throw new Error(
          "Cannot capture the working tree: it is a sparse checkout with a split index. " +
            "Nothing was reviewed.",
        );
      }
      await run("git", ["read-tree", head], { cwd: repo, env });
    }
    const exclude = omitted.map((path) => `:(exclude,literal)${path}`);
    await run(
      "git",
      ["-c", "advice.addEmbeddedRepo=false", "add", "-A", "--", ".", ...exclude],
      { cwd: repo, env },
    );
    const tree = await run("git", ["write-tree"], { cwd: repo, env });
    return { tree, omitted };
  } catch (err) {
    if (err instanceof ProcError) {
      throw new Error(
        `Cannot capture the working tree: ${err.stderr.split("\n")[0] || err.message}. Nothing was reviewed.`,
      );
    }
    throw err;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export interface SnapshotDrift {
  /** Changed paths that were not part of the prepared review. */
  added: string[];
  /** Prepared paths whose change is gone from the working tree. */
  removed: string[];
  /** Prepared paths whose content differs from the captured one. */
  changed: string[];
}

/**
 * Compares the working tree now with the captured snapshot.
 *
 * The review itself is pinned to the snapshot, so later edits cannot change
 * what was read. They still matter to the report: the verdicts describe the
 * snapshot, not the files the user now has.
 */
export async function snapshotDrift(
  repo: string,
  base: string,
  snapshot: WorktreeSnapshot,
  files: ChangedFile[],
): Promise<SnapshotDrift> {
  const scratch = await mkdtemp(join(tmpdir(), "prr-drift-"));
  try {
    const objects = join(scratch, "objects");
    const live = await captureWorktree(repo, base, objects, { limit: Number.MAX_SAFE_INTEGER });
    const env = objectEnv(objects, [await objectStoreOf(repo), snapshot.objects]);
    const names = (a: string, b: string) =>
      run(
        "git",
        ["-c", "core.quotepath=false", "diff", "--no-ext-diff", "--no-textconv", "--name-only", "-z", "--no-renames", a, b],
        { cwd: repo, env },
      ).then(splitZ);
    const moved = new Set(await names(snapshot.tree, live.tree));
    const nowChanged = new Set(await names(base, live.tree));
    const prepared = new Set(files.flatMap((f) => (f.oldPath ? [f.path, f.oldPath] : [f.path])));
    const omitted = new Set(snapshot.omitted);
    const drift: SnapshotDrift = { added: [], removed: [], changed: [] };
    for (const path of [...moved].sort()) {
      // A file left out for its size is reported by prepare, not as drift.
      if (omitted.has(path)) continue;
      if (!prepared.has(path)) drift.added.push(path);
      else if (!nowChanged.has(path)) drift.removed.push(path);
      else drift.changed.push(path);
    }
    return drift;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** Whether the working tree still holds exactly the captured snapshot. */
export async function matchesSnapshot(repo: string, base: string, snapshot: WorktreeSnapshot): Promise<boolean> {
  const drift = await snapshotDrift(repo, base, snapshot, []);
  return drift.added.length + drift.removed.length + drift.changed.length === 0;
}
