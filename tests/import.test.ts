// Import mapping: one complete upstream fixture for the richer metadata
// fields (genre, players, downloads, features, hero, credits, released,
// tags), their invalid-value degradations, the filled-field summary counts,
// and the preservedCache() decision that keeps resolved caches intact when
// the catalog is re-imported.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  convertUpstreamCatalog,
  normalizeUpstreamEntry,
  preservedCache,
} from "../scripts/import-recomplauncher.js";
import type { ReleaseCache } from "../scripts/lib/types.js";

const UPSTREAM_URL = "https://recomplauncher.com/pc-catalog.json";

function upstreamFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "game-recomp",
    name: "Game Recompiled",
    game: "Game (original)",
    origin: "n64",
    repo: "Owner/Game",
    author: "Owner",
    blurb: "Game, recompiled for PC.",
    license: "MIT",
    genre: "rpg",
    players: 42,
    downloads: 123456,
    features: ["Widescreen", "", "  Save states  ", "widescreen"],
    hero: "https://example.com/hero.jpg",
    media: [
      { host: "YouTube", type: "youtube", url: "https://www.youtube.com/watch?v=abc123" },
      { host: "discord.gg", type: "link", url: "https://discord.gg/xyz" },
    ],
    icon: "https://example.com/icon.png",
    credits: "Alice\nBob",
    released: "2024-03-02",
    tags: ["Mods", "HD Textures", "mods"],
    systems: ["windows", "linux"],
    assets: { windows: "Game-*-Windows.zip" },
    ...overrides,
  };
}

test("normalizeUpstreamEntry maps genre, players, downloads, features, hero, credits, released, tags", () => {
  const result = normalizeUpstreamEntry(upstreamFixture(), UPSTREAM_URL);
  assert.ok(result.ok);
  assert.deepEqual(result.project.genres, ["rpg"]);
  assert.equal(result.project.players, 42);
  assert.equal(result.project.downloads, 123456);
  assert.deepEqual(result.project.features, ["Widescreen", "Save states"]);
  assert.equal(result.project.hero, "https://example.com/hero.jpg");
  assert.deepEqual(result.project.media, [
    "https://www.youtube.com/watch?v=abc123",
    "https://discord.gg/xyz",
  ]);
  assert.equal(result.project.icon, "https://example.com/icon.png");
  assert.equal(result.project.credits, "Alice\nBob");
  assert.equal(result.project.released, "2024-03-02");
  assert.deepEqual(result.project.tags, ["Mods", "HD Textures"]);
});

test("normalizeUpstreamEntry filters non-http(s) media URLs, de-duplicates and caps at 12", () => {
  const many = Array.from({ length: 15 }, (_, i) => ({
    host: "example.com",
    type: "link",
    url: `https://example.com/media/${i}`,
  }));
  const result = normalizeUpstreamEntry(
    upstreamFixture({
      media: [
        { host: "YouTube", type: "youtube", url: "https://www.youtube.com/watch?v=abc123" },
        { host: "files", type: "link", url: "ftp://example.com/file.zip" },
        { host: "evil", type: "link", url: "javascript:alert(1)" },
        { host: "relative", type: "link", url: "/local/page" },
        { host: "nourl", type: "link" },
        { host: "badurl", type: "link", url: 42 },
        "https://example.com/bare-string-entry",
        "http://example.com/plain-http-allowed",
        { host: "YouTube", type: "youtube", url: "https://www.youtube.com/watch?v=abc123" },
        ...many,
      ],
      icon: "http://example.com/icon-plain-http.png",
    }),
    UPSTREAM_URL,
  );
  assert.ok(result.ok);
  assert.equal(result.project.media.length, 12, "media is capped at the schema maximum of 12");
  assert.deepEqual(result.project.media.slice(0, 3), [
    "https://www.youtube.com/watch?v=abc123",
    "https://example.com/bare-string-entry",
    "http://example.com/plain-http-allowed",
  ]);
  assert.ok(!result.project.media.some((url) => url.startsWith("ftp:") || url.startsWith("javascript:")));
  assert.equal(result.project.icon, "http://example.com/icon-plain-http.png");
});

test("normalizeUpstreamEntry nulls a non-http(s) icon and empties unusable media", () => {
  const result = normalizeUpstreamEntry(
    upstreamFixture({ media: [{ url: "ftp://example.com/x" }, 42, null], icon: "ftp://example.com/i.png" }),
    UPSTREAM_URL,
  );
  assert.ok(result.ok);
  assert.deepEqual(result.project.media, []);
  assert.equal(result.project.icon, null);
  const missing = normalizeUpstreamEntry(upstreamFixture({ media: undefined, icon: "" }), UPSTREAM_URL);
  assert.ok(missing.ok);
  assert.deepEqual(missing.project.media, []);
  assert.equal(missing.project.icon, null);
});

test("normalizeUpstreamEntry keeps a bare released year verbatim", () => {
  const result = normalizeUpstreamEntry(upstreamFixture({ released: "2024" }), UPSTREAM_URL);
  assert.ok(result.ok);
  assert.equal(result.project.released, "2024");
});

test("normalizeUpstreamEntry degrades invalid counts to null and floors floats", () => {
  const negative = normalizeUpstreamEntry(upstreamFixture({ players: -1, downloads: -5 }), UPSTREAM_URL);
  assert.ok(negative.ok);
  assert.equal(negative.project.players, null);
  assert.equal(negative.project.downloads, null);
  const words = normalizeUpstreamEntry(upstreamFixture({ players: "many", downloads: "lots" }), UPSTREAM_URL);
  assert.ok(words.ok);
  assert.equal(words.project.players, null);
  assert.equal(words.project.downloads, null);
  const floats = normalizeUpstreamEntry(upstreamFixture({ players: 12.9, downloads: 100.2 }), UPSTREAM_URL);
  assert.ok(floats.ok);
  assert.equal(floats.project.players, 12);
  assert.equal(floats.project.downloads, 100);
});

test("normalizeUpstreamEntry keeps only http(s) heroes and nulls empty strings", () => {
  const http = normalizeUpstreamEntry(upstreamFixture({ hero: "http://example.com/hero.jpg" }), UPSTREAM_URL);
  assert.ok(http.ok);
  assert.equal(http.project.hero, "http://example.com/hero.jpg");
  const ftp = normalizeUpstreamEntry(upstreamFixture({ hero: "ftp://example.com/hero.jpg" }), UPSTREAM_URL);
  assert.ok(ftp.ok);
  assert.equal(ftp.project.hero, null);
  const empty = normalizeUpstreamEntry(
    upstreamFixture({ credits: "   ", released: "", genre: "" }),
    UPSTREAM_URL,
  );
  assert.ok(empty.ok);
  assert.equal(empty.project.credits, null);
  assert.equal(empty.project.released, null);
  assert.deepEqual(empty.project.genres, []);
});

test("normalizeUpstreamEntry filters non-string list entries from features and tags", () => {
  const result = normalizeUpstreamEntry(
    upstreamFixture({ features: ["Real", 42, null], tags: [7, "Mods"] }),
    UPSTREAM_URL,
  );
  assert.ok(result.ok);
  assert.deepEqual(result.project.features, ["Real"]);
  assert.deepEqual(result.project.tags, ["Mods"]);
});

test("convertUpstreamCatalog counts filled fields on the deduped projects", () => {
  const result = convertUpstreamCatalog(
    {
      updated: "2026-01-01T00:00:00Z",
      apps: [
        upstreamFixture(),
        upstreamFixture({
          id: "other-game",
          repo: "Owner/Other",
          name: "Other Game",
          genre: "",
          players: null,
          downloads: null,
          features: [],
          hero: "",
          media: [],
          icon: "",
          credits: "",
          released: "",
          tags: [],
        }),
      ],
    },
    UPSTREAM_URL,
  );
  assert.equal(result.projects.length, 2);
  assert.deepEqual(result.stats.filled, {
    genres: 1,
    tags: 1,
    players: 1,
    downloads: 1,
    features: 1,
    hero: 1,
    media: 1,
    icon: 1,
    credits: 1,
    released: 1,
  });
});

function seedCache(): ReleaseCache {
  return {
    repository: "Owner/Game",
    etag: null,
    fetched_at: "2026-01-01T00:00:00.000Z",
    tag_name: "v1.0.0",
    name: "v1.0.0",
    published_at: null,
    assets: [],
    source: "upstream-import",
  };
}

test("preservedCache keeps a resolved github-api cache verbatim on re-import", () => {
  const resolved: ReleaseCache = {
    ...seedCache(),
    etag: 'W/"abc"',
    source: "github-api",
  };
  const outcome = preservedCache(resolved, seedCache(), "Owner/Game");
  assert.equal(outcome.preserved, "resolved");
  assert.deepEqual(outcome.cache, resolved);
});

test("preservedCache carries repository metadata into a fresh seed", () => {
  const meta = {
    etag: 'W/"abc"',
    fetched_at: "2026-01-01T00:00:00.000Z",
    description: "From the repo.",
    homepage: null,
    license: "MIT",
    topics: ["n64"],
    pushed_at: null,
    archived: false,
  };
  const outcome = preservedCache({ ...seedCache(), repository_meta: meta }, seedCache(), "owner/game");
  assert.equal(outcome.preserved, "repository-meta");
  assert.deepEqual(outcome.cache.repository_meta, meta);
  assert.equal(outcome.cache.source, "upstream-import");
});

test("preservedCache falls back to the seed for other repositories or plain seeds", () => {
  const resolvedOther: ReleaseCache = {
    ...seedCache(),
    repository: "Other/Game",
    source: "github-api",
  };
  const mismatch = preservedCache(resolvedOther, seedCache(), "Owner/Game");
  assert.equal(mismatch.preserved, null);
  assert.equal(mismatch.cache.repository, "Owner/Game");
  const plain = preservedCache(seedCache(), seedCache(), "Owner/Game");
  assert.equal(plain.preserved, null);
  const missing = preservedCache(null, seedCache(), "Owner/Game");
  assert.equal(missing.preserved, null);
});
