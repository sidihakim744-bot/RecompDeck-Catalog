// Slugs, repository parsing and small text helpers.
//
// One place decides what a repository string means (provider + normalised
// form) and what a project id looks like, so the import, the resolver, the
// validator and discovery can never drift apart.

import type { Provider } from "./types.js";

/** ASCII kebab slug: lower-case, every run of non [a-z0-9] becomes one "-". */
export function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Project id derived from a repository: slug(owner) + "-" + slug(repo).
 * When owner and repo are the same word (owner/repo identical, common on
 * GitHub), the id collapses to that single slug. GitLab subgroups simply
 * join every segment. Returns "" when nothing usable remains.
 */
export function projectIdFromRepository(provider: Provider, repository: string): string {
  if (provider === "other") {
    return slugify(repository);
  }
  const slugs = repository
    .split("/")
    .map((segment) => slugify(segment))
    .filter((segment) => segment.length > 0);
  if (slugs.length === 0) {
    return "";
  }
  if (slugs.length === 2 && slugs[0] === slugs[1]) {
    return slugs[0] as string;
  }
  return slugs.join("-");
}

export interface ParsedRepository {
  provider: Provider;
  repository: string;
}

function stripGitSuffix(repository: string): string {
  return repository.replace(/\.git$/i, "");
}

const KNOWN_HOST_PROVIDERS: Record<string, Provider> = {
  "github.com": "github",
  "www.github.com": "github",
  "gitlab.com": "gitlab",
  "www.gitlab.com": "gitlab",
  "codeberg.org": "codeberg",
  "www.codeberg.org": "codeberg",
};

/**
 * Turn a raw repository string into {provider, repository}.
 *
 * Precedence: an https URL's host wins (github.com/gitlab.com/codeberg.org
 * become owner/repo paths; any other host stays verbatim as "other"), then
 * an explicit host hint from the source data, then the owner/repo shape
 * (assumed GitHub), then free-form "other" kept exactly as given.
 * Returns null for empty or whitespace-containing strings.
 */
export function parseRepository(raw: string, hostHint?: string | null): ParsedRepository | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || /\s/.test(trimmed)) {
    return null;
  }

  if (/^https?:\/\//i.test(trimmed)) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      return null;
    }
    const host = url.hostname.toLowerCase();
    const provider = KNOWN_HOST_PROVIDERS[host];
    if (provider === undefined) {
      return { provider: "other", repository: trimmed };
    }
    const segments = url.pathname
      .split("/")
      .filter((segment) => segment.length > 0)
      .map((segment) => decodeURIComponent(segment));
    if (provider === "gitlab") {
      if (segments.length < 2) {
        return null;
      }
      return { provider, repository: stripGitSuffix(segments.join("/")) };
    }
    if (segments.length < 2) {
      return null;
    }
    const ownerRepo = `${segments[0]}/${stripGitSuffix(segments[1] as string)}`;
    return { provider, repository: ownerRepo };
  }

  const hint = hostHint?.trim().toLowerCase();
  if (hint === "github" || hint === "gitlab" || hint === "codeberg") {
    return { provider: hint, repository: stripGitSuffix(trimmed) };
  }
  if (hint === "other") {
    return { provider: "other", repository: trimmed };
  }

  if (/^[^/\s]+\/[^/\s]+$/.test(trimmed)) {
    return { provider: "github", repository: stripGitSuffix(trimmed) };
  }
  return { provider: "other", repository: trimmed };
}

/** Case-insensitive identity of a repository, used for de-duplication. */
export function repositoryKey(provider: Provider, repository: string): string {
  return `${provider}:${repository.trim().toLowerCase()}`;
}

const SEGMENT = "[A-Za-z0-9_.-]+";

/** Per-provider repository shape, enforced by the validator and the import. */
export function isValidRepositoryForProvider(provider: Provider, repository: string): boolean {
  if (typeof repository !== "string" || repository.length === 0 || /\s/.test(repository)) {
    return false;
  }
  const ownerRepo = new RegExp(`^${SEGMENT}/${SEGMENT}$`);
  const nested = new RegExp(`^${SEGMENT}(/${SEGMENT})+$`);
  const segmentsOk = (value: string): boolean =>
    value
      .split("/")
      .every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
  if (provider === "github" || provider === "codeberg") {
    return ownerRepo.test(repository) && segmentsOk(repository);
  }
  if (provider === "gitlab") {
    return nested.test(repository) && segmentsOk(repository);
  }
  return true;
}

/** Split "owner/repo" for the GitHub-style APIs. Null when not exactly two segments. */
export function ownerRepo(repository: string): { owner: string; repo: string } | null {
  const parts = repository.split("/").filter((part) => part.length > 0);
  if (parts.length !== 2) {
    return null;
  }
  return { owner: parts[0] as string, repo: parts[1] as string };
}

/** Non-empty trimmed string, or null for anything else. */
export function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** True when the value parses as an https URL. Plain http is rejected on purpose. */
export function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

/** True for http and https URLs (used for `hero`, which keeps upstream's scheme). */
export function isHttpOrHttpsUrl(value: string): boolean {
  try {
    const protocol = new URL(value).protocol;
    return protocol === "https:" || protocol === "http:";
  } catch {
    return false;
  }
}

/** First value that is a well-formed https URL, else null. */
export function firstHttpsUrl(...values: Array<string | null>): string | null {
  for (const value of values) {
    if (value !== null && isHttpsUrl(value)) {
      return value;
    }
  }
  return null;
}

/** Parse a timestamp and re-emit it in canonical ISO form (…Z with millis). */
export function normalizeTimestamp(value: string | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  const time = Date.parse(value);
  if (Number.isNaN(time)) {
    return null;
  }
  return new Date(time).toISOString();
}

export function isValidTimestamp(value: string): boolean {
  return !Number.isNaN(Date.parse(value)) && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(value);
}

/** Deterministic string comparison (code-unit order, locale-independent). */
export function compareStrings(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}
