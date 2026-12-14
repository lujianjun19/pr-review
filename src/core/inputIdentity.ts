/**
 * Identity of everything a review's verdicts were recorded against.
 *
 * A file's verdict depends on more than that file's own diff: on the other
 * changed files it was read next to (an interface and its callers), on the
 * stated intent it was checked against, on the project rules and guidance, and
 * on the depth it was reviewed at. Re-running `prepare` on the same run
 * directory resumes the earlier pass, so it must be able to tell whether that
 * pass still describes the review it is about to continue. Each part is hashed
 * separately so the summary can say which one moved.
 */
import { createHash } from "node:crypto";
import type { ResolvedRules } from "./rules.ts";
import type { ChangedFile, ReviewDepth } from "../types.ts";

export const INPUT_PARTS = ["revisions", "changes", "rules", "guidance", "intent", "depth"] as const;
export type InputPart = (typeof INPUT_PARTS)[number];

export interface InputIdentity {
  version: 1;
  digest: string;
  parts: Record<InputPart, string>;
}

/**
 * Hashes a sequence of fields without ambiguity.
 *
 * Each field is prefixed with its length, so ["ab", "c"] and ["a", "bc"] can
 * never produce the same digest.
 */
export function hashFields(fields: string[]): string {
  const hash = createHash("sha256");
  for (const field of fields) {
    const bytes = Buffer.from(field, "utf8");
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(bytes.length));
    hash.update(length);
    hash.update(bytes);
  }
  return hash.digest("hex");
}

export interface IdentityInput {
  scope: string;
  baseSHA: string;
  sourceSHA: string;
  compareTo?: number;
  files: ChangedFile[];
  rules: ResolvedRules;
  guidance: { path: string; content: string }[];
  intent?: string;
  depth: ReviewDepth;
}

/**
 * Computes the identity of one prepared review.
 *
 * Every changed file counts, including deletions and files not sent for
 * review: removing a file can break the code another file's verdict vouched
 * for, even though the removed file itself gets no verdict. Rule source paths
 * are left out on purpose; what the rules say is what shapes the review.
 */
export function computeInputIdentity(input: IdentityInput): InputIdentity {
  const files = [...input.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const changes = files.flatMap((f) => [
    f.path,
    f.oldPath ?? "",
    f.status,
    f.decision,
    f.reason,
    // Files without a diff identity (not reviewed) still count by their size.
    f.diffHash ?? `${f.adds}+${f.dels}-${f.binary ? "binary" : "text"}`,
  ]);
  const rules = JSON.stringify({
    entries: input.rules.entries,
    exclude: input.rules.exclude,
    alwaysHuman: input.rules.alwaysHuman,
    riskPaths: input.rules.riskPaths,
    maxLowFindings: input.rules.maxLowFindings ?? null,
  });
  const guidance = [...input.guidance]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .flatMap((g) => [g.path, g.content]);
  const parts: Record<InputPart, string> = {
    // A working tree's snapshot changes with its content, which "changes"
    // already names; only HEAD identifies its revision.
    revisions: hashFields([
      input.scope,
      input.baseSHA,
      input.scope === "working-tree" ? "" : input.sourceSHA,
      String(input.compareTo ?? ""),
    ]),
    changes: hashFields(changes),
    rules: hashFields([rules]),
    guidance: hashFields(guidance),
    intent: hashFields([input.intent ?? ""]),
    depth: hashFields([input.depth]),
  };
  return {
    version: 1,
    digest: hashFields(INPUT_PARTS.flatMap((part) => [part, parts[part]])),
    parts,
  };
}

/**
 * Names the parts of the review input that differ from an earlier pass.
 *
 * An earlier pass without a recorded identity, or with an identity of another
 * version, cannot be compared: it is reported as unknown, which callers treat
 * as changed.
 */
export function changedInputParts(
  previous: InputIdentity | undefined,
  current: InputIdentity,
): InputPart[] | "unknown" {
  if (!previous || previous.version !== current.version || !previous.parts) return "unknown";
  if (previous.digest === current.digest) return [];
  return INPUT_PARTS.filter((part) => previous.parts[part] !== current.parts[part]);
}
