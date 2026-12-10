// GitHub release parsing: a realistic /releases/latest payload fixture,
// digest normalisation, and the fallback picking rule (stable beats
// prerelease; drafts never win).

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  chooseFallbackRelease,
  parseDigest,
  parseGithubRelease,
} from "../scripts/lib/github.js";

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
