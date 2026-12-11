// Validation alert issue: pure detection/plan/body logic of
// scripts/validation-alert.ts (the gh calls themselves are exercised
// only in CI, never against a real repository from tests).

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildValidationIssueBody,
  findOpenValidationIssue,
  planValidationAlert,
  truncateLog,
  VALIDATION_ISSUE_TITLE,
  type IssueSummary,
} from "../scripts/validation-alert.js";

function issue(number: number, title: string, state = "open"): IssueSummary {
  return { number, title, state };
}

test("findOpenValidationIssue returns null when no open issue has the exact title", () => {
  assert.equal(findOpenValidationIssue([]), null);
  assert.equal(findOpenValidationIssue([issue(1, "Some other issue")]), null);
  // Case/whitespace variants are NOT the alert issue: exact match only.
  assert.equal(findOpenValidationIssue([issue(2, "catalog validation failing")]), null);
  assert.equal(findOpenValidationIssue([issue(3, `${VALIDATION_ISSUE_TITLE} `)]), null);
  // A closed issue with the exact title does not count.
  assert.equal(findOpenValidationIssue([issue(4, VALIDATION_ISSUE_TITLE, "closed")]), null);
});

test("findOpenValidationIssue picks the lowest-numbered open issue on duplicates", () => {
  const found = findOpenValidationIssue([
    issue(9, VALIDATION_ISSUE_TITLE),
    issue(3, VALIDATION_ISSUE_TITLE),
    issue(5, "unrelated"),
    issue(1, VALIDATION_ISSUE_TITLE, "closed"),
  ]);
  assert.deepEqual(found, issue(3, VALIDATION_ISSUE_TITLE));
});

test("planValidationAlert: failure creates once, then comments; success closes or no-ops", () => {
  assert.deepEqual(planValidationAlert("failure", []), { action: "create" });
  assert.deepEqual(planValidationAlert("failure", [issue(7, "other")]), { action: "create" });
  assert.deepEqual(
    planValidationAlert("failure", [issue(7, VALIDATION_ISSUE_TITLE)]),
    { action: "comment", issueNumber: 7 },
  );
  assert.deepEqual(
    planValidationAlert("success", [issue(7, VALIDATION_ISSUE_TITLE)]),
    { action: "close", issueNumber: 7 },
  );
  assert.deepEqual(planValidationAlert("success", []), { action: "noop" });
  assert.deepEqual(
    planValidationAlert("success", [issue(7, VALIDATION_ISSUE_TITLE, "closed")]),
    { action: "noop" },
  );
});

test("truncateLog caps long output and leaves short output untouched", () => {
  assert.equal(truncateLog("short"), "short");
  const long = "x".repeat(100);
  const truncated = truncateLog(long, 50);
  assert.ok(truncated.startsWith("x".repeat(50)));
  assert.ok(truncated.includes("100 chars total"));
});

test("buildValidationIssueBody carries the run link, event and (capped) output", () => {
  const body = buildValidationIssueBody({
    log: "error: something broke\n```\nnot a fence anymore",
    runUrl: "https://github.com/o/r/actions/runs/42",
    eventName: "schedule",
  });
  assert.ok(body.includes("https://github.com/o/r/actions/runs/42"));
  assert.ok(body.includes("Event: schedule"));
  assert.ok(body.includes("error: something broke"));
  assert.ok(!body.includes("```\nnot a fence"), "embedded fences are neutralised");
  const bare = buildValidationIssueBody({ log: "boom" });
  assert.ok(bare.includes("boom"));
  assert.ok(!bare.includes("Run:"));
});
