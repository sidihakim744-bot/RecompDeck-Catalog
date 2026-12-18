// Catalog construction shared by the build script and the validator
// fixtures: manual overrides, cache embedding, deterministic ordering and
// the data-derived generated_at. Idempotence lives here: the same inputs
// always produce the same bytes, with no wall clock involved.

import { PLATFORMS, type ManualOverrides, type Project, type Release, type ReleaseCache } from "./types.js";
import { compareStrings, isHttpsUrl, normalizeTimestamp } from "./repository.js";
import { wildcardMatch } from "./glob.js";

export const EPOCH_GENERATED_AT = "1970-01-01T00:00:00.000Z";

const PROJECT_FIELDS = new Set([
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
  "manual_notes",
  "launcher",
]);

export function compareProjectsById(a: Project, b: Project): number {
  return compareStrings(a.id, b.id);
}

/**
 * Apply data/manual-overrides.json: `{ "<project id>": { field: value } }`.
 * Simple fields only, wholesale: an override replaces the named field.
 * `id` (the lookup key) and `release` (build output) cannot be overridden;
 * unknown ids and unknown fields are ignored with a warning, never applied.
 */
export function applyManualOverrides(
  projects: Project[],
  overrides: ManualOverrides,
): { projects: Project[]; warnings: string[] } {
  const warnings: string[] = [];
  const knownIds = new Set(projects.map((project) => project.id));
  for (const overrideId of Object.keys(overrides)) {
    if (!knownIds.has(overrideId)) {
      warnings.push(`manual-overrides: unknown project id "${overrideId}" ignored`);
    }
  }
  const applied = projects.map((project) => {
    const override = overrides[project.id];
    if (override === undefined) {
      return { ...project };
    }
    const copy: Project = { ...project };
    for (const [field, value] of Object.entries(override)) {
      if (field === "id") {
        warnings.push(`manual-overrides[${project.id}]: "id" cannot be overridden, ignored`);
        continue;
      }
      if (field === "release") {
        warnings.push(
          `manual-overrides[${project.id}]: "release" is build output and cannot be overridden, ignored`,
        );
        continue;
      }
      if (!PROJECT_FIELDS.has(field)) {
        warnings.push(`manual-overrides[${project.id}]: unknown field "${field}" ignored`);
        continue;
      }
      (copy as unknown as Record<string, unknown>)[field] = value;
    }
    return copy;
  });
  return { projects: applied, warnings };
}

function isBlankText(value: string | null | undefined): boolean {
  return value === null || value === undefined || value.trim().length === 0;
}

/**
 * Fill still-missing project fields from the cached GitHub repository
 * metadata. Precedence (highest first): manual overrides, the curated
 * projects.json value, then this enrichment — enrichment only ever fills
 * values that are null/empty, it never overwrites a curated one.
 *
 * Fields present in `protectedFields` (i.e. named by a manual override for
 * this project) are never enriched, even when the override sets them to
 * null/empty on purpose: an override wins over everything, including the
 * repository metadata.
 *
 * - description/homepage/license: filled only when null or blank.
 * - tags: filled only when the curated list is empty; GitHub topics do not
 *   merge into a non-empty curated tag list.
 * - last_checked_at: advanced to the repo's pushed_at when that is newer.
 * - status (archived-repository derivation, build-only — projects.json is
 *   never rewritten): when the repository is archived, a curated
 *   "available" becomes "abandoned" in catalog.json. Precedence for
 *   `status` is: manual override > archived derivation > curated value.
 *   The derivation therefore never touches a project whose `status` a
 *   manual override fixes (`protectedFields` contains "status"). It also
 *   only ever downgrades "available": a curated "experimental",
 *   "abandoned" or "unknown" is left exactly as curated — an archived
 *   repo never makes a project look more abandoned than curation already
 *   says, and "unknown" is not upgraded on this signal alone. A legacy
 *   cached meta block without an `archived` flag derives nothing. A
 *   curated "soon" project first upgraded to "available" by
 *   deriveAvailableFromSoon (applied before this enrichment in
 *   buildCatalog) is then downgraded here when its repository is
 *   archived, so the net precedence for `status` is: manual override >
 *   archived derivation > soon derivation > curated value.
 * - media/icon are NOT enriched here: they pass through from the curated
 *   entry (import), and a manual override may replace them wholesale.
 *
 * Only github projects with a cache for the same repository are enriched.
 */
export function enrichProjectFromRepository(
  project: Project,
  cache: ReleaseCache | undefined,
  protectedFields: ReadonlySet<string> = new Set<string>(),
): Project {
  if (cache?.repository_meta === undefined || project.provider !== "github") {
    return { ...project };
  }
  const meta = cache.repository_meta;
  if (
    cache.repository.trim().toLowerCase() !== project.repository.trim().toLowerCase()
  ) {
    return { ...project };
  }
  const enriched: Project = { ...project };
  for (const field of ["description", "homepage", "license"] as const) {
    if (protectedFields.has(field)) {
      continue;
    }
    const value = meta[field];
    if (isBlankText(enriched[field]) && !isBlankText(value)) {
      enriched[field] = value;
    }
  }
  if (
    !protectedFields.has("tags") &&
    ((enriched.tags ?? []).length === 0 || (enriched.tags ?? []).every(isBlankText)) &&
    meta.topics.length > 0
  ) {
    const seen = new Set<string>();
    const topics: string[] = [];
    for (const topic of meta.topics) {
      const text = topic.trim();
      const key = text.toLowerCase();
      if (text.length > 0 && !seen.has(key)) {
        seen.add(key);
        topics.push(text);
      }
    }
    enriched.tags = topics;
  }
  // Archived-repository status derivation (see the doc comment above):
  // override > derived "abandoned" > curated, and only "available" is
  // downgraded. `meta.archived === true` keeps legacy caches that predate
  // the flag (undefined at runtime) from deriving anything.
  if (
    !protectedFields.has("status") &&
    meta.archived === true &&
    enriched.status === "available"
  ) {
    enriched.status = "abandoned";
  }
  if (!protectedFields.has("last_checked_at") && !isBlankText(meta.pushed_at)) {
    const pushed = normalizeTimestamp(meta.pushed_at);
    const current = normalizeTimestamp(enriched.last_checked_at);
    if (pushed !== null && (current === null || Date.parse(pushed) > Date.parse(current))) {
      enriched.last_checked_at = pushed;
    }
  }
  return enriched;
}

/**
 * "Soon" status derivation (build-only — projects.json is never
 * rewritten): a curated "soon" project whose release cache holds at
 * least one downloadable asset becomes "available" in catalog.json.
 * "Downloadable" means an asset with a non-empty https
 * `browser_download_url`; a bare tag or an asset without a URL (a
 * release that exists but publishes nothing a client can fetch) does
 * not upgrade the project. A manual override naming `status` always
 * wins, in both directions: the derivation is skipped entirely for
 * protected projects, so an override can keep a project "soon" despite
 * a downloadable asset, or pin it to any other status. Only a cache
 * naming the same repository counts. Applied before the repository
 * enrichment in buildCatalog, so an archived repository still
 * downgrades the upgraded "available" to "abandoned".
 */
export function deriveAvailableFromSoon(
  project: Project,
  cache: ReleaseCache | undefined,
  protectedFields: ReadonlySet<string> = new Set<string>(),
): Project {
  if (
    protectedFields.has("status") ||
    project.status !== "soon" ||
    cache === undefined ||
    cache.repository.trim().toLowerCase() !== project.repository.trim().toLowerCase() ||
    !cache.assets.some(
      (asset) => asset.browser_download_url !== null && isHttpsUrl(asset.browser_download_url),
    )
  ) {
    return { ...project };
  }
  return { ...project, status: "available" };
}

/**
 * The release object embedded into catalog.json for one cache file.
 * A cache that only records a failure (no tag, no assets) embeds as null,
 * so clients see "no known release" instead of an empty shell.
 */
export function embeddedRelease(cache: ReleaseCache | undefined): Release | null {
  if (cache === undefined) {
    return null;
  }
  if (cache.tag_name === null && cache.assets.length === 0) {
    return null;
  }
  return {
    tag_name: cache.tag_name,
    name: cache.name,
    published_at: cache.published_at,
    assets: cache.assets.map((asset) => ({
      name: asset.name,
      size: asset.size,
      digest: asset.digest,
      browser_download_url: asset.browser_download_url,
      platform: asset.platform,
    })),
  };
}

function maxTimestamp(values: Array<string | null | undefined>): string | null {
  let best: string | null = null;
  let bestTime = -1;
  for (const value of values) {
    const normalized = normalizeTimestamp(value);
    if (normalized === null) {
      continue;
    }
    const time = Date.parse(normalized);
    if (time > bestTime) {
      bestTime = time;
      best = normalized;
    }
  }
  return best;
}

/**
 * Deterministic generated_at: the newest embedded release publication,
 * falling back to the newest last_checked_at, then to the epoch. It is
 * derived from the data only, so rebuilding unchanged data yields a
 * byte-identical catalog.json and the update workflow can commit on a
 * plain git diff.
 */
export function deterministicGeneratedAt(projects: Project[]): string {
  const fromReleases = maxTimestamp(projects.map((project) => project.release?.published_at));
  if (fromReleases !== null) {
    return fromReleases;
  }
  const fromChecked = maxTimestamp(projects.map((project) => project.last_checked_at));
  if (fromChecked !== null) {
    return fromChecked;
  }
  return EPOCH_GENERATED_AT;
}

/** Rebuild a project object with the canonical key order for stable bytes. */
export function orderProject(project: Project, release: Release | null, includeRelease: boolean): Project {
  const ordered: Project = {
    id: project.id,
    name: project.name,
    aliases: [...project.aliases],
    console: project.console,
    developer: project.developer,
    description: project.description,
    provider: project.provider,
    repository: project.repository,
    homepage: project.homepage,
    license: project.license,
    status: project.status,
    requires_original_game: project.requires_original_game,
    original_game: project.original_game,
    cover: project.cover,
    hero: project.hero ?? null,
    media: [...(project.media ?? [])],
    icon: project.icon ?? null,
    genres: [...(project.genres ?? [])],
    tags: [...(project.tags ?? [])],
    players: project.players ?? null,
    downloads: project.downloads ?? null,
    features: [...(project.features ?? [])],
    credits: project.credits ?? null,
    released: project.released ?? null,
    // Android is dropped when the resolved release carries no Android asset:
    // the phone gates its whole catalog on that tag, so a stale tag (the
    // project declares Android but today's release ships no APK) shows a
    // game that cannot install instead of hiding one that currently can't.
    // A later release with an APK brings the tag back on the next rebuild.
    platforms: PLATFORMS.filter(
      (platform) =>
        project.platforms.includes(platform) &&
        (platform !== "android" || releaseHasAndroidAsset(project, release)),
    ),
    release_policy: {
      match: orderedMatch(project),
      exclude: [...project.release_policy.exclude],
    },
    last_checked_at: project.last_checked_at,
    source_refs: orderedSourceRefs(project),
    launcher: project.launcher,
  };
  if (project.manual_notes !== undefined) {
    ordered.manual_notes = project.manual_notes;
  }
  if (includeRelease) {
    ordered.release = release;
  }
  return ordered;
}

/** Whether the resolved release carries an Android asset the launcher can install: one tagged
 *  `android`, or one the project's Android match patterns name. Mirrors the launcher's own
 *  reading (catalog_entry_from_project: platform field first, then the match patterns). */
function releaseHasAndroidAsset(project: Project, release: Release | null): boolean {
  if (release === null) {
    return false;
  }
  if (release.assets.some((asset) => asset.platform === "android")) {
    return true;
  }
  const patterns = project.release_policy.match.android ?? [];
  return patterns.some((pattern) => release.assets.some((asset) => wildcardMatch(pattern, asset.name)));
}

function orderedMatch(project: Project): Project["release_policy"]["match"] {
  const match: Project["release_policy"]["match"] = {};
  for (const platform of PLATFORMS) {
    const patterns = project.release_policy.match[platform];
    if (patterns !== undefined && patterns.length > 0) {
      match[platform] = [...patterns];
    }
  }
  return match;
}

function orderedSourceRefs(project: Project): Project["source_refs"] {
  const refs: Project["source_refs"] = {};
  if (project.source_refs.upstream_id !== undefined) {
    refs.upstream_id = project.source_refs.upstream_id;
  }
  if (project.source_refs.upstream_url !== undefined) {
    refs.upstream_url = project.source_refs.upstream_url;
  }
  if (project.source_refs.discovery_query !== undefined) {
    refs.discovery_query = project.source_refs.discovery_query;
  }
  if (project.source_refs.discovered_at !== undefined) {
    refs.discovered_at = project.source_refs.discovered_at;
  }
  return refs;
}

/** projects + overrides + caches -> the full catalog document. */
export function buildCatalog(
  projects: Project[],
  cachesById: ReadonlyMap<string, ReleaseCache>,
  overrides: ManualOverrides,
): { catalog: import("./types.js").CatalogFile; warnings: string[] } {
  const { projects: overridden, warnings } = applyManualOverrides(projects, overrides);
  const withReleases = overridden.map((project) => {
    const cache = cachesById.get(project.id);
    // Fields named by an override are protected from repository enrichment,
    // even when the override deliberately sets them null/empty.
    const overrideFields = overrides[project.id] ?? {};
    const protectedFields = new Set(
      Object.keys(overrideFields).filter((field) => PROJECT_FIELDS.has(field)),
    );
    // Soon derivation first, then repository enrichment: an upgraded
    // "available" from a soon project can still be downgraded to
    // "abandoned" by the archived-repository derivation, while a
    // manual status override (protected) blocks both derivations.
    const soonDerived = deriveAvailableFromSoon(project, cache, protectedFields);
    const enriched = enrichProjectFromRepository(soonDerived, cache, protectedFields);
    return orderProject(enriched, embeddedRelease(cache), true);
  });
  withReleases.sort(compareProjectsById);
  return {
    catalog: {
      schema_version: 1,
      generated_at: deterministicGeneratedAt(withReleases),
      projects: withReleases,
    },
    warnings,
  };
}
