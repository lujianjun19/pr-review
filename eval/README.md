# Review quality evaluation

The toolkit never judges code, so its tests cannot say how many real defects a review finds. This
directory provides the other half: small repositories with **seeded, known defects**, and a
deterministic scorer that compares a finished review with them. Use it to compare review depths,
models, host agents, or toolkit versions on the same terms. Nothing here calls a model; the review
itself is done by the host agent with the skill, exactly as on real code.

## Cases

Each directory under `cases/` is one change:

| Path | Content |
|---|---|
| `case.json` | `name`, `intent` (the commit message under review), optional `description`, `delete` (paths the change removes), and `defects` |
| `base/` | the tree before the change, committed on `main` |
| `head/` | files the change adds or replaces, committed on `feature` |

A defect names its file and either a verbatim `evidence` excerpt at the head revision (preferred:
it survives edits to the case) or `startLine`/`endLine`:

```json
{ "id": "D1", "path": "src/listing.ts", "evidence": "for (let page = 2; page < first.pageCount; page++) {",
  "severity": "high", "category": "bug", "description": "The loop bound excludes the last page." }
```

`clean-refactor` and `inclusive-range` have no defects: every finding there is a false positive.
`csv-trim-contract` needs a second changed file to see the defect, and `key-validation-claim`
tests a description claim the code only partly keeps. Keep cases small,
neutral and synthetic (pagination, caching, parsing, concurrency primitives), with one or two
defects each, and give every defect a description a reviewer would agree with. A case's tests may
pass while the defect is present; that is realistic.

## Running one case

```bash
node bin/prr.mjs eval setup eval/cases/pagination-last-page /tmp/case-pagination
cd /tmp/case-pagination
# Review with the skill as usual, starting from: prr prepare --branch main
#   ... note, challenge, finalize ...
node <skill>/bin/prr.mjs eval score --truth <skill>/eval/cases/pagination-last-page/case.json
```

Setup uses fixed identities and dates, so a case always produces the same commits. The review must
not see `case.json`: give the reviewer the repository only.

## Scoring

`prr eval score` reads the finalized run (it refuses a run with findings finalize has not processed)
and pairs **reported** findings, the verified ones that would reach the author, with defects: same
file, line ranges overlapping within `--tolerance` lines (default 3), closest pairs first, one
finding per defect.

- **TP** — a reported finding paired with a defect.
- **FP** — a reported finding near no defect.
- **Duplicate hit** — a second reported finding about an already paired defect; counted as neither.
- **Missed** — a defect with no reported finding, explained by where the closest finding about it
  went: refuted by the challenge, held as an Open Question, suppressed, marked duplicate, retracted,
  not publishable, or not found at all.

It prints precision, recall, F1, and recall counting Open Questions as found, plus severity
disagreements. Wording and category are not part of a match: a finding at the defect's location is
taken to be about it, which makes scores comparable but slightly generous.

To score several runs, write a manifest (paths relative to it) and get a micro-averaged total:

```json
{ "cases": [
  { "truth": "eval/cases/pagination-last-page/case.json", "dir": "/path/to/run-dir", "label": "model and host" },
  { "truth": "eval/cases/cache-key/case.json", "dir": "/path/to/another-run-dir" }
] }
```

Every scored case reports the toolkit version and depth recorded by its run. The toolkit cannot know
which model or host reviewed, so put that in the optional `label`.

```bash
node bin/prr.mjs eval score --manifest manifest.json [--format json]
```

## Reading the numbers

The corpus is small, so differences of one or two defects are noise; repeat runs before drawing
conclusions. Record any published result with the model, host, depth, toolkit version, and the exact
manifest. "Refuted by the challenge" misses are the signal to watch when changing the challenge
rules; "not found" misses point at the review itself.
