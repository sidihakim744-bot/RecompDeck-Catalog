// Build-time enrichment precedence: manual overrides > curated
// projects.json (non-null) > cached GitHub repository metadata. Enrichment
// only fills fields the curated entry left null/empty; it never overwrites.

import assert from "node:assert/strict";
import { test } from "node:test";
import { buildCatalog, enrichProjectFromRepository } from "../scripts/lib/build.js";
import type { ManualOverrides, Project, ReleaseCache, RepositoryMetaCache } from "../scripts/lib/types.js";
import { makeProject } from "./helpers.js";

function metaFixture(overrides: Partial<RepositoryMetaCache> = {}): RepositoryMetaCache {
  return {
    etag: 'W/"abc"',
    fetched_at: "2026-06-01T00:00:00.000Z",
    description: "Description from the repository.",
    homepage: "https://example.com/from-repo",
    license: "GPL-3.0-only",
    topics: ["n64", "decompilation"],
    pushed_at: "2026-05-01T10:20:30.000Z",
    ...overrides,
  };
}

function cacheWithMeta(meta: RepositoryMetaCache, overrides: Partial<ReleaseCache> = {}): ReleaseCache {
  return {
    repository: "Owner/Game",
    etag: 'W/"rel"',
    fetched_at: "2026-06-01T00:00:00.000Z",
    tag_name: "v1.0.0",
    name: "v1.0.0",
    published_at: "2026-01-01T00:00:00.000Z",
    assets: [],
    source: "github-api",
    repository_meta: meta,
    ...overrides,
  };
}

function builtProject(
  project: Project,
  cache: ReleaseCache | undefined,
  overrides: ManualOverrides = {},
): Project {
  const caches = new Map<string, ReleaseCache>();
  if (cache !== undefined) {
    caches.set(project.id, cache);
  }
  const { catalog } = buildCatalog([project], caches, overrides);
  return catalog.projects[0] as Project;
}

test("repository metadata fills missing description, homepage, license, tags and last_checked_at", () => {
  const project = makeProject({ description: null, homepage: null, license: null, tags: [], last_checked_at: null });
  const built = builtProject(project, cacheWithMeta(metaFixture()));
  assert.equal(built.description, "Description from the repository.");
  assert.equal(built.homepage, "https://example.com/from-repo");
  assert.equal(built.license, "GPL-3.0-only");
  assert.deepEqual(built.tags, ["n64", "decompilation"]);
  assert.equal(built.last_checked_at, "2026-05-01T10:20:30.000Z");
});

test("curated non-null values are never overwritten by repository metadata", () => {
  const project = makeProject({
    description: "Curated description.",
    homepage: "https://example.com/curated",
    license: "MIT",
    tags: ["curated-tag"],
    last_checked_at: "2026-06-15T00:00:00.000Z",
  });
  const built = builtProject(project, cacheWithMeta(metaFixture()));
  assert.equal(built.description, "Curated description.");
  assert.equal(built.homepage, "https://example.com/curated");
  assert.equal(built.license, "MIT");
  assert.deepEqual(built.tags, ["curated-tag"]);
  // Curated check is newer than pushed_at, so it stands.
  assert.equal(built.last_checked_at, "2026-06-15T00:00:00.000Z");
});

test("enrichment fills each missing field independently of the curated ones", () => {
  const project = makeProject({ description: "Curated description.", license: null });
  const built = builtProject(project, cacheWithMeta(metaFixture()));
  assert.equal(built.description, "Curated description.");
  assert.equal(built.license, "GPL-3.0-only");
});

test("a manual override wins over both the curated value and the repository", () => {
  const project = makeProject({ description: "Curated description.", tags: ["curated-tag"] });
  const built = builtProject(project, cacheWithMeta(metaFixture()), {
    "owner-game": { description: "Override description.", tags: ["override-tag"] },
  });
  assert.equal(built.description, "Override description.");
  assert.deepEqual(built.tags, ["override-tag"]);
});

test("an override that clears a field also blocks repository enrichment for it", () => {
  const project = makeProject({ description: "Curated description.", license: null });
  const built = builtProject(project, cacheWithMeta(metaFixture()), {
    "owner-game": { description: null },
  });
  assert.equal(built.description, null);
  // Other unprotected missing fields still enrich.
  assert.equal(built.license, "GPL-3.0-only");
});

test("pushed_at advances last_checked_at only when it is newer", () => {
  const project = makeProject({ last_checked_at: "2026-01-01T00:00:00.000Z" });
  const built = builtProject(project, cacheWithMeta(metaFixture()));
  assert.equal(built.last_checked_at, "2026-05-01T10:20:30.000Z");
});

test("enrichment is skipped without metadata, for other providers, and on repository mismatch", () => {
  const project = makeProject({ description: null });
  assert.equal(enrichProjectFromRepository(project, undefined).description, null);
  const noMeta = cacheWithMeta(metaFixture());
  delete noMeta.repository_meta;
  assert.equal(enrichProjectFromRepository(project, noMeta).description, null);
  const gitlab = makeProject({ provider: "gitlab", repository: "Owner/Game", description: null });
  assert.equal(enrichProjectFromRepository(gitlab, cacheWithMeta(metaFixture())).description, null);
  const moved = cacheWithMeta(metaFixture(), { repository: "Someone/Elsewhere" });
  assert.equal(enrichProjectFromRepository(project, moved).description, null);
});

test("topics do not merge into a non-empty curated tag list", () => {
  const project = makeProject({ tags: ["Widescreen"] });
  const enriched = enrichProjectFromRepository(project, cacheWithMeta(metaFixture()));
  assert.deepEqual(enriched.tags, ["Widescreen"]);
});
