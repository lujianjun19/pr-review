import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../util/proc.ts";
import { RunStore } from "../core/store.ts";
import { claimsCheckRequired } from "../core/claims.ts";
import { hasAuthoredClaims } from "../core/intent.ts";
import { note } from "./note.ts";
import { finalize } from "./finalize.ts";
import type { ClaimLedger, Finding, ReviewDepth, ReviewResult, RunMeta } from "../types.ts";

const SOURCE = [
  "export function rowDelta(a: number, b: number) {",
  "  return a - b;",
  "}",
  "export function totalDelta(a: number, b: number) {",
  "  const diff = a - b;",
  "  return Math.abs(diff) < 0.005 ? 0 : diff;",
  "}",
  "",
].join("\n");

const INTENT = [
  "# Change intent",
  "",
  "**Title:** Show deltas with two decimals",
  "",
  "## Description",
  "",
  "- Deltas use two decimals; `-0,00` guarded.",
  "- Rounding is centralized in one helper.",
  "",
].join("\n");

async function buildRun(
  opts: { depth?: ReviewDepth; intentClaims?: boolean; compareTo?: number; intent?: boolean } = {},
): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const repoRoot = await mkdtemp(join(tmpdir(), "prr-claims-repo-"));
  const git = (args: string[]) => run("git", args, { cwd: repoRoot });
  await git(["init", "-q", "-b", "main"]);
  await git(["config", "user.email", "e@x"]);
  await git(["config", "user.name", "E"]);
  await writeFile(join(repoRoot, "delta.ts"), SOURCE, "utf8");
  await git(["add", "-A"]);
  await git(["commit", "-qm", "c"]);
  const sha = (await git(["rev-parse", "HEAD"])).trim();

  const meta: RunMeta = {
    toolVersion: "test",
    createdAt: new Date().toISOString(),
    scope: "branch",
    repo: "repo",
    title: "t",
    sourceBranch: "feature",
    targetBranch: "main",
    sourceSHA: sha,
    targetSHA: sha,
    baseSHA: sha,
    repoRoot,
    runDir: await mkdtemp(join(tmpdir(), "prr-claims-run-")),
    ...(opts.depth ? { depth: opts.depth } : {}),
    ...(opts.intentClaims !== false ? { intentClaims: true } : {}),
    ...(opts.compareTo !== undefined ? { compareTo: opts.compareTo } : {}),
  };
  const store = await RunStore.create(meta);
  if (opts.intent !== false) await store.writeText("intent.md", INTENT);
  await store.writeFiles([
    {
      path: "delta.ts",
      status: "edit",
      adds: 7,
      dels: 0,
      binary: false,
      category: "source",
      decision: "review",
      reason: "in-scope",
      risk: 7,
      tokens: 60,
    },
  ]);
  await store.appendVerdicts([{ path: "delta.ts", batch: 1, verdict: "findings", at: new Date().toISOString() }]);
  return {
    dir: meta.runDir,
    cleanup: async () => {
      await rm(repoRoot, { recursive: true, force: true });
      await rm(meta.runDir, { recursive: true, force: true });
    },
  };
}

async function noteJson(dir: string, name: string, body: unknown): Promise<string> {
  const path = join(dir, name);
  await writeFile(path, JSON.stringify(body), "utf8");
  return note({ file: path, dir });
}

async function findings(dir: string): Promise<Finding[]> {
  const text = await readFile(join(dir, "findings.jsonl"), "utf8");
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Finding);
}

async function ledger(dir: string): Promise<ClaimLedger> {
  return JSON.parse(await readFile(join(dir, "claims.json"), "utf8")) as ClaimLedger;
}

async function result(dir: string): Promise<ReviewResult> {
  return JSON.parse(await readFile(join(dir, "result.json"), "utf8")) as ReviewResult;
}

const ROW_FINDING = {
  path: "delta.ts",
  severity: "low",
  category: "intent",
  problem: "Rows are not guarded against -0,00 although the description says so.",
  evidence: "return a - b;",
  fix: "Apply the same tolerance as totalDelta.",
};

const GUARD_PARTIAL = {
  quote: "`-0,00` guarded",
  status: "partial",
  detail: "totalDelta clamps tiny values; rowDelta does not.",
  evidence: "return Math.abs(diff) < 0.005 ? 0 : diff;",
  path: "delta.ts",
};

test("claims gate: a description with authored claims must have them checked", async (t) => {
  const { dir, cleanup } = await buildRun();
  t.after(() => cleanup());

  const blocked = await finalize({ dir });
  assert.equal(blocked.ok, false);
  assert.match(blocked.output, /BLOCKED: the description makes claims about the change that were not checked/);
  assert.equal((await result(dir)).suggestedVerdict, "incomplete");

  const out = await noteJson(dir, "n.json", { noClaims: "The description only restates the title." });
  assert.match(out, /no checkable description claims/);
  const passed = await finalize({ dir });
  assert.equal(passed.ok, true, passed.output);
  assert.match(passed.output, /claims: none checkable \(The description only restates the title\.\)/);
});

test("claims gate: not required without authored intent, in quick reviews, or since an iteration", async (t) => {
  for (const opts of [{ intentClaims: false }, { depth: "quick" as const }, { compareTo: 1 }]) {
    const { dir, cleanup } = await buildRun(opts);
    t.after(() => cleanup());
    const report = await finalize({ dir });
    assert.equal(report.ok, true, `${JSON.stringify(opts)}: ${report.output}`);
  }
  assert.equal(claimsCheckRequired({ intentClaims: true }), true);
  assert.equal(claimsCheckRequired({}), false);
});

test("claims: a partial claim needs a finding or a question, and is rendered with it", async (t) => {
  const { dir, cleanup } = await buildRun();
  t.after(() => cleanup());

  await assert.rejects(
    () => noteJson(dir, "c0.json", { claims: [GUARD_PARTIAL] }),
    /a partial claim must lead to a recorded "finding" \(its id\) or an open "question"/,
  );

  await noteJson(dir, "f.json", { findings: [ROW_FINDING] });
  const [row] = await findings(dir);
  const out = await noteJson(dir, "c.json", {
    claims: [
      { ...GUARD_PARTIAL, finding: row.id, by: "self" },
      {
        quote: "Rounding is centralized in one helper.",
        status: "contradicted",
        detail: "Each function rounds on its own.",
        question: "Should rowDelta reuse the tolerance of totalDelta?",
      },
    ],
  });
  assert.match(out, /2 description claim\(s\)/);

  const report = await finalize({ dir });
  assert.equal(report.ok, true, report.output);
  assert.match(report.output, /claims: 2 checked · 0 holds · 1 partial · 1 contradicted · 0 unverifiable/);
  assert.deepEqual((await result(dir)).claims, { holds: 0, partial: 1, contradicted: 1, unverifiable: 0 });

  const rendered = await finalize({ dir, render: true });
  assert.match(rendered.output, /#### Description claims checked/);
  assert.match(rendered.output, new RegExp(`\\*\\*partial\\*\\* — “\`-0,00\` guarded”[^\\n]*→ finding ${row.id}`));
  assert.match(rendered.output, /#### For Open Questions \(description claims\)[\s\S]*Should rowDelta reuse/);
});

test("claims: re-recording the same wording replaces the earlier record", async (t) => {
  const { dir, cleanup } = await buildRun();
  t.after(() => cleanup());
  await noteJson(dir, "c1.json", {
    claims: [{ ...GUARD_PARTIAL, question: "Are rows meant to be guarded too?" }],
  });
  await noteJson(dir, "c2.json", {
    claims: [
      {
        quote: "`-0,00`   guarded",
        status: "unverifiable",
        detail: "Depends on how the table renders negative zero.",
      },
    ],
  });
  const saved = await ledger(dir);
  assert.equal(saved.claims.length, 1);
  assert.equal(saved.claims[0].status, "unverifiable");
});

test("claims: a claim resting on a retracted finding blocks until re-checked", async (t) => {
  const { dir, cleanup } = await buildRun();
  t.after(() => cleanup());
  await noteJson(dir, "f.json", { findings: [ROW_FINDING] });
  const [row] = await findings(dir);
  await noteJson(dir, "c.json", { claims: [{ ...GUARD_PARTIAL, finding: row.id }] });
  await noteJson(dir, "r.json", { retract: [row.id] });

  const blocked = await finalize({ dir });
  assert.equal(blocked.ok, false);
  assert.match(blocked.output, /BLOCKED: 1 description claim\(s\) rest on a finding that was retracted/);

  await noteJson(dir, "c2.json", {
    claims: [
      {
        quote: "`-0,00` guarded",
        status: "holds",
        detail: "Only totals can be negative zero; rows are never subtracted.",
        evidence: "return Math.abs(diff) < 0.005 ? 0 : diff;",
        path: "delta.ts",
      },
    ],
  });
  const passed = await finalize({ dir });
  assert.equal(passed.ok, true, passed.output);
});

test("claims input is anchored to the description and to the code", async (t) => {
  const { dir, cleanup } = await buildRun();
  t.after(() => cleanup());
  const base = { status: "unverifiable", detail: "x" };
  const cases: [unknown, RegExp][] = [
    [{ claims: [{ ...base, quote: "Totals are cached." }] }, /"quote" is not in intent\.md/],
    [{ claims: [{ ...base, quote: "`-0,00` guarded", status: "maybe" }] }, /"status" must be one of/],
    [{ claims: [{ quote: "`-0,00` guarded", status: "unverifiable" }] }, /"detail" is required/],
    [{ claims: [{ ...base, quote: "`-0,00` guarded", status: "holds" }] }, /must quote the code that keeps it/],
    [
      { claims: [{ ...base, quote: "`-0,00` guarded", status: "holds", evidence: "return 0;", path: "delta.ts" }] },
      /quoted evidence is not in delta\.ts/,
    ],
    [
      { claims: [{ ...base, quote: "`-0,00` guarded", status: "holds", evidence: "return a - b;" }] },
      /"path" is required with "evidence"/,
    ],
    [{ claims: [{ ...base, quote: "`-0,00` guarded", status: "partial", finding: "nope" }] }, /not a recorded finding id/],
    [{ noClaims: "  " }, /"noClaims" must say why/],
  ];
  for (const [body, error] of cases) {
    await assert.rejects(() => noteJson(dir, "bad.json", body), error);
  }
});

test("claims need an intent document to check against", async (t) => {
  const { dir, cleanup } = await buildRun({ intent: false });
  t.after(() => cleanup());
  await assert.rejects(
    () => noteJson(dir, "c.json", { noClaims: "nothing" }),
    /this run has no intent\.md/,
  );
});

test("authored intent: a filled description or commit messages carry claims", () => {
  assert.equal(hasAuthoredClaims({ title: "t", description: "Guards rows against -0." }), true);
  assert.equal(hasAuthoredClaims({ title: "t", commits: ["fix: guard rows"] }), true);
  assert.equal(hasAuthoredClaims({ title: "t", description: "## Summary\n<!-- describe -->\n- [ ] tests" }), false);
  assert.equal(hasAuthoredClaims({ title: "t", workItems: [{ id: 1, title: "x" }] }), false);
});
