import { test } from "node:test";
import assert from "node:assert/strict";
import { latestStatuses, summarizeStatuses, type StatusRecord } from "./checks.ts";
import { authoredText, descriptionState, renderIntent } from "./intent.ts";

const status = (
  name: string,
  state: string,
  at: string,
  overrides: Partial<StatusRecord> = {},
): StatusRecord => ({ state, context: { genre: "ci", name }, creationDate: at, ...overrides });

test("status checks: only the latest status of each check counts", () => {
  const history = [
    status("build", "pending", "2026-01-01T10:00:00Z"),
    status("build", "failed", "2026-01-01T10:10:00Z"),
    status("build", "pending", "2026-01-01T11:00:00Z"),
    status("build", "succeeded", "2026-01-01T11:20:00Z"),
    status("lint", "succeeded", "2026-01-01T10:05:00Z"),
    status("deploy-preview", "pending", "2026-01-01T09:00:00Z"),
    status("deploy-preview", "error", "2026-01-01T09:30:00Z"),
  ];
  const latest = latestStatuses(history);
  assert.deepEqual(
    latest.map((s) => [s.context?.name, s.state]).sort(),
    [["build", "succeeded"], ["deploy-preview", "error"], ["lint", "succeeded"]],
  );
  assert.equal(
    summarizeStatuses(history),
    "succeeded x2, error x1 across 3 check(s) (latest of 7 status updates) · ci/deploy-preview error",
  );
  assert.equal(summarizeStatuses([]), "none reported");
});

test("status checks: updatedDate wins over creationDate, then the higher id breaks a tie", () => {
  const updated = latestStatuses([
    status("build", "failed", "2026-01-01T12:00:00Z"),
    status("build", "succeeded", "2026-01-01T11:00:00Z", { updatedDate: "2026-01-01T13:00:00Z" }),
  ]);
  assert.equal(updated[0].state, "succeeded");
  const tie = latestStatuses([
    status("build", "failed", "2026-01-01T12:00:00Z", { id: 1 }),
    status("build", "succeeded", "2026-01-01T12:00:00Z", { id: 2 }),
  ]);
  assert.equal(tie[0].state, "succeeded");
  assert.equal(summarizeStatuses([status("build", "succeeded", "x")]), "succeeded x1 across 1 check(s)");
});

const TEMPLATE = [
  "##### What does this change do?",
  "",
  "<!-- Summarise the change in 2-3 sentences -->",
  "<!--",
  "  multi-line prompt",
  "-->",
  "",
  "##### Testing",
  "",
  "- [ ] Unit tests added",
  "- [ ] Manual testing completed",
  "",
  "---",
  "- ",
].join("\n");

test("intent: an unfilled description template is recognized, authored text is kept", () => {
  assert.equal(authoredText(TEMPLATE), "");
  assert.equal(descriptionState(TEMPLATE), "template");
  assert.equal(descriptionState(undefined), "absent");
  assert.equal(descriptionState("  \n"), "empty");
  assert.equal(descriptionState(`${TEMPLATE}\nAdds cursor pagination to the listing API.`), "text");
  assert.equal(descriptionState(TEMPLATE.replace("- [ ] Unit tests added", "- [x] Unit tests added")), "text");

  const rendered = renderIntent({ title: "Add pagination", description: TEMPLATE });
  assert.match(rendered, /unfilled template/);
  assert.doesNotMatch(rendered, /Summarise the change/, "the template is not repeated in every payload");
  assert.match(renderIntent({ title: "t", description: "" }), /_\(empty\)_/);
  assert.match(renderIntent({ title: "t", description: "Real text" }), /Real text/);
});
