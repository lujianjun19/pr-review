# pr-review

[简体中文](README.zh-CN.md)

An agent skill for reviewing Azure DevOps pull requests, branches and uncommitted work, backed by
`prr` — a deterministic toolkit that does the mechanical work so the model only does the judging.

The model never counts diff lines, never tracks which files it has read, and never hand-builds a REST
payload. Those are settled in code, once.

## Scopes

| Command | Compares |
|---|---|
| `prr prepare <pr-url\|id>` | The pull request's latest iteration against its merge base, from the Azure DevOps API |
| `prr prepare --branch <ref>` | The current branch against its merge base with `<ref>` |
| `prr prepare --working-tree` | Uncommitted and untracked work against HEAD |

Only the pull request scope can post comments; the others end at the report.

## What the toolkit does

| Step | Command | Guarantee |
|---|---|---|
| Pin and triage | `prr prepare` | Iteration SHAs come from the Azure DevOps API, not from branch names. A working tree is captured once into a private snapshot (the user's index and object store are untouched). Every changed file gets a decision and a reason; PR policies/statuses are captured when available, statuses reduced to the latest state of each check. Git output is independent of the user's git configuration (colour, diff prefixes, textconv, external diff), and a file is binary only by content, so a `.gitattributes` line cannot hide source from review. |
| Context | (part of `prepare`) | `intent.md` (title, description, linked work items; commit messages for a branch; requirements from `--intent-file`; an unfilled description template is flagged, not repeated), `guidance.md` (`AGENTS.md`, `CLAUDE.md`, `REVIEW.md`, Copilot instruction files governing the changed paths) and a suggested risk tier (0/1/2 human approvers). Rules and guidance are read from the **base** revision, so a change cannot rewrite its own review. |
| Re-review | (part of `prepare`) | Threads posted by earlier runs are recognized (`prior-findings.json`) with their replies and whether their quoted evidence still exists, following a renamed file to its new path. Preparing the same revision again resumes the earlier pass only while the review input (changed files, intent, rules, guidance, depth) is unchanged; otherwise it names what changed and discards earlier verdicts and checked claims (`--keep-unchanged` keeps verdicts whose own diff is unchanged). |
| Batch | (part of `prepare`) | Risk-ordered batches; an implementation and its tests land together; duplicate multi-target generated outputs collapse to one representative; hard file and token caps. |
| Read | `payload/bNN.md` | Every diff line is labelled with its real line number in the source revision. A large JSON change is shown as a key-order-insensitive structural summary (OpenAPI: operations, parameters, schemas) instead of its line diff. |
| Look further | `prr context`, `prr grep`, `prr diff` | Reads and searches the reviewed revision (or the base with `--rev base`), which works even when the repository has no checkout. Each payload lists the other changed files; `prr diff` shows any of their changes. All are capped, in lines and characters; a search shows a long line around its match, and `--column` reads on from any column. A failed search is an error, never "no match". |
| Challenge | `prr note` (`challenges`) | Blocking findings must survive an independent attempt to refute them. A refutation must quote existing code that contradicts the claim; refuted findings are retracted and listed in the report, uncertain ones become Open Questions, and refutations of protected subjects (memory safety, concurrency, compatibility, ...) are held as uncertain. |
| Claims | `prr note` (`claims`) | Every concrete claim of the description ("X is guarded", "Y is unchanged") is settled against the code as `holds`, `partial`, `contradicted` or `unverifiable`. The quote must be the author's own words in `intent.md`; a claim that holds must cite existing code, one that falls short must lead to a finding or an open question. |
| Verify | `prr finalize` | A finding whose evidence is not in the source revision is rejected. Lines are resolved from the evidence, across blank lines. Findings of one run on the same lines are shortlisted as possible duplicates. Path thresholds and caps are applied. Coverage, challenges and the description's claims are enforced; a verdict counts only for the exact diff it was recorded against, and a working-tree review reads one captured snapshot, so later edits are listed, never mixed in. `result.json` holds counts and a suggested verdict. |
| Validate | `prr exec --record` | Runs one command without a shell, without credential variables in its environment, and with a timeout that stops the whole process tree. The record says whether it ran on the reviewed revision; `--at source` runs it in a temporary worktree at that revision. |
| Publish | `prr post` | Idempotent by fingerprint — also across iterations — and anchored with `changeTrackingId` so comments survive a new push. Stops when the pull request moved past the reviewed iteration, or when that cannot be confirmed (the check is retried, then blocks); exits non-zero and holds the summary back when a thread fails. Pre-existing defects are withheld unless asked for. `--resolve` closes earlier prr threads only, and keeps one open while the defect is still reported or quoted. |

## Requirements

- Node 18 or later, and git.
- A credential: `AZURE_DEVOPS_EXT_PAT` in the environment, otherwise `az login`.
- Run from inside a clone of the repository under review. Only the two pinned commits are fetched
  (a shallow clone stays shallow; a complete one stays complete), and your working tree is never
  touched.

## Install

Copy or symlink this directory into any skills location:

| Scope | Path |
|---|---|
| Project | `.github/skills/pr-review/` (also `.claude/skills/`, `.agents/skills/`) |
| Personal | `~/.copilot/skills/pr-review/` (also `~/.agents/skills/`, `~/.pi/agent/skills/`) |

```bash
ln -s "$PWD" ~/.copilot/skills/pr-review
```

`bin/prr.mjs` is committed and dependency-free, so there is no install step for users.

### VS Code: avoid approving every command

```jsonc
"chat.tools.terminal.enableAutoApprove": true,
"chat.tools.terminal.autoApprove": {
  "/\\bprr\\.mjs\\b/": true
}
```

## Usage

```bash
node bin/prr.mjs prepare https://dev.azure.com/org/project/_git/repo/pullrequest/123
node bin/prr.mjs prepare 123 --since 4      # only what changed since iteration 4
node bin/prr.mjs prepare 123 --depth deep   # quick | standard (default) | deep
node bin/prr.mjs prepare --branch main
node bin/prr.mjs prepare --working-tree
node bin/prr.mjs prepare --branch main --intent-file requirements.md   # review against requirements
node bin/prr.mjs prepare --working-tree --keep-unchanged   # resume: keep verdicts whose own diff is unchanged
node bin/prr.mjs grep createOrder --files-only
node bin/prr.mjs context --path src/api/pagination.ts --start 40
node bin/prr.mjs context --path src/api/pagination.ts --rev base   # before the change
node bin/prr.mjs context --path dist/bundle.js --start 1 --column 8001   # continue a long line
node bin/prr.mjs diff --path src/api/handler.ts                    # another changed file
node bin/prr.mjs rules check src/api/pagination.ts
node bin/prr.mjs note --file findings.json
node bin/prr.mjs note --batch 2 --all-clean --except src/app.ts=findings
node bin/prr.mjs exec --record --timeout 300 --at source -- npm test   # at the reviewed revision
node bin/prr.mjs finalize
node bin/prr.mjs finalize --format sarif > findings.sarif
node bin/prr.mjs finalize --format result   # result.json: counts and suggested verdict
node bin/prr.mjs post --dry-run
node bin/prr.mjs post --resolve 1234 --resolution fixed --dry-run
node bin/prr.mjs post --retract <finding-id> --dry-run
node bin/prr.mjs post --update-summary --summary corrected.md --dry-run
```

Run state lives in `~/.cache/pr-review/<key>/`, never inside the repository. Commands after
`prepare` require a run belonging to the current repository; use `--dir` explicitly outside it.
Optional Azure DevOps evidence is stored in `policies.json` and `builds.json`; recorded validation
commands are stored in `validations.jsonl`.

## Project rules

Per-path constraints on top of `reference/standards.md`, resolved from `--rule <path>`, then
`<repo>/.pr-review/rules.json`, then `~/.config/pr-review/rules.json`, then built-ins. The first
matching glob wins; `mergeBuiltin` keeps the built-in as well.

```json
{
  "rules": [
    { "path": "src/api/**", "rule": "Every endpoint validates its input at the boundary." },
    { "path": "**/migrations/**", "rule": "Every migration needs a down script.", "mergeBuiltin": true }
  ],
  "exclude": ["**/__fixtures__/**"]
}
```

Optional keys: `minSeverity` on a rule suppresses lower findings on matching paths (a rule may set
only a threshold); `maxLowFindings` caps how many Low findings one review publishes; `alwaysHuman`
lists paths that always lift the risk tier to at least one human approver; `riskPaths` raises the
review priority of areas the project considers critical. The toolkit is business-agnostic: built-in
risk signals cover technical categories only (security, contracts, concurrency, state), and any
business-specific priority is declared by the reviewed project in its own rules file. Entries sharing
a label count once; globs are case-sensitive.

```json
{
  "rules": [{ "path": "scripts/**", "minSeverity": "high" }],
  "maxLowFindings": 5,
  "alwaysHuman": ["infra/**", "**/auth/**"],
  "riskPaths": [
    { "path": "src/core/**", "weight": 3, "label": "core-logic" }
  ]
}
```

During a review the project file is read from the base revision; a change to it takes effect once
merged, and `prepare` warns when the change under review edits it. Check what applies to a file with
`prr rules check <path>` (`--rev <ref>` to read a revision). Globs separate directories with `/`;
`prepare` and `rules check` warn about a pattern written with a backslash, which matches nothing.

## Review depth

| Depth | Batches | Plan first | Challenge required for | Low findings |
|---|---|---|---|---|
| `quick` | large | very large changes only | nothing | suppressed |
| `standard` | default | ≥ 50 changed lines | Critical, High, Medium | reported |
| `deep` | small | always | every finding | reported |

## Findings, challenges and pre-existing defects

A finding may carry `rationale` (why it was flagged) and `preExisting: true` (the change did not
introduce it). Independent challenges, duplicates and severity corrections are recorded by id:

```json
{
  "challenges": [
    { "id": "<id>", "outcome": "confirmed", "detail": "what was checked", "by": "subagent" },
    { "id": "<id>", "outcome": "refuted", "detail": "why it is wrong", "evidence": "contradicting code", "path": "src/a.ts" }
  ],
  "duplicates": [{ "id": "<id>", "thread": 1234 }],
  "reclassify": [{ "id": "<id>", "severity": "medium" }]
}
```

A refutation's `evidence` must exist verbatim at the source revision (`path` defaults to the
finding's file; `intent.md` is accepted for a stated intent) and must not repeat the finding's own
quote. Refutations of protected subjects are held as uncertain, and refuted findings are listed in
the report rather than dropped silently.

Pre-existing findings are reported in their own section, never affect the verdict, and are posted
only with `--include-pre-existing`. Every posted comment ends with a `prr finding <id>` line, which is
how a later run recognizes its own threads; a posted summary ends with a generated `prr result:` line.

## Description claims

The author's description is checked claim by claim, not as a whole. `finalize` blocks at standard
and deep depth until every concrete claim is settled, whenever the author wrote a description or
commit messages (a `--since` re-review is not gated):

```json
{
  "claims": [
    { "quote": "negative zero is guarded", "status": "partial", "detail": "rows are not clamped", "finding": "<id>" },
    { "quote": "Totals use two decimals", "status": "holds", "detail": "checked", "evidence": "return roundTo(value, 2);", "path": "src/format.ts" }
  ]
}
```

`quote` must appear in `intent.md`; `evidence` must exist in `path` at the source revision. A
`partial` or `contradicted` claim needs a `finding` id or a `question`; `unverifiable` claims are
reported as validation gaps. Record `{"noClaims": "reason"}` when the description states nothing
checkable. `finalize --render` lists the checked claims, and `result.json` carries their counts. A
defect the change claims to fix is never pre-existing.

## Corrections and retractions

Evidence verification proves that quoted code exists; it cannot prove that a reviewer's claim about
it is correct. When a finding is wrong:

1. Mark it terminal in local state with `prr note --file retract.json`, where the JSON is
   `{ "retract": ["finding-id"] }`.
2. With explicit approval, run `prr post --retract <finding-id>` to append a correction and close the
   posted thread.
3. Re-render the summary and run `prr post --update-summary --summary corrected.md` so its counts and
   verdict no longer remain stale.

Claims about a dependency API require a finding-level `verification` object whose method is
`runtime`, `test-run`, or `declaration`. `prr note` rejects dependency-surface claims without it.

## Development

```bash
npm install
npm test          # unit tests plus the evaluation harness
npm run typecheck
npm run build     # regenerates bin/prr.mjs — commit the result
```

`bin/prr.mjs` is a build artifact that must stay in sync with `src/`.

### What the evaluation harness measures

`src/eval/harness.test.ts` builds a real git repository with a known change set and runs the
deterministic layer over it end to end: selection decisions, batch coverage and caps, implementation
and test co-location, line-number annotation against the actual revision, and evidence verification
(true evidence resolves, fabricated evidence is rejected, misfiled evidence is re-filed). The
working-tree scope is covered too, including untracked files.

It does **not** measure how many real defects a review finds. That depends on the model, and a
fixture cannot stand in for it.

### Measuring review quality

`eval/cases/` holds small repositories with seeded, known defects. `prr eval setup` turns a case into
a git repository to review with the skill; `prr eval score` compares the finalized run with the
case's defects and reports precision, recall, F1, and where each missed defect went (never found,
refuted by the challenge, held as an Open Question, suppressed). A manifest of several runs gives a
micro-averaged total. The scorer is deterministic and calls no model; see `eval/README.md`.

## Design

`docs/improvement-plan.md` records why each piece is code rather than prose, and what was
deliberately left to the model.

## Repository guidance

- `AGENTS.md` — instructions for coding agents and public-safe repository hygiene
- `CONTRIBUTING.md` — development, testing, and contribution workflow
- `reference/standards.md` — semantic review standards used by the skill

This repository is intended to be distributable. Keep examples synthetic: do not commit private
organization names, real repository or pull request URLs, production source, names of real people,
local absolute paths, credentials, or customer data.

Before every commit, run `npm run check:public`. With `git config core.hooksPath .githooks`, the
pre-commit hook scans the staged content automatically. Private names to block live in
`~/.config/pr-review/private-terms.txt`, never in the repository (see `CONTRIBUTING.md`).
