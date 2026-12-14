import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunStore } from "../core/store.ts";
import { isWorktree } from "../core/git.ts";
import { matchesSnapshot } from "../core/snapshot.ts";
import { run as gitRun } from "../util/proc.ts";
import type { RunMeta, ValidationRecord } from "../types.ts";

const MAX_CAPTURE_CHARS = 16_000;
const SECRET_ENV_KEYS = [
  "AZURE_DEVOPS_EXT_PAT",
  "AZURE_DEVOPS_PAT",
  "SYSTEM_ACCESSTOKEN",
  "GITHUB_TOKEN",
  "GH_TOKEN",
];

/**
 * Environment names that carry credentials into a child process.
 *
 * A validation command runs code from the change under review: its test
 * scripts, its build hooks, its dependencies' install scripts. That code must
 * not receive the reviewer's Azure DevOps token or any other secret, so these
 * variables are removed from the child environment, not merely redacted from
 * its output.
 */
const CREDENTIAL_ENV = /(^|_)(PAT|TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CONNECTION_?STRING)(_|$)|^SSH_AUTH_SOCK$/i;

export interface RecordExecArgs {
  command: string[];
  dir?: string;
  timeoutSeconds?: number;
  /**
   * Where to run: "checkout" (the repository as it is now) or "source" (a
   * temporary detached worktree at the reviewed source revision).
   */
  at?: "checkout" | "source";
}

/** How long to wait for descendants to release the output pipes after exit or kill. */
const DRAIN_GRACE_MS = 2_000;
/** How long a timed-out process tree gets between SIGTERM and SIGKILL. */
const KILL_GRACE_MS = 2_000;

/** The environment for a validation command, with credential variables removed. */
export function childEnvironment(env: NodeJS.ProcessEnv): { env: NodeJS.ProcessEnv; withheld: string[] } {
  const out: NodeJS.ProcessEnv = {};
  const withheld: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (SECRET_ENV_KEYS.includes(key) || CREDENTIAL_ENV.test(key)) withheld.push(key);
    else out[key] = value;
  }
  return { env: out, withheld: withheld.sort() };
}

function redact(text: string): string {
  let result = text;
  for (const key of SECRET_ENV_KEYS) {
    const secret = process.env[key];
    if (secret) result = result.split(secret).join("[REDACTED]");
  }
  return result
    .replace(/\bgh[opusr]_[A-Za-z0-9_]{20,}\b/g, "[REDACTED_GITHUB_TOKEN]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[REDACTED_JWT]")
    .replace(/(https?:\/\/)[^/@\s]+:[^/@\s]+@/g, "$1[REDACTED]@")
    .replace(
      /^([^\n=]*(?:TOKEN|PASSWORD|SECRET|API_KEY)[^\n=]*)=.*$/gim,
      "$1=[REDACTED]",
    );
}

function truncate(text: string): string {
  if (text.length <= MAX_CAPTURE_CHARS) return text;
  const omitted = text.length - MAX_CAPTURE_CHARS;
  return `[... ${omitted} character(s) omitted ...]\n${text.slice(-MAX_CAPTURE_CHARS)}`;
}

function commandLabel(command: string[]): string {
  return command.map((part) => (/[\s"']/.test(part) ? JSON.stringify(part) : part)).join(" ");
}

/**
 * Executes one explicit argv vector and records the result in the review run.
 *
 * No shell is involved: redirects, substitutions and pipes are not interpreted.
 * That keeps the command auditable and avoids turning a validation helper into
 * an arbitrary shell interpolation surface.
 */
export async function recordExec(
  args: RecordExecArgs,
): Promise<{ output: string; exitCode: number }> {
  if (args.command.length === 0) {
    throw new Error("`prr exec --record` requires a command after `--`.");
  }
  const store = await RunStore.open(args.dir);
  const meta = await store.meta();
  const at = args.at ?? "checkout";
  if (at !== "checkout" && at !== "source") throw new Error('--at must be "checkout" or "source".');

  // The working tree of a working-tree review is the source itself.
  const ownTree = at === "source" && meta.scope !== "working-tree" && !isWorktree(meta.sourceSHA);
  const cwd = ownTree ? await addSourceWorktree(meta.repoRoot, meta.sourceSHA) : meta.repoRoot;
  try {
    const checkout = await describeCheckout(cwd, meta, at);
    const { env, withheld } = childEnvironment(process.env);
    const started = Date.now();
    const run = await runTree(args.command, cwd, env, Math.max(1, args.timeoutSeconds ?? 300) * 1000);

    const record: ValidationRecord = {
      command: args.command.map(redact),
      cwd: ownTree ? `(temporary worktree at ${meta.sourceSHA.slice(0, 10)})` : cwd,
      sourceSHA: meta.sourceSHA,
      checkout,
      ...(withheld.length > 0 ? { withheldEnv: withheld } : {}),
      startedAt: new Date(started).toISOString(),
      durationMs: Date.now() - started,
      exitCode: run.exitCode,
      timedOut: run.timedOut,
      stdout: truncate(redact(run.stdout.trimEnd())),
      stderr: truncate(redact(run.stderr.trimEnd())),
    };
    await store.appendValidation(record);

    const lines = [
      `${meta.scope === "ado-pr" ? `PR ${meta.prId}` : meta.scope} · ${meta.sourceSHA.slice(0, 10)}`,
      `validation: ${commandLabel(record.command)}`,
      `exit ${run.exitCode} · ${record.durationMs} ms${run.timedOut ? " · timed out" : ""}`,
    ];
    if (!checkout.matchesSource) {
      lines.push(
        `WARNING: ran on the checkout at ${checkout.head ? checkout.head.slice(0, 10) : "an unknown commit"}` +
          `${checkout.dirty ? " with uncommitted changes" : ""}, not on the reviewed revision ` +
          `${meta.sourceSHA.slice(0, 10)}. This result is not evidence about the change; ` +
          "re-run with --at source.",
      );
    }
    if (withheld.length > 0) lines.push(`credentials withheld from the command: ${withheld.join(", ")}`);
    lines.push(`recorded: ${store.path("validations.jsonl")}`);
    return { output: lines.join("\n"), exitCode: run.exitCode };
  } finally {
    if (ownTree) await removeSourceWorktree(meta.repoRoot, cwd);
  }
}

/**
 * Records which code a validation actually ran against.
 *
 * `prr` never checks out the reviewed revision in the user's repository, so a
 * command run there tests whatever happens to be checked out. Comparing it with
 * the reviewed revision keeps a passing run on other code from being reported
 * as evidence about the change.
 */
async function describeCheckout(
  cwd: string,
  meta: RunMeta,
  at: "checkout" | "source",
): Promise<NonNullable<ValidationRecord["checkout"]>> {
  const head = await gitRun("git", ["rev-parse", "HEAD"], { cwd, allowFailure: true });
  const status = await gitRun("git", ["status", "--porcelain", "--untracked-files=no"], {
    cwd,
    allowFailure: true,
  });
  const dirty = status.length > 0;
  const matchesSource = meta.snapshot
    ? head === meta.baseSHA && (await matchesSnapshot(cwd, meta.baseSHA, meta.snapshot))
    : isWorktree(meta.sourceSHA)
      ? head === meta.baseSHA
      : head === meta.sourceSHA && !dirty;
  return { at, ...(head ? { head } : {}), dirty, matchesSource };
}

/** Adds a detached worktree at the source revision outside the repository. */
async function addSourceWorktree(repoRoot: string, sha: string): Promise<string> {
  const parent = await mkdtemp(join(tmpdir(), "prr-exec-"));
  const path = join(parent, "source");
  try {
    await gitRun("git", ["worktree", "add", "--detach", "--quiet", path, sha], { cwd: repoRoot });
  } catch (err) {
    await rm(parent, { recursive: true, force: true });
    throw new Error(`Cannot create a worktree at ${sha.slice(0, 10)}: ${(err as Error).message}`);
  }
  return path;
}

async function removeSourceWorktree(repoRoot: string, path: string): Promise<void> {
  await gitRun("git", ["worktree", "remove", "--force", path], { cwd: repoRoot, allowFailure: true });
  await rm(join(path, ".."), { recursive: true, force: true });
  await gitRun("git", ["worktree", "prune"], { cwd: repoRoot, allowFailure: true });
}

/**
 * Runs a command as its own process group and bounds the wait for all of it.
 *
 * Killing only the direct child is not enough: `npm test` starts node, which
 * may start more, and any descendant still holding the output pipes keeps the
 * run open long after the timeout. The whole group is signalled, and once the
 * command has exited the wait for its pipes is capped.
 */
function runTree(
  command: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<{ exitCode: number; timedOut: boolean; stdout: string; stderr: string }> {
  const [executable, ...commandArgs] = command;
  const windows = process.platform === "win32";
  let stdout = "";
  let stderr = "";
  let timedOut = false;
  return new Promise((resolve) => {
    let settled = false;
    let exitCode: number | null = null;
    let drain: NodeJS.Timeout | undefined;
    const child = spawn(executable, commandArgs, {
      cwd,
      env,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      detached: !windows,
    });
    const killTree = (signal: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      if (windows) {
        spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" }).on("error", () => {});
        return;
      }
      try {
        process.kill(-child.pid, signal);
      } catch {
        // The group is already gone.
      }
    };
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (drain) clearTimeout(drain);
      resolve({ exitCode: timedOut ? 124 : code, timedOut, stdout, stderr });
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      stderr += `${err.message}\n`;
      finish(127);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      killTree("SIGTERM");
      setTimeout(() => killTree("SIGKILL"), KILL_GRACE_MS).unref();
    }, timeoutMs);
    child.on("exit", (code) => {
      exitCode = code;
      // Anything the command left running is part of the validation, not a
      // service to keep: stop it, and stop waiting for pipes it still holds.
      killTree("SIGTERM");
      drain = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(exitCode ?? 1);
      }, DRAIN_GRACE_MS);
    });
    child.on("close", (code) => finish(code ?? exitCode ?? 1));
  });
}
