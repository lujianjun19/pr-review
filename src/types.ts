/**
 * Shared data contracts.
 *
 * These types are the stable interface between the deterministic toolkit and
 * the reviewing agent. Everything written into the run directory conforms to
 * one of them, so a change here is a breaking change for SKILL.md as well.
 */
import type { InputIdentity } from "./core/inputIdentity.ts";
import type { WorktreeSnapshot } from "./core/snapshot.ts";

export type FileDecision = "review" | "stat-only" | "skip";

/** What the run is comparing: a pull request, a branch, or uncommitted work. */
export type ReviewScope = "ado-pr" | "branch" | "working-tree";

export type FileCategory =
  | "source"
  | "test"
  | "config"
  | "docs"
  | "generated"
  | "lock"
  | "binary"
  | "secret"
  | "unknown";

export type ChangeStatus = "add" | "edit" | "delete" | "rename";

/** One changed file with its pre-dispatch decision. Produced by triage. */
export interface ChangedFile {
  /** Repository-relative path, no leading slash. Post-rename path when renamed. */
  path: string;
  /** Pre-rename path, only set for renames. */
  oldPath?: string;
  status: ChangeStatus;
  adds: number;
  dels: number;
  binary: boolean;
  category: FileCategory;
  decision: FileDecision;
  /** Machine-readable justification for the decision, e.g. "lock-file". */
  reason: string;
  /** Risk score, higher is reviewed earlier. */
  risk: number;
  /** Estimated tokens of this file's diff. */
  tokens: number;
  /** Azure DevOps change tracking id, required to anchor comments across iterations. */
  changeTrackingId?: number;
  /** Per-path review checklist resolved from the rule layers. */
  rules?: string[];
  /** Lowest severity worth reporting for this path, from the matching rule. */
  minSeverity?: Severity;
  /** Risk labels matched from the path, e.g. "security" or "contract". */
  signals?: string[];
  /**
   * Identity of the diff written into the payload, for reviewable files.
   * A verdict counts only while it was recorded against this same diff.
   */
  diffHash?: string;
}

/** A risk-ordered group of files reviewed together in one pass. */
export interface Batch {
  id: number;
  label: string;
  files: string[];
  /** Diff-based estimate while batching; the rendered payload's size once prepare has written it. */
  estTokens: number;
  risk: number;
  /** True when the batch is large enough to deserve an explicit risk plan first. */
  needsPlan: boolean;
  payload: string;
}

/** How thorough a review run is. Changes batching, planning and the challenge gate. */
export type ReviewDepth = "quick" | "standard" | "deep";

/** Pull-request-level risk classification, advisory only. */
export interface RiskTier {
  tier: "low" | "standard" | "high";
  /** Suggested number of human approvers. Never acted on by the toolkit. */
  approvers: 0 | 1 | 2;
  reasons: string[];
}

/** Normalized existing review thread. */
export interface ReviewThread {
  id: number;
  path?: string;
  line?: number;
  status: string;
  isDeleted: boolean;
  /** True when every comment author looks like a bot or service identity. */
  isBot: boolean;
  comments: { author: string; type: string; body: string }[];
}

/** Immutable identity of one review run. */
export interface RunMeta {
  toolVersion: string;
  createdAt: string;
  scope: ReviewScope;
  /** Azure DevOps coordinates. Absent for local scopes. */
  org?: string;
  project?: string;
  projectId?: string;
  repo: string;
  repoId?: string;
  prId?: number;
  title: string;
  author?: string;
  isDraft?: boolean;
  status?: string;
  sourceBranch: string;
  targetBranch: string;
  /** Iteration reviewed. Latest unless --iteration was given. Azure DevOps only. */
  iterationId?: number;
  /** When set, only changes since this iteration are in scope. */
  compareTo?: number;
  /**
   * Revision under review. For a working-tree review, the tree of its captured
   * snapshot; the WORKTREE sentinel in runs prepared before snapshots existed.
   */
  sourceSHA: string;
  targetSHA: string;
  /** Merge base. Taken from the iteration's commonRefCommit for a pull request. */
  baseSHA: string;
  repoRoot: string;
  webUrl?: string;
  runDir: string;
  /** Rule files that contributed to this run, highest priority first. */
  ruleSources?: string[];
  /** Review depth. Absent in runs prepared before depth existed; treated as standard. */
  depth?: ReviewDepth;
  /** Caps that shape what finalize publishes. */
  limits?: { maxLowFindings?: number };
  riskTier?: RiskTier;
  /** Repository guidance files read from the base revision. */
  guidanceFiles?: string[];
  /**
   * True when the description or the commit messages carry author-written text,
   * whose concrete claims finalize then requires to be checked. Absent in runs
   * prepared before the claims check existed, which are never gated on it.
   */
  intentClaims?: boolean;
  /**
   * Identity of the review input the verdicts are recorded against. Absent in
   * runs prepared before it existed, which a later prepare treats as changed.
   */
  inputIdentity?: InputIdentity;
  /** The captured working tree a working-tree review reads. */
  snapshot?: WorktreeSnapshot;
}

export type Severity = "critical" | "high" | "medium" | "low";

export type FindingStatus =
  | "candidate"
  | "verified"
  | "unverified"
  | "unlocated"
  | "duplicate"
  /** A human determined the underlying claim was wrong, independent of whether
   * the evidence text resolves. Terminal: verify must never overturn it. */
  | "retracted"
  /** An independent challenge could not confirm the claim. Belongs in Open Questions. */
  | "unconfirmed"
  /** Real and verified, but below a path threshold or over a cap. Recomputed by finalize. */
  | "suppressed";

/**
 * How a claim about a dependency's API surface was checked.
 *
 * A grep over vendored, bundled, or minified code proves nothing about an API:
 * formatting, re-exports and build output all defeat it. Claims of the form
 * "this method does not exist" therefore carry a heavier burden of proof than
 * claims about the changed code itself, which `evidence` already anchors.
 */
export type VerificationMethod =
  /** Runtime introspection, e.g. `typeof client.method`. */
  | "runtime"
  /** The repository's own tests exercised the path. */
  | "test-run"
  /** Published type declarations or official API documentation. */
  | "declaration";

export interface FindingVerification {
  method: VerificationMethod;
  /** The command run or the source consulted. */
  detail: string;
}

export type ChallengeOutcome = "confirmed" | "refuted" | "uncertain";

/**
 * Result of an independent attempt to disprove a finding.
 *
 * Evidence verification proves the quoted code exists; it cannot prove the
 * claim about it. A second reader with fresh context, asked to refute rather
 * than to agree, is the cheapest available check on the claim itself.
 */
export interface FindingChallenge {
  outcome: ChallengeOutcome;
  /** What the challenger checked and why it agrees or disagrees. */
  detail: string;
  /** Who challenged, e.g. "subagent" or "self". */
  by: string;
  at: string;
  /**
   * Code that contradicts the claim, required for a refutation and verified to
   * exist. `path` is a file at the source revision, or `intent.md`.
   */
  evidence?: { path: string; text: string };
  /**
   * Set when a refutation was held as uncertain because the finding is about a
   * protected subject; see core/protectedSubjects.ts.
   */
  heldFrom?: "refuted";
  protectedSubject?: string;
}

/** How a concrete claim in the change's description compares with the code. */
export type ClaimStatus = "holds" | "partial" | "contradicted" | "unverifiable";

/**
 * A concrete statement the author makes about the change ("X is guarded",
 * "Y is the single source of truth", "Z is unchanged"), checked against the code.
 *
 * Reading a change against its description as a whole tends to stop at "it
 * looks like it does that". A claim the code keeps only in part is an intent
 * defect that such a reading misses, so each claim is recorded and settled on
 * its own, anchored to the author's words and to the code.
 */
export interface DescriptionClaim {
  id: string;
  /** The claim as the author wrote it, verbatim from intent.md. */
  quote: string;
  status: ClaimStatus;
  /** What was checked; for a partial or contradicted claim, where it falls short. */
  detail: string;
  /** Code that keeps or breaks the claim, verified to exist at the source revision. */
  evidence?: { path: string; text: string };
  /** Finding that reports the shortfall of a partial or contradicted claim. */
  finding?: string;
  /** Open question, when the shortfall is not a confirmed defect. */
  question?: string;
  by: string;
  at: string;
}

/** Every description claim checked in a run, keyed by the claim's wording. */
export interface ClaimLedger {
  claims: DescriptionClaim[];
  /** Set when the reviewer found no concrete, checkable claim, with the reason. */
  none?: { reason: string; at: string };
}

/** One review finding. Free-form prose is confined to problem/fix. */
export interface Finding {
  id: string;
  path: string;
  line?: number;
  endLine?: number;
  severity: Severity;
  category: string;
  problem: string;
  /** Verbatim excerpt from the source revision. Used to resolve the line. */
  evidence: string;
  fix: string;
  fixedCode?: string;
  status: FindingStatus;
  /** Required when the finding asserts something about a dependency's API. */
  verification?: FindingVerification;
  /** Existing thread id when this finding duplicates one. */
  dupOfThread?: number;
  /** Id of the finding of the same run this one duplicates. */
  dupOfFinding?: string;
  /** True when the defect exists in the base revision and was not introduced by this change. */
  preExisting?: boolean;
  /** Why the reviewer flagged it: the reasoning chain, shown collapsed in posted comments. */
  rationale?: string;
  challenge?: FindingChallenge;
  /** Why finalize suppressed it. Set only while status is "suppressed". */
  suppressedReason?: string;
  /** Why it was retracted, when a challenge refuted it. */
  retractReason?: string;
  batch?: number;
  createdAt: string;
}

export type VerdictValue = "clean" | "findings" | "cross-batch";

export interface FileVerdict {
  path: string;
  batch: number;
  verdict: VerdictValue;
  note?: string;
  /** Diff identity the verdict was recorded against; see ChangedFile.diffHash. */
  diffHash?: string;
  at: string;
}

export interface ValidationRecord {
  command: string[];
  cwd: string;
  sourceSHA: string;
  /**
   * The code the command actually ran on. Absent in records written before it
   * was captured.
   */
  checkout?: {
    at: "checkout" | "source";
    head?: string;
    dirty: boolean;
    /** Whether that code is the reviewed revision; otherwise the result is no evidence about it. */
    matchesSource: boolean;
  };
  /** Credential variables removed from the command's environment (names only). */
  withheldEnv?: string[];
  startedAt: string;
  durationMs: number;
  exitCode: number;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}

/** Payload accepted by `prr note --file`. */
export interface NoteInput {
  batch?: number;
  verdicts?: { path: string; verdict: VerdictValue; note?: string }[];
  findings?: Partial<Finding>[];
  /** Finding ids to mark retracted: the underlying claim was wrong. Terminal. */
  retract?: string[];
  /**
   * Independent challenge results keyed by finding id. A refutation must quote
   * the contradicting code in `evidence`, from `path` (default: the finding's
   * file).
   */
  challenges?: {
    id: string;
    outcome: ChallengeOutcome;
    detail: string;
    by?: string;
    evidence?: string;
    path?: string;
  }[];
  /**
   * Findings that an existing thread (`thread`) or another finding of this run
   * (`of`) already covers. Terminal.
   */
  duplicates?: { id: string; thread?: number; of?: string }[];
  /** Severity corrections for recorded findings; the fingerprint does not depend on severity. */
  reclassify?: { id: string; severity: Severity }[];
  /**
   * Concrete claims from the description, checked against the code. `quote` must
   * appear in intent.md; `evidence` must exist in `path` at the source revision.
   * A claim that holds needs evidence; a partial or contradicted one needs a
   * `finding` id or an open `question`.
   */
  claims?: {
    quote: string;
    status: ClaimStatus;
    detail: string;
    evidence?: string;
    path?: string;
    finding?: string;
    question?: string;
    by?: string;
  }[];
  /** Why the description makes no concrete, checkable claim about the change. */
  noClaims?: string;
}

/**
 * A finding posted by an earlier prr run, recognized from its hidden marker.
 *
 * Run directories are keyed by revision, so a new push starts a fresh run with
 * no memory of what was posted. The marker inside each posted comment is what
 * carries that memory across iterations.
 */
export interface PriorFinding {
  threadId: number;
  findingId: string;
  path?: string;
  /** Where the file lives now, when it moved since the thread was posted. */
  currentPath?: string;
  line?: number;
  /** Thread status at prepare time, e.g. "active" or "fixed". */
  status: string;
  severity?: Severity;
  evidence?: string;
  /** Whether the quoted evidence still exists at the new source revision. */
  evidenceStillPresent: boolean | null;
  /** Comments after the finding itself: author replies and follow-ups. */
  replies: { author: string; body: string }[];
}

/** Machine-readable outcome written by finalize and embedded in the posted summary. */
export interface ReviewResult {
  tool: "prr";
  version: string;
  scope: ReviewScope;
  prId?: number;
  iterationId?: number;
  sourceSHA: string;
  /**
   * Paths of a working-tree review that changed after its snapshot was taken.
   * The review describes the snapshot; these edits are not part of it.
   */
  changedSinceSnapshot?: string[];
  depth: ReviewDepth;
  ok: boolean;
  coverage: { covered: number; total: number };
  /** Changed files that were not reviewed line by line (skipped or stat-only). */
  notReviewed?: number;
  counts: {
    critical: number;
    high: number;
    medium: number;
    low: number;
    preExisting: number;
    suppressed: number;
    unconfirmed: number;
    notPublishable: number;
    duplicate: number;
    retracted: number;
  };
  /** Verified, non-pre-existing Critical/High/Medium findings. */
  blocking: number;
  suggestedVerdict: "approve" | "request-changes" | "needs-clarification" | "incomplete";
  riskTier?: RiskTier;
  /** Description claims checked, by outcome. Absent when none were recorded. */
  claims?: Record<ClaimStatus, number>;
}
