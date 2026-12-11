// GitHub Releases API: pure parsing/selection helpers (unit-tested) plus one
// thin fetching wrapper. Keeping the decisions pure means tests never touch
// the network and the resolver stays a short loop over these functions.

import { isDefaultExcluded, platformOrder, wildcardMatch } from "./glob.js";
import {
  PLATFORMS,
  type Platform,
  type Release,
  type ReleaseAsset,
  type ReleasePolicy,
  type RepositoryMetaCache,
} from "./types.js";
import {
  compareStrings,
  isHttpsUrl,
  nonEmptyString,
  normalizeTimestamp,
} from "./repository.js";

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

/** Parsed subset of GET /repos/{owner}/{repo} that enrichment may use. */
export interface GithubRepository {
  description: string | null;
  /** https only: the catalog schema rejects http homepages, so drop them here. */
  homepage: string | null;
  /** SPDX id; "NOASSERTION" and missing licenses become null. */
  license: string | null;
  topics: string[];
  pushed_at: string | null;
  /** True when GET /repos/{owner}/{repo} reports `"archived": true`. */
  archived: boolean;
}

/**
 * Parse one GitHub repository object for metadata enrichment. Returns null
 * only when the payload is not a JSON object at all; missing or malformed
 * individual fields degrade to null/[] instead of failing the parse.
 * Topics keep GitHub's order with case-insensitive duplicates dropped.
 */
export function parseGithubRepository(payload: unknown): GithubRepository | null {
  if (!isRecord(payload)) {
    return null;
  }
  const homepageRaw = nonEmptyString(payload.homepage);
  const licenseRaw = payload.license;
  let license: string | null = null;
  if (isRecord(licenseRaw)) {
    license = nonEmptyString(licenseRaw.spdx_id);
  } else if (typeof licenseRaw === "string") {
    license = nonEmptyString(licenseRaw);
  }
  if (license === "NOASSERTION") {
    license = null;
  }
  const topics: string[] = [];
  const seenTopics = new Set<string>();
  if (Array.isArray(payload.topics)) {
    for (const topic of payload.topics) {
      const text = nonEmptyString(topic);
      if (text === null) {
        continue;
      }
      const key = text.toLowerCase();
      if (!seenTopics.has(key)) {
        seenTopics.add(key);
        topics.push(text);
      }
    }
  }
  return {
    description: nonEmptyString(payload.description),
    homepage: homepageRaw !== null && isHttpsUrl(homepageRaw) ? homepageRaw : null,
    license,
    topics,
    pushed_at: normalizeTimestamp(
      typeof payload.pushed_at === "string" ? payload.pushed_at : null,
    ),
    archived: payload.archived === true,
  };
}

/** The cache block stored under `repository_meta`, in canonical key order. */
export function buildRepositoryMeta(
  parsed: GithubRepository,
  etag: string | null,
  fetchedAt: string,
): RepositoryMetaCache {
  return {
    etag,
    fetched_at: fetchedAt,
    description: parsed.description,
    homepage: parsed.homepage,
    license: parsed.license,
    topics: [...parsed.topics],
    pushed_at: parsed.pushed_at,
    archived: parsed.archived === true,
  };
}

/** Repository metadata is refreshed at most weekly (see resolve-releases.ts). */
export const REPOSITORY_META_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * A cached repository block is only trustworthy when every field our writer
 * stores is present with the expected type (including the boolean
 * `archived`). Hand-edited or legacy partial blocks — e.g. pre-archived
 * blocks stored before `archived` existed — count as absent, so the next
 * resolve refetches them (without sending their possibly stale ETag).
 */
export function isRepositoryMetaComplete(
  meta: RepositoryMetaCache | null | undefined,
): meta is RepositoryMetaCache {
  if (meta === null || meta === undefined || typeof meta !== "object") {
    return false;
  }
  const record = meta as unknown as Record<string, unknown>;
  if (!(typeof record.etag === "string" || record.etag === null)) {
    return false;
  }
  if (typeof record.fetched_at !== "string" || Number.isNaN(Date.parse(record.fetched_at))) {
    return false;
  }
  for (const field of ["description", "homepage", "license", "pushed_at"] as const) {
    const value = record[field];
    if (!(typeof value === "string" || value === null)) {
      return false;
    }
  }
  if (typeof record.archived !== "boolean") {
    return false;
  }
  return Array.isArray(record.topics) && record.topics.every((topic) => typeof topic === "string");
}

/**
 * Pure freshness decision for repository metadata: fetch when the cached
 * block is absent or incomplete, or when its `fetched_at` is at least
 * REPOSITORY_META_TTL_MS (7 days) old. A `fetched_at` in the future (clock
 * skew) counts as fresh. `now` accepts an ISO string or epoch millis.
 */
export function shouldFetchRepositoryMeta(
  meta: RepositoryMetaCache | null | undefined,
  now: string | number,
): boolean {
  if (!isRepositoryMetaComplete(meta)) {
    return true;
  }
  const nowTime = typeof now === "number" ? now : Date.parse(now);
  if (Number.isNaN(nowTime)) {
    return true;
  }
  const fetchedTime = Date.parse(meta.fetched_at);
  return nowTime - fetchedTime >= REPOSITORY_META_TTL_MS;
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
