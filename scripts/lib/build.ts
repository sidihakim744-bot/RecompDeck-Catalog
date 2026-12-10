// Catalog construction shared by the build script and the validator
// fixtures: manual overrides, cache embedding, deterministic ordering and
// the data-derived generated_at. Idempotence lives here: the same inputs
// always produce the same bytes, with no wall clock involved.

import { PLATFORMS, type ManualOverrides, type Project, type Release, type ReleaseCache } from "./types.js";
import { compareStrings, normalizeTimestamp } from "./repository.js";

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
    platforms: PLATFORMS.filter((platform) => project.platforms.includes(platform)),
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
    return orderProject(project, embeddedRelease(cache), true);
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
