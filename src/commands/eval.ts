import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { RunStore } from "../core/store.ts";
import { showFile } from "../core/git.ts";
import { locate } from "../core/locate.ts";
import {
  aggregate,
  locateDefects,
  parseTruth,
  renderAggregate,
  renderCase,
  scoreCase,
  type CaseScore,
} from "../eval/score.ts";
import { setupCase } from "../eval/cases.ts";

export interface EvalScoreArgs {
  /** Truth file or case.json. */
  truth?: string;
  dir?: string;
  /** JSON file listing {"cases": [{"truth", "dir"}]}, paths relative to it. */
  manifest?: string;
  tolerance?: number;
  format?: "text" | "json";
}

async function scoreOne(
  truthPath: string,
  dir: string | undefined,
  tolerance: number,
  label?: string,
): Promise<CaseScore> {
  const truth = parseTruth(await readFile(truthPath, "utf8"), truthPath);
  const store = await RunStore.open(dir);
  const meta = await store.meta();
  const findings = await store.readFindings();
  // Statuses are only meaningful after finalize; a candidate is a finding
  // finalize has not judged yet, so scoring it would measure nothing.
  if (!(await store.readResult()) || findings.some((f) => f.status === "candidate")) {
    throw new Error(`${store.dir} has findings finalize has not processed; run \`prr finalize\` first.`);
  }
  const read = (path: string) => showFile(meta.repoRoot, meta.sourceSHA, path);
  const defects = await locateDefects(truth.defects, read);
  // A finding retracted before finalize was never located: terminal findings
  // are not re-verified. Its evidence still says where it pointed, which is
  // what explains a miss as "refuted" rather than "never found".
  const located = await Promise.all(
    findings.map(async (f) => {
      if (f.line !== undefined) return f;
      const content = await read(f.path);
      const hit = content ? locate(content, f.evidence) : undefined;
      return hit && hit !== "ambiguous" ? { ...f, line: hit.startLine, endLine: hit.endLine } : f;
    }),
  );
  return {
    ...scoreCase(truth.name ?? truthPath, located, defects, tolerance),
    run: {
      toolVersion: meta.toolVersion,
      depth: meta.depth ?? "standard",
      scope: meta.scope,
      ...(label ? { label } : {}),
    },
  };
}

/**
 * Scores finished runs against seeded truth.
 *
 * Reads only what the run recorded and the truth file; it never looks at the
 * reviewer's prose, so two runs over the same case are compared on the same
 * terms.
 */
export async function evalScore(args: EvalScoreArgs): Promise<string> {
  const tolerance = args.tolerance ?? 3;
  if (!Number.isInteger(tolerance) || tolerance < 0) {
    throw new Error("--tolerance must be a non-negative integer number of lines.");
  }
  const scores: CaseScore[] = [];
  if (args.manifest) {
    const manifestPath = resolve(args.manifest);
    const raw = JSON.parse(await readFile(manifestPath, "utf8")) as { cases?: unknown };
    if (!Array.isArray(raw.cases) || raw.cases.length === 0) {
      throw new Error(`${args.manifest} must hold a non-empty "cases" array of {"truth", "dir"}.`);
    }
    const root = dirname(manifestPath);
    for (const [i, entry] of raw.cases.entries()) {
      const c = entry as { truth?: unknown; dir?: unknown; label?: unknown };
      if (typeof c.truth !== "string" || typeof c.dir !== "string") {
        throw new Error(`${args.manifest}: cases[${i}] needs "truth" and "dir".`);
      }
      if (c.label !== undefined && typeof c.label !== "string") {
        throw new Error(`${args.manifest}: cases[${i}].label must be a string.`);
      }
      scores.push(
        await scoreOne(resolve(root, c.truth), resolve(root, c.dir), tolerance, c.label as string | undefined),
      );
    }
  } else {
    if (!args.truth) throw new Error("`prr eval score` needs --truth <file> or --manifest <file>.");
    scores.push(await scoreOne(args.truth, args.dir, tolerance));
  }

  const total = scores.length > 1 ? aggregate(scores) : undefined;
  if (args.format === "json") {
    return JSON.stringify({ tolerance, cases: scores, ...(total ? { total } : {}) }, null, 2);
  }
  return [
    ...scores.map(renderCase),
    ...(total ? [renderAggregate(total)] : []),
    `(matching: same file, line ranges within ${tolerance} line(s); duplicate hits count as neither TP nor FP)`,
  ].join("\n\n");
}

export async function evalSetup(caseDir: string, target: string): Promise<string> {
  const repo = await setupCase(caseDir, target);
  return [
    `case repository: ${repo} (branch feature, base main)`,
    "next:",
    `  cd ${repo}`,
    "  review it with the skill, starting from: prr prepare --branch main",
    `  then: prr eval score --truth ${resolve(caseDir, "case.json")}`,
  ].join("\n");
}
