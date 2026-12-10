// Resolve the latest official release of every GitHub project through the
// GitHub REST API and refresh the per-project caches in data/releases/.
// Release-policy overrides are applied first, so a curated repository or
// asset pattern in manual-overrides.json is what gets resolved.
//
//   npm run resolve -- [--limit N] [--ids a,b] [--dry-run]
//
// Rules (see docs/CATALOG-API.md for the full contract):
// - GET /repos/{owner}/{repo}/releases/latest first; on failure, fall back
//   to /releases and pick per chooseFallbackRelease() (latest stable wins;
//   prereleases only when nothing stable exists — many recomp projects
//   publish only prereleases).
// - Authorization: Bearer $GITHUB_TOKEN when set, anonymous otherwise
//   (with a warning: 60 req/h anonymous vs 5000 authenticated).
// - If-None-Match from the cache: a 304 keeps the cache file untouched.
// - Rate limited (403/429 with x-ratelimit-remaining: 0 or Retry-After):
//   stop resolving the rest, keep every previous cache, print a clear
//   summary, exit 0. One bad repo never fails the whole run: its cache is
//   marked with a timestamped error (last good data preserved) and the
//   loop continues.
// - Unchanged releases do not rewrite their cache (fetched_at preserved),
//   which is what makes the update workflow's plain `git diff` meaningful.
// - Non-GitHub providers are skipped (their seeded caches stay as-is).

import path from "node:path";
import { pathToFileURL } from "node:url";
import { applyManualOverrides } from "./lib/build.js";
import {
  buildReleaseFromGithub,
  chooseFallbackRelease,
  fetchGithubJson,
  githubApiUrl,
  parseGithubRelease,
  type GithubRelease,
} from "./lib/github.js";
import { dataPath, fileExists, parseArgs, readJsonFile, writeJsonFile } from "./lib/io.js";
import { ownerRepo, repositoryKey } from "./lib/repository.js";
import type { GithubFetchResult } from "./lib/github.js";
import type {
  ManualOverrides,
  Project,
  ProjectsFile,
  Release,
  ReleaseCache,
} from "./lib/types.js";

function sameRelease(a: Release, b: Release): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface ResolverContext {
  token: string | null;
  dryRun: boolean;
  now: string;
}

function cachePath(id: string): string {
  return dataPath("releases", `${id}.json`);
}

function readCache(id: string): ReleaseCache | null {
  const file = cachePath(id);
  if (!fileExists(file)) {
    return null;
  }
  try {
    return readJsonFile<ReleaseCache>(file);
  } catch {
    console.warn(`warning: unreadable cache for ${id}, treating as missing`);
    return null;
  }
}

/** Write a failure-marked cache, preserving the last good release data. */
function markError(
  ctx: ResolverContext,
  project: Project,
  previous: ReleaseCache | null,
  message: string,
  status?: number,
): boolean {
  const keepPrevious =
    previous !== null &&
    repositoryKey(project.provider, previous.repository) ===
      repositoryKey(project.provider, project.repository);
  const error: ReleaseCache["error"] = { at: ctx.now, message };
  if (status !== undefined) {
    error.status = status;
  }
  if (keepPrevious && previous.error?.message === message && previous.error?.status === status) {
    return false;
  }
  const cache: ReleaseCache = {
    repository: project.repository,
    etag: keepPrevious ? previous.etag : null,
    fetched_at: ctx.now,
    tag_name: keepPrevious ? previous.tag_name : null,
    name: keepPrevious ? previous.name : null,
    published_at: keepPrevious ? previous.published_at : null,
    assets: keepPrevious ? previous.assets : [],
    source: keepPrevious && previous.tag_name !== null ? previous.source : "github-api",
    error,
  };
  if (!ctx.dryRun) {
    writeJsonFile(cachePath(project.id), cache);
  }
  return true;
}

/** Store a successfully resolved release; returns true when the cache changed. */
function storeRelease(
  ctx: ResolverContext,
  project: Project,
  previous: ReleaseCache | null,
  release: Release,
  etag: string | null,
): boolean {
  if (previous !== null && sameRelease(previous, release)) {
    return false;
  }
  const cache: ReleaseCache = {
    repository: project.repository,
    etag: etag ?? previous?.etag ?? null,
    fetched_at: ctx.now,
    tag_name: release.tag_name,
    name: release.name,
    published_at: release.published_at,
    assets: release.assets,
    source: "github-api",
  };
  if (!ctx.dryRun) {
    writeJsonFile(cachePath(project.id), cache);
  }
  return true;
}

type ResolveOutcome =
  | { kind: "updated" }
  | { kind: "unchanged" }
  | { kind: "not-modified" }
  | { kind: "error"; message: string }
  | { kind: "rate-limited"; detail: string };

async function fallbackRelease(
  ctx: ResolverContext,
  owner: string,
  repo: string,
): Promise<{ release: GithubRelease | null; failure: GithubFetchResult | null; networkError: string | null }> {
  let result: GithubFetchResult;
  try {
    result = await fetchGithubJson(
      githubApiUrl(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases?per_page=100`),
      { token: ctx.token },
    );
  } catch (error) {
    return { release: null, failure: null, networkError: errorMessageOf(error) };
  }
  if (result.status !== 200) {
    return { release: null, failure: result, networkError: null };
  }
  const items = Array.isArray(result.data) ? result.data : [];
  const parsed = items
    .map((item) => parseGithubRelease(item))
    .filter((release): release is GithubRelease => release !== null);
  return { release: chooseFallbackRelease(parsed), failure: null, networkError: null };
}

async function resolveProject(ctx: ResolverContext, project: Project): Promise<ResolveOutcome> {
  const parsedRepo = ownerRepo(project.repository);
  if (parsedRepo === null) {
    return { kind: "error", message: `repository "${project.repository}" is not owner/repo` };
  }
  const previous = readCache(project.id);
  const previousEtag =
    previous !== null &&
    repositoryKey(project.provider, previous.repository) ===
      repositoryKey(project.provider, project.repository)
      ? previous.etag
      : null;

  let latest: GithubFetchResult;
  try {
    latest = await fetchGithubJson(
      githubApiUrl(
        `/repos/${encodeURIComponent(parsedRepo.owner)}/${encodeURIComponent(parsedRepo.repo)}/releases/latest`,
      ),
      { token: ctx.token, etag: previousEtag },
    );
  } catch (error) {
    const message = `network error fetching latest release: ${errorMessageOf(error)}`;
    markError(ctx, project, previous, message);
    return { kind: "error", message };
  }
  if (latest.rateLimited) {
    return {
      kind: "rate-limited",
      detail: `GitHub API rate limit hit at ${project.id} (HTTP ${latest.status}); remaining projects keep their previous caches`,
    };
  }
  if (latest.status === 304) {
    return { kind: "not-modified" };
  }

  let release: GithubRelease | null = null;
  let latestEtag = latest.etag;
  if (latest.status === 200) {
    release = parseGithubRelease(latest.data);
    if (release === null) {
      const message = "latest release payload had no usable tag_name";
      markError(ctx, project, previous, message, latest.status);
      return { kind: "error", message };
    }
  } else {
    const fallback = await fallbackRelease(ctx, parsedRepo.owner, parsedRepo.repo);
    if (fallback.networkError !== null) {
      const message = `network error fetching releases: ${fallback.networkError}`;
      markError(ctx, project, previous, message);
      return { kind: "error", message };
    }
    if (fallback.failure !== null && fallback.failure.rateLimited) {
      return {
        kind: "rate-limited",
        detail: `GitHub API rate limit hit at ${project.id} (HTTP ${fallback.failure.status}); remaining projects keep their previous caches`,
      };
    }
    if (fallback.release === null) {
      const status = fallback.failure?.status ?? latest.status;
      const message =
        latest.status === 404
          ? "no releases found (latest endpoint 404 and no usable release in /releases)"
          : `GitHub API returned HTTP ${status} for latest release and no usable fallback release`;
      markError(ctx, project, previous, message, status);
      return { kind: "error", message };
    }
    release = fallback.release;
    // The /releases payload has a different ETag than /releases/latest:
    // keep the previous latest-etag (storeRelease falls back to it) so
    // the next conditional request still targets the right resource.
    latestEtag = null;
  }

  const built = buildReleaseFromGithub(release, project.release_policy);
  const changed = storeRelease(ctx, project, previous, built, latestEtag);
  return { kind: changed ? "updated" : "unchanged" };
}

function readProjectsWithOverrides(): Project[] {
  const file = readJsonFile<ProjectsFile | Project[]>(dataPath("projects.json"));
  const projects = Array.isArray(file) ? file : file.projects;
  const overridesPath = dataPath("manual-overrides.json");
  const overrides: ManualOverrides = fileExists(overridesPath)
    ? readJsonFile<ManualOverrides>(overridesPath)
    : {};
  const { projects: applied, warnings } = applyManualOverrides(projects, overrides);
  for (const warning of warnings) {
    console.warn(`warning: ${warning}`);
  }
  return applied;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const dryRun = args.flags.has("dry-run");
  const token = process.env.GITHUB_TOKEN?.trim() ? process.env.GITHUB_TOKEN.trim() : null;
  if (token === null) {
    console.warn(
      "warning: GITHUB_TOKEN is not set — anonymous GitHub API use (60 requests/hour). " +
        "Set GITHUB_TOKEN for full runs; the scheduled workflow does.",
    );
  }

  let limit: number | null = null;
  const limitRaw = args.options.get("limit");
  if (limitRaw !== undefined) {
    limit = Number.parseInt(limitRaw, 10);
    if (!Number.isFinite(limit) || limit <= 0) {
      throw new Error(`--limit expects a positive integer, got "${limitRaw}"`);
    }
  }
  const idsRaw = args.options.get("ids");
  const wantedIds =
    idsRaw === undefined || idsRaw.trim().length === 0
      ? null
      : new Set(idsRaw.split(",").map((id) => id.trim()).filter((id) => id.length > 0));

  const allProjects = readProjectsWithOverrides();
  const sorted = [...allProjects].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  let candidates = wantedIds === null ? sorted : sorted.filter((project) => wantedIds.has(project.id));
  if (wantedIds !== null) {
    for (const id of wantedIds) {
      if (!sorted.some((project) => project.id === id)) {
        console.warn(`warning: --ids contains unknown project id "${id}"`);
      }
    }
  }
  const skippedProvider = candidates.filter((project) => project.provider !== "github").length;
  candidates = candidates.filter((project) => project.provider === "github");
  if (limit !== null) {
    candidates = candidates.slice(0, limit);
  }

  const ctx: ResolverContext = { token, dryRun, now: new Date().toISOString() };
  const counts = { updated: 0, unchanged: 0, notModified: 0, errors: 0 };
  let rateLimitDetail: string | null = null;

  for (const project of candidates) {
    const outcome = await resolveProject(ctx, project);
    ctx.now = new Date().toISOString();
    if (outcome.kind === "updated") {
      counts.updated += 1;
    } else if (outcome.kind === "unchanged") {
      counts.unchanged += 1;
    } else if (outcome.kind === "not-modified") {
      counts.notModified += 1;
    } else if (outcome.kind === "error") {
      counts.errors += 1;
      console.warn(`warning: ${project.id}: ${outcome.message}`);
    } else {
      rateLimitDetail = outcome.detail;
      break;
    }
  }

  const processed = counts.updated + counts.unchanged + counts.notModified + counts.errors;
  console.log(
    `Resolve summary: ${candidates.length} GitHub projects considered, ${skippedProvider} non-GitHub skipped, ` +
      `${processed} processed (updated ${counts.updated}, unchanged ${counts.unchanged}, ` +
      `304 not-modified ${counts.notModified}, errors ${counts.errors})${dryRun ? " [dry-run: nothing written]" : ""}`,
  );
  if (rateLimitDetail !== null) {
    console.warn(`Rate limited — stopped cleanly: ${rateLimitDetail}.`);
    console.warn("All previous caches were kept; re-run later (or with a token) to finish.");
  }
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  main().catch((error: unknown) => {
    console.error(`resolve failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
