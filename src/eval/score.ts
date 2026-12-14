/**
 * Deterministic scoring of a finished review against seeded ground truth.
 *
 * The toolkit never judges code, so it cannot say how good a review is on its
 * own. What it can do is compare the findings a run recorded with a list of
 * defects known to be in the change, and do that the same way every time. That
 * turns questions such as "did the stricter challenge step cost recall?" into
 * numbers that can be compared across depths, models and toolkit versions.
 *
 * Matching is positional: a finding hits a defect when it names the same file
 * and its line range overlaps the defect's, within a small tolerance. Wording,
 * severity and category are deliberately not part of a hit; severity
 * disagreement is reported separately.
 */
import { locate } from "../core/locate.ts";
import type { Finding, Severity } from "../types.ts";

const SEVERITIES: Severity[] = ["critical", "high", "medium", "low"];

/** One defect known to exist in the change under review. */
export interface TruthDefect {
  id: string;
  path: string;
  description: string;
  /** Verbatim excerpt at the source revision; resolved to lines when scoring. */
  evidence?: string;
  startLine?: number;
  endLine?: number;
  severity?: Severity;
  category?: string;
}

export interface TruthFile {
  name?: string;
  defects: TruthDefect[];
}

export interface LocatedDefect extends TruthDefect {
  startLine: number;
  endLine: number;
}

/** Validates a truth file, so a typo fails loudly instead of scoring against nothing. */
export function parseTruth(text: string, source: string): TruthFile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`${source} is not valid JSON: ${(err as Error).message}`);
  }
  const file = raw as { name?: unknown; defects?: unknown };
  if (typeof raw !== "object" || raw === null || !Array.isArray(file.defects)) {
    throw new Error(`${source} must be an object with a "defects" array.`);
  }
  const seen = new Set<string>();
  const defects = file.defects.map((entry, i): TruthDefect => {
    const d = entry as Record<string, unknown>;
    const where = `${source}: defects[${i}]`;
    if (typeof d.id !== "string" || !d.id.trim()) throw new Error(`${where}: "id" is required.`);
    if (seen.has(d.id)) throw new Error(`${where}: duplicate id "${d.id}".`);
    seen.add(d.id);
    if (typeof d.path !== "string" || !d.path.trim()) throw new Error(`${where}: "path" is required.`);
    if (typeof d.description !== "string" || !d.description.trim()) {
      throw new Error(`${where}: "description" is required.`);
    }
    const hasEvidence = typeof d.evidence === "string" && d.evidence.trim().length > 0;
    const hasLines = Number.isInteger(d.startLine) && (d.startLine as number) > 0;
    if (hasEvidence === hasLines) {
      throw new Error(`${where}: give exactly one of "evidence" or "startLine".`);
    }
    if (d.endLine !== undefined && (!hasLines || !Number.isInteger(d.endLine) || (d.endLine as number) < (d.startLine as number))) {
      throw new Error(`${where}: "endLine" needs a "startLine" and must not precede it.`);
    }
    if (d.severity !== undefined && !SEVERITIES.includes(d.severity as Severity)) {
      throw new Error(`${where}: "severity" must be one of ${SEVERITIES.join(", ")}.`);
    }
    return {
      id: d.id,
      path: d.path.replace(/^\//, ""),
      description: d.description,
      ...(hasEvidence ? { evidence: d.evidence as string } : {}),
      ...(hasLines ? { startLine: d.startLine as number } : {}),
      ...(hasLines ? { endLine: (d.endLine as number | undefined) ?? (d.startLine as number) } : {}),
      ...(d.severity ? { severity: d.severity as Severity } : {}),
      ...(typeof d.category === "string" ? { category: d.category } : {}),
    };
  });
  return { ...(typeof file.name === "string" ? { name: file.name } : {}), defects };
}

/**
 * Resolves every defect to a line range.
 *
 * Evidence is resolved against the reviewed revision exactly as findings are,
 * so truth and findings are located by the same rule. A defect whose evidence
 * is missing or ambiguous is an error in the truth file, never a miss.
 */
export async function locateDefects(
  defects: TruthDefect[],
  read: (path: string) => Promise<string>,
): Promise<LocatedDefect[]> {
  const located: LocatedDefect[] = [];
  for (const defect of defects) {
    if (defect.evidence === undefined) {
      located.push({ ...defect, startLine: defect.startLine!, endLine: defect.endLine ?? defect.startLine! });
      continue;
    }
    const content = await read(defect.path);
    const hit = content ? locate(content, defect.evidence) : undefined;
    if (!hit || hit === "ambiguous") {
      throw new Error(
        `truth defect ${defect.id}: evidence is ${hit === "ambiguous" ? "ambiguous" : "not found"} in ` +
          `${defect.path} at the reviewed revision; fix the truth file.`,
      );
    }
    located.push({ ...defect, startLine: hit.startLine, endLine: hit.endLine });
  }
  return located;
}

/** Where a recorded finding ended up, from the reader's point of view. */
export type FindingBucket =
  | "reported"
  | "open-question"
  | "refuted-by-challenge"
  | "retracted"
  | "suppressed"
  | "duplicate"
  | "not-publishable";

export function bucketOf(finding: Finding): FindingBucket {
  switch (finding.status) {
    case "verified":
      return "reported";
    case "unconfirmed":
      return "open-question";
    case "retracted":
      return finding.challenge?.outcome === "refuted" ? "refuted-by-challenge" : "retracted";
    case "suppressed":
      return "suppressed";
    case "duplicate":
      return "duplicate";
    default:
      return "not-publishable";
  }
}

/** Lines between two ranges; 0 when they overlap. */
function distance(f: Finding, d: LocatedDefect): number {
  const start = f.line!;
  const end = f.endLine ?? start;
  if (end < d.startLine) return d.startLine - end;
  if (start > d.endLine) return start - d.endLine;
  return 0;
}

function hits(f: Finding, d: LocatedDefect, tolerance: number): boolean {
  return f.path === d.path && f.line !== undefined && distance(f, d) <= tolerance;
}

export interface MissedDefect {
  defect: LocatedDefect;
  /** Where a finding about this defect went instead, or "not-found". */
  outcome: Exclude<FindingBucket, "reported"> | "not-found";
  findingId?: string;
}

/** What produced a scored run, so results can be compared across versions. */
export interface RunInfo {
  toolVersion: string;
  depth: string;
  scope: string;
  /** Free text from the manifest, such as the model and host that reviewed. */
  label?: string;
}

export interface CaseScore {
  name: string;
  run?: RunInfo;
  defects: number;
  reported: number;
  truePositives: { defect: LocatedDefect; finding: Finding }[];
  falsePositives: Finding[];
  /** Reported findings that hit an already matched defect: neither true nor false. */
  duplicateHits: Finding[];
  missed: MissedDefect[];
  /** True positives whose severity differs from the truth's, when the truth gives one. */
  severityMismatches: { defectId: string; expected: Severity; reported: Severity }[];
  precision: number | null;
  recall: number | null;
  f1: number | null;
  /** Recall if Open Questions counted as found: what a careful reader would still catch. */
  recallWithOpenQuestions: number | null;
}

/** Priority of non-reported buckets when explaining a miss: the most actionable first. */
const MISS_ORDER: MissedDefect["outcome"][] = [
  "refuted-by-challenge",
  "open-question",
  "suppressed",
  "duplicate",
  "retracted",
  "not-publishable",
];

function ratio(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : numerator / denominator;
}

function f1Of(precision: number | null, recall: number | null): number | null {
  // No defects: F1 is undefined and precision alone describes the run. Defects
  // but nothing reported: recall is 0, and so is F1.
  if (recall === null) return null;
  if (precision === null) return 0;
  return precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
}

/**
 * Scores one run against its truth.
 *
 * Reported findings are paired with defects closest first, one finding per
 * defect, so a pair is never broken by input order. A reported finding near an
 * already paired defect is a duplicate hit, excluded from precision rather than
 * counted against it. Each missed defect is explained by the bucket of the
 * closest unreported finding about it, which is what separates "the reviewer
 * never saw it" from "the challenge step threw it away".
 */
export function scoreCase(
  name: string,
  findings: Finding[],
  defects: LocatedDefect[],
  tolerance = 3,
): CaseScore {
  const reported = findings.filter((f) => bucketOf(f) === "reported");
  const pairs: { f: Finding; d: LocatedDefect; dist: number }[] = [];
  for (const f of reported) {
    for (const d of defects) {
      if (hits(f, d, tolerance)) pairs.push({ f, d, dist: distance(f, d) });
    }
  }
  pairs.sort((a, b) => a.dist - b.dist || a.d.id.localeCompare(b.d.id) || a.f.id.localeCompare(b.f.id));

  const usedFindings = new Set<string>();
  const matched = new Map<string, Finding>();
  for (const { f, d } of pairs) {
    if (usedFindings.has(f.id) || matched.has(d.id)) continue;
    usedFindings.add(f.id);
    matched.set(d.id, f);
  }

  const truePositives = defects
    .filter((d) => matched.has(d.id))
    .map((d) => ({ defect: d, finding: matched.get(d.id)! }));
  const unpaired = reported.filter((f) => !usedFindings.has(f.id));
  const duplicateHits = unpaired.filter((f) => defects.some((d) => hits(f, d, tolerance)));
  const falsePositives = unpaired.filter((f) => !defects.some((d) => hits(f, d, tolerance)));

  const others = findings.filter((f) => bucketOf(f) !== "reported");
  const missed: MissedDefect[] = defects
    .filter((d) => !matched.has(d.id))
    .map((d) => {
      const near = others
        .filter((f) => hits(f, d, tolerance))
        .sort(
          (a, b) =>
            MISS_ORDER.indexOf(bucketOf(a) as MissedDefect["outcome"]) -
              MISS_ORDER.indexOf(bucketOf(b) as MissedDefect["outcome"]) || distance(a, d) - distance(b, d),
        )[0];
      return near
        ? { defect: d, outcome: bucketOf(near) as MissedDefect["outcome"], findingId: near.id }
        : { defect: d, outcome: "not-found" as const };
    });

  const severityMismatches = truePositives
    .filter(({ defect, finding }) => defect.severity !== undefined && defect.severity !== finding.severity)
    .map(({ defect, finding }) => ({
      defectId: defect.id,
      expected: defect.severity!,
      reported: finding.severity,
    }));

  const tp = truePositives.length;
  const precision = ratio(tp, tp + falsePositives.length);
  const recall = ratio(tp, defects.length);
  const openQuestionHits = missed.filter((m) => m.outcome === "open-question").length;
  return {
    name,
    defects: defects.length,
    reported: reported.length,
    truePositives,
    falsePositives,
    duplicateHits,
    missed,
    severityMismatches,
    precision,
    recall,
    f1: f1Of(precision, recall),
    recallWithOpenQuestions: ratio(tp + openQuestionHits, defects.length),
  };
}

export interface AggregateScore {
  cases: number;
  defects: number;
  reported: number;
  truePositives: number;
  falsePositives: number;
  duplicateHits: number;
  missedBy: Record<MissedDefect["outcome"], number>;
  precision: number | null;
  recall: number | null;
  f1: number | null;
  recallWithOpenQuestions: number | null;
}

/** Micro-averages several cases: every defect and finding weighs the same. */
export function aggregate(scores: CaseScore[]): AggregateScore {
  const missedBy = Object.fromEntries(
    [...MISS_ORDER, "not-found"].map((outcome) => [outcome, 0]),
  ) as Record<MissedDefect["outcome"], number>;
  let defects = 0;
  let reported = 0;
  let tp = 0;
  let fp = 0;
  let dup = 0;
  for (const score of scores) {
    defects += score.defects;
    reported += score.reported;
    tp += score.truePositives.length;
    fp += score.falsePositives.length;
    dup += score.duplicateHits.length;
    for (const miss of score.missed) missedBy[miss.outcome]++;
  }
  const precision = ratio(tp, tp + fp);
  const recall = ratio(tp, defects);
  return {
    cases: scores.length,
    defects,
    reported,
    truePositives: tp,
    falsePositives: fp,
    duplicateHits: dup,
    missedBy,
    precision,
    recall,
    f1: f1Of(precision, recall),
    recallWithOpenQuestions: ratio(tp + missedBy["open-question"], defects),
  };
}

function pct(value: number | null): string {
  return value === null ? "n/a" : value.toFixed(2);
}

function range(d: LocatedDefect): string {
  return d.startLine === d.endLine ? `${d.startLine}` : `${d.startLine}-${d.endLine}`;
}

const MISS_LABEL: Record<MissedDefect["outcome"], string> = {
  "refuted-by-challenge": "found, then refuted by the challenge",
  "open-question": "found, held as an Open Question",
  suppressed: "found, suppressed by a threshold or cap",
  duplicate: "found, marked duplicate of an existing thread",
  retracted: "found, then retracted",
  "not-publishable": "found, but evidence did not verify or locate",
  "not-found": "not found",
};

export function renderCase(score: CaseScore): string {
  const lines = [
    `case ${score.name}`,
    ...(score.run
      ? [
          `run: toolkit ${score.run.toolVersion} · depth ${score.run.depth}` +
            (score.run.label ? ` · ${score.run.label}` : ""),
        ]
      : []),
    `defects ${score.defects} · reported ${score.reported} · TP ${score.truePositives.length} · ` +
      `FP ${score.falsePositives.length} · duplicate hits ${score.duplicateHits.length} · ` +
      `missed ${score.missed.length}`,
    `precision ${pct(score.precision)} · recall ${pct(score.recall)} · F1 ${pct(score.f1)} · ` +
      `recall incl. open questions ${pct(score.recallWithOpenQuestions)}`,
  ];
  if (score.missed.length > 0) {
    lines.push("missed:");
    for (const miss of score.missed) {
      lines.push(
        `  ${miss.defect.id} ${miss.defect.path}:${range(miss.defect)} — ${MISS_LABEL[miss.outcome]}` +
          (miss.findingId ? ` (finding ${miss.findingId})` : "") +
          ` — ${miss.defect.description}`,
      );
    }
  }
  if (score.falsePositives.length > 0) {
    lines.push("false positives:");
    for (const f of score.falsePositives) {
      lines.push(`  ${f.id} ${f.severity} ${f.path}:${f.line ?? "?"} — ${f.problem.slice(0, 160)}`);
    }
  }
  if (score.severityMismatches.length > 0) {
    lines.push(
      `severity differs: ${score.severityMismatches
        .map((m) => `${m.defectId} expected ${m.expected}, reported ${m.reported}`)
        .join("; ")}`,
    );
  }
  return lines.join("\n");
}

export function renderAggregate(total: AggregateScore): string {
  const misses = Object.entries(total.missedBy)
    .filter(([, n]) => n > 0)
    .map(([outcome, n]) => `${n} ${MISS_LABEL[outcome as MissedDefect["outcome"]]}`);
  return [
    `total over ${total.cases} case(s)`,
    `defects ${total.defects} · reported ${total.reported} · TP ${total.truePositives} · ` +
      `FP ${total.falsePositives} · duplicate hits ${total.duplicateHits}`,
    `precision ${pct(total.precision)} · recall ${pct(total.recall)} · F1 ${pct(total.f1)} · ` +
      `recall incl. open questions ${pct(total.recallWithOpenQuestions)}`,
    ...(misses.length > 0 ? [`missed: ${misses.join("; ")}`] : []),
  ].join("\n");
}
