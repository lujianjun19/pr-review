/**
 * Finding subjects a challenge cannot retract on its own.
 *
 * A challenger is a model too, and the two ways it can be wrong do not cost the
 * same: a wrong finding that survives costs the author a few seconds, while a
 * correct finding that is retracted disappears without anyone learning it
 * existed. On these subjects a refutation is least trustworthy, often resting
 * on confidence about how a runtime, compiler or caller behaves, and a missed
 * defect is most expensive. A refutation of one is therefore held as uncertain
 * and the finding goes to Open Questions, where a human decides.
 *
 * Matching is on technical vocabulary only and errs towards protection: a false
 * match only routes a finding to Open Questions instead of discarding it.
 */
const PROTECTED_SUBJECTS: { subject: string; pattern: RegExp }[] = [
  {
    subject: "memory safety",
    pattern:
      /\b(buffer (overflow|overrun|length|size)|overflows?|underflows?|out[- ]of[- ](bounds|range)|off[- ]by[- ]one|use[- ]after[- ]free|double[- ]free|null(ptr)?( pointer)? dereference|dangling|memory leak|allocation size)\b/i,
  },
  {
    subject: "concurrency",
    pattern:
      /\b(race condition|data race|races?|racy|deadlocks?|livelocks?|mutex(es)?|locks?|locking|atomic(ally|ity)?|concurren(t|cy)|thread[- ]safe(ty)?|synchroni[sz](e|ed|ation)|reentran(t|cy))\b/i,
  },
  {
    subject: "declaration consistency",
    pattern:
      /\b(declaration (does not|doesn't) match|mismatched declaration|declaration mismatch|missing extern|linkage)\b/i,
  },
  {
    subject: "behaviour or compatibility change",
    pattern:
      /\b(backwards?[- ]compat\w*|breaking change|(in)?compatib\w*|no longer|wire format|serialized format|public (api|contract)|default (value )?(changed|changes)|changed default|error path)\b/i,
  },
  {
    subject: "unused parameter",
    pattern: /\b(unused (parameter|argument)|(parameter|argument) is (never used|ignored))\b/i,
  },
];

/** Returns the protected subject a finding is about, if any. */
export function protectedSubject(finding: { problem: string; category: string }): string | undefined {
  const text = `${finding.category}\n${finding.problem}`;
  return PROTECTED_SUBJECTS.find((entry) => entry.pattern.test(text))?.subject;
}
