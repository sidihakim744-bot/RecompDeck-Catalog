// De-duplication rules, exercised directly against scripts/dedupe.ts
// (the same function the import uses): one test per merge behaviour.

import assert from "node:assert/strict";
import { test } from "node:test";
import { dedupeProjects } from "../scripts/dedupe.js";
import { makeProject } from "./helpers.js";

test("two entries for the same repository merge into one project", () => {
  const first = makeProject({
    id: "owner-game",
    name: "Game (Windows)",
    aliases: ["G1"],
    repository: "Owner/Game",
    platforms: ["windows"],
    release_policy: { match: { windows: ["Game-*-Windows.zip"] }, exclude: [] },
  });
  const second = makeProject({
    id: "owner-game",
    name: "Game (Linux)",
    aliases: ["G2"],
    repository: "owner/game",
    platforms: ["linux"],
    description: null,
    release_policy: { match: { linux: ["Game-*-Linux.tar.gz"] }, exclude: [] },
  });
  const result = dedupeProjects([first, second]);
  assert.equal(result.projects.length, 1);
  assert.equal(result.mergedCount, 1);
  assert.equal(result.groups.length, 1);
  const merged = result.projects[0] as (typeof result.projects)[number];
  assert.deepEqual(merged.platforms, ["windows", "linux"]);
  assert.deepEqual(merged.release_policy.match.windows, ["Game-*-Windows.zip"]);
  assert.deepEqual(merged.release_policy.match.linux, ["Game-*-Linux.tar.gz"]);
});

test("aliases from merged entries are unioned, including the other name", () => {
  const first = makeProject({ name: "Game One", aliases: ["G1"] });
  const second = makeProject({ name: "Game Two", aliases: ["G2"] });
  const result = dedupeProjects([first, second]);
  const merged = result.projects[0] as (typeof result.projects)[number];
  assert.ok(merged.aliases.includes("G1"));
  assert.ok(merged.aliases.includes("G2"));
  assert.ok(merged.aliases.includes("Game Two"));
  assert.ok(!merged.aliases.includes("Game One"), "the canonical name is not its own alias");
});

test("distinct repositories are kept separate", () => {
  const first = makeProject({ id: "a-one", repository: "A/One" });
  const second = makeProject({ id: "b-two", repository: "B/Two" });
  const result = dedupeProjects([first, second]);
  assert.equal(result.projects.length, 2);
  assert.equal(result.mergedCount, 0);
});

test("colliding slugs from different repositories get a deterministic suffix", () => {
  const first = makeProject({ id: "a-b-c", repository: "a/b-c" });
  const second = makeProject({ id: "a-b-c", repository: "a-b/c" });
  const result = dedupeProjects([first, second]);
  const ids = result.projects.map((project) => project.id).sort();
  assert.deepEqual(ids, ["a-b-c", "a-b-c-2"]);
  assert.equal(result.idRenames.length, 1);
});

test("merged media is the de-duplicated union (capped at 12) and icon is first non-null", () => {
  const many = Array.from({ length: 10 }, (_, i) => `https://example.com/b/${i}`);
  const first = makeProject({
    media: ["https://example.com/a", "https://example.com/shared"],
    icon: null,
  });
  const second = makeProject({
    media: ["https://example.com/shared", ...many],
    icon: "https://example.com/icon.png",
  });
  const result = dedupeProjects([first, second]);
  const merged = result.projects[0] as (typeof result.projects)[number];
  assert.equal(merged.media.length, 12);
  assert.equal(new Set(merged.media).size, 12);
  assert.deepEqual(merged.media.slice(0, 2), ["https://example.com/a", "https://example.com/shared"]);
  assert.equal(merged.icon, "https://example.com/icon.png");
});

test("soon outranks unknown but not available when merging statuses", () => {
  const soonVsUnknown = dedupeProjects([
    makeProject({ status: "unknown" }),
    makeProject({ status: "soon" }),
  ]);
  assert.equal((soonVsUnknown.projects[0] as (typeof soonVsUnknown.projects)[number]).status, "soon");
  const soonVsAvailable = dedupeProjects([
    makeProject({ status: "soon" }),
    makeProject({ status: "available" }),
  ]);
  assert.equal(
    (soonVsAvailable.projects[0] as (typeof soonVsAvailable.projects)[number]).status,
    "available",
  );
});

test("requires_original_game ORs and the strongest status wins", () => {
  const first = makeProject({ requires_original_game: false, status: "unknown" });
  const second = makeProject({ requires_original_game: true, status: "experimental" });
  const result = dedupeProjects([first, second]);
  const merged = result.projects[0] as (typeof result.projects)[number];
  assert.equal(merged.requires_original_game, true);
  assert.equal(merged.status, "experimental");
});
