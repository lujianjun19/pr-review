import { prepare } from "./commands/prepare.ts";
import { note, noteBatch } from "./commands/note.ts";
import { finalize } from "./commands/finalize.ts";
import { postWithStatus } from "./commands/post.ts";
import { recordExec } from "./commands/recordExec.ts";
import { evalScore, evalSetup } from "./commands/eval.ts";
import { currentVerdicts, RunStore } from "./core/store.ts";
import { claimsCheckRequired } from "./core/claims.ts";
import { repoRoot } from "./core/git.ts";
import { changedFileDiff, parseSide, readContext, searchRevision } from "./commands/inspect.ts";
import { loadRules, backslashGlobs, rulesForPath, isExcludedByRules, minSeverityForPath, riskPathsFor } from "./core/rules.ts";
import { TOOL_VERSION } from "./version.ts";
import type { ReviewDepth, VerdictValue } from "./types.ts";

interface ParsedArgs {
  positional: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq > 0) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
        flags[arg.slice(2)] = argv[++i];
      } else {
        flags[arg.slice(2)] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function num(value: string | boolean | undefined): number | undefined {
  if (typeof value !== "string") return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function str(value: string | boolean | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function parseVerdictExceptions(value: string | undefined): Map<string, VerdictValue> {
  const result = new Map<string, VerdictValue>();
  if (!value) return result;
  for (const entry of value.split(",")) {
    const separator = entry.lastIndexOf("=");
    if (separator <= 0) {
      throw new Error(`Invalid --except entry "${entry}"; expected <path>=findings|cross-batch.`);
    }
    const path = entry.slice(0, separator).replace(/^\//, "");
    const verdict = entry.slice(separator + 1) as VerdictValue;
    if (verdict !== "findings" && verdict !== "cross-batch") {
      throw new Error(`Invalid --except verdict "${verdict}" for ${path}.`);
    }
    if (result.has(path)) throw new Error(`Duplicate --except path: ${path}.`);
    result.set(path, verdict);
  }
  return result;
}

const USAGE = `prr ${TOOL_VERSION} — deterministic toolkit for Azure DevOps pull request review

Usage:
  prr prepare <pr-url|pr-id> [--repo <path>] [--iteration <n>] [--since <n>]
                             [--depth quick|standard|deep] [--max-files <n>]
                             [--max-tokens <n>] [--rule <path>] [--reset]
                             [--keep-unchanged] [--intent-file <requirements.md>]
  prr prepare --branch <base-ref> [...]
  prr prepare --working-tree [...]
      Pin the revisions, triage every changed file, build risk-ordered batches
      and write one review payload per batch. Run this once per review.
      --branch reviews the current branch against its merge base with <base-ref>;
      --working-tree reviews uncommitted and untracked work against HEAD, from
      a snapshot captured once; later edits are listed by finalize, not read.
      Also writes intent.md (title, description, linked work items or commit
      messages), guidance.md (AGENTS.md / CLAUDE.md / REVIEW.md from the base
      revision), prior-findings.json (threads posted by earlier prr runs) and a
      suggested risk tier. Rules and guidance are always read from the base
      revision, never from the change under review. --intent-file adds a local
      file of requirements or acceptance criteria to intent.md.
      Re-running prepare on the same revision resumes the earlier pass while
      the review input (changed files, intent, rules, guidance, depth) is
      unchanged. When it changed, earlier verdicts are discarded;
      --keep-unchanged keeps those whose own diff is unchanged. --reset
      discards verdicts and findings in any case.

  prr note --file <path.json> [--dir <run>]
      Record file verdicts, candidate findings, independent challenges
      ({"challenges": [...]}), duplicates ({"duplicates": [...]}), severity
      corrections ({"reclassify": [...]}), retractions, and description claims
      checked against the code ({"claims": [...]} or {"noClaims": "reason"})
      from a JSON file.

  prr note --batch <n> --all-clean [--except <path>=findings|cross-batch,...]
           [--dir <run>]
      Mark every file in a reviewed batch clean, with explicit exceptions.
      Refuses to overwrite an existing different verdict.

  prr finalize [--render] [--format md|sarif|json|result] [--dir <run>]
      Verify every finding's evidence against the source revision, resolve its
      line, apply path thresholds and caps, require independent challenges for
      blocking findings and a check of the description's claims, check
      coverage, and write result.json. --render prints the findings and the
      checked claims; --format result prints result.json.

  prr context --path <p> [--start <n>] [--end <n>] [--rev source|base]
              [--dir <run>]
  prr context --path <p> --start <line> --column <n> [--rev source|base]
      Read a window of a file at the source revision. Defaults to 120 lines
      from --start; an explicit --end widens it up to 500. Long lines are
      shortened and one read stops at about 40,000 characters. --column reads
      up to 4,000 characters of the one line --start, from that column, to
      continue a shortened line. --rev base reads the file as it was before
      the change; its line numbers cannot anchor a finding.

  prr grep <pattern> [--path <pathspec>] [--regex] [--files-only] [--max <n>]
           [--rev source|base] [--dir <run>]
      Search the source revision for a symbol or literal. Use this instead of
      shell grep: the repository may have no checkout, only the fetched commits.
      --regex takes a POSIX extended pattern (a|b, not a\\|b). --rev base
      searches the revision before the change. An invalid pattern is an error,
      never "no match"; --files-only lists every matching file up to --max.
      A long matching line shows about 200 characters around its first match
      and that match's column.

  prr diff --path <p> [--dir <run>]
      Print the line-numbered diff of any changed file in the run, including
      one reviewed in another batch or not reviewed at all.

  prr rules check <path> [--repo <path>] [--rule <path>] [--rev <ref>]
      Show which review rules apply to a path, and from which layer. Reads the
      working tree by default; --rev reads the project rule file at a revision.

  prr post [--min-severity critical|high|medium|low] [--summary <path.md>]
           [--include-pre-existing] [--allow-stale] [--dry-run] [--dir <run>]
      Publish verified findings as inline threads. Requires explicit user
      approval. Idempotent: a finding already posted, by this run or an earlier
      one, is never posted again. Pre-existing findings are withheld by default.
      Stops when the pull request has a newer iteration than the one reviewed,
      or when that cannot be checked (--allow-stale overrides both), or when it
      is no longer active. Exits non-zero when any thread fails to post; the
      summary is then held back until a retry.

  prr post --retract <id>[,<id>...] [--dry-run] [--dir <run>]
      Append a correction to each posted finding's thread and close it. The
      finding must already be marked retracted via "prr note --file".

  prr post --update-summary --summary <path.md> [--dry-run] [--dir <run>]
      Append a corrected summary to the existing summary thread, so stale
      counts do not stand after a retraction or a later review round.

  prr post --resolve <thread-id>[,<id>...] [--resolution fixed|withdrawn]
           [--message <path.md>] [--confirm-fixed] [--dry-run] [--dir <run>]
      Reply to and resolve threads posted by earlier prr runs (listed in
      prior-findings.json). Never touches a human reviewer's thread. Keeps a
      thread open while this run reports the same defect, and refuses "fixed"
      while its quoted evidence is still present unless --confirm-fixed.

  prr exec --record [--timeout <seconds>] [--at checkout|source] [--dir <run>]
           -- <command> [args...]
      Run one explicit command without a shell and append its redacted, capped
      result to validations.jsonl. Returns the command's exit code. Credential
      variables are removed from its environment, a timeout stops the whole
      process tree, and the record says whether it ran on the reviewed
      revision. --at source runs it in a temporary detached worktree at the
      source revision (dependencies are not installed there).

  prr status [--dir <run>]
      Print the current state of the run.

  prr eval setup <case-dir> <target-dir>
      Create a git repository from a seeded-defect case (base on main, the
      change on feature) to review with prepare --branch main.

  prr eval score --truth <case.json|truth.json> [--dir <run>] [--tolerance <n>]
                 [--format text|json]
  prr eval score --manifest <cases.json> [--tolerance <n>] [--format text|json]
      Compare a finalized run's findings with known defects: precision, recall,
      F1, and where each missed defect went (refuted by the challenge, held as
      an Open Question, suppressed, ...). A manifest lists {"truth", "dir"}
      pairs and adds a micro-averaged total. Deterministic; calls no model.
`;

/** Shows which rules apply to a path, so a project can verify its own configuration. */
async function rulesCheck(
  positional: string[],
  flags: Record<string, string | boolean>,
): Promise<string> {
  if (positional[0] !== "check" || !positional[1]) {
    throw new Error("Usage: prr rules check <path>");
  }
  const path = positional[1].replace(/^\//, "");
  const root = await repoRoot(str(flags.repo) ?? process.cwd());
  const rev = str(flags.rev);
  const resolved = await loadRules(root, str(flags.rule), rev ? { rev } : {});

  const lines = [`${path} @ ${root}`];
  lines.push(
    resolved.sources.length > 0
      ? `rule files: ${resolved.sources.join(", ")}`
      : "rule files: none (built-in rules only)",
  );
  for (const glob of backslashGlobs(resolved)) {
    lines.push(`WARNING: ${glob} contains a backslash and will not match; separate directories with "/"`);
  }
  if (isExcludedByRules(path, resolved)) {
    lines.push("excluded: yes — this path is skipped before review");
    return lines.join("\n");
  }
  const applicable = rulesForPath(path, resolved);
  const minSeverity = minSeverityForPath(path, resolved);
  if (minSeverity) lines.push(`reporting threshold: ${minSeverity} and above`);
  const risk = riskPathsFor(path, resolved);
  if (risk.length > 0) {
    lines.push(
      `risk signals: ${risk.map((entry) => `${entry.label ?? "project"} +${entry.weight} (${entry.path})`).join(", ")}`,
    );
  }
  if (applicable.length === 0) {
    lines.push("rules: none — reviewed against reference/standards.md only");
  } else {
    lines.push("rules:");
    lines.push(...applicable.map((rule) => `  - ${rule}`));
  }
  return lines.join("\n");
}

async function status(flags: Record<string, string | boolean>): Promise<string> {
  const store = await RunStore.open(str(flags.dir));
  const meta = await store.meta();
  const files = await store.readFiles();
  const batches = await store.readBatches();
  const verdicts = await store.readVerdicts();
  const findings = await store.readFindings();

  const reviewable = files.filter((f) => f.decision === "review");
  const reviewablePaths = new Set(reviewable.map((f) => f.path));
  const done = currentVerdicts(files, verdicts);
  const covered = [...reviewablePaths].filter((path) => done.has(path)).length;
  const pending = batches.filter((b) => !b.files.every((f) => done.has(f)));

  const lines = [
    meta.scope === "ado-pr" ? `PR ${meta.prId} · ${meta.title}` : `${meta.scope} · ${meta.title}`,
    `source ${meta.sourceSHA.slice(0, 10)} · run ${meta.runDir}`,
    `coverage ${covered}/${reviewable.length} · findings ${findings.length}`,
  ];
  if (claimsCheckRequired(meta)) {
    const ledger = await store.readClaims();
    lines.push(
      ledger.claims.length > 0
        ? `description claims: ${ledger.claims.length} checked`
        : ledger.none
          ? "description claims: none checkable"
          : "description claims: not checked yet (required before finalize)",
    );
  }
  if (pending.length > 0) {
    lines.push(`pending batches: ${pending.map((b) => `b${String(b.id).padStart(2, "0")}`).join(", ")}`);
    lines.push(`next: read ${meta.runDir}/${pending[0].payload}`);
  } else {
    lines.push("all batches reviewed · next: prr finalize");
  }
  return lines.join("\n");
}

async function main(): Promise<number> {
  const [command, ...rest] = process.argv.slice(2);
  const { positional, flags } = parseArgs(rest);

  switch (command) {
    case "prepare": {
      const target = positional[0] ?? str(flags.pr);
      const branch = str(flags.branch);
      const workingTree = flags["working-tree"] === true;
      console.log(
        await prepare({
          ...(target ? { target } : {}),
          ...(branch ? { branch } : {}),
          workingTree,
          repo: str(flags.repo),
          iteration: num(flags.iteration),
          since: num(flags.since),
          maxFiles: num(flags["max-files"]),
          maxTokens: num(flags["max-tokens"]),
          rule: str(flags.rule),
          reset: flags.reset === true,
          keepUnchanged: flags["keep-unchanged"] === true,
          ...(str(flags.depth) ? { depth: str(flags.depth) as ReviewDepth } : {}),
          ...(str(flags["intent-file"]) ? { intentFile: str(flags["intent-file"]) } : {}),
        }),
      );
      return 0;
    }
    case "note": {
      const batch = num(flags.batch);
      if (batch !== undefined || flags["all-clean"] === true) {
        if (batch === undefined || flags["all-clean"] !== true) {
          throw new Error("Batch recording requires both --batch <n> and --all-clean.");
        }
        console.log(
          await noteBatch({
            batch,
            allClean: true,
            exceptions: parseVerdictExceptions(str(flags.except)),
            dir: str(flags.dir),
          }),
        );
        return 0;
      }
      const file = str(flags.file) ?? positional[0];
      if (!file) throw new Error("`prr note` requires --file <path.json>.");
      console.log(await note({ file, dir: str(flags.dir) }));
      return 0;
    }
    case "finalize": {
      const format = str(flags.format) as "md" | "sarif" | "json" | "result" | undefined;
      if (format === "result") {
        const store = await RunStore.open(str(flags.dir));
        const saved = await store.readResult();
        if (!saved) throw new Error("No result.json yet. Run `prr finalize` first.");
        console.log(JSON.stringify(saved, null, 2));
        return saved.ok ? 0 : 1;
      }
      const result = await finalize({
        dir: str(flags.dir),
        render: flags.render === true || format !== undefined,
        ...(format ? { format } : {}),
      });
      console.log(result.output);
      return result.ok ? 0 : 1;
    }
    case "context": {
      const path = str(flags.path);
      if (!path) throw new Error("`prr context` requires --path.");
      const start = num(flags.start);
      const end = num(flags.end);
      const column = num(flags.column);
      console.log(
        await readContext({
          path,
          ...(start !== undefined ? { start } : {}),
          ...(end !== undefined ? { end } : {}),
          ...(column !== undefined ? { column } : {}),
          side: parseSide(str(flags.rev)),
          dir: str(flags.dir),
        }),
      );
      return 0;
    }
    case "grep": {
      const pattern = positional[0] ?? str(flags.pattern);
      if (!pattern) throw new Error("`prr grep` requires a pattern.");
      const max = num(flags.max);
      console.log(
        await searchRevision({
          pattern,
          path: str(flags.path),
          regex: flags.regex === true,
          filesOnly: flags["files-only"] === true,
          ...(max !== undefined ? { max } : {}),
          side: parseSide(str(flags.rev)),
          dir: str(flags.dir),
        }),
      );
      return 0;
    }
    case "diff": {
      const path = str(flags.path) ?? positional[0];
      if (!path) throw new Error("`prr diff` requires --path.");
      console.log(await changedFileDiff({ path, dir: str(flags.dir) }));
      return 0;
    }
    case "rules":
      console.log(await rulesCheck(positional, flags));
      return 0;
    case "exec": {
      if (flags.record !== true) {
        throw new Error("`prr exec` requires --record; validation commands are never implicit.");
      }
      const result = await recordExec({
        command: positional,
        dir: str(flags.dir),
        timeoutSeconds: num(flags.timeout),
        ...(str(flags.at) ? { at: str(flags.at) as "checkout" | "source" } : {}),
      });
      console.log(result.output);
      return result.exitCode;
    }
    case "post": {
      const severity = str(flags["min-severity"]) as
        | "critical"
        | "high"
        | "medium"
        | "low"
        | undefined;
      const retractFlag = flags.retract;
      const retract =
        typeof retractFlag === "string"
          ? retractFlag.split(",").map((id) => id.trim()).filter(Boolean)
          : undefined;
      const resolveFlag = flags.resolve;
      const resolve =
        typeof resolveFlag === "string"
          ? resolveFlag.split(",").map((id) => {
              const n = Number.parseInt(id.trim(), 10);
              if (!Number.isInteger(n) || n <= 0) throw new Error(`Invalid --resolve thread id "${id}".`);
              return n;
            })
          : undefined;
      const resolution = str(flags.resolution) as "fixed" | "withdrawn" | undefined;
      const outcome = await postWithStatus({
          dir: str(flags.dir),
          minSeverity: severity,
          dryRun: flags["dry-run"] === true,
          summaryFile: str(flags.summary),
          ...(retract && retract.length > 0 ? { retract } : {}),
          updateSummary: flags["update-summary"] === true,
          includePreExisting: flags["include-pre-existing"] === true,
          ...(resolve && resolve.length > 0 ? { resolve } : {}),
          ...(resolution ? { resolution } : {}),
          ...(str(flags.message) ? { messageFile: str(flags.message) } : {}),
          allowStale: flags["allow-stale"] === true,
          confirmFixed: flags["confirm-fixed"] === true,
        });
      console.log(outcome.output);
      return outcome.failures > 0 ? 1 : 0;
    }
    case "status":
      console.log(await status(flags));
      return 0;
    case "eval": {
      const [sub, ...args] = positional;
      if (sub === "setup") {
        if (args.length !== 2) throw new Error("Usage: prr eval setup <case-dir> <target-dir>");
        console.log(await evalSetup(args[0], args[1]));
        return 0;
      }
      if (sub === "score") {
        const format = str(flags.format);
        if (format !== undefined && format !== "text" && format !== "json") {
          throw new Error("--format must be text or json.");
        }
        const tolerance = num(flags.tolerance);
        console.log(
          await evalScore({
            truth: str(flags.truth),
            dir: str(flags.dir),
            manifest: str(flags.manifest),
            ...(tolerance !== undefined ? { tolerance } : {}),
            ...(format ? { format } : {}),
          }),
        );
        return 0;
      }
      throw new Error("Usage: prr eval setup <case-dir> <target-dir> | prr eval score --truth <file>");
    }
    case "--version":
    case "version":
      console.log(TOOL_VERSION);
      return 0;
    default:
      console.log(USAGE);
      return command && command !== "--help" && command !== "help" ? 2 : 0;
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    console.error(`prr: ${(err as Error).message}`);
    process.exitCode = 1;
  });
