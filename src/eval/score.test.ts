import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "../util/proc.ts";
import { showFile } from "../core/git.ts";
import { aggregate, locateDefects, parseTruth, scoreCase, type LocatedDefect } from "./score.ts";
import { readCase, setupCase } from "./cases.ts";
import { prepare } from "../commands/prepare.ts";
import { note, noteBatch } from "../commands/note.ts";
import { finalize } from "../commands/finalize.ts";
import { evalScore } from "../commands/eval.ts";
import type { Finding } from "../types.ts";

// Isolate from the developer's own rule file, which loadRules reads as the user layer.
process.env.XDG_CONFIG_HOME = join(tmpdir(), "prr-test-config-does-not-exist");

const CASES = resolve(dirname(fileURLToPath(import.meta.url)), "../../eval/cases");

function finding(id: string, path: string, line: number, overrides: Partial<Finding> = {}): Finding {
  return {
    id,
    path,
    line,
    endLine: line,
    severity: "high",
    category: "bug",
    problem: `problem ${id}`,
    evidence: "x",
    fix: "y",
    status: "verified",
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function defect(id: string, path: string, startLine: number, endLine = startLine): LocatedDefect {
  return { id, path, startLine, endLine, description: `defect ${id}` };
}

test("truth files are validated loudly", () => {
  assert.throws(() => parseTruth("{", "t.json"), /not valid JSON/);
  assert.throws(() => parseTruth("{}", "t.json"), /"defects" array/);
  const bad = (d: unknown) => parseTruth(JSON.stringify({ defects: [d] }), "t.json");
  assert.throws(() => bad({ path: "a", description: "d", startLine: 1 }), /"id" is required/);
  assert.throws(() => bad({ id: "D1", path: "a", description: "d" }), /exactly one of "evidence" or "startLine"/);
  assert.throws(
    () => bad({ id: "D1", path: "a", description: "d", startLine: 1, evidence: "e" }),
    /exactly one of/,
  );
  assert.throws(() => bad({ id: "D1", path: "a", description: "d", startLine: 5, endLine: 4 }), /endLine/);
  assert.throws(() => bad({ id: "D1", path: "a", description: "d", startLine: 1, severity: "huge" }), /severity/);
  assert.throws(
    () =>
      parseTruth(
        JSON.stringify({ defects: [{ id: "D", path: "a", description: "d", startLine: 1 }, { id: "D", path: "b", description: "d", startLine: 1 }] }),
        "t.json",
      ),
    /duplicate id/,
  );
  const ok = parseTruth(JSON.stringify({ name: "n", defects: [{ id: "D1", path: "/a.ts", description: "d", startLine: 3 }] }), "t.json");
  assert.deepEqual(ok.defects[0], { id: "D1", path: "a.ts", description: "d", startLine: 3, endLine: 3 });
});

test("truth evidence resolves like finding evidence, and a broken truth is an error", async () => {
  const read = async () => "a\nb\nfor (x) {\nb\n";
  const [located] = await locateDefects([{ id: "D1", path: "a", description: "d", evidence: "  for (x) {" }], read);
  assert.deepEqual([located.startLine, located.endLine], [3, 3]);
  await assert.rejects(() => locateDefects([{ id: "D2", path: "a", description: "d", evidence: "b" }], read), /ambiguous/);
  await assert.rejects(() => locateDefects([{ id: "D3", path: "a", description: "d", evidence: "zzz" }], read), /not found/);
});

test("scoring pairs closest first and explains every miss", () => {
  const defects = [defect("D1", "a.ts", 10, 11), defect("D2", "a.ts", 40), defect("D3", "b.ts", 5), defect("D4", "b.ts", 50)];
  const findings = [
    finding("far", "a.ts", 14), // within tolerance of D1, but farther than "near"
    finding("near", "a.ts", 11, { severity: "medium" }),
    finding("fp", "a.ts", 25),
    finding("other-file", "c.ts", 40),
    finding("refuted", "a.ts", 40, { status: "retracted", challenge: { outcome: "refuted", detail: "d", by: "s", at: "t" } }),
    finding("open", "a.ts", 41, { status: "unconfirmed" }),
    finding("held", "b.ts", 6, { status: "unconfirmed" }),
  ];
  const withTruthSeverity = defects.map((d) => (d.id === "D1" ? { ...d, severity: "high" as const } : d));
  const score = scoreCase("unit", findings, withTruthSeverity, 3);

  assert.deepEqual(score.truePositives.map((tp) => [tp.defect.id, tp.finding.id]), [["D1", "near"]]);
  assert.deepEqual(score.duplicateHits.map((f) => f.id), ["far"]);
  assert.deepEqual(score.falsePositives.map((f) => f.id).sort(), ["fp", "other-file"]);
  assert.deepEqual(
    score.missed.map((m) => [m.defect.id, m.outcome, m.findingId]),
    [
      // The refutation outranks the open question as the explanation: it is the actionable one.
      ["D2", "refuted-by-challenge", "refuted"],
      ["D3", "open-question", "held"],
      ["D4", "not-found", undefined],
    ],
  );
  assert.deepEqual(score.severityMismatches, [{ defectId: "D1", expected: "high", reported: "medium" }]);
  assert.equal(score.precision, 1 / 3);
  assert.equal(score.recall, 1 / 4);
  assert.equal(score.recallWithOpenQuestions, 2 / 4);
  assert.ok(Math.abs((score.f1 ?? 0) - 2 / 7) < 1e-9);

  const strict = scoreCase("strict", findings, defects, 0);
  assert.deepEqual(strict.duplicateHits, [], "with no tolerance line 14 no longer hits D1");
  assert.ok(strict.falsePositives.some((f) => f.id === "far"));
});

test("an empty truth and an empty review have defined metrics", () => {
  const clean = scoreCase("clean", [finding("fp", "a.ts", 1)], [], 3);
  assert.equal(clean.precision, 0);
  assert.equal(clean.recall, null);
  assert.equal(clean.f1, null);
  const silent = scoreCase("silent", [], [defect("D1", "a.ts", 1)], 3);
  assert.equal(silent.precision, null);
  assert.equal(silent.recall, 0);
  assert.equal(silent.f1, 0);

  const total = aggregate([clean, silent, scoreCase("hit", [finding("tp", "a.ts", 1)], [defect("D1", "a.ts", 1)])]);
  assert.equal(total.cases, 3);
  assert.equal(total.defects, 2);
  assert.equal(total.truePositives, 1);
  assert.equal(total.falsePositives, 1);
  assert.equal(total.precision, 0.5);
  assert.equal(total.recall, 0.5);
  assert.equal(total.missedBy["not-found"], 1);
});

test("every bundled case sets up reproducibly and its truth locates at the head", async (t) => {
  const names = (await readdir(CASES, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  assert.ok(names.length >= 5);
  const scratch = await mkdtemp(join(tmpdir(), "prr-cases-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  let defects = 0;
  for (const name of names) {
    const spec = await readCase(join(CASES, name));
    assert.equal(spec.name, name, "case name matches its directory");
    const first = await setupCase(join(CASES, name), join(scratch, `${name}-1`));
    const second = await setupCase(join(CASES, name), join(scratch, `${name}-2`));
    const sha = (dir: string) => run("git", ["rev-parse", "feature"], { cwd: dir });
    assert.equal(await sha(first), await sha(second), `${name}: fixed identities give fixed commits`);
    const located = await locateDefects(spec.defects, (path) => showFile(first, "feature", path));
    defects += located.length;
  }
  assert.ok(defects >= 5, "the corpus seeds several defects");
  await assert.rejects(() => setupCase(join(CASES, names[0]), join(scratch, `${names[0]}-1`)), /not empty/);
});

test("eval score: a scripted review of a case is scored end to end", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "prr-eval-"));
  const cache = await mkdtemp(join(tmpdir(), "prr-eval-cache-"));
  const oldHome = process.env.PR_REVIEW_HOME;
  process.env.PR_REVIEW_HOME = cache;
  t.after(async () => {
    if (oldHome === undefined) delete process.env.PR_REVIEW_HOME;
    else process.env.PR_REVIEW_HOME = oldHome;
    await rm(scratch, { recursive: true, force: true });
    await rm(cache, { recursive: true, force: true });
  });

  const caseDir = join(CASES, "cache-key");
  const repo = await setupCase(caseDir, join(scratch, "repo"));
  const dir = /^run dir: (.+)$/m.exec(await prepare({ branch: "main", repo }))![1];

  // A reviewer that finds the key collision, makes one false claim, and has the
  // unit bug refuted by its challenger.
  const notes = join(scratch, "notes.json");
  await writeFile(
    notes,
    JSON.stringify({
      batch: 1,
      noClaims: "The commit message only names the change.",
      findings: [
        {
          path: "src/users.ts",
          severity: "high",
          problem: "The cache key ignores includeDeleted.",
          evidence: "const key = `user:${id}`;",
          fix: "Include includeDeleted in the key.",
        },
        {
          path: "src/cache.ts",
          severity: "medium",
          problem: "Entries are never evicted, so the store grows without bound.",
          evidence: "const store = new Map<string, Entry<unknown>>();",
          fix: "Evict expired entries.",
        },
        {
          path: "src/cache.ts",
          severity: "medium",
          problem: "Expiry adds seconds to a millisecond clock.",
          evidence: "expires: Date.now() + ttlSeconds,",
          fix: "Multiply by 1000.",
        },
      ],
    }),
    "utf8",
  );
  await note({ file: notes, dir });
  const ids = (await readFile(join(dir, "findings.jsonl"), "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Finding);
  const byEvidence = (text: string) => ids.find((f) => f.evidence.includes(text))!.id;
  const challenges = join(scratch, "challenges.json");
  await writeFile(
    challenges,
    JSON.stringify({
      challenges: [
        { id: byEvidence("user:"), outcome: "confirmed", detail: "Two calls differ only in includeDeleted." },
        { id: byEvidence("new Map"), outcome: "confirmed", detail: "Nothing deletes from the map." },
        {
          id: byEvidence("ttlSeconds,"),
          outcome: "refuted",
          detail: "The parameter is documented in seconds.",
          evidence: "/** Returns the cached value for key, loading it when absent or older than ttlSeconds. */",
        },
      ],
    }),
    "utf8",
  );
  await note({ file: challenges, dir });

  await assert.rejects(() => evalScore({ truth: join(caseDir, "case.json"), dir }), /run `prr finalize` first/);
  for (const batch of JSON.parse(await readFile(join(dir, "batches.json"), "utf8")) as { id: number }[]) {
    await noteBatch({ dir, batch: batch.id, allClean: true, exceptions: new Map() });
  }
  assert.equal((await finalize({ dir })).ok, true);

  const text = await evalScore({ truth: join(caseDir, "case.json"), dir });
  assert.match(text, /^case cache-key\nrun: toolkit \S+ · depth standard\n/);
  assert.match(text, /defects 2 · reported 2 · TP 1 · FP 1 · duplicate hits 0 · missed 1/);
  assert.match(text, /precision 0\.50 · recall 0\.50 · F1 0\.50/);
  assert.match(text, /D1 src\/cache\.ts:\d+ — found, then refuted by the challenge/);
  assert.match(text, /false positives:\n {2}\w+ medium src\/cache\.ts:6 — Entries are never evicted/);

  const manifest = join(scratch, "manifest.json");
  await writeFile(
    manifest,
    JSON.stringify({
      cases: [
        { truth: join(caseDir, "case.json"), dir, label: "model A on host B" },
        { truth: join(caseDir, "case.json"), dir },
      ],
    }),
    "utf8",
  );
  const json = JSON.parse(await evalScore({ manifest, format: "json" }));
  assert.equal(json.cases.length, 2);
  assert.deepEqual(
    json.cases.map((c: { run: { depth: string; scope: string; label?: string } }) => [c.run.depth, c.run.scope, c.run.label]),
    [["standard", "branch", "model A on host B"], ["standard", "branch", undefined]],
  );
  assert.equal(json.total.truePositives, 2);
  assert.equal(json.total.missedBy["refuted-by-challenge"], 2);
  assert.equal(json.total.recall, 0.5);
});
