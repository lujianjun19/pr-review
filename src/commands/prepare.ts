import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { AdoClient } from "../ado/client.ts";
import { getCredential } from "../ado/auth.ts";
import { parsePrUrl, parseRemoteUrl, remoteUrlFor, webUrlFor } from "../ado/url.ts";
import type { AdoTarget } from "../ado/url.ts";
import type { PolicyEvaluation, PullRequestStatus, WorkItem } from "../ado/client.ts";
import {
  WORKTREE,
  commitMessages,
  fetchCommits,
  listTree,
  listChanges,
  mergeBase,
  remoteUrl,
  repoRoot,
  revParse,
  currentBranch,
  useSnapshotObjects,
  diffIdentity,
  fileDiff,
  showFile,
} from "../core/git.ts";
import { estimateTokens, triage } from "../core/triage.ts";
import { summarizeStatuses } from "../core/checks.ts";
import { batchOptionsFor, buildBatches } from "../core/batch.ts";
import { renderPayload } from "../core/payload.ts";
import { backslashGlobs, loadRules } from "../core/rules.ts";
import { collapseGeneratedDuplicates } from "../core/generated.ts";
import { RunStore, runDirFor } from "../core/store.ts";
import { SNAPSHOT_FILE_LIMIT, captureWorktree, type WorktreeSnapshot } from "../core/snapshot.ts";
import {
  descriptionState,
  hasAuthoredClaims,
  intentExcerpt,
  renderIntent,
  REQUIREMENTS_CAP,
  type ChangeIntent,
  type WorkItemIntent,
} from "../core/intent.ts";
import {
  instructionFiles,
  isReviewConfiguration,
  renderGuidance,
  selectGuidance,
  type GuidanceRef,
} from "../core/guidance.ts";
import { collectPriorFindings, isOpenThreadStatus } from "../core/priorFindings.ts";
import { claimsCheckRequired } from "../core/claims.ts";
import { computeRiskTier } from "../core/riskTier.ts";
import { changedInputParts, computeInputIdentity, type InputPart } from "../core/inputIdentity.ts";
import type {
  ChangedFile,
  PriorFinding,
  ReviewDepth,
  ReviewScope,
  ReviewThread,
  RiskTier,
  RunMeta,
} from "../types.ts";
import { TOOL_VERSION } from "../version.ts";

export interface PrepareArgs {
  /** Pull request URL or id. Absent for local scopes. */
  target?: string;
  /** Review the current branch against this base ref. */
  branch?: string;
  /** Review uncommitted work against HEAD. */
  workingTree?: boolean;
  repo?: string;
  iteration?: number;
  since?: number;
  maxFiles?: number;
  maxTokens?: number;
  rule?: string;
  /** Discard verdicts and findings recorded by an earlier pass over the same revision. */
  reset?: boolean;
  /**
   * When the review input changed since an earlier pass, still keep verdicts
   * whose own diff is unchanged instead of discarding them all.
   */
  keepUnchanged?: boolean;
  /** Review thoroughness; standard when absent. */
  depth?: ReviewDepth;
  /** Markdown file with requirements or acceptance criteria to review against. */
  intentFile?: string;
}

export const DEPTHS: ReviewDepth[] = ["quick", "standard", "deep"];

/** Most linked work items whose text is pulled into the intent document. */
const MAX_WORK_ITEMS = 10;

/** Reads a requirements file for `--intent-file`, refusing one too large to stay focused. */
async function readRequirements(file: string): Promise<{ source: string; text: string }> {
  const path = resolve(process.cwd(), file);
  let text: string;
  try {
    text = (await readFile(path, "utf8")).replace(/^\uFEFF/, "").trim();
  } catch (err) {
    throw new Error(`--intent-file: cannot read ${file}: ${(err as Error).message}`);
  }
  if (!text) throw new Error(`--intent-file: ${file} is empty.`);
  if (text.length > REQUIREMENTS_CAP) {
    throw new Error(
      `--intent-file: ${file} has ${text.length} characters; keep it to the requirements of this ` +
        `change (at most ${REQUIREMENTS_CAP}).`,
    );
  }
  return { source: basename(path), text };
}

/** Resolves the pull request coordinates from a URL, or from origin plus a bare number. */
async function resolveTarget(
  target: string,
  cwd: string,
): Promise<AdoTarget & { prId: number }> {
  const fromUrl = parsePrUrl(target);
  if (fromUrl?.prId) return fromUrl as AdoTarget & { prId: number };

  const prId = Number.parseInt(target, 10);
  if (!Number.isFinite(prId)) {
    throw new Error(`Cannot interpret "${target}" as an Azure DevOps pull request URL or id.`);
  }
  const origin = await remoteUrl(cwd);
  const fromRemote = origin ? parseRemoteUrl(origin) : undefined;
  if (!fromRemote) {
    throw new Error(
      `A bare pull request id needs an Azure DevOps "origin" remote to inherit from; ` +
        `origin is "${origin || "unset"}". Pass the full pull request URL instead.`,
    );
  }
  return { ...fromRemote, prId };
}

interface OptionalEvidence<T> {
  available: boolean;
  items: T[];
  error?: string;
}

interface ScopeResult {
  meta: Omit<RunMeta, "runDir" | "ruleSources">;
  threads: ReviewThread[];
  trackingIds: Map<string, number>;
  /** Paths the Azure DevOps iteration reports as changed, for incremental runs. */
  iterationPaths?: Set<string>;
  pullRequest?: unknown;
  policies?: OptionalEvidence<PolicyEvaluation>;
  builds?: OptionalEvidence<PullRequestStatus>;
  intent?: ChangeIntent;
  credentialSource: string;
}

function fieldText(item: WorkItem, name: string): string | undefined {
  const value = item.fields?.[name];
  return typeof value === "string" && value.trim() ? value : undefined;
}

/** Fetches the linked work items; a failure is a recorded gap, never a prepare failure. */
async function loadWorkItems(
  client: AdoClient,
  prId: number,
): Promise<{ items?: WorkItemIntent[]; error?: string }> {
  try {
    const ids = (await client.listPullRequestWorkItemIds(prId)).slice(0, MAX_WORK_ITEMS);
    const items = await client.getWorkItems(ids);
    return {
      items: items.map((item) => ({
        id: item.id,
        type: fieldText(item, "System.WorkItemType"),
        state: fieldText(item, "System.State"),
        title: fieldText(item, "System.Title"),
        description:
          fieldText(item, "System.Description") ?? fieldText(item, "Microsoft.VSTS.TCM.ReproSteps"),
        acceptanceCriteria: fieldText(item, "Microsoft.VSTS.Common.AcceptanceCriteria"),
      })),
    };
  } catch (err) {
    return { error: (err as Error).message.split("\n")[0].slice(0, 200) };
  }
}

async function optionalEvidence<T>(load: () => Promise<T[]>): Promise<OptionalEvidence<T>> {
  try {
    return { available: true, items: await load() };
  } catch (err) {
    return {
      available: false,
      items: [],
      error: (err as Error).message.slice(0, 300),
    };
  }
}

/** Pins an Azure DevOps pull request iteration and fetches its evidence. */
async function prepareAdoScope(args: PrepareArgs, root: string): Promise<ScopeResult> {
  const target = await resolveTarget(args.target!, root);
  const client = new AdoClient(target);
  const [pr, iterations] = await Promise.all([
    client.getPullRequest(target.prId),
    client.listIterations(target.prId),
  ]);
  if (iterations.length === 0) {
    throw new Error(`Pull request ${target.prId} reports no iterations.`);
  }

  const iteration =
    args.iteration !== undefined
      ? iterations.find((it) => it.id === args.iteration)
      : iterations[iterations.length - 1];
  if (!iteration) {
    throw new Error(
      `Iteration ${args.iteration} not found; available: ${iterations.map((i) => i.id).join(", ")}.`,
    );
  }

  const sourceSHA = iteration.sourceRefCommit.commitId;
  const targetSHA = iteration.targetRefCommit.commitId;
  // The iteration's common commit is the authoritative merge base, so nothing
  // here has to re-derive one from local history that may not even be present.
  const baseSHA = iteration.commonRefCommit.commitId;

  const projectId = pr.repository?.project?.id;
  const unavailablePolicies: OptionalEvidence<PolicyEvaluation> = {
    available: false,
    items: [],
    error: projectId ? undefined : "Pull request metadata did not include a project id.",
  };
  const [threads, changeEntries, builds, policies, workItems] = await Promise.all([
    client.listThreads(target.prId),
    client.listIterationChanges(target.prId, iteration.id, args.since),
    optionalEvidence(() => client.listPullRequestStatuses(target.prId)),
    projectId
      ? optionalEvidence(() => client.listPolicyEvaluations(target.prId, projectId))
      : Promise.resolve(unavailablePolicies),
    loadWorkItems(client, target.prId),
  ]);

  const cred = await getCredential();
  await fetchCommits(root, remoteUrlFor(target), [sourceSHA, baseSHA], cred.header);

  const trackingIds = new Map<string, number>();
  const iterationPaths = new Set<string>();
  for (const entry of changeEntries) {
    const path = (entry.item.path ?? "").replace(/^\//, "");
    if (!path || entry.item.isFolder) continue;
    iterationPaths.add(path);
    if (entry.changeTrackingId !== undefined) trackingIds.set(path, entry.changeTrackingId);
  }

  return {
    meta: {
      toolVersion: TOOL_VERSION,
      createdAt: new Date().toISOString(),
      scope: "ado-pr",
      org: target.org,
      project: target.project,
      ...(projectId ? { projectId } : {}),
      repo: target.repo,
      repoId: pr.repository?.id ?? "",
      prId: target.prId,
      title: pr.title,
      author: pr.createdBy?.displayName ?? "unknown",
      isDraft: pr.isDraft === true,
      status: pr.status,
      sourceBranch: pr.sourceRefName.replace(/^refs\/heads\//, ""),
      targetBranch: pr.targetRefName.replace(/^refs\/heads\//, ""),
      iterationId: iteration.id,
      ...(args.since !== undefined ? { compareTo: args.since } : {}),
      sourceSHA,
      targetSHA,
      baseSHA,
      repoRoot: root,
      webUrl: webUrlFor(target, target.prId),
    },
    threads,
    trackingIds,
    iterationPaths,
    pullRequest: {
      title: pr.title,
      description: pr.description ?? "",
      author: pr.createdBy?.displayName ?? "unknown",
      status: pr.status,
      isDraft: pr.isDraft,
      labels: (pr.labels ?? []).map((l) => l.name),
      iterations: iterations.map((it) => ({
        id: it.id,
        createdDate: it.createdDate,
        description: it.description,
        sourceSHA: it.sourceRefCommit.commitId,
      })),
      workItems: workItems.items ?? [],
      ...(workItems.error ? { workItemsError: workItems.error } : {}),
    },
    policies,
    builds,
    intent: {
      title: pr.title,
      description: pr.description ?? "",
      ...(workItems.items ? { workItems: workItems.items } : {}),
      ...(workItems.error ? { workItemsError: workItems.error } : {}),
    },
    credentialSource: cred.source,
  };
}

/** Pins a local branch or the working tree. No network access. */
async function prepareLocalScope(args: PrepareArgs, root: string): Promise<ScopeResult> {
  const repoName = root.slice(root.lastIndexOf("/") + 1);
  const branch = (await currentBranch(root)) || "HEAD";

  if (args.workingTree) {
    const headSHA = await revParse(root, "HEAD");
    return {
      meta: {
        toolVersion: TOOL_VERSION,
        createdAt: new Date().toISOString(),
        scope: "working-tree" as ReviewScope,
        repo: repoName,
        title: `Working tree of ${branch}`,
        sourceBranch: branch,
        targetBranch: branch,
        sourceSHA: WORKTREE,
        targetSHA: headSHA,
        baseSHA: headSHA,
        repoRoot: root,
      },
      threads: [],
      trackingIds: new Map(),
      credentialSource: "none",
    };
  }

  const baseRef = args.branch!;
  const base = await mergeBase(root, baseRef, "HEAD");
  const sourceSHA = await revParse(root, "HEAD");
  const commits = await commitMessages(root, base, sourceSHA);
  return {
    intent: { title: commits[0]?.split("\n")[0] ?? `${branch} vs ${baseRef}`, commits },
    meta: {
      toolVersion: TOOL_VERSION,
      createdAt: new Date().toISOString(),
      scope: "branch" as ReviewScope,
      repo: repoName,
      title: `${branch} vs ${baseRef}`,
      sourceBranch: branch,
      targetBranch: baseRef,
      sourceSHA,
      targetSHA: await revParse(root, baseRef),
      baseSHA: base,
      repoRoot: root,
    },
    threads: [],
    trackingIds: new Map(),
    credentialSource: "none",
  };
}

export async function prepare(args: PrepareArgs): Promise<string> {
  const cwd = args.repo ?? process.cwd();
  const root = await repoRoot(cwd);

  const isLocal = args.branch !== undefined || args.workingTree === true;
  if (!isLocal && !args.target) {
    throw new Error(
      "`prr prepare` needs a pull request URL or id, or --branch <base>, or --working-tree.",
    );
  }

  const depth = args.depth ?? "standard";
  if (!DEPTHS.includes(depth)) {
    throw new Error(`--depth must be one of ${DEPTHS.join(", ")}.`);
  }

  const scope = isLocal
    ? await prepareLocalScope(args, root)
    : await prepareAdoScope(args, root);
  if (args.intentFile) {
    // Branch and working-tree reviews have no description to review against;
    // a requirements file supplies one. It is the reviewer's own input, read
    // from the local filesystem, never from the change under review.
    scope.intent = {
      ...(scope.intent ?? { title: scope.meta.title }),
      requirements: await readRequirements(args.intentFile),
    };
  }

  // A working tree is captured once; everything below reads that capture, so
  // edits made while the review runs cannot change what it is about.
  let snapshot: WorktreeSnapshot | undefined;
  if (scope.meta.scope === "working-tree") {
    const objects = join(runDirFor(scope.meta), "snapshot", "objects");
    const captured = await captureWorktree(root, scope.meta.baseSHA, objects);
    await useSnapshotObjects(root, objects);
    snapshot = {
      tree: captured.tree,
      objects,
      capturedAt: new Date().toISOString(),
      omitted: captured.omitted,
    };
    scope.meta.sourceSHA = captured.tree;
  }

  // Review configuration comes from the base revision for every scope: a change
  // under review must not be able to rewrite the rules it is reviewed against.
  const rules = await loadRules(root, args.rule, { rev: scope.meta.baseSHA });

  let changes = await listChanges(root, scope.meta.baseSHA, scope.meta.sourceSHA);
  if (args.since !== undefined && scope.iterationPaths) {
    // Incremental review: keep only files the compared iterations actually touched.
    changes = changes.filter((c) => scope.iterationPaths!.has(c.path));
  }

  let files = triage(changes, scope.trackingIds, { maxFileTokens: 60_000, rules });
  for (const path of snapshot?.omitted ?? []) {
    // Not in the snapshot, so not in the diff: listed so it is never missed silently.
    files.push({
      path,
      status: "add",
      adds: 0,
      dels: 0,
      binary: false,
      category: "unknown",
      decision: "skip",
      reason: "not-captured-size-limit",
      risk: 0,
      tokens: 0,
    });
  }
  const generated = files.filter((file) => file.category === "generated");
  if (generated.length > 1) {
    const contentPairs = await Promise.all(
      generated.map(async (file) => [
        file.path,
        await showFile(root, scope.meta.sourceSHA, file.path),
      ] as const),
    );
    files = collapseGeneratedDuplicates(files, new Map(contentPairs));
  }
  const preset = batchOptionsFor(depth);
  const batches = buildBatches(files, {
    ...preset,
    ...(args.maxFiles !== undefined ? { maxFiles: args.maxFiles } : {}),
    ...(args.maxTokens !== undefined ? { maxTokens: args.maxTokens } : {}),
  });

  const reviewPaths = files.filter((f) => f.decision === "review").map((f) => f.path);
  // Each reviewable diff is read once: the payload shows it and its identity
  // decides whether a verdict recorded against it still holds.
  const diffs = new Map<string, string>();
  for (const path of reviewPaths) {
    diffs.set(path, await fileDiff(root, scope.meta.baseSHA, scope.meta.sourceSHA, path));
  }
  files = files.map((f) =>
    diffs.has(f.path) ? { ...f, diffHash: diffIdentity(diffs.get(f.path)!) } : f,
  );
  const baseTree = await listTree(root, scope.meta.baseSHA);
  const guidanceContents = new Map<string, string>();
  // Path-scoped instruction files declare their reach in front matter, so they
  // are read before selection; everything else only once it is selected.
  for (const path of instructionFiles(baseTree)) {
    guidanceContents.set(path, await showFile(root, scope.meta.baseSHA, path));
  }
  const guidanceRefs = selectGuidance(baseTree, reviewPaths, guidanceContents);
  for (const ref of guidanceRefs) {
    if (!guidanceContents.has(ref.path)) {
      guidanceContents.set(ref.path, await showFile(root, scope.meta.baseSHA, ref.path));
    }
  }
  const configChanges = files.filter((f) => isReviewConfiguration(f.path)).map((f) => f.path);

  const priorFindings = await collectPriorFindings(
    scope.threads,
    (path) => showFile(root, scope.meta.sourceSHA, path),
    {
      renames: new Map(
        files.flatMap((f) => (f.oldPath && f.oldPath !== f.path ? [[f.oldPath, f.path] as const] : [])),
      ),
      changedPaths: files
        .filter((f) => f.status !== "delete" && !f.binary && f.category !== "secret")
        .map((f) => f.path),
    },
  );
  const riskTier = computeRiskTier(files, rules.alwaysHuman);
  const intentDoc = scope.intent ? renderIntent(scope.intent) : undefined;
  const inputIdentity = computeInputIdentity({
    scope: scope.meta.scope,
    baseSHA: scope.meta.baseSHA,
    sourceSHA: scope.meta.sourceSHA,
    ...(scope.meta.compareTo !== undefined ? { compareTo: scope.meta.compareTo } : {}),
    files,
    rules,
    guidance: guidanceRefs.map((ref) => ({ path: ref.path, content: guidanceContents.get(ref.path) ?? "" })),
    ...(intentDoc ? { intent: intentDoc } : {}),
    depth,
  });

  const runDir = runDirFor(scope.meta);
  const previous = await readPreviousMeta(runDir);
  const inputChanges = previous ? changedInputParts(previous.inputIdentity, inputIdentity) : [];
  const inputChanged = inputChanges === "unknown" || inputChanges.length > 0;
  const meta: RunMeta = {
    ...scope.meta,
    runDir,
    depth,
    riskTier,
    ...(rules.sources.length > 0 ? { ruleSources: rules.sources } : {}),
    ...(rules.maxLowFindings !== undefined ? { limits: { maxLowFindings: rules.maxLowFindings } } : {}),
    ...(guidanceRefs.length > 0 ? { guidanceFiles: guidanceRefs.map((ref) => ref.path) } : {}),
    ...(scope.intent && hasAuthoredClaims(scope.intent) ? { intentClaims: true } : {}),
    inputIdentity,
    ...(snapshot ? { snapshot } : {}),
  };

  const store = await RunStore.create(meta);
  if (args.reset) await store.resetProgress();
  const keepUnchanged = args.keepUnchanged === true;
  const reconciled = await store.reconcileProgress(files, batches, {
    inputChanged,
    keepUnchanged,
    // Claims quote the intent and are settled against the whole change.
    resetClaims:
      inputChanges === "unknown" ||
      (inputChanges.length > 0 && (!keepUnchanged || inputChanges.includes("intent"))),
  });
  const carried = { ...reconciled, inputChanges, keepUnchanged };

  if (scope.pullRequest) await store.writePullRequest(scope.pullRequest);
  if (scope.policies) await store.writePolicies(scope.policies);
  if (scope.builds) await store.writeBuilds(scope.builds);
  await store.writeThreads(scope.threads);
  await store.writeFiles(files);
  await store.writeBatches(batches);
  await store.writePriorFindings(priorFindings);
  if (intentDoc) await store.writeText("intent.md", intentDoc);
  if (guidanceRefs.length > 0) {
    await store.writeText("guidance.md", renderGuidance(guidanceRefs, guidanceContents));
  }

  const fileMap = new Map(files.map((f) => [f.path, f]));
  for (const batch of batches) {
    const content = await renderPayload(batch, {
      repoRoot: root,
      baseSHA: meta.baseSHA,
      sourceSHA: meta.sourceSHA,
      files: fileMap,
      threads: scope.threads,
      depth,
      ...(intentDoc ? { intent: intentExcerpt(intentDoc) } : {}),
      guidance: { refs: guidanceRefs, contents: guidanceContents },
      priorFindings,
      diffs,
      batches,
    });
    await store.writePayload(batch.payload, content);
    // What the reviewer will actually read: summaries can make a payload far
    // smaller than the diff-based estimate the batch was sized with.
    batch.estTokens = estimateTokens(content);
  }
  await store.writeBatches(batches);

  return formatSummary({
    meta,
    files,
    batches,
    threadCount: scope.threads.length,
    credSource: scope.credentialSource,
    carried,
    ruleSources: rules.sources,
    unmatchableGlobs: backslashGlobs(rules),
    policies: scope.policies,
    builds: scope.builds,
    intent: scope.intent,
    guidance: guidanceRefs,
    configChanges,
    priorFindings,
    riskTier,
  });
}

function evidenceSummary(
  evidence: OptionalEvidence<{ status?: string; state?: string }> | undefined,
): string {
  if (!evidence) return "not applicable";
  if (!evidence.available) return `unavailable (${evidence.error ?? "request failed"})`;
  if (evidence.items.length === 0) return "none reported";
  const counts = new Map<string, number>();
  for (const item of evidence.items) {
    const state = (item.status ?? item.state ?? "unknown").toLowerCase();
    counts.set(state, (counts.get(state) ?? 0) + 1);
  }
  return [...counts].map(([state, count]) => `${state} x${count}`).join(", ");
}

interface SummaryInput {
  meta: RunMeta;
  files: ChangedFile[];
  batches: ReturnType<typeof buildBatches>;
  threadCount: number;
  credSource: string;
  carried: {
    kept: number;
    dropped: number;
    claimsCleared: number;
    inputChanges: InputPart[] | "unknown";
    keepUnchanged: boolean;
  };
  ruleSources: string[];
  unmatchableGlobs: string[];
  policies?: OptionalEvidence<PolicyEvaluation>;
  builds?: OptionalEvidence<PullRequestStatus>;
  intent?: ChangeIntent;
  guidance: GuidanceRef[];
  configChanges: string[];
  priorFindings: PriorFinding[];
  riskTier: RiskTier;
}

function formatSummary(input: SummaryInput): string {
  const { meta, files, batches, threadCount, credSource, carried, ruleSources, policies, builds } =
    input;
  const counts = { review: 0, "stat-only": 0, skip: 0 } as Record<string, number>;
  for (const f of files) counts[f.decision]++;

  const lines: string[] = [];
  if (meta.scope === "ado-pr") {
    lines.push(`PR ${meta.prId} · ${meta.title}`);
    lines.push(
      `${meta.sourceBranch} -> ${meta.targetBranch} · ${meta.status}${meta.isDraft ? " (draft)" : ""}`,
    );
    lines.push(
      `iteration ${meta.iterationId}${meta.compareTo !== undefined ? ` (since ${meta.compareTo})` : ""}` +
        ` · source ${meta.sourceSHA.slice(0, 10)} · base ${meta.baseSHA.slice(0, 10)} · auth ${credSource}`,
    );
  } else {
    lines.push(`${meta.scope} · ${meta.title}`);
    lines.push(
      `${meta.snapshot ? "snapshot" : "source"} ${meta.sourceSHA.slice(0, 10)} · base ${meta.baseSHA.slice(0, 10)} · ` +
        meta.repoRoot,
    );
    if (meta.snapshot) {
      lines.push(
        "  the working tree was captured now; this review reads that capture, and edits made after " +
          "it are not part of it",
      );
      if (meta.snapshot.omitted.length > 0) {
        lines.push(
          `  not captured (untracked, over ${SNAPSHOT_FILE_LIMIT / 1024 / 1024} MiB): ` +
            meta.snapshot.omitted.slice(0, 5).join(", ") +
            (meta.snapshot.omitted.length > 5 ? `, … ${meta.snapshot.omitted.length - 5} more` : ""),
        );
      }
    }
  }
  lines.push(
    `files ${files.length}: review ${counts.review}, stat-only ${counts["stat-only"]}, skipped ${counts.skip}` +
      (meta.scope === "ado-pr" ? ` · existing threads ${threadCount}` : ""),
  );

  const notReviewed = files.filter((f) => f.decision !== "review");
  if (notReviewed.length > 0) {
    const grouped = new Map<string, number>();
    for (const f of notReviewed) grouped.set(f.reason, (grouped.get(f.reason) ?? 0) + 1);
    lines.push(
      `  not reviewed: ${[...grouped].map(([reason, n]) => `${reason} x${n}`).join(", ")}` +
        ` (listed in files.json, must be reported in the summary)`,
    );
  }
  if (ruleSources.length > 0) {
    lines.push(`  rules: ${ruleSources.join(", ")}`);
  }
  for (const glob of input.unmatchableGlobs) {
    lines.push(`  WARNING: ${glob} contains a backslash and will not match; separate directories with "/"`);
  }
  lines.push(`  depth: ${meta.depth ?? "standard"}`);
  lines.push(
    `  risk tier: ${input.riskTier.tier} (${input.riskTier.approvers} human approver(s) suggested)` +
      (input.riskTier.reasons.length > 0 ? ` — ${input.riskTier.reasons.join("; ")}` : ""),
  );
  if (input.intent) {
    const items = input.intent.workItems;
    const parts = [
      {
        absent: undefined,
        empty: "empty description",
        template: "unfilled description template",
        text: "description",
      }[descriptionState(input.intent.description)],
      items ? `${items.length} work item(s)` : undefined,
      input.intent.workItemsError ? "work items unavailable" : undefined,
      input.intent.commits ? `${input.intent.commits.length} commit message(s)` : undefined,
      input.intent.requirements ? `requirements from ${input.intent.requirements.source}` : undefined,
    ].filter(Boolean);
    lines.push(`  intent: ${parts.join(", ") || "title only"} (intent.md)`);
    if (claimsCheckRequired(meta)) {
      lines.push(
        "  claims: check each concrete claim of the description against the code before finalize " +
          '({"claims": [...]} or {"noClaims": "reason"})',
      );
    }
  }
  if (input.guidance.length > 0) {
    lines.push(`  guidance: ${input.guidance.map((ref) => ref.path).join(", ")} (guidance.md, base revision)`);
  }
  if (input.configChanges.length > 0) {
    lines.push(
      `  WARNING: this change edits review configuration (${input.configChanges.join(", ")}); ` +
        "rules and guidance come from the base revision and binary status from file content, " +
        "so the edit cannot exempt this change from review. Review the edit itself as a finding candidate.",
    );
  }
  if (input.priorFindings.length > 0) {
    const open = input.priorFindings.filter((p) => isOpenThreadStatus(p.status));
    const gone = open.filter((p) => p.evidenceStillPresent === false).length;
    const replied = open.filter((p) => p.replies.length > 0).length;
    lines.push(
      `  prior prr findings: ${input.priorFindings.length} posted, ${open.length} open` +
        ` · ${gone} with evidence gone (fix candidates) · ${replied} with replies (prior-findings.json)`,
    );
  }
  if (meta.scope === "ado-pr") {
    lines.push(`  policies: ${evidenceSummary(policies)}`);
    lines.push(
      `  PR statuses/builds: ${
        !builds
          ? "not applicable"
          : builds.available
            ? summarizeStatuses(builds.items)
            : `unavailable (${builds.error ?? "request failed"})`
      }`,
    );
  }

  lines.push("");
  lines.push(`batches ${batches.length} (highest risk first):`);
  for (const batch of batches) {
    lines.push(
      `  b${String(batch.id).padStart(2, "0")} risk ${batch.risk} · ${batch.files.length} files · ` +
        `~${batch.estTokens} tok${batch.needsPlan ? " · plan" : ""} · ${batch.label}`,
    );
  }
  lines.push("");
  lines.push(`run dir: ${meta.runDir}`);
  const earlier = carried.kept + carried.dropped + carried.claimsCleared > 0;
  const changed = carried.inputChanges;
  if (earlier && (changed === "unknown" || changed.length > 0)) {
    const what =
      changed === "unknown"
        ? "the earlier pass did not record its review input"
        : `the review input changed since the earlier pass (${changed.join(", ")})`;
    lines.push(
      carried.keepUnchanged
        ? `WARNING: ${what}; --keep-unchanged kept verdicts whose own diff is unchanged. ` +
            "Check that the other changes do not affect those files."
        : `${what}: earlier verdicts no longer apply, so review every file again ` +
            "(--keep-unchanged keeps verdicts whose own diff is unchanged)",
    );
  }
  if (carried.kept > 0) {
    lines.push(
      `carried over: ${carried.kept} verdict(s) from an earlier pass whose diff is unchanged ` +
        `(re-run with --reset to start clean)`,
    );
  }
  if (carried.dropped > 0) {
    lines.push(
      `discarded: ${carried.dropped} earlier verdict(s); review those files again`,
    );
  }
  if (carried.claimsCleared > 0) {
    lines.push(`discarded: ${carried.claimsCleared} checked claim record(s); check the description again`);
  }
  lines.push(`next: read ${meta.runDir}/payload/b01.md`);
  return lines.join("\n");
}

/** Reads the run.json an earlier pass left in this run directory, if any. */
async function readPreviousMeta(runDir: string): Promise<RunMeta | undefined> {
  const path = join(runDir, "run.json");
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(await readFile(path, "utf8")) as RunMeta;
  } catch {
    // An unreadable earlier run records no identity, so it compares as unknown.
    return {} as RunMeta;
  }
}
