// GitHub release parsing: a realistic /releases/latest payload fixture,
// digest normalisation, and the fallback picking rule (stable beats
// prerelease; drafts never win).

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildRepositoryMeta,
  chooseFallbackRelease,
  parseDigest,
  parseGithubRelease,
  parseGithubRepository,
  shouldFetchRepositoryMeta,
} from "../scripts/lib/github.js";
import type { RepositoryMetaCache } from "../scripts/lib/types.js";

const HEX = "0123456789abcdef".repeat(4); // 64 hex chars

function releaseFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tag_name: "v1.2.3",
    name: "Release 1.2.3",
    published_at: "2026-01-02T03:04:05Z",
    draft: false,
    prerelease: false,
    assets: [
      {
        name: "Game-v1.2.3-Windows.zip",
        size: 987654,
        digest: `sha256:${HEX}`,
        browser_download_url:
          "https://github.com/Owner/Game/releases/download/v1.2.3/Game-v1.2.3-Windows.zip",
      },
      {
        name: "Game-v1.2.3-Linux.tar.gz",
        size: 123,
        browser_download_url:
          "https://github.com/Owner/Game/releases/download/v1.2.3/Game-v1.2.3-Linux.tar.gz",
      },
    ],
    ...overrides,
  };
}

test("parseGithubRelease reads tag, name, date and assets", () => {
  const parsed = parseGithubRelease(releaseFixture());
  assert.ok(parsed !== null);
  assert.equal(parsed.tag_name, "v1.2.3");
  assert.equal(parsed.name, "Release 1.2.3");
  assert.equal(parsed.published_at, "2026-01-02T03:04:05.000Z");
  assert.equal(parsed.assets.length, 2);
  const [first, second] = parsed.assets as [(typeof parsed.assets)[number], (typeof parsed.assets)[number]];
  assert.equal(first.name, "Game-v1.2.3-Windows.zip");
  assert.equal(first.size, 987654);
  assert.equal(first.digest, `sha256:${HEX}`);
  assert.equal(second.digest, null, "an asset without a digest stays null");
});

test("parseGithubRelease rejects payloads without a usable tag", () => {
  assert.equal(parseGithubRelease({ name: "no tag here" }), null);
  assert.equal(parseGithubRelease(null), null);
  assert.equal(parseGithubRelease("v1.0.0"), null);
});

test("parseDigest normalises case and bare hex, rejects junk", () => {
  assert.equal(parseDigest(`SHA256:${HEX.toUpperCase()}`), `sha256:${HEX}`);
  assert.equal(parseDigest(HEX), `sha256:${HEX}`);
  assert.equal(parseDigest("sha256:xyz"), null);
  assert.equal(parseDigest(""), null);
  assert.equal(parseDigest(42), null);
  assert.equal(parseDigest(undefined), null);
});

test("chooseFallbackRelease prefers the newest stable over a newer prerelease", () => {
  const stableOlder = parseGithubRelease(
    releaseFixture({ tag_name: "v1.0.0", published_at: "2026-01-01T00:00:00Z", prerelease: false }),
  );
  const prereleaseNewer = parseGithubRelease(
    releaseFixture({ tag_name: "v2.0.0-beta", published_at: "2026-06-01T00:00:00Z", prerelease: true }),
  );
  const draftNewest = parseGithubRelease(
    releaseFixture({ tag_name: "v3.0.0", published_at: "2026-12-01T00:00:00Z", draft: true }),
  );
  assert.ok(stableOlder !== null && prereleaseNewer !== null && draftNewest !== null);
  const picked = chooseFallbackRelease([draftNewest, prereleaseNewer, stableOlder]);
  assert.equal(picked?.tag_name, "v1.0.0");
});

test("chooseFallbackRelease uses a prerelease when nothing stable exists", () => {
  const older = parseGithubRelease(
    releaseFixture({ tag_name: "v1.0.0-beta", published_at: "2026-01-01T00:00:00Z", prerelease: true }),
  );
  const newer = parseGithubRelease(
    releaseFixture({ tag_name: "v1.1.0-beta", published_at: "2026-02-01T00:00:00Z", prerelease: true }),
  );
  assert.ok(older !== null && newer !== null);
  const picked = chooseFallbackRelease([older, newer]);
  assert.equal(picked?.tag_name, "v1.1.0-beta");
});

test("chooseFallbackRelease returns null when only drafts exist", () => {
  const draft = parseGithubRelease(releaseFixture({ draft: true }));
  assert.ok(draft !== null);
  assert.equal(chooseFallbackRelease([draft]), null);
  assert.equal(chooseFallbackRelease([]), null);
});

function repositoryFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    description: "  A recompilation of Game.  ",
    homepage: "https://example.com/game",
    license: { key: "mit", name: "MIT License", spdx_id: "MIT", url: "https://api.github.com/licenses/mit" },
    topics: ["n64", "decompilation", "  ", "N64", 42],
    pushed_at: "2026-05-01T10:20:30Z",
    archived: true,
    ...overrides,
  };
}

test("parseGithubRepository reads description, homepage, SPDX license, topics, pushed_at", () => {
  const parsed = parseGithubRepository(repositoryFixture());
  assert.ok(parsed !== null);
  assert.equal(parsed.description, "A recompilation of Game.");
  assert.equal(parsed.homepage, "https://example.com/game");
  assert.equal(parsed.license, "MIT");
  assert.deepEqual(parsed.topics, ["n64", "decompilation"]);
  assert.equal(parsed.pushed_at, "2026-05-01T10:20:30.000Z");
});

test("parseGithubRepository reads the archived flag strictly (only literal true counts)", () => {
  assert.equal(parseGithubRepository(repositoryFixture({ archived: true }))?.archived, true);
  assert.equal(parseGithubRepository(repositoryFixture({ archived: false }))?.archived, false);
  assert.equal(parseGithubRepository(repositoryFixture({ archived: "true" }))?.archived, false);
  const missing = repositoryFixture();
  delete missing.archived;
  assert.equal(parseGithubRepository(missing)?.archived, false);
});

test('parseGithubRepository maps NOASSERTION and missing licenses to null', () => {
  assert.equal(parseGithubRepository(repositoryFixture({ license: { spdx_id: "NOASSERTION" } }))?.license, null);
  assert.equal(parseGithubRepository(repositoryFixture({ license: null }))?.license, null);
  assert.equal(parseGithubRepository(repositoryFixture({ license: { spdx_id: "" } }))?.license, null);
  assert.equal(parseGithubRepository(repositoryFixture({ license: undefined }))?.license, null);
});

test("parseGithubRepository maps an empty or non-https homepage to null", () => {
  assert.equal(parseGithubRepository(repositoryFixture({ homepage: "" }))?.homepage, null);
  assert.equal(parseGithubRepository(repositoryFixture({ homepage: null }))?.homepage, null);
  assert.equal(parseGithubRepository(repositoryFixture({ homepage: "http://example.com/game" }))?.homepage, null);
});

test("parseGithubRepository degrades missing fields and rejects non-objects", () => {
  const parsed = parseGithubRepository({ topics: "n64" });
  assert.ok(parsed !== null);
  assert.deepEqual(parsed.topics, []);
  assert.equal(parsed.description, null);
  assert.equal(parsed.pushed_at, null);
  assert.equal(parseGithubRepository(null), null);
  assert.equal(parseGithubRepository("Owner/Game"), null);
});

function metaFixture(overrides: Partial<RepositoryMetaCache> = {}): RepositoryMetaCache {
  return {
    etag: 'W/"abc"',
    fetched_at: "2026-01-01T00:00:00.000Z",
    description: "A recompilation.",
    homepage: null,
    license: "MIT",
    topics: ["n64"],
    pushed_at: "2025-12-01T00:00:00.000Z",
    archived: false,
    ...overrides,
  };
}

test("buildRepositoryMeta stores the etag and fetched_at beside the parsed fields", () => {
  const parsed = parseGithubRepository(repositoryFixture());
  assert.ok(parsed !== null);
  const meta = buildRepositoryMeta(parsed, 'W/"xyz"', "2026-06-01T00:00:00.000Z");
  assert.deepEqual(meta, {
    etag: 'W/"xyz"',
    fetched_at: "2026-06-01T00:00:00.000Z",
    description: "A recompilation of Game.",
    homepage: "https://example.com/game",
    license: "MIT",
    topics: ["n64", "decompilation"],
    pushed_at: "2026-05-01T10:20:30.000Z",
    archived: true,
  });
});

test("shouldFetchRepositoryMeta fetches when the cache is absent or incomplete", () => {
  assert.equal(shouldFetchRepositoryMeta(null, "2026-01-02T00:00:00.000Z"), true);
  assert.equal(shouldFetchRepositoryMeta(undefined, "2026-01-02T00:00:00.000Z"), true);
  const incomplete = metaFixture() as unknown as Record<string, unknown>;
  delete incomplete.topics;
  assert.equal(
    shouldFetchRepositoryMeta(incomplete as unknown as RepositoryMetaCache, "2026-01-02T00:00:00.000Z"),
    true,
  );
  const badDate = metaFixture({ fetched_at: "not-a-date" });
  assert.equal(shouldFetchRepositoryMeta(badDate, "2026-01-02T00:00:00.000Z"), true);
  // Legacy blocks stored before `archived` existed are incomplete: the
  // next resolve refetches them (one-off cost, then the weekly cadence).
  const legacy = metaFixture() as unknown as Record<string, unknown>;
  delete legacy.archived;
  assert.equal(
    shouldFetchRepositoryMeta(legacy as unknown as RepositoryMetaCache, "2026-01-02T00:00:00.000Z"),
    true,
  );
});

test("shouldFetchRepositoryMeta waits 7 days between fetches", () => {
  const meta = metaFixture({ fetched_at: "2026-01-01T00:00:00.000Z" });
  assert.equal(shouldFetchRepositoryMeta(meta, "2026-01-01T00:00:00.000Z"), false);
  assert.equal(shouldFetchRepositoryMeta(meta, "2026-01-07T23:59:59.000Z"), false);
  assert.equal(shouldFetchRepositoryMeta(meta, "2026-01-08T00:00:00.000Z"), true);
  assert.equal(shouldFetchRepositoryMeta(meta, "2026-02-01T00:00:00.000Z"), true);
  // A fetched_at in the future (clock skew) counts as fresh, never negative-age.
  assert.equal(shouldFetchRepositoryMeta(meta, "2025-12-01T00:00:00.000Z"), false);
});
