import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunStore } from "../core/store.ts";
import { childEnvironment, recordExec } from "./recordExec.ts";
import { run } from "../util/proc.ts";
import type { RunMeta } from "../types.ts";

async function buildRun(): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "prr-exec-"));
  const meta: RunMeta = {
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
  };
  await RunStore.create(meta);
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test("recordExec records argv, exit status and redacted output", async (t) => {
  const { dir, cleanup } = await buildRun();
  const oldToken = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = "ghp_abcdefghijklmnopqrstuvwxyz123456"; // public-safety: allow (synthetic token for the redaction test)
  t.after(async () => {
    if (oldToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = oldToken;
    await cleanup();
  });

  const result = await recordExec({
    dir,
    command: [
      process.execPath,
      "-e",
      // The token reaches the output only if the child process received it.
      "console.log(String(process.env.GITHUB_TOKEN)); console.log('ghp_' + 'z'.repeat(30)); console.error('PASSWORD=hunter2')",
    ],
  });
  assert.equal(result.exitCode, 0);
  assert.match(result.output, /recorded:/);
  assert.match(result.output, /credentials withheld from the command: .*GITHUB_TOKEN/);

  const records = await RunStore.open(dir).then((store) => store.readValidations());
  assert.equal(records.length, 1);
  assert.equal(records[0].exitCode, 0);
  assert.equal(records[0].sourceSHA, "a".repeat(40));
  assert.doesNotMatch(records[0].stdout, /abcdefghijklmnopqrstuvwxyz/);
  assert.match(records[0].stdout, /^undefined\n\[REDACTED_GITHUB_TOKEN\]$/);
  assert.ok(records[0].withheldEnv?.includes("GITHUB_TOKEN"));
  assert.equal(records[0].stderr, "PASSWORD=[REDACTED]");
});

test("credential variables are withheld from the child environment by name", () => {
  const { env, withheld } = childEnvironment({
    PATH: "/bin",
    HOME: "/home/x",
    AZURE_DEVOPS_EXT_PAT: "x",
    NPM_TOKEN: "x",
    AWS_SECRET_ACCESS_KEY: "x",
    MY_API_KEY: "x",
    SSH_AUTH_SOCK: "/tmp/agent",
    TOKENIZER_MODE: "fast",
  });
  assert.deepEqual(Object.keys(env).sort(), ["HOME", "PATH", "TOKENIZER_MODE"]);
  assert.deepEqual(withheld, ["AWS_SECRET_ACCESS_KEY", "AZURE_DEVOPS_EXT_PAT", "MY_API_KEY", "NPM_TOKEN", "SSH_AUTH_SOCK"]);
});

test("recordExec preserves a failing command's exit code", async (t) => {
  const { dir, cleanup } = await buildRun();
  t.after(() => cleanup());
  const result = await recordExec({
    dir,
    command: [process.execPath, "-e", "console.error('failed check'); process.exit(7)"],
  });
  assert.equal(result.exitCode, 7);
  const records = await RunStore.open(dir).then((store) => store.readValidations());
  assert.equal(records[0].exitCode, 7);
  assert.equal(records[0].stderr, "failed check");
});

test("recordExec times out and records exit code 124", async (t) => {
  const { dir, cleanup } = await buildRun();
  t.after(() => cleanup());
  const result = await recordExec({
    dir,
    timeoutSeconds: 0.01,
    command: [process.execPath, "-e", "setTimeout(() => {}, 10000)"],
  });
  assert.equal(result.exitCode, 124);
  const records = await RunStore.open(dir).then((store) => store.readValidations());
  assert.equal(records[0].timedOut, true);
});

test("a timeout stops the whole process tree, not only the direct child", { skip: process.platform === "win32" }, async (t) => {
  const { dir, cleanup } = await buildRun();
  t.after(() => cleanup());
  const started = Date.now();
  // The shell starts a grandchild that keeps the output pipe open for 20 s.
  const result = await recordExec({
    dir,
    timeoutSeconds: 0.2,
    command: ["sh", "-c", "sleep 20; echo late"],
  });
  assert.equal(result.exitCode, 124);
  assert.ok(Date.now() - started < 8_000, `took ${Date.now() - started} ms`);
});

test("a command run off the reviewed revision is flagged; --at source runs on it", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "prr-exec-repo-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (args: string[]) => run("git", args, { cwd: root });
  await git(["init", "-q", "-b", "main"]);
  await git(["config", "user.email", "e@x"]);
  await git(["config", "user.name", "E"]);
  await writeFile(join(root, "value.txt"), "base\n", "utf8");
  await git(["add", "."]);
  await git(["commit", "-q", "-m", "base"]);
  const base = await git(["rev-parse", "HEAD"]);
  await writeFile(join(root, "value.txt"), "source\n", "utf8");
  await git(["commit", "-q", "-am", "change"]);
  const source = await git(["rev-parse", "HEAD"]);
  await git(["checkout", "-q", base]);

  const dir = await mkdtemp(join(tmpdir(), "prr-exec-run-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const meta: RunMeta = {
    toolVersion: "test",
    createdAt: new Date().toISOString(),
    scope: "branch",
    repo: "repo",
    title: "test",
    sourceBranch: "feature",
    targetBranch: "main",
    sourceSHA: source,
    targetSHA: base,
    baseSHA: base,
    repoRoot: root,
    runDir: dir,
  };
  await RunStore.create(meta);
  const read = [process.execPath, "-e", "process.stdout.write(require('fs').readFileSync('value.txt', 'utf8'))"];

  const here = await recordExec({ dir, command: read });
  assert.match(here.output, /WARNING: ran on the checkout at .* not on the reviewed revision/);

  const pinned = await recordExec({ dir, command: read, at: "source" });
  assert.doesNotMatch(pinned.output, /WARNING/);
  const records = await RunStore.open(dir).then((store) => store.readValidations());
  assert.equal(records[0].stdout, "base");
  assert.equal(records[0].checkout?.matchesSource, false);
  assert.equal(records[1].stdout, "source");
  assert.equal(records[1].checkout?.matchesSource, true);
  assert.equal(records[1].checkout?.at, "source");
  // The temporary worktree is gone and the user's checkout is untouched.
  assert.equal(await git(["rev-parse", "HEAD"]), base);
  assert.equal((await git(["worktree", "list"])).split("\n").length, 1);
});
