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
    archived: false,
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

test("an archived repository downgrades only a curated available status (build-only derivation)", () => {
  const project = makeProject({ status: "available" });
  const built = builtProject(project, cacheWithMeta(metaFixture({ archived: true })));
  assert.equal(built.status, "abandoned");
  // The curated projects.json entry itself is never rewritten by the build.
  assert.equal(project.status, "available");
  // Not archived: nothing changes.
  assert.equal(builtProject(makeProject({ status: "available" }), cacheWithMeta(metaFixture())).status, "available");
});

test("the archived derivation never touches curated experimental/abandoned/unknown/soon", () => {
  for (const status of ["experimental", "abandoned", "unknown", "soon"] as const) {
    const built = builtProject(
      makeProject({ status }),
      cacheWithMeta(metaFixture({ archived: true })),
    );
    assert.equal(built.status, status, `curated ${status} must stand`);
  }
});

test("a manual override fixing status wins over the archived derivation", () => {
  const meta = cacheWithMeta(metaFixture({ archived: true }));
  const keptAvailable = builtProject(makeProject({ status: "available" }), meta, {
    "owner-game": { status: "available" },
  });
  assert.equal(keptAvailable.status, "available");
  const setExperimental = builtProject(makeProject({ status: "available" }), meta, {
    "owner-game": { status: "experimental" },
  });
  assert.equal(setExperimental.status, "experimental");
});

test("a legacy meta block without an archived flag derives nothing", () => {
  const legacy = metaFixture() as unknown as Record<string, unknown>;
  delete legacy.archived;
  const built = builtProject(
    makeProject({ status: "available" }),
    cacheWithMeta(legacy as unknown as RepositoryMetaCache),
  );
  assert.equal(built.status, "available");
});

test("media and icon pass through the build and can be overridden wholesale", () => {
  const project = makeProject({
    media: ["https://www.youtube.com/watch?v=abc123"],
    icon: "https://example.com/icon.png",
  });
  const built = builtProject(project, cacheWithMeta(metaFixture()));
  assert.deepEqual(built.media, ["https://www.youtube.com/watch?v=abc123"]);
  assert.equal(built.icon, "https://example.com/icon.png");
  const overridden = builtProject(project, cacheWithMeta(metaFixture()), {
    "owner-game": { media: [], icon: null },
  });
  assert.deepEqual(overridden.media, []);
  assert.equal(overridden.icon, null);
});

const DOWNLOADABLE_ASSET = {
  name: "Game-v1.0.0-Windows.zip",
  size: 1234,
  digest: null,
  browser_download_url: "https://github.com/Owner/Game/releases/download/v1.0.0/Game-v1.0.0-Windows.zip",
  platform: "windows" as const,
};

test("a soon project with a downloadable asset in its cache builds as available (build-only)", () => {
  const project = makeProject({ status: "soon" });
  const built = builtProject(project, cacheWithMeta(metaFixture(), { assets: [DOWNLOADABLE_ASSET] }));
  assert.equal(built.status, "available");
  // The curated projects.json entry itself is never rewritten by the build.
  assert.equal(project.status, "soon");
});

test("a soon project without a downloadable asset stays soon", () => {
  const project = makeProject({ status: "soon" });
  // No assets at all (tag present in the cache is not enough).
  assert.equal(builtProject(project, cacheWithMeta(metaFixture())).status, "soon");
  // An asset without a download URL is not downloadable.
  const noUrl = cacheWithMeta(metaFixture(), {
    assets: [{ ...DOWNLOADABLE_ASSET, browser_download_url: null }],
  });
  assert.equal(builtProject(project, noUrl).status, "soon");
  // A cache for a different repository never upgrades the project.
  const otherRepo = cacheWithMeta(metaFixture(), {
    repository: "Someone/Elsewhere",
    assets: [DOWNLOADABLE_ASSET],
  });
  assert.equal(builtProject(project, otherRepo).status, "soon");
});

test("a manual status override wins over the soon derivation in both directions", () => {
  const withAsset = cacheWithMeta(metaFixture(), { assets: [DOWNLOADABLE_ASSET] });
  // Override pins soon/experimental despite the downloadable asset.
  assert.equal(
    builtProject(makeProject({ status: "soon" }), withAsset, { "owner-game": { status: "soon" } }).status,
    "soon",
  );
  assert.equal(
    builtProject(makeProject({ status: "soon" }), withAsset, {
      "owner-game": { status: "experimental" },
    }).status,
    "experimental",
  );
  // Override pins available despite the missing asset.
  assert.equal(
    builtProject(makeProject({ status: "soon" }), cacheWithMeta(metaFixture()), {
      "owner-game": { status: "available" },
    }).status,
    "available",
  );
});

test("an archived soon project with a downloadable asset ends abandoned, not available", () => {
  const built = builtProject(
    makeProject({ status: "soon" }),
    cacheWithMeta(metaFixture({ archived: true }), { assets: [DOWNLOADABLE_ASSET] }),
  );
  assert.equal(built.status, "abandoned");
});

test("topics do not merge into a non-empty curated tag list", () => {
  const project = makeProject({ tags: ["Widescreen"] });
  const enriched = enrichProjectFromRepository(project, cacheWithMeta(metaFixture()));
  assert.deepEqual(enriched.tags, ["Widescreen"]);
});
