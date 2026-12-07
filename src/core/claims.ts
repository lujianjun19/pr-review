/**
 * Concrete claims of a change's description, checked one by one.
 *
 * Authors describe what a change does in specific terms: "the value is
 * guarded", "this module is the single source of truth", "behaviour is
 * unchanged". Each is a testable statement about the code. Reviewing against the
 * description as a whole tends to accept a claim the code keeps only in part,
 * and that shortfall is exactly what the author believes is not there. The
 * toolkit cannot judge a claim, but it can make sure every one was settled,
 * anchored to the author's words and to the code.
 */

import { createHash } from "node:crypto";
import type { ClaimLedger, ClaimStatus, DescriptionClaim, RunMeta } from "../types.ts";

export const CLAIM_STATUSES: ClaimStatus[] = ["holds", "partial", "contradicted", "unverifiable"];

/**
 * Whether finalize requires the description's claims to be checked.
 *
 * Only when the author wrote something about the change, and not in a quick
 * review. A review limited to the changes since an earlier iteration is not
 * gated either: the description's claims were settled in the earlier review,
 * and the new changes are judged against the earlier findings instead.
 */
export function claimsCheckRequired(
  meta: Pick<RunMeta, "intentClaims" | "depth" | "compareTo">,
): boolean {
  return meta.intentClaims === true && meta.depth !== "quick" && meta.compareTo === undefined;
}

/** Collapses whitespace so two quotes of the same text compare equal. */
export function normalizeQuote(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Stable identity of a claim, from its wording, so re-recording it replaces the earlier record. */
export function claimId(quote: string): string {
  return createHash("sha1").update(normalizeQuote(quote).toLowerCase()).digest("hex").slice(0, 12);
}

export function claimCounts(ledger: ClaimLedger): Record<ClaimStatus, number> {
  const counts: Record<ClaimStatus, number> = { holds: 0, partial: 0, contradicted: 0, unverifiable: 0 };
  for (const claim of ledger.claims) counts[claim.status]++;
  return counts;
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0].trim().slice(0, 160);
}

function renderClaim(claim: DescriptionClaim): string {
  const parts = [`- **${claim.status}** — “${normalizeQuote(claim.quote)}” — ${claim.detail}`];
  if (claim.evidence) parts.push(` (\`${claim.evidence.path}\`: \`${firstLine(claim.evidence.text)}\`)`);
  if (claim.finding) parts.push(` → finding ${claim.finding}`);
  if (claim.question) parts.push(` → open question`);
  return parts.join("");
}

/**
 * Renders the claims section of the report.
 *
 * Shortfalls come first, then claims that could not be checked here (they
 * belong to the validation gaps), then the ones that hold. Questions raised by
 * a claim are repeated in their own section so they reach Open Questions.
 */
export function renderClaims(ledger: ClaimLedger): string[] {
  const sections: string[] = [];
  if (ledger.claims.length > 0) {
    const order: ClaimStatus[] = ["contradicted", "partial", "unverifiable", "holds"];
    const sorted = [...ledger.claims].sort(
      (a, b) => order.indexOf(a.status) - order.indexOf(b.status) || a.quote.localeCompare(b.quote),
    );
    sections.push(
      "#### Description claims checked (summarize in the Summary; unverifiable ones are validation gaps)\n\n" +
        sorted.map(renderClaim).join("\n"),
    );
  } else if (ledger.none) {
    sections.push(`#### Description claims\n\n_No concrete, checkable claim: ${ledger.none.reason}_`);
  }
  const questions = ledger.claims.filter((claim) => claim.question);
  if (questions.length > 0) {
    sections.push(
      "#### For Open Questions (description claims)\n\n" +
        questions
          .map((claim) => `- “${normalizeQuote(claim.quote)}” (${claim.status}): ${claim.question}`)
          .join("\n"),
    );
  }
  return sections;
}
