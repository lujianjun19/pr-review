/**
 * Materializes a seeded-defect case as a git repository.
 *
 * A case directory holds `case.json` (name, the change's stated intent, files
 * to delete, and the truth defects), `base/` (the tree before the change) and
 * `head/` (files added or replaced by the change). Setup commits `base/` on
 * `main` and the change on `feature`, with fixed identities and dates so the
 * same case always yields the same commits. A review then runs on it like on
 * any branch (`prr prepare --branch main`), and `prr eval score` compares the
 * result with the case's defects.
 */
import { cp, mkdir, readFile, readdir, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { run } from "../util/proc.ts";
import { parseTruth, type TruthFile } from "./score.ts";

export interface CaseFile extends TruthFile {
  name: string;
  /** Commit message of the change: the review's stated intent. */
  intent: string;
  description?: string;
  /** Paths removed by the change. */
  delete?: string[];
}

export async function readCase(caseDir: string): Promise<CaseFile> {
  const path = join(caseDir, "case.json");
  const text = await readFile(path, "utf8");
  const truth = parseTruth(text, path);
  const raw = JSON.parse(text) as Record<string, unknown>;
  if (typeof raw.name !== "string" || !raw.name.trim()) throw new Error(`${path}: "name" is required.`);
  if (typeof raw.intent !== "string" || !raw.intent.trim()) {
    throw new Error(`${path}: "intent" is required; it becomes the commit message under review.`);
  }
  if (raw.delete !== undefined && (!Array.isArray(raw.delete) || raw.delete.some((p) => typeof p !== "string"))) {
    throw new Error(`${path}: "delete" must be an array of paths.`);
  }
  return {
    ...truth,
    name: raw.name,
    intent: raw.intent,
    ...(typeof raw.description === "string" ? { description: raw.description } : {}),
    ...(raw.delete ? { delete: raw.delete as string[] } : {}),
  };
}

const FIXED_IDENTITY = {
  GIT_AUTHOR_NAME: "eval",
  GIT_AUTHOR_EMAIL: "eval@example.com",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_NAME: "eval",
  GIT_COMMITTER_EMAIL: "eval@example.com",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
};

/** Creates the case repository at `target`, which must be absent or empty. */
export async function setupCase(caseDir: string, target: string): Promise<string> {
  const spec = await readCase(caseDir);
  const base = join(caseDir, "base");
  const head = join(caseDir, "head");
  if (!existsSync(base)) throw new Error(`${caseDir} has no base/ directory.`);
  if (existsSync(target) && (await readdir(target)).length > 0) {
    throw new Error(`${target} is not empty; choose a new directory for the case repository.`);
  }
  await mkdir(target, { recursive: true });
  const git = (args: string[]) => run("git", args, { cwd: target, env: FIXED_IDENTITY });

  await git(["init", "-q", "-b", "main"]);
  // Keep the case's own line endings: the truth's evidence was written against them.
  await git(["config", "core.autocrlf", "false"]);
  await cp(base, target, { recursive: true });
  await git(["add", "-A"]);
  await git(["-c", "commit.gpgsign=false", "commit", "-q", "-m", `Base for ${spec.name}`]);

  await git(["checkout", "-q", "-b", "feature"]);
  if (existsSync(head)) await cp(head, target, { recursive: true });
  for (const path of spec.delete ?? []) {
    const full = resolve(target, path);
    if (!full.startsWith(resolve(target) + sep)) throw new Error(`delete path escapes the case: ${path}`);
    await rm(full, { force: true });
  }
  await git(["add", "-A"]);
  await git(["-c", "commit.gpgsign=false", "commit", "-q", "-m", spec.intent]);
  return target;
}
