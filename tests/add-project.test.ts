// add-project: pure parsing/slug/duplicate/entry-building rules plus the
// CLI --dry-run path against a throwaway copy of a projects file. The
// tests never write the real data/projects.json and never touch the
// network (--dry-run is offline by design; see scripts/add-project.ts).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  appendProjectEntry,
  buildEntry,
  findDuplicate,
  parseRepoInput,
  slugify,
} from "../scripts/add-project.js";
import { makeProject } from "./helpers.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXPECTED_KEY_ORDER = [
  "id",
  "name",
  "aliases",
  "console",
  "developer",
  "description",
  "provider",
  "repository",
  "homepage",
  "license",
  "status",
  "requires_original_game",
  "original_game",
  "cover",
  "hero",
  "media",
  "icon",
  "genres",
  "tags",
  "players",
  "downloads",
  "features",
  "credits",
  "released",
  "platforms",
  "release_policy",
  "last_checked_at",
  "source_refs",
  "launcher",
];

test("parseRepoInput accepts owner/repo and github.com URLs", () => {
  assert.deepEqual(parseRepoInput("Owner/My.Game"), {
    owner: "Owner",
    repo: "My.Game",
    repository: "Owner/My.Game",
  });
  assert.deepEqual(parseRepoInput("https://github.com/Owner/My.Game"), {
    owner: "Owner",
    repo: "My.Game",
    repository: "Owner/My.Game",
  });
  assert.deepEqual(parseRepoInput("https://github.com/Owner/My.Game.git/"), {
    owner: "Owner",
    repo: "My.Game",
    repository: "Owner/My.Game",
  });
  assert.equal(parseRepoInput("github.com/Owner/My.Game")?.repository, "Owner/My.Game");
  assert.equal(parseRepoInput("www.github.com/Owner/My.Game")?.repository, "Owner/My.Game");
  assert.equal(parseRepoInput("Owner/My.Game.git")?.repository, "Owner/My.Game");
  // Extra URL path below the repository is ignored, like parseRepository().
  assert.equal(
    parseRepoInput("https://github.com/Owner/My.Game/tree/main")?.repository,
    "Owner/My.Game",
  );
});

test("parseRepoInput rejects malformed input", () => {
  for (const bad of [
    "",
    "   ",
    "owner-only",
    "owner/",
    "/repo",
    "owner/repo/extra",
    "owner/repo extra",
    "https://gitlab.com/owner/repo",
    "https://github.com/owner",
    "https://github.com/",
    "https://example.com/owner/repo",
    "../evil",
    "owner/..",
  ]) {
    assert.equal(parseRepoInput(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }
});

test("slugify matches the project-id convention", () => {
  assert.equal(slugify("Owner/My.Game"), "owner-my-game");
  assert.equal(slugify("  Weird--Name__x  "), "weird-name-x");
  assert.equal(slugify("Owner/Game"), "owner-game");
});

test("findDuplicate spots repositories case-insensitively, then taken ids", () => {
  const existing = makeProject({ id: "owner-game", repository: "Owner/Game" });
  const other = makeProject({ id: "other-thing", repository: "someone/else" });

  const byRepo = findDuplicate([existing, other], "owner/GAME", "brand-new-id");
  assert.equal(byRepo?.kind, "repository");
  assert.equal(byRepo?.project.id, "owner-game");

  const byId = findDuplicate([existing, other], "new/repo", "OTHER-thing");
  assert.equal(byId?.kind, "id");
  assert.equal(byId?.project.id, "other-thing");

  // Same entry matching both: repository wins.
  assert.equal(findDuplicate([existing], "OWNER/game", "owner-game")?.kind, "repository");

  assert.equal(findDuplicate([existing, other], "new/repo", "new-repo"), null);
  assert.equal(findDuplicate([], "new/repo", "new-repo"), null);
});

test("buildEntry defaults follow the projects.json pattern (soon without a release)", () => {
  const entry = buildEntry("Owner/My.Game", {});
  assert.deepEqual(Object.keys(entry), EXPECTED_KEY_ORDER);
  assert.equal(entry.id, "owner-my-game");
  assert.equal(entry.name, "My.Game");
  assert.equal(entry.developer, "Owner");
  assert.equal(entry.provider, "github");
  assert.equal(entry.repository, "Owner/My.Game");
  assert.equal(entry.console, "pc");
  assert.equal(entry.status, "soon");
  assert.equal(entry.requires_original_game, false);
  assert.equal(entry.original_game, null);
  assert.deepEqual(entry.aliases, []);
  assert.equal(entry.cover, null);
  assert.equal(entry.hero, null);
  assert.deepEqual(entry.media, []);
  assert.equal(entry.icon, null);
  assert.deepEqual(entry.genres, ["other"]);
  assert.deepEqual(entry.tags, []);
  assert.equal(entry.players, 0);
  assert.equal(entry.downloads, 0);
  assert.deepEqual(entry.features, []);
  assert.equal(entry.credits, null);
  assert.equal(entry.released, null);
  assert.deepEqual(entry.platforms, []);
  assert.deepEqual(entry.release_policy, { match: {}, exclude: [] });
  assert.equal(entry.last_checked_at, null);
  assert.deepEqual(entry.source_refs, {});
  assert.equal(entry.launcher, null);
  assert.equal("release" in entry, false);
  assert.equal(entry.description, null);
  assert.equal(entry.homepage, null);
  assert.equal(entry.license, null);
});

test("buildEntry honours flags and GitHub metadata, and is available with a release", () => {
  const entry = buildEntry("https://github.com/Owner/My.Game", {
    id: "custom-slug",
    name: "My Game: Recompiled",
    originalGame: "My Game (2001)",
    console: "PS2",
    requiresOriginalGame: true,
    hasRelease: true,
    description: "A native recompilation.",
    homepage: "https://example.com/my-game",
    license: "GPL-3.0",
  });
  assert.equal(entry.id, "custom-slug");
  assert.equal(entry.name, "My Game: Recompiled");
  assert.equal(entry.original_game, "My Game (2001)");
  assert.equal(entry.console, "ps2");
  assert.equal(entry.requires_original_game, true);
  assert.equal(entry.status, "available");
  assert.equal(entry.description, "A native recompilation.");
  assert.equal(entry.homepage, "https://example.com/my-game");
  assert.equal(entry.license, "GPL-3.0");
});

test("buildEntry drops non-https homepages and NOASSERTION licenses, like the resolver", () => {
  const entry = buildEntry("owner/game", {
    homepage: "http://example.com/not-https",
    license: "NOASSERTION",
  });
  assert.equal(entry.homepage, null);
  assert.equal(entry.license, null);
});

test("buildEntry rejects unusable ids, consoles and inputs", () => {
  assert.throws(() => buildEntry("owner/game", { id: "Not A Slug!" }), /--id/);
  assert.throws(() => buildEntry("owner/game", { id: "Bad_ID" }), /--id/);
  assert.throws(() => buildEntry("owner/game", { console: "!!!" }), /--console/);
  assert.throws(() => buildEntry("not a repo", {}), /invalid repository/);
});

test("appendProjectEntry inserts one formatted block and preserves the rest byte-for-byte", () => {
  const existing = makeProject();
  const content = `${JSON.stringify({ schema_version: 1, projects: [existing] }, null, 2)}\n`;
  const entry = buildEntry("someone/new-game", { hasRelease: true });
  const updated = appendProjectEntry(content, entry);

  const parsed = JSON.parse(updated) as { schema_version: number; projects: unknown[] };
  assert.equal(parsed.projects.length, 2);

  // Everything before the inserted block is the original, plus the comma
  // that now separates the old last entry from the new one.
  const closingAt = content.lastIndexOf("\n  ]");
  const originalHead = content.slice(0, closingAt);
  assert.ok(updated.startsWith(`${originalHead},`));
  assert.ok(updated.endsWith("  ]\n}\n"));

  // Entry rendered at projects-array indentation: keys at 6 spaces.
  assert.ok(updated.includes('\n    {\n      "id": "someone-new-game",'));
});

function runAddProject(argv: string[]): { status: number; stdout: string; stderr: string } {
  const tsx = path.join(REPO_ROOT, "node_modules", ".bin", "tsx");
  const result = spawnSync(tsx, [path.join(REPO_ROOT, "scripts", "add-project.ts"), ...argv], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 60000,
  });
  return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

test("CLI --dry-run prints the entry and writes nothing (tmp copy, real file untouched)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "recompdeck-add-project-"));
  const fixture = path.join(dir, "projects.json");
  const content = `${JSON.stringify(
    { schema_version: 1, projects: [makeProject()] },
    null,
    2,
  )}\n`;
  writeFileSync(fixture, content, "utf8");
  const realBefore = readFileSync(path.join(REPO_ROOT, "data", "projects.json"), "utf8");

  const run = runAddProject([
    "Someone/NewGame",
    "--dry-run",
    "--projects",
    fixture,
    "--original",
    "New Game",
    "--console",
    "n64",
    "--requires-original",
  ]);
  assert.equal(run.status, 0, run.stderr);
  const entry = JSON.parse(run.stdout) as Record<string, unknown>;
  assert.equal(entry.id, "someone-newgame");
  assert.equal(entry.repository, "Someone/NewGame");
  assert.equal(entry.original_game, "New Game");
  assert.equal(entry.console, "n64");
  assert.equal(entry.requires_original_game, true);
  assert.equal(entry.status, "soon");

  assert.equal(readFileSync(fixture, "utf8"), content, "dry-run must not write the fixture");
  assert.equal(
    readFileSync(path.join(REPO_ROOT, "data", "projects.json"), "utf8"),
    realBefore,
    "dry-run must never touch the real data/projects.json",
  );
});

test("CLI rejects a duplicate repository without writing", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "recompdeck-add-project-"));
  const fixture = path.join(dir, "projects.json");
  const content = `${JSON.stringify(
    { schema_version: 1, projects: [makeProject()] },
    null,
    2,
  )}\n`;
  writeFileSync(fixture, content, "utf8");

  const run = runAddProject(["https://github.com/owner/GAME", "--dry-run", "--projects", fixture]);
  assert.notEqual(run.status, 0);
  assert.ok(run.stderr.includes("already listed"), run.stderr);
  assert.equal(readFileSync(fixture, "utf8"), content);
});
