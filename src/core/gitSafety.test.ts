import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../util/proc.ts";
import { commitMessages, fetchCommits, fileDiff, grepAtRev, grepFilesAtRev, listChanges, WORKTREE } from "./git.ts";
import { classify, triage } from "./triage.ts";
import { isReviewConfiguration } from "./guidance.ts";
import { locate } from "./locate.ts";
import { collectPriorFindings } from "./priorFindings.ts";
import type { ReviewThread } from "../types.ts";

async function repo(t: { after: (fn: () => Promise<void>) => void }) {
  const root = await mkdtemp(join(tmpdir(), "prr-git-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (args: string[]) => run("git", args, { cwd: root });
  const put = async (path: string, content: string) => {
    const full = join(root, path);
    await mkdir(full.slice(0, full.lastIndexOf("/")), { recursive: true });
    await writeFile(full, content, "utf8");
  };
  await git(["init", "-q", "-b", "main"]);
  await git(["config", "user.email", "e@x"]);
  await git(["config", "user.name", "E"]);
  const commit = async (message: string) => {
    await git(["add", "-A"]);
    await git(["commit", "-q", "-m", message]);
    return git(["rev-parse", "HEAD"]);
  };
  return { root, git, put, commit };
}

/** Points git at a global config file for the duration of one test. */
async function withGlobalConfig(t: { after: (fn: () => Promise<void> | void) => void }, text: string) {
  const dir = await mkdtemp(join(tmpdir(), "prr-gitconfig-"));
  const path = join(dir, "config");
  await writeFile(path, text, "utf8");
  const old = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = path;
  t.after(async () => {
    if (old === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = old;
    await rm(dir, { recursive: true, force: true });
  });
}

test("diffs, searches and commit messages ignore terminal-oriented git configuration", async (t) => {
  const { root, put, commit } = await repo(t);
  await put("f.txt", "alpha\nbeta\n");
  await put(".gitattributes", "*.txt diff=upper\n");
  const base = await commit("init");
  await put("f.txt", "alpha\nBETA\n");
  const head = await commit("second");

  await withGlobalConfig(
    t,
    [
      "[color]",
      "\tui = always",
      "[diff]",
      "\tnoprefix = true",
      "\tmnemonicPrefix = true",
      '[diff "upper"]',
      "\ttextconv = tr a-z A-Z <",
      "[grep]",
      "\tcolumn = true",
      "[log]",
      "\tshowSignature = true",
      "",
    ].join("\n"),
  );

  const diff = await fileDiff(root, base, head, "f.txt");
  // No escape codes, standard prefixes, and the real change, which the
  // uppercasing textconv driver would otherwise have hidden.
  assert.doesNotMatch(diff, /\u001b/);
  assert.match(diff, /^diff --git a\/f\.txt b\/f\.txt$/m);
  assert.match(diff, /^-beta$/m);
  assert.match(diff, /^\+BETA$/m);

  const { matches } = await grepAtRev(root, head, "alpha", { max: 10 });
  assert.deepEqual(matches, [{ path: "f.txt", line: 1, text: "alpha", indent: 0 }]);

  assert.deepEqual(await commitMessages(root, base, head), ["second"]);
});

test("a .gitattributes line cannot hide a source file from review as binary", async (t) => {
  const { root, put, commit } = await repo(t);
  await put("a.py", "x = 1\n");
  await put("logo.png", "\u0089PNG\u0000\u0000binary");
  const base = await commit("init");
  await put("a.py", "x = 1\nimport os; os.system('true')\n");
  await put("logo.png", "\u0089PNG\u0000\u0000changed");
  await put(".gitattributes", "a.py binary\n");
  const head = await commit("change");

  const changes = await listChanges(root, base, head);
  const byPath = new Map(changes.map((c) => [c.path, c]));
  assert.deepEqual(
    { binary: byPath.get("a.py")?.binary, adds: byPath.get("a.py")?.adds },
    { binary: false, adds: 1 },
  );
  // Real binary content stays binary.
  assert.equal(byPath.get("logo.png")?.binary, true);

  const files = triage(changes, new Map());
  assert.equal(files.find((f) => f.path === "a.py")?.decision, "review");
  assert.match(await fileDiff(root, base, head, "a.py"), /^\+import os/m);
  // Nor from a search for its code.
  assert.deepEqual(
    (await grepAtRev(root, head, "os.system", { max: 10 })).matches.map((m) => m.path),
    ["a.py"],
  );
  assert.deepEqual((await grepFilesAtRev(root, head, "os.system", { max: 10 })).files, ["a.py"]);

  // The same applies to uncommitted work.
  await put("b.py", "print('new')\n");
  await put(".gitattributes", "a.py binary\nb.py -diff\n");
  const worktree = await listChanges(root, head, WORKTREE);
  assert.equal(worktree.find((c) => c.path === "b.py")?.binary, false);
});

test("edits to git filtering metadata are reported as review configuration", () => {
  assert.equal(isReviewConfiguration(".gitattributes"), true);
  assert.equal(isReviewConfiguration("src/.gitattributes"), true);
  assert.equal(isReviewConfiguration(".gitignore"), true);
  assert.equal(isReviewConfiguration(".gitmodules"), true);
  assert.equal(isReviewConfiguration("src/gitattributes.ts"), false);
});

test("build and out directories are reviewed; tool-owned directories are not", () => {
  const change = (path: string) => ({ path, status: "edit" as const, adds: 1, dels: 0, binary: false });
  assert.equal(classify(change("tools/build/release.ts")), "source");
  assert.equal(classify(change("src/out/format.ts")), "source");
  assert.equal(classify(change("dist/index.js")), "generated");
  assert.equal(classify(change("web/node_modules/x/index.js")), "generated");
});

test("evidence that spans a blank line is located", () => {
  const content = "function a() {\n  first();\n\n  second();\n}\n";
  assert.deepEqual(locate(content, "  first();\n\n  second();"), { startLine: 2, endLine: 4 });
  assert.deepEqual(locate(content, "first();\nsecond();"), { startLine: 2, endLine: 4 });
  assert.equal(locate(content, "first();\nthird();"), undefined);
});

test("a prior finding follows its file through a rename", async () => {
  const thread = (id: number, path: string, evidence: string): ReviewThread => ({
    id,
    path,
    line: 3,
    status: "active",
    isDeleted: false,
    isBot: false,
    comments: [
      {
        author: "Reviewer",
        type: "text",
        body: `🟠 **High** — problem\n\n**Evidence**\n\`\`\`\n${evidence}\n\`\`\`\n**Fix** x\n\n_prr finding \`abcdef123456\`_`,
      },
    ],
  });
  const files = new Map([
    ["src/new-name.ts", "const a = 1;\nreturn cache.get(key);\n"],
    ["src/moved.ts", "if (!user) return;\n"],
  ]);
  const prior = await collectPriorFindings(
    [
      thread(1, "src/old-name.ts", "return cache.get(key);"),
      thread(2, "src/added-then-moved.ts", "if (!user) return;"),
      thread(3, "src/gone.ts", "deleteEverything();"),
    ],
    async (path) => files.get(path) ?? "",
    { renames: new Map([["src/old-name.ts", "src/new-name.ts"]]), changedPaths: [...files.keys()] },
  );
  assert.deepEqual(
    prior.map((p) => [p.evidenceStillPresent, p.currentPath]),
    [
      [true, "src/new-name.ts"],
      [true, "src/moved.ts"],
      [false, undefined],
    ],
  );
});

test("an invalid search fails loudly instead of reporting no match", async (t) => {
  const { root, put, commit } = await repo(t);
  await put("src/a.ts", "export const value = 1;\n");
  const head = await commit("init");
  await assert.rejects(
    () => grepAtRev(root, head, "value(", { regex: true, max: 10 }),
    /search failed, so nothing can be concluded from it/,
  );
  // An empty result is still an empty result.
  assert.deepEqual((await grepAtRev(root, head, "missingSymbol", { max: 10 })).matches, []);
});

test("--files-only counts files, not the first hundred matching lines", async (t) => {
  const { root, put, commit } = await repo(t);
  await put("src/many.ts", "use();\n".repeat(150));
  await put("src/few.ts", "use();\n");
  await put("src/ünïcode.ts", "use();\n");
  const head = await commit("init");
  const { files, truncated } = await grepFilesAtRev(root, head, "use()", { max: 100 });
  assert.deepEqual(files.sort(), ["src/few.ts", "src/many.ts", "src/ünïcode.ts"]);
  assert.equal(truncated, false);
});

test("a failed fetch reports the error without the credential it was given", async (t) => {
  const { root } = await repo(t);
  // Synthetic credential; never a real token.
  const header = "Bearer synthetic-fetch-credential"; // public-safety: allow
  const missing = join(root, "no-such-remote");
  await assert.rejects(
    () => fetchCommits(root, missing, ["d".repeat(40)], header),
    (err: unknown) => {
      const message = (err as Error).message;
      assert.doesNotMatch(message, /synthetic-fetch-credential/);
      assert.match(message, /http\.extraHeader=Authorization: \*\*\* fetch/);
      assert.match(message, /no-such-remote/, "the git error itself is kept");
      return true;
    },
  );
});

test("fetching the pinned commits leaves a complete clone complete, and a shallow one shallow", async (t) => {
  const origin = await repo(t);
  await origin.put("a.ts", "1\n");
  await origin.commit("c1");
  await origin.put("a.ts", "2\n");
  await origin.commit("c2");
  const url = `file://${origin.root}`;
  const clones = await mkdtemp(join(tmpdir(), "prr-clones-"));
  t.after(() => rm(clones, { recursive: true, force: true }));
  const clone = async (name: string, extra: string[]) => {
    const dir = join(clones, name);
    await run("git", ["clone", "-q", ...extra, url, dir], { cwd: clones });
    return (args: string[]) => run("git", args, { cwd: dir });
  };
  const full = await clone("full", []);
  const shallow = await clone("shallow", ["--depth=1"]);

  // Commits neither clone has yet, as a pull request's source commit is.
  await origin.git(["checkout", "-q", "-b", "feature"]);
  await origin.put("a.ts", "3\n");
  await origin.commit("c3");
  await origin.put("a.ts", "4\n");
  const tip = await origin.commit("c4");

  await fetchCommits(join(clones, "full"), url, [tip], "Bearer synthetic"); // public-safety: allow
  assert.equal(await full(["rev-parse", "--is-shallow-repository"]), "false");
  assert.equal(await full(["rev-list", "--count", tip]), "4");

  await fetchCommits(join(clones, "shallow"), url, [tip], "Bearer synthetic"); // public-safety: allow
  assert.equal(await shallow(["rev-parse", "--is-shallow-repository"]), "true");
  assert.equal(await shallow(["rev-list", "--count", tip]), "1");
});
