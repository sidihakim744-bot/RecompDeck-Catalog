// GitHub Releases API: pure parsing/selection helpers (unit-tested) plus one
// thin fetching wrapper. Keeping the decisions pure means tests never touch
// the network and the resolver stays a short loop over these functions.

import { isDefaultExcluded, platformOrder, wildcardMatch } from "./glob.js";
import { PLATFORMS, type Platform, type Release, type ReleaseAsset, type ReleasePolicy } from "./types.js";
import { compareStrings, normalizeTimestamp } from "./repository.js";

export interface GithubRelease {
  tag_name: string | null;
  name: string | null;
  published_at: string | null;
  draft: boolean;
  prerelease: boolean;
  /** Parsed assets with platform still null; selection assigns it. */
  assets: ReleaseAsset[];
}

const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;

/** Normalise a provider digest to `sha256:<lowercase hex>` or null. */
export function parseDigest(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim().toLowerCase();
  if (DIGEST_PATTERN.test(trimmed)) {
    return trimmed;
  }
  if (/^[a-f0-9]{64}$/.test(trimmed)) {
    return `sha256:${trimmed}`;
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parse one GitHub release object. Returns null when there is no usable
 * tag (a release without a tag cannot be referenced by clients).
 * Malformed individual assets are dropped, never fatal.
 */
export function parseGithubRelease(payload: unknown): GithubRelease | null {
  if (!isRecord(payload)) {
    return null;
  }
  const tagName = typeof payload.tag_name === "string" ? payload.tag_name.trim() : "";
  if (tagName.length === 0) {
    return null;
  }
  const name =
    typeof payload.name === "string" && payload.name.trim().length > 0
      ? payload.name.trim()
      : null;
  const publishedAt = normalizeTimestamp(
    typeof payload.published_at === "string" ? payload.published_at : null,
  );
  const rawAssets = Array.isArray(payload.assets) ? payload.assets : [];
  const assets: ReleaseAsset[] = [];
  for (const raw of rawAssets) {
    if (!isRecord(raw)) {
      continue;
    }
    const assetName = typeof raw.name === "string" ? raw.name.trim() : "";
    if (assetName.length === 0) {
      continue;
    }
    const size =
      typeof raw.size === "number" && Number.isFinite(raw.size) && raw.size >= 0
        ? Math.floor(raw.size)
        : null;
    const url =
      typeof raw.browser_download_url === "string" && raw.browser_download_url.trim().length > 0
        ? raw.browser_download_url.trim()
        : null;
    assets.push({
      name: assetName,
      size,
      digest: parseDigest(raw.digest),
      browser_download_url: url,
      platform: null,
    });
  }
  return {
    tag_name: tagName,
    name,
    published_at: publishedAt,
    draft: payload.draft === true,
    prerelease: payload.prerelease === true,
    assets,
  };
}

/**
 * Fallback pick when /releases/latest fails: the non-draft release with the
 * maximal published_at. Many recomp projects publish only prereleases, so
 * a prerelease is used only when no stable release exists at all.
 * Ties break on the tag name so the choice is deterministic.
 */
export function chooseFallbackRelease(releases: GithubRelease[]): GithubRelease | null {
  const published = releases.filter((release) => !release.draft);
  if (published.length === 0) {
    return null;
  }
  const stable = published.filter((release) => !release.prerelease);
  const pool = stable.length > 0 ? stable : published;
  let best = pool[0] as GithubRelease;
  for (const candidate of pool) {
    const candidateTime = candidate.published_at === null ? -1 : Date.parse(candidate.published_at);
    const bestTime = best.published_at === null ? -1 : Date.parse(best.published_at);
    if (
      candidateTime > bestTime ||
      (candidateTime === bestTime &&
        compareStrings(candidate.tag_name ?? "", best.tag_name ?? "") > 0)
    ) {
      best = candidate;
    }
  }
  return best;
}

function isExcludedByPolicy(fileName: string, policy: ReleasePolicy): boolean {
  if (isDefaultExcluded(fileName)) {
    return true;
  }
  return policy.exclude.some((pattern) => wildcardMatch(pattern, fileName));
}

/**
 * Select the downloadable assets of a release through the project's
 * release_policy: a file is kept when it matches a pattern of its platform
 * and is not excluded (policy exclusions first-class, plus the default
 * source/debug/symbols exclusions). A file matching several platforms is
 * attributed to the first platform in canonical order. The result is
 * sorted by (platform, name) so resolver output is byte-stable.
 */
export function selectReleaseAssets(
  assets: ReleaseAsset[],
  policy: ReleasePolicy,
): ReleaseAsset[] {
  const chosen = new Map<string, ReleaseAsset>();
  for (const platform of PLATFORMS) {
    const patterns = policy.match[platform] ?? [];
    if (patterns.length === 0) {
      continue;
    }
    for (const asset of assets) {
      if (chosen.has(asset.name.toLowerCase())) {
        continue;
      }
      if (isExcludedByPolicy(asset.name, policy)) {
        continue;
      }
      if (patterns.some((pattern) => wildcardMatch(pattern, asset.name))) {
        chosen.set(asset.name.toLowerCase(), { ...asset, platform });
      }
    }
  }
  return [...chosen.values()].sort((a, b) => {
    const byPlatform =
      platformOrder(a.platform as Platform) - platformOrder(b.platform as Platform);
    if (byPlatform !== 0) {
      return byPlatform;
    }
    return compareStrings(a.name.toLowerCase(), b.name.toLowerCase());
  });
}

/** The catalog-embeddable release object for one parsed GitHub release. */
export function buildReleaseFromGithub(release: GithubRelease, policy: ReleasePolicy): Release {
  return {
    tag_name: release.tag_name,
    name: release.name,
    published_at: release.published_at,
    assets: selectReleaseAssets(release.assets, policy),
  };
}

/**
 * GitHub rate-limit detection per the resolver contract: stop cleanly on a
 * 403/429 that carries x-ratelimit-remaining: 0 or a Retry-After header.
 * A bare 403 without those headers is treated as an ordinary failure.
 */
export function isRateLimited(
  status: number,
  headers: { get(name: string): string | null },
): boolean {
  if (status !== 403 && status !== 429) {
    return false;
  }
  const remaining = headers.get("x-ratelimit-remaining");
  const retryAfter = headers.get("retry-after");
  return remaining === "0" || (retryAfter !== null && retryAfter.trim().length > 0);
}

export interface GithubFetchResult {
  status: number;
  etag: string | null;
  data: unknown;
  rateLimited: boolean;
}

/**
 * One authenticated-if-token GET against api.github.com. The token comes
 * from the environment only (GITHUB_TOKEN); anonymous use is allowed and
 * merely warned about by callers. Throws only on network failure.
 */
export async function fetchGithubJson(
  url: string,
  options: { token?: string | null; etag?: string | null } = {},
): Promise<GithubFetchResult> {
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "user-agent": "RecompDeck-Catalog",
    "x-github-api-version": "2022-11-28",
  };
  if (options.token) {
    headers.authorization = `Bearer ${options.token}`;
  }
  if (options.etag) {
    headers["if-none-match"] = options.etag;
  }
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(30000) });
  const etag = response.headers.get("etag");
  if (response.status === 304) {
    return { status: 304, etag, data: null, rateLimited: false };
  }
  const text = await response.text();
  let data: unknown = null;
  try {
    data = JSON.parse(text) as unknown;
  } catch {
    data = null;
  }
  return {
    status: response.status,
    etag,
    data,
    rateLimited: isRateLimited(response.status, response.headers),
  };
}

export function githubApiUrl(path: string): string {
  return `https://api.github.com${path}`;
}
