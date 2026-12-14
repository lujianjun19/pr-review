import { mkdir, readFile, writeFile, appendFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { run } from "../util/proc.ts";
import { useSnapshotObjects } from "./git.ts";
import type {
  Batch,
  ChangedFile,
  ClaimLedger,
  FileVerdict,
  Finding,
  PriorFinding,
  ReviewResult,
  ReviewThread,
  RunMeta,
  ValidationRecord,
} from "../types.ts";

/** Cache root for run state. Never written inside the repository under review. */
export function cacheRoot(): string {
  const override = process.env.PR_REVIEW_HOME;
  if (override) return override;
  if (platform() === "win32") {
    const local = process.env.LOCALAPPDATA;
    if (local) return join(local, "pr-review");
  }
  const xdg = process.env.XDG_CACHE_HOME;
  return join(xdg || join(homedir(), ".cache"), "pr-review");
}

/**
 * Names the run directory.
 *
 * The revision is part of the key so a new push starts a clean run instead of
 * inheriting verdicts that describe code no longer under review. A working
 * tree has no revision of its own, so it is keyed by the commit it sits on.
 */
export function runDirFor(meta: {
  scope: string;
  org?: string;
  repo: string;
  prId?: number;
  sourceSHA: string;
  targetSHA: string;
}): string {
  // A working tree is keyed by HEAD, not by its snapshot, so an edit resumes
  // the same run instead of starting a new one.
  const revision =
    meta.scope === "working-tree" || meta.sourceSHA === "WORKTREE" ? meta.targetSHA : meta.sourceSHA;
  const subject =
    meta.scope === "ado-pr"
      ? `${meta.org}-${meta.repo}-pr${meta.prId}`
      : `${meta.repo}-${meta.scope}`;
  const slug = `${subject}-${revision.slice(0, 12)}`.replace(/[^\w.-]/g, "_");
  return join(cacheRoot(), slug);
}

/**
 * Locates the run to operate on.
 *
 * Commands after `prepare` take no target argument, so the run has to be
 * inferred. Inferring it from time alone is not enough: preparing a second
 * review in another repository would silently redirect every later command at
 * that one. A matching repository is therefore mandatory; callers outside a
 * prepared repository must pass `--dir` explicitly. There is deliberately no
 * global-most-recent fallback.
 */
export async function findLatestRun(cwd?: string): Promise<string> {
  const root = cacheRoot();
  if (!existsSync(root)) throw new Error("No prepared run found. Run `prr prepare <pr>` first.");

  const here = (
    await run("git", ["rev-parse", "--show-toplevel"], {
      cwd: cwd ?? process.cwd(),
      allowFailure: true,
    })
  ).trim();

  const entries = await readdir(root, { withFileTypes: true });
  const candidates: { dir: string; at: number; repoRoot: string }[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const metaPath = join(root, entry.name, "run.json");
    if (!existsSync(metaPath)) continue;
    const meta = JSON.parse(await readFile(metaPath, "utf8")) as RunMeta;
    candidates.push({
      dir: join(root, entry.name),
      at: Date.parse(meta.createdAt) || 0,
      repoRoot: meta.repoRoot ?? "",
    });
  }
  if (candidates.length === 0) {
    throw new Error("No prepared run found. Run `prr prepare <pr>` first.");
  }

  if (!here) {
    throw new Error(
      "Cannot infer a review run outside a git repository. Pass --dir <run-directory> explicitly.",
    );
  }

  const local = candidates.filter((c) => c.repoRoot === here);
  if (local.length === 0) {
    throw new Error(
      `No prepared run matches the current repository (${here}). ` +
        "Run `prr prepare` here, or pass --dir <run-directory> explicitly.",
    );
  }
  local.sort((a, b) => b.at - a.at);
  return local[0].dir;
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function readJson<T>(path: string, fallback: T): Promise<T> {
  if (!existsSync(path)) return fallback;
  return JSON.parse(await readFile(path, "utf8")) as T;
}

async function readJsonl<T>(path: string): Promise<T[]> {
  if (!existsSync(path)) return [];
  const text = await readFile(path, "utf8");
  return text
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as T);
}

/**
 * Latest verdict per path that still applies to the prepared diff.
 *
 * A verdict recorded against a different diff identity is ignored, so a file
 * whose change was never read cannot count as covered. Files prepared before
 * diff identities existed carry no hash and fall back to the latest verdict.
 */
export function currentVerdicts(
  files: ChangedFile[],
  verdicts: FileVerdict[],
): Map<string, FileVerdict> {
  const hashOf = new Map(files.map((f) => [f.path, f.diffHash]));
  const latest = new Map<string, FileVerdict>();
  for (const verdict of verdicts) {
    const expected = hashOf.get(verdict.path);
    if (expected !== undefined && verdict.diffHash !== expected) continue;
    latest.set(verdict.path, verdict);
  }
  return latest;
}

/** Filesystem-backed state for one review run. */
export class RunStore {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  static async create(meta: RunMeta): Promise<RunStore> {
    await mkdir(join(meta.runDir, "payload"), { recursive: true });
    const store = new RunStore(meta.runDir);
    await writeJson(store.path("run.json"), meta);
    return store;
  }

  static async open(dir?: string): Promise<RunStore> {
    const resolved = dir ?? (await findLatestRun());
    if (!existsSync(join(resolved, "run.json"))) {
      throw new Error(`Not a prepared run directory: ${resolved}`);
    }
    return new RunStore(resolved);
  }

  path(...parts: string[]): string {
    return join(this.dir, ...parts);
  }

  /**
   * Reads run.json.
   *
   * A working-tree review reads its snapshot, whose objects live outside the
   * repository, so every command on such a run makes them visible here.
   */
  async meta(): Promise<RunMeta> {
    const meta = await readJson<RunMeta>(this.path("run.json"), undefined as unknown as RunMeta);
    if (meta?.snapshot) {
      if (!existsSync(meta.snapshot.objects)) {
        throw new Error(
          "The working-tree snapshot of this run is missing; re-run `prr prepare --working-tree`.",
        );
      }
      await useSnapshotObjects(meta.repoRoot, meta.snapshot.objects);
    }
    return meta;
  }

  writePullRequest(value: unknown): Promise<void> {
    return writeJson(this.path("pr.json"), value);
  }

  writeThreads(threads: ReviewThread[]): Promise<void> {
    return writeJson(this.path("threads.json"), threads);
  }

  writePolicies(value: unknown): Promise<void> {
    return writeJson(this.path("policies.json"), value);
  }

  writeBuilds(value: unknown): Promise<void> {
    return writeJson(this.path("builds.json"), value);
  }

  /** Writes a markdown document such as intent.md or guidance.md. */
  writeText(relative: string, content: string): Promise<void> {
    return writeFile(this.path(relative), content, "utf8");
  }

  writePriorFindings(value: PriorFinding[]): Promise<void> {
    return writeJson(this.path("prior-findings.json"), value);
  }

  readPriorFindings(): Promise<PriorFinding[]> {
    return readJson<PriorFinding[]>(this.path("prior-findings.json"), []);
  }

  writeResult(value: ReviewResult): Promise<void> {
    return writeJson(this.path("result.json"), value);
  }

  readResult(): Promise<ReviewResult | undefined> {
    return readJson<ReviewResult | undefined>(this.path("result.json"), undefined);
  }

  readThreads(): Promise<ReviewThread[]> {
    return readJson<ReviewThread[]>(this.path("threads.json"), []);
  }

  writeFiles(files: ChangedFile[]): Promise<void> {
    return writeJson(this.path("files.json"), files);
  }

  readFiles(): Promise<ChangedFile[]> {
    return readJson<ChangedFile[]>(this.path("files.json"), []);
  }

  writeBatches(batches: Batch[]): Promise<void> {
    return writeJson(this.path("batches.json"), batches);
  }

  readBatches(): Promise<Batch[]> {
    return readJson<Batch[]>(this.path("batches.json"), []);
  }

  writePayload(relative: string, content: string): Promise<void> {
    return writeFile(this.path(relative), content, "utf8");
  }

  readVerdicts(): Promise<FileVerdict[]> {
    return readJsonl<FileVerdict>(this.path("verdicts.jsonl"));
  }

  async appendValidation(record: ValidationRecord): Promise<void> {
    await appendFile(this.path("validations.jsonl"), `${JSON.stringify(record)}\n`, "utf8");
  }

  readValidations(): Promise<ValidationRecord[]> {
    return readJsonl<ValidationRecord>(this.path("validations.jsonl"));
  }

  async appendVerdicts(verdicts: FileVerdict[]): Promise<void> {
    if (verdicts.length === 0) return;
    const lines = verdicts.map((v) => JSON.stringify(v)).join("\n");
    await appendFile(this.path("verdicts.jsonl"), `${lines}\n`, "utf8");
  }

  readFindings(): Promise<Finding[]> {
    return readJsonl<Finding>(this.path("findings.jsonl"));
  }

  async appendFindings(findings: Finding[]): Promise<void> {
    if (findings.length === 0) return;
    const lines = findings.map((f) => JSON.stringify(f)).join("\n");
    await appendFile(this.path("findings.jsonl"), `${lines}\n`, "utf8");
  }

  async replaceFindings(findings: Finding[]): Promise<void> {
    const lines = findings.map((f) => JSON.stringify(f)).join("\n");
    await writeFile(this.path("findings.jsonl"), findings.length ? `${lines}\n` : "", "utf8");
  }

  readClaims(): Promise<ClaimLedger> {
    return readJson<ClaimLedger>(this.path("claims.json"), { claims: [] });
  }

  writeClaims(ledger: ClaimLedger): Promise<void> {
    return writeJson(this.path("claims.json"), ledger);
  }

  /**
   * Keeps recorded verdicts only where they still describe the prepared review.
   *
   * Re-running `prepare` on the same run directory is normally a resume, but
   * the run is keyed by the source revision alone: the base can move, the scope
   * can narrow with --since, a working tree changes without any revision
   * changing at all, and the intent, rules, guidance or depth can differ. A
   * file's verdict vouches for more than its own diff, so when the review input
   * changed (`inputChanged`) every verdict is discarded. `keepUnchanged` asks to
   * keep verdicts whose own diff is unchanged anyway. Either way, a verdict
   * carries over only when its file is still reviewable and its diff identity
   * is unchanged. Findings are kept: finalize re-verifies them against the
   * revision. Checked claims are cleared with `resetClaims`.
   */
  async reconcileProgress(
    files: ChangedFile[],
    batches: Batch[],
    opts: { inputChanged?: boolean; keepUnchanged?: boolean; resetClaims?: boolean } = {},
  ): Promise<{ kept: number; dropped: number; claimsCleared: number }> {
    let claimsCleared = 0;
    if (opts.resetClaims) {
      const ledger = await this.readClaims();
      claimsCleared = ledger.claims.length + (ledger.none !== undefined ? 1 : 0);
      if (claimsCleared > 0) await this.writeClaims({ claims: [] });
    }
    const verdicts = await this.readVerdicts();
    if (verdicts.length === 0) return { kept: 0, dropped: 0, claimsCleared };
    const discardAll = opts.inputChanged === true && opts.keepUnchanged !== true;
    const byPath = new Map(files.map((f) => [f.path, f]));
    const batchOf = new Map(batches.flatMap((b) => b.files.map((path) => [path, b.id] as const)));
    const keptPaths = new Set<string>();
    const allPaths = new Set<string>();
    const kept: FileVerdict[] = [];
    for (const verdict of verdicts) {
      allPaths.add(verdict.path);
      const file = byPath.get(verdict.path);
      if (
        discardAll ||
        file?.decision !== "review" ||
        file.diffHash === undefined ||
        verdict.diffHash !== file.diffHash
      ) {
        continue;
      }
      keptPaths.add(verdict.path);
      kept.push({ ...verdict, batch: batchOf.get(verdict.path) ?? verdict.batch });
    }
    const lines = kept.map((v) => JSON.stringify(v)).join("\n");
    await writeFile(this.path("verdicts.jsonl"), kept.length ? `${lines}\n` : "", "utf8");
    return { kept: keptPaths.size, dropped: allPaths.size - keptPaths.size, claimsCleared };
  }

  /**
   * Clears recorded progress while keeping the pinned evidence.
   *
   * Re-running `prepare` on the same revision is normally a resume, so
   * verdicts and findings survive by default; discarding them has to be asked
   * for explicitly.
   */
  async resetProgress(): Promise<void> {
    await writeFile(this.path("verdicts.jsonl"), "", "utf8");
    await writeFile(this.path("findings.jsonl"), "", "utf8");
    await writeJson(this.path("claims.json"), { claims: [] });
  }
}
