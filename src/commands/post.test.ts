import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunStore } from "../core/store.ts";
import { run } from "../util/proc.ts";
import { post, postWithStatus } from "./post.ts";
import type { Finding, RunMeta } from "../types.ts";

process.env.AZURE_DEVOPS_EXT_PAT = "test-token";

async function buildAdoRun(finding?: Finding): Promise<{
  dir: string;
  cleanup: () => Promise<void>;
}> {
  const dir = await mkdtemp(join(tmpdir(), "prr-post-run-"));
  const meta: RunMeta = {
    toolVersion: "test",
    createdAt: new Date().toISOString(),
    scope: "ado-pr",
    org: "contoso",
    project: "Platform",
    repo: "portal-api",
    repoId: "repo-id",
    prId: 42,
    title: "Test PR",
    author: "Reviewer",
    isDraft: false,
    status: "active",
    sourceBranch: "feature/test",
    targetBranch: "main",
    iterationId: 3,
    sourceSHA: "a".repeat(40),
    targetSHA: "b".repeat(40),
    baseSHA: "c".repeat(40),
    repoRoot: dir,
    webUrl: "https://dev.azure.com/contoso/Platform/_git/portal-api/pullrequest/42",
    runDir: dir,
  };
  const store = await RunStore.create(meta);
  await store.writeFiles([]);
  if (finding) await store.appendFindings([finding]);
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * Answers the read-only freshness checks a real post makes before writing:
 * the pull request is active and its latest iteration is `latest`.
 */
function freshnessReply(url: string, latest = 3): Response | undefined {
  if (/\/iterations\?/.test(url)) {
    return jsonResponse({
      value: Array.from({ length: latest }, (_, i) => ({
        id: i + 1,
        sourceRefCommit: { commitId: String(i + 1).repeat(40) },
      })),
    });
  }
  if (/\/pullRequests\/42\?/.test(url)) return jsonResponse({ pullRequestId: 42, status: "active" });
  return undefined;
}

function retractedFinding(): Finding {
  return {
    id: "deadbeef1234",
    path: "src/app.ts",
    line: 7,
    severity: "high",
    category: "bug",
    problem: "This claim was wrong.",
    evidence: "client.method()",
    fix: "No change needed.",
    status: "retracted",
    batch: 1,
    createdAt: new Date().toISOString(),
  };
}

test("post --retract replies to and closes the posted thread exactly once", async (t) => {
  const finding = retractedFinding();
  const { dir, cleanup } = await buildAdoRun(finding);
  t.after(() => cleanup());
  await writeFile(join(dir, "posted.json"), JSON.stringify({ [finding.id]: 99 }), "utf8");

  const calls: { url: string; method: string; body: unknown }[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    return jsonResponse({ id: 2, status: "closed" });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const output = await post({ dir, retract: [finding.id] });
  assert.match(output, /corrected and closed/);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].method, "POST");
  assert.match(calls[0].url, /threads\/99\/comments/);
  assert.match(String((calls[0].body as { content: string }).content), /finding is incorrect/);
  assert.equal(calls[1].method, "PATCH");
  assert.match(calls[1].url, /threads\/99\?/);
  assert.deepEqual(calls[1].body, { status: "closed" });

  const ledger = JSON.parse(await readFile(join(dir, "posted.json"), "utf8")) as Record<string, number>;
  assert.equal(ledger[`retracted:${finding.id}`], 99);

  calls.length = 0;
  const second = await post({ dir, retract: [finding.id] });
  assert.match(second, /already corrected and closed/);
  assert.equal(calls.length, 0, "idempotent retry must not add a second correction reply");
});

test("post --retract requires the local finding to be retracted first", async (t) => {
  const finding = { ...retractedFinding(), status: "verified" as const };
  const { dir, cleanup } = await buildAdoRun(finding);
  t.after(() => cleanup());
  await writeFile(join(dir, "posted.json"), JSON.stringify({ [finding.id]: 99 }), "utf8");

  await assert.rejects(
    () => post({ dir, retract: [finding.id] }),
    /Mark it retracted first/,
  );
});

test("post --update-summary appends one correction and deduplicates identical text", async (t) => {
  const { dir, cleanup } = await buildAdoRun();
  t.after(() => cleanup());
  await writeFile(join(dir, "posted.json"), JSON.stringify({ __summary__: 77 }), "utf8");
  const summary = join(dir, "summary.md");
  await writeFile(summary, "## Corrected summary\n\n2 Medium findings remain.\n", "utf8");

  const calls: { url: string; method: string }[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), method: init?.method ?? "GET" });
    return jsonResponse({ id: 3 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const first = await post({ dir, updateSummary: true, summaryFile: summary });
  assert.match(first, /summary correction appended to thread 77/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "POST");
  assert.match(calls[0].url, /threads\/77\/comments/);

  calls.length = 0;
  const second = await post({ dir, updateSummary: true, summaryFile: summary });
  assert.match(second, /already posted/);
  assert.equal(calls.length, 0);
});

test("post --update-summary requires corrected summary text", async (t) => {
  const { dir, cleanup } = await buildAdoRun();
  t.after(() => cleanup());
  await assert.rejects(
    () => post({ dir, updateSummary: true }),
    /requires --summary/,
  );
});

test("ordinary post reports retracted findings separately from unpublishable findings", async (t) => {
  const finding = retractedFinding();
  const { dir, cleanup } = await buildAdoRun(finding);
  t.after(() => cleanup());

  const output = await post({ dir, dryRun: true, minSeverity: "low" });
  assert.match(output, /0 not publishable, 1 duplicate\/retracted/);
});

test("post rejects combining retraction and summary update writes", async (t) => {
  const finding = retractedFinding();
  const { dir, cleanup } = await buildAdoRun(finding);
  t.after(() => cleanup());
  await assert.rejects(
    () => post({ dir, retract: [finding.id], updateSummary: true, summaryFile: "x.md" }),
    /separate write actions/,
  );
});

test("a newly posted summary records its content hash for later update deduplication", async (t) => {
  const { dir, cleanup } = await buildAdoRun();
  t.after(() => cleanup());
  const summary = join(dir, "summary.md");
  await writeFile(summary, "## Summary\n\nNo findings.\n", "utf8");

  let calls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const fresh = freshnessReply(String(input));
    if (fresh) return fresh;
    calls++;
    return jsonResponse({ id: 88 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const first = await post({ dir, summaryFile: summary });
  assert.match(first, /summary comment posted as thread 88/);
  assert.equal(calls, 1);

  calls = 0;
  const second = await post({ dir, updateSummary: true, summaryFile: summary });
  assert.match(second, /already posted/);
  assert.equal(calls, 0);
});

function verifiedFinding(overrides: Partial<Finding> = {}): Finding {
  return {
    id: "feedface0001",
    path: "src/app.ts",
    line: 7,
    severity: "high",
    category: "bug",
    problem: "A real defect.",
    evidence: "client.method()",
    fix: "Fix it.",
    status: "verified",
    batch: 1,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

test("pre-existing findings are withheld unless explicitly included", async (t) => {
  const { dir, cleanup } = await buildAdoRun(verifiedFinding({ preExisting: true }));
  t.after(() => cleanup());

  const withheld = await post({ dir, dryRun: true, minSeverity: "low" });
  assert.match(withheld, /0 thread\(s\) would be posted/);
  assert.match(withheld, /1 pre-existing withheld/);

  const included = await post({ dir, dryRun: true, minSeverity: "low", includePreExisting: true });
  assert.match(included, /1 thread\(s\) would be posted/);
});

test("a finding already posted by an earlier run's thread is not posted again", async (t) => {
  const finding = verifiedFinding();
  const { dir, cleanup } = await buildAdoRun(finding);
  t.after(() => cleanup());
  const store = await RunStore.open(dir);
  await store.writePriorFindings([
    { threadId: 501, findingId: finding.id, status: "active", evidenceStillPresent: true, replies: [] },
  ]);

  const output = await post({ dir, dryRun: true });
  assert.match(output, /0 thread\(s\) would be posted/);
  assert.match(output, /1 already posted/);
});

test("post --resolve replies to and resolves only prr threads, idempotently", async (t) => {
  const { dir, cleanup } = await buildAdoRun();
  t.after(() => cleanup());
  const store = await RunStore.open(dir);
  await store.writePriorFindings([
    { threadId: 601, findingId: "aaaa1111bbbb", path: "src/app.ts", status: "active", evidenceStillPresent: false, replies: [] },
    { threadId: 602, findingId: "cccc2222dddd", status: "fixed", evidenceStillPresent: false, replies: [] },
  ]);

  await assert.rejects(() => post({ dir, resolve: [999] }), /not a prr finding thread/);

  const dry = await post({ dir, resolve: [601, 602], dryRun: true });
  assert.match(dry, /1 thread\(s\) would be resolved as fixed/);
  assert.match(dry, /thread 602 — already fixed/);

  const calls: { url: string; method: string; body: unknown }[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    return jsonResponse({ id: 1 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const done = await post({ dir, resolve: [601], resolution: "withdrawn" });
  assert.match(done, /thread 601 -> closed/);
  assert.equal(calls.length, 2);
  assert.match(calls[0].url, /threads\/601\/comments/);
  assert.match(String((calls[0].body as { content: string }).content), /Withdrawn/);
  assert.deepEqual(calls[1].body, { status: "closed" });

  calls.length = 0;
  const again = await post({ dir, resolve: [601] });
  assert.match(again, /already resolved by this run/);
  assert.equal(calls.length, 0);
});

test("the posted summary carries a machine-readable result line from result.json", async (t) => {
  const { dir, cleanup } = await buildAdoRun();
  t.after(() => cleanup());
  const store = await RunStore.open(dir);
  await store.writeResult({
    tool: "prr",
    version: "test",
    scope: "ado-pr",
    prId: 42,
    iterationId: 3,
    sourceSHA: "a".repeat(40),
    depth: "standard",
    ok: true,
    coverage: { covered: 1, total: 1 },
    notReviewed: 2,
    counts: {
      critical: 0,
      high: 1,
      medium: 0,
      low: 0,
      preExisting: 2,
      suppressed: 1,
      unconfirmed: 0,
      notPublishable: 0,
      duplicate: 0,
      retracted: 0,
    },
    blocking: 1,
    suggestedVerdict: "request-changes",
  });
  const summary = join(dir, "summary.md");
  await writeFile(summary, "## Summary\n\nOne High finding.\n", "utf8");

  const bodies: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const fresh = freshnessReply(String(input));
    if (fresh) return fresh;
    const body = JSON.parse(String(init?.body)) as { comments: { content: string }[] };
    bodies.push(body.comments[0].content);
    return jsonResponse({ id: 90 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  await post({ dir, summaryFile: summary });
  assert.equal(bodies.length, 1);
  assert.match(
    bodies[0],
    /_prr result: request-changes · critical 0 · high 1 · medium 0 · low 0 · pre-existing 2 · suppressed 1 · coverage 1\/1 · not reviewed 2 · iteration 3 · aaaaaaaaaa_\n$/,
  );
});

test("posting rejects combining resolve with another write", async (t) => {
  const { dir, cleanup } = await buildAdoRun();
  t.after(() => cleanup());
  await assert.rejects(
    () => post({ dir, resolve: [1], updateSummary: true, summaryFile: "x.md" }),
    /separate write actions/,
  );
});

test("posting stops when the pull request moved past the reviewed iteration", async (t) => {
  const { dir, cleanup } = await buildAdoRun(verifiedFinding());
  t.after(() => cleanup());
  const writes: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const fresh = freshnessReply(String(input), 4);
    if (fresh) return fresh;
    writes.push(`${init?.method} ${String(input)}`);
    return jsonResponse({ id: 1 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  await assert.rejects(() => post({ dir }), /iteration 4 .*covers iteration 3/);
  assert.equal(writes.length, 0);

  const allowed = await post({ dir, allowStale: true });
  assert.match(allowed, /posted 1 thread/);
  assert.match(allowed, /freshness stale/);
  assert.equal(writes.length, 1);
});

test("posting stops when the iteration check cannot reach Azure DevOps", async (t) => {
  const { dir, cleanup } = await buildAdoRun(verifiedFinding());
  t.after(() => cleanup());
  const reads: string[] = [];
  const writes: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (freshnessReply(String(input))) {
      reads.push(String(input));
      throw new TypeError("fetch failed");
    }
    writes.push(`${init?.method} ${String(input)}`);
    return jsonResponse({ id: 1 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  await assert.rejects(() => post({ dir }), /Nothing was posted: could not confirm .* iteration 3 \(fetch failed\)/);
  assert.equal(writes.length, 0, "an unconfirmed iteration must not be posted against");
  assert.ok(reads.length > 2, "a transient failure is retried before giving up");

  const allowed = await post({ dir, allowStale: true });
  assert.match(allowed, /posted 1 thread/);
  assert.match(allowed, /freshness unverified: fetch failed/);
  assert.equal(writes.length, 1);
});

test("a transient failure of the iteration check is retried and the post goes ahead", async (t) => {
  const { dir, cleanup } = await buildAdoRun(verifiedFinding());
  t.after(() => cleanup());
  let failures = 2;
  const writes: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const fresh = freshnessReply(String(input));
    if (fresh) {
      if (failures > 0) {
        failures--;
        throw new TypeError("fetch failed");
      }
      return fresh;
    }
    writes.push(`${init?.method} ${String(input)}`);
    return jsonResponse({ id: 1 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const output = await post({ dir });
  assert.match(output, /posted 1 thread/);
  assert.doesNotMatch(output, /freshness/);
  assert.equal(writes.length, 1);
});

test("posting stops on a pull request that is no longer active", async (t) => {
  const { dir, cleanup } = await buildAdoRun(verifiedFinding());
  t.after(() => cleanup());
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    if (/\/pullRequests\/42\?/.test(String(input))) return jsonResponse({ status: "completed" });
    return freshnessReply(String(input)) ?? jsonResponse({ id: 1 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  await assert.rejects(() => post({ dir }), /pull request 42 is completed/);
});

test("a failed thread makes post fail and holds the summary back until a retry succeeds", async (t) => {
  const { dir, cleanup } = await buildAdoRun(verifiedFinding());
  t.after(() => cleanup());
  const summary = join(dir, "summary.md");
  await writeFile(summary, "## Summary\n\nOne High finding.\n", "utf8");
  let failThreads = true;
  const posts: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const fresh = freshnessReply(String(input));
    if (fresh) return fresh;
    const body = JSON.parse(String(init?.body)) as { threadContext?: unknown };
    if (body.threadContext && failThreads) return new Response("boom", { status: 500 });
    posts.push(body.threadContext ? "thread" : "summary");
    return jsonResponse({ id: posts.length + 10 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const first = await postWithStatus({ dir, summaryFile: summary });
  assert.equal(first.failures, 1);
  assert.match(first.output, /failed 1:/);
  assert.match(first.output, /summary withheld/);
  assert.deepEqual(posts, []);

  failThreads = false;
  const retry = await postWithStatus({ dir, summaryFile: summary });
  assert.equal(retry.failures, 0);
  assert.deepEqual(posts, ["thread", "summary"]);
});

test("post --resolve keeps a thread open while the defect is still reported or quoted", async (t) => {
  const { dir, cleanup } = await buildAdoRun(verifiedFinding({ id: "aaaa1111bbbb" }));
  t.after(() => cleanup());
  const store = await RunStore.open(dir);
  await store.writePriorFindings([
    // Reported again by this run under the same fingerprint.
    { threadId: 701, findingId: "aaaa1111bbbb", path: "src/app.ts", status: "active", evidenceStillPresent: true, replies: [] },
    // Quoted code still present, nothing in this run on it.
    { threadId: 702, findingId: "cccc2222dddd", path: "src/other.ts", status: "active", evidenceStillPresent: true, replies: [] },
    // Quoted code gone.
    { threadId: 703, findingId: "eeee3333ffff", path: "src/gone.ts", status: "active", evidenceStillPresent: false, replies: [] },
  ]);

  const dry = await post({ dir, resolve: [701, 702, 703], dryRun: true });
  assert.match(dry, /1 thread\(s\) would be resolved as fixed/);
  assert.match(dry, /thread 701 — kept open: this run reports finding aaaa1111bbbb again/);
  assert.match(dry, /thread 702 — kept open: its quoted evidence is still in src\/other\.ts/);
  assert.match(dry, /thread 703 \(src\/gone\.ts/);

  const confirmed = await post({ dir, resolve: [701, 702], dryRun: true, confirmFixed: true });
  assert.match(confirmed, /1 thread\(s\) would be resolved/);
  assert.match(confirmed, /thread 701 — kept open/);

  const withdrawn = await post({ dir, resolve: [702], dryRun: true, resolution: "withdrawn" });
  assert.match(withdrawn, /1 thread\(s\) would be resolved as withdrawn/);
});

test("post --resolve keeps a thread open when a finding of this run sits on its evidence", async (t) => {
  const repoRoot = await mkdtemp(join(tmpdir(), "prr-post-repo-"));
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  const git = (args: string[]) => run("git", args, { cwd: repoRoot });
  await git(["init", "-q", "-b", "main"]);
  await git(["config", "user.email", "e@x"]);
  await git(["config", "user.name", "E"]);
  await writeFile(join(repoRoot, "app.ts"), "const a = 1;\nreturn cache.get(key);\nconst b = 2;\n", "utf8");
  await git(["add", "."]);
  await git(["commit", "-q", "-m", "c"]);
  const sha = await git(["rev-parse", "HEAD"]);

  const { dir, cleanup } = await buildAdoRun(
    verifiedFinding({ id: "1111aaaa2222", path: "app.ts", line: 2, evidence: "return cache.get(key);" }),
  );
  t.after(() => cleanup());
  const metaPath = join(dir, "run.json");
  const meta = JSON.parse(await readFile(metaPath, "utf8")) as RunMeta;
  await writeFile(metaPath, JSON.stringify({ ...meta, repoRoot, sourceSHA: sha }), "utf8");
  const store = await RunStore.open(dir);
  await store.writePriorFindings([
    {
      threadId: 801,
      findingId: "9999bbbb8888",
      path: "app.ts",
      evidence: "return cache.get(key);",
      status: "active",
      evidenceStillPresent: true,
      replies: [],
    },
  ]);

  const dry = await post({ dir, resolve: [801], dryRun: true, resolution: "withdrawn" });
  assert.match(dry, /0 thread\(s\) would be resolved/);
  assert.match(dry, /kept open: finding 1111aaaa2222 of this run sits on the same lines \(app\.ts:2\)/);
});
