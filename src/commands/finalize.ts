import { currentVerdicts, RunStore } from "../core/store.ts";
import { worktreeDrift } from "../core/git.ts";
import { snapshotDrift } from "../core/snapshot.ts";
import { resolveEvidence } from "../core/locate.ts";
import { renderJson, renderSarif } from "../core/sarif.ts";
import { claimCounts, claimsCheckRequired, renderClaims } from "../core/claims.ts";
import {
  assertsDependencyApi,
  isValidFindingVerification,
} from "../core/findingVerification.ts";
import type {
  ChangedFile,
  ClaimLedger,
  Finding,
  ReviewDepth,
  ReviewResult,
  ReviewThread,
  RunMeta,
  Severity,
} from "../types.ts";
import { TOOL_VERSION } from "../version.ts";

const SEVERITY_LABEL: Record<Severity, string> = {
  critical: "🔴 **Critical**",
  high: "🟠 **High**",
  medium: "🟡 **Medium**",
  low: "🔵 **Low**",
};

const SEVERITY_NAME: Record<Severity, string> = {
  critical: "Critical",
  high: "High",
  medium: "Medium",
  low: "Low",
};

const SEVERITY_ORDER: Severity[] = ["critical", "high", "medium", "low"];

/** Label for a defect that predates the change. It never blocks the verdict. */
export const PRE_EXISTING_LABEL = "🟣 **Pre-existing**";

/**
 * Whether a finding must survive an independent challenge before the verdict.
 *
 * Quick reviews trade this away for speed; deep reviews demand it for every
 * finding. A standard review demands it for exactly the findings that would
 * block a merge, which is where a false positive costs the author the most.
 * Pre-existing findings never block, so they never require it.
 */
export function challengeRequired(depth: ReviewDepth, finding: Finding): boolean {
  if (finding.preExisting) return false;
  if (depth === "quick") return false;
  if (depth === "deep") return true;
  return finding.severity !== "low";
}

/**
 * Suppresses verified findings that the run's configuration says not to publish.
 *
 * Suppression is not deletion: the finding stays in findings.jsonl with a
 * reason, and the counts reach the Summary. It is recomputed on every
 * finalize, so changing a threshold and re-running is enough.
 */
export function applySuppression(
  findings: Finding[],
  files: ChangedFile[],
  meta: Pick<RunMeta, "depth" | "limits">,
): Finding[] {
  const minByPath = new Map(files.map((f) => [f.path, f.minSeverity]));
  const depth = meta.depth ?? "standard";
  const out = findings.map((finding) => {
    if (finding.status !== "verified") return finding;
    const min = minByPath.get(finding.path);
    if (min && SEVERITY_ORDER.indexOf(finding.severity) > SEVERITY_ORDER.indexOf(min)) {
      return { ...finding, status: "suppressed" as const, suppressedReason: `below the ${min} threshold for this path` };
    }
    if (depth === "quick" && finding.severity === "low") {
      return { ...finding, status: "suppressed" as const, suppressedReason: "quick reviews report Medium and above" };
    }
    return finding;
  });

  const cap = meta.limits?.maxLowFindings;
  if (cap !== undefined) {
    const lows = out
      .map((finding, index) => ({ finding, index }))
      .filter(({ finding }) => finding.status === "verified" && finding.severity === "low" && !finding.preExisting)
      .sort(
        (a, b) =>
          (a.finding.batch ?? 0) - (b.finding.batch ?? 0) ||
          a.finding.createdAt.localeCompare(b.finding.createdAt),
      );
    for (const { finding, index } of lows.slice(cap)) {
      out[index] = { ...finding, status: "suppressed", suppressedReason: `over the cap of ${cap} Low findings` };
    }
  }
  return out;
}

function shingles(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2);
  const out = new Set<string>();
  for (let i = 0; i + 1 < words.length; i++) out.add(`${words[i]} ${words[i + 1]}`);
  return out;
}

function similarity(a: string, b: string): number {
  const sa = shingles(a);
  const sb = shingles(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let shared = 0;
  for (const s of sa) if (sb.has(s)) shared++;
  return shared / Math.min(sa.size, sb.size);
}

/**
 * Flags findings that an existing thread may already cover.
 *
 * This only shortlists: file identity plus line proximity plus wording overlap
 * are evidence of a possible duplicate, not proof of one. Whether two reports
 * share a root cause is a judgement, so the decision stays with the reviewer
 * and nothing is discarded here.
 */
function findDuplicateCandidates(
  finding: Finding,
  threads: ReviewThread[],
): { thread: ReviewThread; score: number }[] {
  const text = `${finding.problem} ${finding.fix}`;
  const out: { thread: ReviewThread; score: number }[] = [];
  for (const thread of threads) {
    if (thread.isDeleted || thread.isBot || thread.path !== finding.path) continue;
    const body = thread.comments.map((c) => c.body).join(" ");
    let score = similarity(text, body);
    if (finding.line && thread.line && Math.abs(finding.line - thread.line) <= 10) score += 0.25;
    if (score >= 0.3) out.push({ thread, score: Math.round(score * 100) / 100 });
  }
  return out.sort((a, b) => b.score - a.score).slice(0, 3);
}

/**
 * Pairs of this run's findings that may describe one defect.
 *
 * Parallel reviewers, or two batches reading the same file, report the same
 * problem in different words. Overlapping lines, or nearby lines with similar
 * wording, put a pair on the shortlist; whether they share a root cause is the
 * reviewer's call.
 */
export function findOverlappingFindings(findings: Finding[]): [Finding, Finding][] {
  const located = findings.filter((f) => typeof f.line === "number");
  const pairs: [Finding, Finding][] = [];
  for (let i = 0; i < located.length; i++) {
    for (let j = i + 1; j < located.length; j++) {
      const a = located[i];
      const b = located[j];
      if (a.path !== b.path) continue;
      const aEnd = a.endLine ?? a.line!;
      const bEnd = b.endLine ?? b.line!;
      const overlap = a.line! <= bEnd && b.line! <= aEnd;
      const near = Math.abs(a.line! - b.line!) <= 3;
      if (overlap || (near && similarity(`${a.problem} ${a.fix}`, `${b.problem} ${b.fix}`) >= 0.3)) {
        pairs.push([a, b]);
      }
    }
  }
  return pairs;
}

export interface FinalizeArgs {
  dir?: string;
  /** Emit the findings instead of the gate report. */
  render?: boolean;
  /** Output format for --render. */
  format?: "md" | "sarif" | "json";
}

/**
 * Verifies findings, checks coverage, and renders the report.
 *
 * Verification is deterministic and deliberately strict: a finding whose
 * evidence cannot be found verbatim in the reviewed revision is demoted rather
 * than published. A quoted excerpt that does not exist is the clearest
 * available signal that the surrounding claim was not read off the code.
 */
export async function finalize(args: FinalizeArgs): Promise<{ output: string; ok: boolean }> {
  const store = await RunStore.open(args.dir);
  const meta = await store.meta();
  const files = await store.readFiles();
  const threads = await store.readThreads();
  const findings = await store.readFindings();
  const verdicts = await store.readVerdicts();
  const validations = await store.readValidations();

  const reviewable = files.filter((f) => f.decision === "review");
  const reviewablePaths = reviewable.map((f) => f.path);

  const verified: Finding[] = [];
  const notes: string[] = [];
  for (const finding of findings) {
    // "duplicate" and "retracted" are terminal, human-set outcomes. Re-running
    // verify must not overturn them: the evidence text can be genuine code and
    // still verify successfully while the underlying claim about it was wrong
    // (a reviewer, human or model, misjudged the code, not the location).
    if (finding.status === "duplicate" || finding.status === "retracted") {
      verified.push(finding);
      continue;
    }

    const updated: Finding = { ...finding };
    delete updated.suppressedReason;
    if (
      assertsDependencyApi(finding.problem, finding.fix) &&
      !isValidFindingVerification(finding.verification)
    ) {
      updated.status = "unverified";
      notes.push(
        `  ${finding.id} (${finding.path}): dependency API claim lacks runtime, test-run, ` +
          `or declaration verification; move it to Open Questions or add verification`,
      );
      verified.push(updated);
      continue;
    }

    const result = await resolveEvidence(
      meta.repoRoot,
      meta.sourceSHA,
      finding.path,
      finding.evidence,
      reviewablePaths,
    );
    switch (result.outcome) {
      case "resolved":
        updated.status = "verified";
        updated.line = result.location!.startLine;
        updated.endLine = result.location!.endLine;
        break;
      case "relocated":
        updated.status = "verified";
        updated.path = result.relocatedTo!;
        updated.line = result.location!.startLine;
        updated.endLine = result.location!.endLine;
        notes.push(
          `  ${finding.id}: evidence lives in ${result.relocatedTo}, finding re-filed there`,
        );
        break;
      case "ambiguous":
        updated.status = "unlocated";
        notes.push(
          `  ${finding.id} (${finding.path}): evidence matches several places in the file; ` +
            `quote a longer unique span`,
        );
        break;
      case "ambiguous-elsewhere":
        updated.status = "unlocated";
        notes.push(
          `  ${finding.id} (${finding.path}): evidence is absent here but present in ` +
            `${result.candidates!.length} other changed files ` +
            `(${result.candidates!.slice(0, 2).join(", ")}); name the right file or quote a longer span`,
        );
        break;
      default:
        updated.status = "unverified";
        notes.push(
          `  ${finding.id} (${finding.path}): evidence not found at ${meta.sourceSHA.slice(0, 10)}; ` +
            `move to Open Questions or quote the code exactly`,
        );
    }
    if (updated.status === "verified" && updated.challenge?.outcome === "uncertain") {
      updated.status = "unconfirmed";
      notes.push(
        updated.challenge.heldFrom === "refuted"
          ? `  ${finding.id} (${finding.path}): a refutation of a protected subject ` +
              `(${updated.challenge.protectedSubject}) was held as uncertain; report it under ` +
              `Open Questions with both arguments`
          : `  ${finding.id} (${finding.path}): the independent challenge was uncertain; ` +
              `report it under Open Questions, not Findings`,
      );
    }
    verified.push(updated);
  }
  const depth = meta.depth ?? "standard";
  const settled = applySuppression(verified, files, meta);
  verified.splice(0, verified.length, ...settled);
  await store.replaceFindings(verified);

  const lastVerdict = new Map<string, string>();
  for (const [path, v] of currentVerdicts(files, verdicts)) lastVerdict.set(path, v.verdict);
  const reviewableSet = new Set(reviewablePaths);
  const covered = reviewablePaths.filter((path) => lastVerdict.has(path)).length;
  const missing = reviewablePaths.filter((p) => !lastVerdict.has(p));
  const crossBatch = [...lastVerdict]
    .filter(([path, verdict]) => reviewableSet.has(path) && verdict === "cross-batch")
    .map(([path]) => path);

  const publishable = verified.filter((f) => f.status === "verified");
  const blocked = verified.filter(
    (f) =>
      f.status === "candidate" || f.status === "unverified" || f.status === "unlocated",
  );
  const unconfirmed = verified.filter((f) => f.status === "unconfirmed");
  const suppressed = verified.filter((f) => f.status === "suppressed");
  const unchallenged = publishable.filter(
    (f) => challengeRequired(depth, f) && f.challenge === undefined,
  );

  const ledger = await store.readClaims();
  const findingStatus = new Map(verified.map((f) => [f.id, f.status]));
  // A claim judged partial or contradicted on the strength of a finding has
  // nothing to stand on once that finding is gone.
  const unsupportedClaims = ledger.claims.filter(
    (claim) => claim.finding !== undefined && (findingStatus.get(claim.finding) ?? "retracted") === "retracted",
  );
  const claimsMissing =
    claimsCheckRequired(meta) && ledger.claims.length === 0 && ledger.none === undefined;

  if (args.render) {
    if (args.format === "sarif") return { output: renderSarif(verified, meta), ok: true };
    if (args.format === "json") return { output: renderJson(verified, meta), ok: true };
    return { output: renderFindings(verified, threads, ledger), ok: true };
  }

  const lines: string[] = [];
  lines.push(
    meta.scope === "ado-pr"
      ? `PR ${meta.prId} · iteration ${meta.iterationId} · ${meta.sourceSHA.slice(0, 10)}`
      : `${meta.scope} · ${meta.title} · ${meta.sourceSHA.slice(0, 10)}`,
  );
  const preExisting = publishable.filter((f) => f.preExisting).length;
  const retracted = verified.filter((f) => f.status === "retracted");
  const refuted = retracted.filter((f) => f.challenge?.outcome === "refuted").length;
  lines.push(
    `findings: ${publishable.length} verified` +
      (preExisting > 0 ? ` (${preExisting} pre-existing)` : "") +
      `, ${blocked.length} not publishable, ${unconfirmed.length} unconfirmed, ` +
      `${suppressed.length} suppressed, ` +
      `${verified.filter((f) => f.status === "duplicate").length} marked duplicate, ` +
      `${retracted.length} retracted` +
      (refuted > 0 ? ` (${refuted} refuted by challenge; state the count in the Summary)` : ""),
  );
  if (suppressed.length > 0) {
    const reasons = new Map<string, number>();
    for (const f of suppressed) {
      const reason = f.suppressedReason ?? "suppressed";
      reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
    }
    lines.push(
      `suppressed: ${[...reasons].map(([reason, n]) => `${n} ${reason}`).join("; ")} ` +
        "(count them in the Summary; do not report them as findings)",
    );
  }
  lines.push(`coverage: ${covered}/${reviewablePaths.length} reviewable files`);
  if (ledger.claims.length > 0) {
    const counts = claimCounts(ledger);
    lines.push(
      `claims: ${ledger.claims.length} checked · ${counts.holds} holds · ${counts.partial} partial · ` +
        `${counts.contradicted} contradicted · ${counts.unverifiable} unverifiable` +
        (counts.unverifiable > 0 ? " (report the unverifiable ones as validation gaps)" : ""),
    );
  } else if (ledger.none) {
    lines.push(`claims: none checkable (${ledger.none.reason})`);
  }
  if (validations.length > 0) {
    const passed = validations.filter((record) => record.exitCode === 0).length;
    const failed = validations.length - passed;
    lines.push(`validations: ${validations.length} recorded · ${passed} passed · ${failed} failed`);
    for (const record of validations.filter((item) => item.exitCode !== 0).slice(0, 5)) {
      lines.push(`  exit ${record.exitCode}: ${record.command.join(" ")}`);
    }
    const elsewhere = validations.filter((record) => record.checkout && !record.checkout.matchesSource);
    if (elsewhere.length > 0) {
      lines.push(
        `  ${elsewhere.length} ran on other code than the reviewed revision; they are not evidence ` +
          "about the change (re-run with prr exec --record --at source):",
      );
      for (const record of elsewhere.slice(0, 5)) lines.push(`    ${record.command.join(" ")}`);
    }
  }
  if (notes.length > 0) {
    lines.push("verification notes:");
    lines.push(...notes.slice(0, 15));
  }

  const dupHints: string[] = [];
  for (const finding of publishable) {
    for (const candidate of findDuplicateCandidates(finding, threads)) {
      dupHints.push(
        `  ${finding.id} (${finding.path}:${finding.line}) ~ thread ${candidate.thread.id} ` +
          `[${candidate.thread.status}] score ${candidate.score}`,
      );
    }
  }
  if (dupHints.length > 0) {
    lines.push("possible duplicates of existing threads (decide, then re-note as duplicate):");
    lines.push(...dupHints.slice(0, 10));
  }
  const overlaps = findOverlappingFindings([...publishable, ...unconfirmed]);
  if (overlaps.length > 0) {
    lines.push(
      "possible duplicates within this run (same root cause? keep one and record " +
        '{"duplicates": [{"id": "<dropped>", "of": "<kept>"}]}):',
    );
    lines.push(
      ...overlaps
        .slice(0, 10)
        .map(([a, b]) => `  ${a.id} (${a.path}:${a.line}) ~ ${b.id} (${b.path}:${b.line})`),
    );
  }

  let ok = true;
  let changedSinceSnapshot: string[] | undefined;
  if (meta.scope === "working-tree" && meta.snapshot) {
    // The review read a captured snapshot, so later edits cannot invalidate
    // what was verified; they only mean the report describes an earlier state.
    const drift = await snapshotDrift(meta.repoRoot, meta.baseSHA, meta.snapshot, files);
    changedSinceSnapshot = [...drift.changed, ...drift.added, ...drift.removed].sort();
    if (changedSinceSnapshot.length > 0) {
      lines.push(
        `NOTE: ${changedSinceSnapshot.length} file(s) changed after the snapshot of ` +
          `${meta.snapshot.capturedAt}; this review describes the snapshot. Say so in the Summary, ` +
          "or re-run `prr prepare --working-tree` to review the current files:",
      );
      lines.push(...changedSinceSnapshot.slice(0, 20).map((p) => `  ${p}`));
      if (changedSinceSnapshot.length > 20) lines.push(`  ... and ${changedSinceSnapshot.length - 20} more`);
    }
  } else if (meta.scope === "working-tree") {
    // Prepared before snapshots existed: nothing pins the working tree, so the
    // verdicts only stand while the files still match the prepared diffs.
    const drift = await worktreeDrift(meta.repoRoot, meta.baseSHA, files);
    const moved = [
      ...drift.changed.map((p) => `  changed since prepare: ${p}`),
      ...drift.added.map((p) => `  new change since prepare: ${p}`),
      ...drift.removed.map((p) => `  change undone since prepare: ${p}`),
    ];
    if (moved.length > 0) {
      ok = false;
      lines.push(
        `BLOCKED: the working tree changed after prepare; re-run \`prr prepare --working-tree\` ` +
          `and review the changed files again:`,
      );
      lines.push(...moved.slice(0, 20));
      if (moved.length > 20) lines.push(`  ... and ${moved.length - 20} more`);
    }
  }
  if (missing.length > 0) {
    ok = false;
    lines.push(`BLOCKED: ${missing.length} reviewable file(s) have no verdict:`);
    lines.push(...missing.slice(0, 20).map((p) => `  ${p}`));
    if (missing.length > 20) lines.push(`  ... and ${missing.length - 20} more`);
  }
  if (crossBatch.length > 0) {
    ok = false;
    lines.push(`BLOCKED: ${crossBatch.length} file(s) still marked cross-batch:`);
    lines.push(...crossBatch.slice(0, 10).map((p) => `  ${p}`));
  }
  if (unchallenged.length > 0) {
    ok = false;
    lines.push(
      `BLOCKED: ${unchallenged.length} finding(s) need an independent challenge at depth ${depth} ` +
        `(record {"challenges": [{"id", "outcome", "detail", "by"}]} with prr note --file):`,
    );
    lines.push(
      ...unchallenged.slice(0, 10).map((f) => `  ${f.id} ${f.severity} ${f.path}:${f.line ?? "?"}`),
    );
  }
  if (claimsMissing) {
    ok = false;
    lines.push(
      "BLOCKED: the description makes claims about the change that were not checked. Check each " +
        'concrete claim against the code and record {"claims": [{"quote", "status", "detail", ' +
        '"evidence", "path", "finding" | "question"}]}, or {"noClaims": "reason"}, with prr note --file.',
    );
  }
  if (unsupportedClaims.length > 0) {
    ok = false;
    lines.push(
      `BLOCKED: ${unsupportedClaims.length} description claim(s) rest on a finding that was retracted ` +
        "or never recorded; check them again and re-record them:",
    );
    lines.push(
      ...unsupportedClaims
        .slice(0, 10)
        .map((claim) => `  ${claim.status} (finding ${claim.finding}): ${claim.quote.slice(0, 100)}`),
    );
  }

  const result = {
    ...buildResult(
      meta,
      verified,
      ok,
      covered,
      reviewablePaths.length,
      ledger,
      files.length - reviewablePaths.length,
    ),
    ...(changedSinceSnapshot && changedSinceSnapshot.length > 0 ? { changedSinceSnapshot } : {}),
  };
  await store.writeResult(result);
  lines.push(
    `result: ${result.suggestedVerdict} · blocking ${result.blocking}` +
      (meta.riskTier ? ` · risk tier ${meta.riskTier.tier}` : "") +
      " (result.json)",
  );
  lines.push(
    ok
      ? "OK: coverage complete. Render the report, then ask before posting."
      : "Resolve the blockers above before producing a verdict.",
  );
  return { output: lines.join("\n"), ok };
}

/** Builds the machine-readable outcome a pipeline can read without parsing prose. */
export function buildResult(
  meta: RunMeta,
  findings: Finding[],
  ok: boolean,
  covered: number,
  total: number,
  claims?: ClaimLedger,
  notReviewed?: number,
): ReviewResult {
  const verified = findings.filter((f) => f.status === "verified");
  const current = verified.filter((f) => !f.preExisting);
  const count = (severity: Severity) => current.filter((f) => f.severity === severity).length;
  const blocking = current.filter((f) => f.severity !== "low").length;
  const unconfirmed = findings.filter((f) => f.status === "unconfirmed");
  const doubtfulBlocking = unconfirmed.filter((f) => !f.preExisting && f.severity !== "low").length;

  return {
    tool: "prr",
    version: TOOL_VERSION,
    scope: meta.scope,
    ...(meta.prId !== undefined ? { prId: meta.prId } : {}),
    ...(meta.iterationId !== undefined ? { iterationId: meta.iterationId } : {}),
    sourceSHA: meta.sourceSHA,
    depth: meta.depth ?? "standard",
    ok,
    coverage: { covered, total },
    ...(notReviewed !== undefined ? { notReviewed } : {}),
    counts: {
      critical: count("critical"),
      high: count("high"),
      medium: count("medium"),
      low: count("low"),
      preExisting: verified.length - current.length,
      suppressed: findings.filter((f) => f.status === "suppressed").length,
      unconfirmed: unconfirmed.length,
      notPublishable: findings.filter(
        (f) => f.status === "candidate" || f.status === "unverified" || f.status === "unlocated",
      ).length,
      duplicate: findings.filter((f) => f.status === "duplicate").length,
      retracted: findings.filter((f) => f.status === "retracted").length,
    },
    blocking,
    suggestedVerdict: !ok
      ? "incomplete"
      : blocking > 0
        ? "request-changes"
        : doubtfulBlocking > 0
          ? "needs-clarification"
          : "approve",
    ...(meta.riskTier ? { riskTier: meta.riskTier } : {}),
    ...(claims && claims.claims.length > 0 ? { claims: claimCounts(claims) } : {}),
  };
}

function renderBlock(f: Finding): string {
  const lines: string[] = [];
  const label = f.preExisting
    ? `${PRE_EXISTING_LABEL} (${SEVERITY_NAME[f.severity]})`
    : SEVERITY_LABEL[f.severity];
  lines.push(`${label} — \`${f.path}\` (line ${f.line ?? "?"})`);
  lines.push(`Problem: ${f.problem}`);
  lines.push("Evidence:");
  lines.push("```");
  lines.push(f.evidence.trimEnd());
  lines.push("```");
  lines.push(`Fix: ${f.fix}`);
  if (f.rationale) lines.push(`Why flagged: ${f.rationale}`);
  if (f.verification) {
    lines.push(`Verification (${f.verification.method}): ${f.verification.detail}`);
  }
  if (f.challenge) {
    lines.push(`Challenge (${f.challenge.outcome}): ${f.challenge.detail}`);
    if (f.challenge.evidence) {
      lines.push(`Challenge evidence (\`${f.challenge.evidence.path}\`):`);
      lines.push("```");
      lines.push(f.challenge.evidence.text.trimEnd());
      lines.push("```");
    }
  }
  if (f.fixedCode) {
    lines.push("Fixed code:");
    lines.push("```");
    lines.push(f.fixedCode.trimEnd());
    lines.push("```");
  }
  return lines.join("\n");
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0].trim().slice(0, 160);
}

function bySeverity(a: Finding, b: Finding): number {
  return (
    SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity) ||
    a.path.localeCompare(b.path)
  );
}

/**
 * Renders findings as the markdown block the report and comments share.
 *
 * Accepts every recorded finding and selects by status itself, so the report
 * always agrees with what posting would publish: verified findings first,
 * pre-existing ones in their own section, and a count of what was held back.
 */
export function renderFindings(
  findings: Finding[],
  threads: ReviewThread[],
  claims?: ClaimLedger,
): string {
  const verified = findings.filter((f) => f.status === "verified");
  const current = verified.filter((f) => !f.preExisting).sort(bySeverity);
  const preExisting = verified.filter((f) => f.preExisting).sort(bySeverity);
  const unconfirmed = findings.filter((f) => f.status === "unconfirmed").sort(bySeverity);
  const refuted = findings
    .filter((f) => f.status === "retracted" && f.challenge?.outcome === "refuted")
    .sort(bySeverity);
  const suppressed = findings.filter((f) => f.status === "suppressed").length;

  const sections: string[] = [];
  if (current.length === 0) {
    sections.push(
      "No verified findings introduced by this change. State this explicitly and describe any validation gaps.",
    );
  } else {
    sections.push(current.map(renderBlock).join("\n\n"));
  }
  if (preExisting.length > 0) {
    sections.push(
      "#### Pre-existing issues (not introduced by this change; never block the verdict)\n\n" +
        preExisting.map(renderBlock).join("\n\n"),
    );
  }
  if (unconfirmed.length > 0) {
    sections.push(
      "#### For Open Questions (independent challenge was uncertain)\n\n" +
        unconfirmed
          .map((f) => {
            const challenge = f.challenge;
            const held =
              challenge?.heldFrom === "refuted"
                ? ` — refutation held (protected subject: ${challenge.protectedSubject}): `
                : " — challenge: ";
            const where = challenge?.evidence
              ? ` (evidence: \`${challenge.evidence.path}\`: \`${firstLine(challenge.evidence.text)}\`)`
              : "";
            return `- \`${f.path}\` line ${f.line ?? "?"} (${f.severity}): ${f.problem}${held}${challenge?.detail ?? ""}${where}`;
          })
          .join("\n"),
    );
  }
  if (refuted.length > 0) {
    // Listed rather than dropped silently, so a wrong refutation can still be
    // noticed by the person reading the report. Never posted.
    sections.push(
      "#### Retracted by independent challenge (not reported; count them in the Summary)\n\n" +
        refuted
          .map((f) => {
            const evidence = f.challenge?.evidence;
            const where = evidence ? ` (evidence: \`${evidence.path}\`: \`${firstLine(evidence.text)}\`)` : "";
            return `- \`${f.path}\` (${f.severity}): ${f.problem} — refuted: ${f.challenge?.detail ?? ""}${where}`;
          })
          .join("\n"),
    );
  }
  if (claims) sections.push(...renderClaims(claims));

  const notes: string[] = [];
  if (suppressed > 0) {
    notes.push(`_${suppressed} verified finding(s) were suppressed by path thresholds or caps and are not listed._`);
  }
  const covered = threads.filter((t) => !t.isBot && !t.isDeleted && t.path).length;
  if (covered > 0) {
    notes.push(`_${covered} existing inline thread(s) were reconciled; duplicates are omitted above._`);
  }
  return `${sections.join("\n\n")}\n${notes.length > 0 ? `\n${notes.join("\n")}` : ""}`;
}
