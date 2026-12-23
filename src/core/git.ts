import { mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { ProcError, run as runProc, runBytes as runBytesProc } from "../util/proc.ts";
import type { RunOptions } from "../util/proc.ts";
import type { ChangedFile, ChangeStatus } from "../types.ts";

/**
 * Extra object directories per repository, for reading a captured snapshot.
 *
 * A working-tree snapshot is written into a private object directory, never
 * into the repository's own object store. Every git call that may read the
 * snapshot tree then needs that directory as its object store, with the
 * repository's store as an alternate. Registering it once per repository
 * keeps the many readers below unaware of it.
 */
const objectOverlays = new Map<string, Record<string, string>>();

/** Absolute path of a repository's own object store. */
export async function objectStoreOf(cwd: string): Promise<string> {
  const common = await runProc("git", ["rev-parse", "--git-common-dir"], { cwd });
  return join(isAbsolute(common) ? common : resolve(cwd, common), "objects");
}

/** Environment that reads `objects` first and the repository's store (and `extra`) after it. */
export function objectEnv(objects: string, alternates: string[]): Record<string, string> {
  return {
    GIT_OBJECT_DIRECTORY: objects,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: alternates.join(delimiter),
  };
}

/** Makes git calls in `repo` see the objects of a captured snapshot. */
export async function useSnapshotObjects(repo: string, objects: string): Promise<void> {
  objectOverlays.set(resolve(repo), objectEnv(objects, [await objectStoreOf(repo)]));
}

function withOverlay(opts: RunOptions): RunOptions {
  const overlay = opts.cwd ? objectOverlays.get(resolve(opts.cwd)) : undefined;
  return overlay ? { ...opts, env: { ...overlay, ...opts.env } } : opts;
}

function run(cmd: string, args: string[], opts: RunOptions = {}): Promise<string> {
  return runProc(cmd, args, withOverlay(opts));
}

function runBytes(cmd: string, args: string[], opts: RunOptions = {}): Promise<Buffer> {
  return runBytesProc(cmd, args, withOverlay(opts));
}

/**
 * Sentinel revision standing for the uncommitted working tree.
 *
 * A working-tree review has no commit to name, but every other part of the
 * toolkit is written against a revision. Rather than thread a second code path
 * through triage, payload and verification, the worktree is given a revision
 * identity here and the few git calls that cannot take it branch internally.
 */
export const WORKTREE = "WORKTREE";

export function isWorktree(rev: string): boolean {
  return rev === WORKTREE;
}

/**
 * Global options that keep git output independent of the user's configuration.
 *
 * Every byte git prints is parsed or shown to the reviewer, so settings meant
 * for a terminal must not leak in: `color.ui=always` wraps hunk headers in
 * escape codes, and a quoted non-ASCII path no longer names the file.
 */
const PLAIN = ["-c", "core.quotepath=false", "-c", "color.ui=never"];

/**
 * Diff options that make the patch describe the stored content.
 *
 * An external diff tool or a textconv driver replaces the patch with its own
 * rendering, which can hide a change entirely; `diff.noprefix` and
 * `diff.mnemonicPrefix` rename the header paths.
 */
const PLAIN_DIFF = ["--no-ext-diff", "--no-textconv", "--no-color", "--src-prefix=a/", "--dst-prefix=b/"];

/** Arguments for a `git diff` whose output does not depend on user configuration. */
function diffArgs(...rest: string[]): string[] {
  return [...PLAIN, "diff", ...PLAIN_DIFF, ...rest];
}

/** Bytes git inspects when it decides whether content is binary. */
const SNIFF_BYTES = 8000;

/** Git's own binary test: a NUL byte near the start of the content. */
export function looksBinary(content: Buffer): boolean {
  return content.subarray(0, SNIFF_BYTES).includes(0);
}

export interface RawChange {
  path: string;
  oldPath?: string;
  status: ChangeStatus;
  adds: number;
  dels: number;
  binary: boolean;
}

/** Resolves the repository root containing `cwd`. */
export async function repoRoot(cwd: string): Promise<string> {
  return run("git", ["rev-parse", "--show-toplevel"], { cwd });
}

export async function remoteUrl(cwd: string, name = "origin"): Promise<string> {
  return run("git", ["remote", "get-url", name], { cwd, allowFailure: true });
}

/** Resolves a ref to its commit id. */
export async function revParse(cwd: string, ref: string): Promise<string> {
  const sha = await run("git", ["rev-parse", ref], { cwd, allowFailure: true });
  if (!sha) throw new Error(`Cannot resolve "${ref}" in ${cwd}.`);
  return sha;
}

/** Returns the current branch name, or an empty string on a detached HEAD. */
export async function currentBranch(cwd: string): Promise<string> {
  const name = await run("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
    cwd,
    allowFailure: true,
  });
  return name === "HEAD" ? "" : name;
}

/**
 * Resolves the merge base of two refs.
 *
 * A branch review must compare against the point the branch diverged, not
 * against the tip of the base: otherwise every commit landed on the base since
 * the branch started shows up as a change the author did not make.
 */
export async function mergeBase(cwd: string, base: string, head: string): Promise<string> {
  const sha = await run("git", ["merge-base", base, head], { cwd, allowFailure: true });
  if (!sha) {
    throw new Error(
      `No common ancestor between "${base}" and "${head}". ` +
        `Fetch the base branch first, or pass a ref that exists locally.`,
    );
  }
  return sha;
}

export async function hasCommit(cwd: string, sha: string): Promise<boolean> {
  const type = await run("git", ["cat-file", "-t", sha], { cwd, allowFailure: true });
  return type === "commit";
}

/**
 * Makes both pinned commits available locally.
 *
 * `git diff A B` needs only the two trees, so a shallow clone is enough and
 * stays shallow. A complete clone is fetched without a depth limit: `--depth`
 * would turn it into a shallow repository, cutting off the history of the
 * fetched commits for every later git command, and an ordinary fetch does not
 * repair that. The credential is passed as a one-shot
 * http.extraHeader instead of being written to any git config, and is removed
 * from the failure message, which otherwise repeats the full command line.
 */
export async function fetchCommits(
  cwd: string,
  url: string,
  shas: string[],
  authHeader: string,
): Promise<void> {
  const missing: string[] = [];
  for (const sha of shas) {
    if (!(await hasCommit(cwd, sha))) missing.push(sha);
  }
  if (missing.length === 0) return;
  const shallow = await run("git", ["rev-parse", "--is-shallow-repository"], { cwd });
  await run(
    "git",
    [
      "-c",
      `http.extraHeader=Authorization: ${authHeader}`,
      "fetch",
      ...(shallow === "true" ? ["--depth=1"] : []),
      "--no-tags",
      "--quiet",
      url,
      ...missing,
    ],
    { cwd, secrets: [authHeader] },
  );
}

function splitZ(out: string): string[] {
  return out.split("\0").filter((s) => s.length > 0);
}

const STATUS_MAP: Record<string, ChangeStatus> = {
  A: "add",
  M: "edit",
  D: "delete",
  R: "rename",
  C: "add",
  T: "edit",
};

/**
 * Lists the changes between two revisions with rename detection.
 *
 * numstat and name-status are read separately because numstat alone cannot
 * distinguish an add from a modify, and name-status alone carries no line
 * counts. Both are read in NUL-delimited form so paths containing spaces or
 * quotes survive intact.
 */
export async function listChanges(
  cwd: string,
  base: string,
  head: string,
): Promise<RawChange[]> {
  const range = isWorktree(head) ? [base] : [base, head];
  const numstatOut = await run("git", diffArgs("-M", "--numstat", "-z", ...range), { cwd });
  const nameStatusOut = await run("git", diffArgs("-M", "--name-status", "-z", ...range), {
    cwd,
  });

  const statusByPath = new Map<string, { status: ChangeStatus; oldPath?: string }>();
  const nsFields = splitZ(nameStatusOut);
  for (let i = 0; i < nsFields.length; ) {
    const code = nsFields[i++];
    const letter = code[0];
    if (letter === "R" || letter === "C") {
      const oldPath = nsFields[i++];
      const newPath = nsFields[i++];
      statusByPath.set(newPath, { status: STATUS_MAP[letter] ?? "edit", oldPath });
    } else {
      const path = nsFields[i++];
      statusByPath.set(path, { status: STATUS_MAP[letter] ?? "edit" });
    }
  }

  const changes: RawChange[] = [];
  const nsNumstat = splitZ(numstatOut);
  for (let i = 0; i < nsNumstat.length; ) {
    const head3 = nsNumstat[i++];
    const parts = head3.split("\t");
    const adds = parts[0];
    const dels = parts[1];
    let path = parts[2] ?? "";
    let oldPath: string | undefined;
    if (path === "") {
      // Rename entries emit an empty third column followed by old and new paths.
      oldPath = nsNumstat[i++];
      path = nsNumstat[i++];
    }
    const meta = statusByPath.get(path);
    const binary = adds === "-" || dels === "-";
    changes.push({
      path,
      oldPath: oldPath ?? meta?.oldPath,
      status: meta?.status ?? "edit",
      adds: binary ? 0 : Number.parseInt(adds, 10) || 0,
      dels: binary ? 0 : Number.parseInt(dels, 10) || 0,
      binary,
    });
  }

  if (isWorktree(head)) {
    // A path removed from the index but still on disk shows up twice: as a
    // tracked deletion and as an untracked file. It is one file whose content
    // changed, so it is reported once, measured against its base copy.
    const deleted = new Map(
      changes.flatMap((c, i) => (c.status === "delete" ? [[c.path, i] as const] : [])),
    );
    const drop = new Set<number>();
    for (const untracked of await listUntracked(cwd)) {
      const index = deleted.get(untracked.path);
      if (index === undefined) {
        changes.push(untracked);
        continue;
      }
      const recreated = await recreatedNumstat(cwd, base, untracked.path);
      if (recreated) changes[index] = recreated;
      // Identical content: nothing changed on disk, so there is nothing to review.
      else drop.add(index);
    }
    return measureForcedBinaries(
      cwd,
      base,
      head,
      changes.filter((_, i) => !drop.has(i)),
    );
  }
  return measureForcedBinaries(cwd, base, head, changes);
}

/** Reads the start of a file's content at a revision; undefined when the file is absent there. */
async function contentAt(cwd: string, rev: string, path: string): Promise<Buffer | undefined> {
  if (isWorktree(rev)) {
    try {
      const handle = await open(join(cwd, path), "r");
      try {
        const buffer = Buffer.alloc(SNIFF_BYTES);
        const { bytesRead } = await handle.read(buffer, 0, SNIFF_BYTES, 0);
        return buffer.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
    } catch {
      return undefined;
    }
  }
  const type = await run("git", ["cat-file", "-t", `${rev}:${path}`], { cwd, allowFailure: true });
  if (type !== "blob") return undefined;
  try {
    return await runBytes("git", ["cat-file", "blob", `${rev}:${path}`], { cwd });
  } catch {
    // Too large to read back: keep git's verdict rather than guess.
    return Buffer.from([0]);
  }
}

/** Full content of one side of a change, empty when the file is absent on that side. */
async function sideContent(cwd: string, rev: string, path: string): Promise<Buffer> {
  if (isWorktree(rev)) {
    try {
      return await readFile(join(cwd, path));
    } catch {
      return Buffer.alloc(0);
    }
  }
  return runBytes("git", ["cat-file", "blob", `${rev}:${path}`], { cwd, allowFailure: true });
}

/**
 * Re-measures files git called binary only because an attribute said so.
 *
 * `.gitattributes` can mark any path `binary` or `-diff`, and git then reports
 * it with no line counts and no patch. A change that adds such a line would
 * hide its own source from review. The content decides instead, with git's own
 * test: a file is binary only when a NUL byte appears near the start of either
 * side.
 */
async function measureForcedBinaries(
  cwd: string,
  base: string,
  head: string,
  changes: RawChange[],
): Promise<RawChange[]> {
  const out: RawChange[] = [];
  for (const change of changes) {
    if (!change.binary) {
      out.push(change);
      continue;
    }
    const before = await contentAt(cwd, base, change.oldPath ?? change.path);
    const after = await contentAt(cwd, head, change.path);
    if ((before && looksBinary(before)) || (after && looksBinary(after))) {
      out.push(change);
      continue;
    }
    const counts = await textNumstat(cwd, base, head, change);
    out.push({ ...change, binary: false, adds: counts.adds, dels: counts.dels });
  }
  return out;
}

/** Line counts of a change measured as text, whatever its attributes say. */
async function textNumstat(
  cwd: string,
  base: string,
  head: string,
  change: RawChange,
): Promise<{ adds: number; dels: number }> {
  const dir = await mkdtemp(join(tmpdir(), "prr-text-"));
  try {
    const before = join(dir, "before");
    const after = join(dir, "after");
    await writeFile(before, await sideContent(cwd, base, change.oldPath ?? change.path));
    await writeFile(after, await sideContent(cwd, head, change.path));
    const numstat = await run("git", diffArgs("--no-index", "--text", "--numstat", "--", before, after), {
      cwd,
      allowFailure: true,
      okExitCodes: [1],
    });
    const [adds, dels] = (numstat.split("\n")[0] ?? "").split("\t");
    return { adds: Number.parseInt(adds ?? "", 10) || 0, dels: Number.parseInt(dels ?? "", 10) || 0 };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Lists untracked files as additions.
 *
 * `git diff` cannot see them, but a new file is exactly the kind of change a
 * review must not miss, so they are collected separately and measured with a
 * no-index diff against an empty file.
 */
async function listUntracked(cwd: string): Promise<RawChange[]> {
  const out = await run("git", ["ls-files", "--others", "--exclude-standard", "-z"], {
    cwd,
    allowFailure: true,
  });
  const paths = splitZ(out);
  const changes: RawChange[] = [];
  for (const path of paths) {
    const numstat = await run(
      "git",
      diffArgs("--no-index", "--numstat", "--", "/dev/null", path),
      { cwd, allowFailure: true, okExitCodes: [1] },
    );
    const [adds, dels] = (numstat.split("\n")[0] ?? "").split("\t");
    const binary = adds === "-" || dels === "-";
    changes.push({
      path,
      status: "add",
      adds: binary ? 0 : Number.parseInt(adds ?? "", 10) || 0,
      dels: 0,
      binary,
    });
  }
  return changes;
}

/**
 * Runs `fn` with the base revision's copy of `path` in a temporary file.
 *
 * `git diff --no-index` only compares files on disk. The copy is written
 * outside the repository, so measuring a recreated file never touches the
 * user's index, working tree or object store.
 */
async function withBaseCopy<T>(
  cwd: string,
  base: string,
  path: string,
  fn: (copy: string) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "prr-base-"));
  const copy = join(dir, "base");
  try {
    await writeFile(copy, await runBytes("git", ["cat-file", "blob", `${base}:${path}`], { cwd }));
    return await fn(copy);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Measures a recreated file against its base copy; undefined when the content is identical. */
async function recreatedNumstat(
  cwd: string,
  base: string,
  path: string,
): Promise<RawChange | undefined> {
  const numstat = await withBaseCopy(cwd, base, path, (copy) =>
    run("git", diffArgs("--no-index", "--numstat", "--", copy, path), {
      cwd,
      allowFailure: true,
      okExitCodes: [1],
    }),
  );
  if (!numstat) return undefined;
  const [adds, dels] = (numstat.split("\n")[0] ?? "").split("\t");
  const binary = adds === "-" || dels === "-";
  return {
    path,
    status: "edit",
    adds: binary ? 0 : Number.parseInt(adds ?? "", 10) || 0,
    dels: binary ? 0 : Number.parseInt(dels ?? "", 10) || 0,
    binary,
  };
}

/**
 * Diffs a recreated file against its base copy.
 *
 * The no-index diff names the temporary copy in its header, so the header is
 * rebuilt with the repository path: readers and the diff identity must not see
 * a path that differs on every run.
 */
async function recreatedDiff(
  cwd: string,
  base: string,
  path: string,
  context: number,
): Promise<string> {
  const raw = await withBaseCopy(cwd, base, path, (copy) =>
    run("git", diffArgs("--no-index", "--text", `--unified=${context}`, "--", copy, path), {
      cwd,
      allowFailure: true,
      okExitCodes: [1],
    }),
  );
  const body = raw.search(/^(@@|Binary files )/m);
  if (body < 0) return "";
  return [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, raw.slice(body)].join(
    "\n",
  );
}

async function isUntracked(cwd: string, path: string): Promise<boolean> {
  const out = await run("git", ["ls-files", "--others", "--exclude-standard", "-z", "--", path], {
    cwd,
    allowFailure: true,
  });
  return splitZ(out).includes(path);
}

/**
 * Returns the unified diff of one path between two revisions.
 *
 * Only called for files triage kept for review, which are text by content, so
 * the patch is forced to text: an attribute cannot turn it into "Binary files
 * differ".
 */
export async function fileDiff(
  cwd: string,
  base: string,
  head: string,
  path: string,
  context = 3,
): Promise<string> {
  if (isWorktree(head)) {
    const tracked = await run(
      "git",
      diffArgs("-M", "--text", `--unified=${context}`, base, "--", path),
      { cwd, allowFailure: true },
    );
    if (tracked) {
      // Removed from the index yet still on disk: the reviewable change is the
      // content on disk, not the deletion git reports.
      if (/^deleted file mode /m.test(tracked) && (await isUntracked(cwd, path))) {
        return recreatedDiff(cwd, base, path, context);
      }
      return tracked;
    }
    // Untracked: compare against an empty file so the result is a normal diff.
    return run(
      "git",
      diffArgs("--no-index", "--text", `--unified=${context}`, "--", "/dev/null", path),
      { cwd, allowFailure: true, okExitCodes: [1] },
    );
  }
  return run(
    "git",
    diffArgs("-M", "--text", `--unified=${context}`, base, head, "--", path),
    { cwd, allowFailure: true },
  );
}

/**
 * Identity of the change a reviewer was shown for one file.
 *
 * Hashes the hunks only: header lines name paths and blob ids, which carry no
 * reviewable content. Two diffs with the same identity show the same change, so
 * a verdict recorded against one still holds for the other.
 */
export function diffIdentity(diff: string): string {
  const body = diff.search(/^(@@|Binary files )/m);
  return createHash("sha256")
    .update(body < 0 ? diff : diff.slice(body))
    .digest("hex")
    .slice(0, 16);
}

export interface WorktreeDrift {
  /** Changed paths that were not part of the prepared review. */
  added: string[];
  /** Prepared paths whose change is gone from the working tree. */
  removed: string[];
  /** Reviewable paths whose diff differs from the one in the payload. */
  changed: string[];
}

/**
 * Compares the working tree with what `prepare` captured.
 *
 * A working-tree review has no pinned revision: the files can change after the
 * payload was written, and verdicts recorded against the old content would
 * then vouch for code nobody read.
 */
export async function worktreeDrift(
  cwd: string,
  base: string,
  files: ChangedFile[],
): Promise<WorktreeDrift> {
  const now = await listChanges(cwd, base, WORKTREE);
  const nowPaths = new Set(now.map((c) => c.path));
  const thenPaths = new Set(files.map((f) => f.path));
  const changed: string[] = [];
  for (const file of files) {
    if (file.decision !== "review" || file.diffHash === undefined || !nowPaths.has(file.path)) {
      continue;
    }
    const diff = await fileDiff(cwd, base, WORKTREE, file.path);
    if (diffIdentity(diff) !== file.diffHash) changed.push(file.path);
  }
  return {
    added: [...nowPaths].filter((path) => !thenPaths.has(path)),
    removed: [...thenPaths].filter((path) => !nowPaths.has(path)),
    changed,
  };
}

/** What a path names at a revision: a file, a directory, or nothing. */
export async function pathKind(
  cwd: string,
  rev: string,
  path: string,
): Promise<"file" | "directory" | "missing"> {
  if (isWorktree(rev)) {
    try {
      return (await stat(join(cwd, path))).isDirectory() ? "directory" : "file";
    } catch {
      return "missing";
    }
  }
  const type = await run("git", ["cat-file", "-t", `${rev}:${path}`], { cwd, allowFailure: true });
  return type === "tree" ? "directory" : type === "blob" ? "file" : "missing";
}

/** Returns file content at a revision, or an empty string when absent. */
export async function showFile(cwd: string, sha: string, path: string): Promise<string> {
  if (isWorktree(sha)) {
    try {
      return await readFile(join(cwd, path), "utf8");
    } catch {
      return "";
    }
  }
  return run("git", [...PLAIN, "show", "--no-textconv", `${sha}:${path}`], { cwd, allowFailure: true });
}

export interface GrepMatch {
  path: string;
  line: number;
  /** The matching line without surrounding whitespace. */
  text: string;
  /** Characters trimmed from the start of the line, so columns stay true. */
  indent: number;
}

export interface GrepOptions {
  /** Treat the pattern as an extended regular expression instead of a literal. */
  regex?: boolean;
  /** Limit the search to these pathspecs. */
  pathspec?: string[];
  max: number;
}

/**
 * Parses `git grep -n` output for a revision.
 *
 * Split from the process call so the fiddly part is testable: git prefixes
 * every line with the revision, and both the revision prefix and the path may
 * themselves contain colons, so the two separators have to be found in order
 * rather than by splitting the whole line.
 */
export function parseGrepOutput(sha: string, out: string): GrepMatch[] {
  if (!out) return [];
  const prefix = sha ? `${sha}:` : "";
  const matches: GrepMatch[] = [];
  for (const raw of out.split("\n")) {
    if (!raw) continue;
    const line = prefix && raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
    const first = line.indexOf(":");
    if (first < 0) continue;
    const second = line.indexOf(":", first + 1);
    if (second < 0) continue;
    const lineNumber = Number.parseInt(line.slice(first + 1, second), 10);
    if (!Number.isFinite(lineNumber)) continue;
    const body = line.slice(second + 1);
    const text = body.trim();
    matches.push({
      path: line.slice(0, first),
      line: lineNumber,
      text,
      indent: text ? body.length - body.trimStart().length : 0,
    });
  }
  return matches;
}

/**
 * Searches the tree at a revision.
 *
 * Searching the revision rather than the working tree is not a detail: the
 * repository may hold nothing but the two fetched commits, with no checkout at
 * all, so an ordinary grep would find nothing. Binary files are skipped and
 * results are capped, because a search that returns everything is a search the
 * reader has to redo.
 */
export async function grepAtRev(
  cwd: string,
  sha: string,
  pattern: string,
  opts: GrepOptions,
): Promise<{ matches: GrepMatch[]; truncated: boolean }> {
  const { out, sniff } = await runGrep(cwd, sha, pattern, opts, ["-n"]);
  let matches = parseGrepOutput(isWorktree(sha) ? "" : sha, out);
  if (sniff) {
    const text = await textPaths(cwd, sha, [...new Set(matches.map((m) => m.path))]);
    matches = matches.filter((m) => text.has(m.path));
  }
  return { matches: matches.slice(0, opts.max), truncated: matches.length > opts.max };
}

/**
 * Lists the files that contain a match, capped at `opts.max` files.
 *
 * Asked of git directly rather than derived from capped line matches, which
 * would silently drop every file after the first hundred hits.
 */
export async function grepFilesAtRev(
  cwd: string,
  sha: string,
  pattern: string,
  opts: GrepOptions,
): Promise<{ files: string[]; truncated: boolean }> {
  const { out, sniff } = await runGrep(cwd, sha, pattern, opts, ["-l", "-z"]);
  const prefix = isWorktree(sha) ? "" : `${sha}:`;
  let files = splitZ(out).map((p) => (prefix && p.startsWith(prefix) ? p.slice(prefix.length) : p));
  if (sniff) {
    const text = await textPaths(cwd, sha, files);
    files = files.filter((path) => text.has(path));
  }
  return { files: files.slice(0, opts.max), truncated: files.length > opts.max };
}

/** The paths whose content is text by git's own test. */
async function textPaths(cwd: string, rev: string, paths: string[]): Promise<Set<string>> {
  const text = new Set<string>();
  for (const path of paths) {
    const content = await contentAt(cwd, rev, path);
    if (content && !looksBinary(content)) text.add(path);
  }
  return text;
}

const attributeFree = new Map<string, Promise<string[]>>();

/**
 * Global options that make git ignore `.gitattributes` in the tree.
 *
 * The change under review can add attributes; `git grep -I` would then skip a
 * file it marks `binary`, and a search for its callers would come back empty.
 * `--attr-source` (git 2.40) pointed at the empty tree removes in-tree
 * attributes. Returns no options when git is older; callers then sniff content.
 */
function withoutTreeAttributes(cwd: string): Promise<string[]> {
  let probe = attributeFree.get(cwd);
  if (!probe) {
    probe = (async () => {
      // The empty tree differs between SHA-1 and SHA-256 repositories.
      const empty = await run("git", ["hash-object", "-t", "tree", "/dev/null"], { cwd, allowFailure: true });
      if (!empty) return [];
      const option = `--attr-source=${empty}`;
      const ok = await run("git", [option, "rev-parse", "--git-dir"], { cwd, allowFailure: true });
      return ok ? [option] : [];
    })();
    attributeFree.set(cwd, probe);
  }
  return probe;
}

/**
 * Runs `git grep` and separates "nothing matched" from "the search failed".
 *
 * git exits 1 when nothing matches and 128 when the pattern or pathspec is
 * invalid. Treating both as an empty result would report "no callers" for a
 * search that never ran, and that absence is exactly what a finding rests on.
 */
async function runGrep(
  cwd: string,
  sha: string,
  pattern: string,
  opts: GrepOptions,
  mode: string[],
): Promise<{ out: string; sniff: boolean }> {
  const attributes = await withoutTreeAttributes(cwd);
  // Without --attr-source an attribute could mark source binary and -I would
  // skip it, so binary files are searched too and dropped by content after.
  const sniff = attributes.length === 0;
  // grep.column would insert a column number and break parsing; it is unknown
  // to older git, so it is turned off through -c rather than --no-column.
  const args = [
    ...attributes,
    ...PLAIN,
    "-c",
    "grep.column=false",
    "grep",
    "--no-color",
    sniff ? "-a" : "-I",
    ...mode,
  ];
  args.push(opts.regex ? "-E" : "-F", "-e", pattern);
  // Searching the worktree also covers files that are not committed yet.
  if (!isWorktree(sha)) args.push(sha);
  if (opts.pathspec && opts.pathspec.length > 0) args.push("--", ...opts.pathspec);
  try {
    return { out: await run("git", args, { cwd, okExitCodes: [1] }), sniff };
  } catch (err) {
    const detail = err instanceof ProcError && err.stderr ? err.stderr.split("\n")[0] : (err as Error).message;
    throw new Error(
      `search failed, so nothing can be concluded from it: ${detail}` +
        (opts.regex ? " (the pattern is an extended regular expression)" : ""),
    );
  }
}

/** Lists every file path in the tree of a revision. */
export async function listTree(cwd: string, rev: string): Promise<string[]> {
  const out = await run("git", ["ls-tree", "-r", "--name-only", "-z", rev], {
    cwd,
    allowFailure: true,
  });
  return splitZ(out);
}

/**
 * Returns the subject and body of each commit in `base..head`, newest first.
 *
 * Used as the stated intent of a branch review, which has no pull request
 * description. Capped because a long-lived branch would otherwise flood the
 * payload with history nobody asked about.
 */
export async function commitMessages(
  cwd: string,
  base: string,
  head: string,
  max = 30,
): Promise<string[]> {
  const out = await run(
    "git",
    // --no-show-signature: log.showSignature prints the signature check on
    // stdout, which would otherwise become part of the stated intent.
    [...PLAIN, "log", "--no-show-signature", `--max-count=${max}`, "--format=%B%x00", `${base}..${head}`],
    { cwd, allowFailure: true },
  );
  return splitZ(out)
    .map((message) => message.trim())
    .filter((message) => message.length > 0);
}
