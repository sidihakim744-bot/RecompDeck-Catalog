// Validation-failure alert issue for the scheduled catalog update.
//
// The update workflow runs this script (via `gh`) after its validate step:
//   --mode failure  validation failed on a scheduled/manual run: create
//                   the single "Catalog validation failing" issue, or
//                   comment on it when an open issue with that exact
//                   title already exists (never a duplicate per run).
//   --mode success  validation is green again on a scheduled run: close
//                   that open issue when one exists; otherwise a no-op.
//
// Duplicate bound: detection is an exact-title match over open issues
// (`gh issue list --state open --limit 200`, then strict `title ===`
// comparison in findOpenValidationIssue). A hand-created issue with the
// same exact title would be reused (lowest number wins); a differently
// titled issue is ignored. Two truly concurrent runs could still race
// between list and create — the 6-hour schedule makes that unlikely, and
// the loser fails noisily in the Actions log rather than corrupting data.
//
// The token is read by `gh` from GH_TOKEN/GITHUB_TOKEN in the environment
// and is never printed here. The pure decisions (find/plan/body) are
// exported and unit-tested; only main() touches the network via `gh`.

import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { parseArgs } from "./lib/io.js";

const execFileAsync = promisify(execFile);

export const VALIDATION_ISSUE_TITLE = "Catalog validation failing";
export const VALIDATION_ISSUE_MAX_LOG_CHARS = 8000;

export interface IssueSummary {
  number: number;
  title: string;
  state: string;
}

/**
 * The single open alert issue, if any: exact title match and state
 * "open" only. When several open issues share the exact title (e.g. a
 * hand-created copy), the lowest number is the canonical one — the
 * others are left untouched for a human to close.
 */
export function findOpenValidationIssue(
  issues: readonly IssueSummary[],
  title: string = VALIDATION_ISSUE_TITLE,
): IssueSummary | null {
  const matches = issues
    .filter((issue) => issue.state === "open" && issue.title === title)
    .sort((a, b) => a.number - b.number);
  return matches[0] ?? null;
}

export type ValidationAlertPlan =
  | { action: "create" }
  | { action: "comment"; issueNumber: number }
  | { action: "close"; issueNumber: number }
  | { action: "noop" };

/** Pure decision: what a failure/success run does about the alert issue. */
export function planValidationAlert(
  mode: "failure" | "success",
  issues: readonly IssueSummary[],
): ValidationAlertPlan {
  const existing = findOpenValidationIssue(issues);
  if (mode === "failure") {
    return existing === null
      ? { action: "create" }
      : { action: "comment", issueNumber: existing.number };
  }
  return existing === null
    ? { action: "noop" }
    : { action: "close", issueNumber: existing.number };
}

/** Cap the pasted validation output so the issue body stays readable. */
export function truncateLog(text: string, maxChars: number = VALIDATION_ISSUE_MAX_LOG_CHARS): string {
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, maxChars)}\n… (truncated, ${text.length} chars total)`;
}

export interface ValidationIssueBodyParams {
  log: string;
  runUrl?: string | null;
  eventName?: string | null;
  maxLogChars?: number;
}

/** The issue/comment body for a validation failure. Pure (no env, no clock). */
export function buildValidationIssueBody(params: ValidationIssueBodyParams): string {
  const log = truncateLog(params.log, params.maxLogChars).replace(/```/g, "'''");
  const lines: string[] = [
    "Catalog validation failed on an automated update run.",
    "The scheduled update workflow did not commit the rebuilt catalog.",
  ];
  if (params.runUrl) {
    lines.push("", `Run: ${params.runUrl}`);
  }
  if (params.eventName) {
    lines.push(`Event: ${params.eventName}`);
  }
  lines.push("", "Validation output:", "", "```", log.trimEnd(), "```", "");
  return lines.join("\n");
}

async function runGh(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("gh", args, { maxBuffer: 4 * 1024 * 1024 });
  return stdout;
}

async function listOpenIssues(): Promise<IssueSummary[]> {
  const stdout = await runGh([
    "issue",
    "list",
    "--state",
    "open",
    "--limit",
    "200",
    "--json",
    "number,title,state",
  ]);
  const parsed = JSON.parse(stdout) as unknown;
  if (!Array.isArray(parsed)) {
    throw new Error("gh issue list did not return a JSON array");
  }
  const issues: IssueSummary[] = [];
  for (const item of parsed) {
    if (typeof item !== "object" || item === null) {
      continue;
    }
    const record = item as Record<string, unknown>;
    if (typeof record.number === "number" && typeof record.title === "string") {
      issues.push({
        number: record.number,
        title: record.title,
        state: typeof record.state === "string" ? record.state : "",
      });
    }
  }
  return issues;
}

function runUrlFromEnv(): string | null {
  const server = process.env.GITHUB_SERVER_URL?.trim();
  const repository = process.env.GITHUB_REPOSITORY?.trim();
  const runId = process.env.GITHUB_RUN_ID?.trim();
  if (!server || !repository || !runId) {
    return null;
  }
  return `${server}/${repository}/actions/runs/${runId}`;
}

async function writeBodyFile(body: string): Promise<string> {
  const dir = mkdtempSync(path.join(tmpdir(), "validation-alert-"));
  const file = path.join(dir, "body.md");
  writeFileSync(file, body, "utf8");
  return file;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2), ["mode", "log"]);
  const mode = args.options.get("mode");
  if (mode !== "failure" && mode !== "success") {
    throw new Error("usage: validation-alert --mode failure|success [--log <validation output file>]");
  }
  const plan = planValidationAlert(mode, await listOpenIssues());
  if (plan.action === "noop") {
    console.log(`No open "${VALIDATION_ISSUE_TITLE}" issue; nothing to do.`);
    return;
  }
  if (plan.action === "close") {
    await runGh([
      "issue",
      "close",
      String(plan.issueNumber),
      "--comment",
      "Catalog validation is green again on a scheduled update run; closing this alert.",
    ]);
    console.log(`Closed validation alert issue #${plan.issueNumber}.`);
    return;
  }
  const logPath = args.options.get("log");
  let log = "(validation output was not captured)";
  if (logPath !== undefined) {
    try {
      log = readFileSync(logPath, "utf8");
    } catch {
      log = `(could not read validation log at ${logPath})`;
    }
  }
  const body = buildValidationIssueBody({
    log,
    runUrl: runUrlFromEnv(),
    eventName: process.env.GITHUB_EVENT_NAME?.trim() || null,
  });
  const bodyFile = await writeBodyFile(body);
  try {
    if (plan.action === "create") {
      const stdout = await runGh([
        "issue",
        "create",
        "--title",
        VALIDATION_ISSUE_TITLE,
        "--body-file",
        bodyFile,
      ]);
      console.log(`Created validation alert issue: ${stdout.trim()}`);
    } else {
      await runGh(["issue", "comment", String(plan.issueNumber), "--body-file", bodyFile]);
      console.log(`Commented on validation alert issue #${plan.issueNumber}.`);
    }
  } finally {
    rmSync(path.dirname(bodyFile), { recursive: true, force: true });
  }
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  main().catch((error: unknown) => {
    console.error(
      `validation-alert failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  });
}
