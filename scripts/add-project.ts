// Assisted addition of one GitHub project to data/projects.json.
//
//   npm run add-project -- owner/repo [--id slug] [--name Display]
//       [--original "Game Title"] [--console CODE] [--requires-original]
//       [--dry-run] [--projects PATH]
//
// Accepts `owner/repo`, `github.com/owner/repo` and
// `https://github.com/owner/repo` (optional `.git`, trailing slash or
// extra URL path). The default id follows the existing convention
// (scripts/lib/repository.ts): slug(owner) + "-" + slug(repo), collapsing
// to the single slug when owner and repo are the same word. An explicit
// --id wins. Rejections happen WITHOUT any write: malformed input, an
// already-listed repository (case-insensitive) or an already-taken id.
//
// Metadata (non-dry-run only) comes from the GitHub API through the same
// helpers as scripts/resolve-releases.ts: GET /repos/{owner}/{repo} for
// description/homepage/SPDX license, and GET .../releases/latest (404
// tolerated) to pick status "available" vs "soon". Bearer $GITHUB_TOKEN
// is used when set; failures abort before anything is written.
// --dry-run is fully offline and deterministic like the unit tests: it
// prints the JSON entry built from the flags alone and writes nothing.
//
// The entry is appended at the end of data/projects.json by inserting
// its formatted block before the closing bracket, so the diff is limited
// to the added entry (same 2-space format and key order as the file).
// Next step after a real add:
//   npm run resolve -- --ids <id> && npm run build && npm run validate

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  fetchGithubJson,
  githubApiUrl,
  parseGithubRepository,
  type GithubRepository,
} from "./lib/github.js";
import { dataPath, parseArgs } from "./lib/io.js";
import {
  isHttpsUrl,
  isValidRepositoryForProvider,
  nonEmptyString,
  projectIdFromRepository,
  repositoryKey,
  slugify as slugifyText,
} from "./lib/repository.js";
import type { Project, ProjectsFile } from "./lib/types.js";

/** Lower-case, every run of non [a-z0-9] becomes one "-". Re-exported so
 *  callers/tests have one obvious import; the implementation (and the
 *  trailing/leading-dash trimming) lives in scripts/lib/repository.ts. */
export const slugify = slugifyText;

const ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const VALUE_FLAGS = ["id", "name", "original", "console", "projects"];

const USAGE =
  "Usage: npm run add-project -- owner/repo [--id slug] [--name Display] " +
  '[--original "Game Title"] [--console CODE] [--requires-original] [--dry-run] [--projects PATH]';

export interface ParsedRepoInput {
  owner: string;
  repo: string;
  /** Canonical "owner/repo" as given (case preserved, ".git" stripped). */
  repository: string;
}

function stripGitSuffix(value: string): string {
  return value.replace(/\.git$/i, "");
}

function decodedSegments(pathname: string): string[] | null {
  try {
    return pathname
      .split("/")
      .filter((segment) => segment.length > 0)
      .map((segment) => decodeURIComponent(segment));
  } catch {
    return null;
  }
}

/**
 * Parse `owner/repo`, `github.com/owner/repo` (scheme optional) or a
 * github.com URL into {owner, repo, repository}. Returns null for
 * anything else: empty/whitespace input, another host, a missing segment,
 * or (plain form) more than one slash. URL paths below the repository
 * (e.g. /tree/main) are ignored, mirroring parseRepository().
 */
export function parseRepoInput(input: string): ParsedRepoInput | null {
  const trimmed = input.trim();
  if (trimmed.length === 0 || /\s/.test(trimmed)) {
    return null;
  }

  let candidate: string | null = null;
  if (/^https?:\/\//i.test(trimmed) || /^(www\.)?github\.com\//i.test(trimmed)) {
    let url: URL;
    try {
      url = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    } catch {
      return null;
    }
    const host = url.hostname.toLowerCase();
    if (host !== "github.com" && host !== "www.github.com") {
      return null;
    }
    const segments = decodedSegments(url.pathname);
    if (segments === null || segments.length < 2) {
      return null;
    }
    candidate = `${segments[0] as string}/${stripGitSuffix(segments[1] as string)}`;
  } else if (!trimmed.includes("://")) {
    candidate = stripGitSuffix(trimmed);
  }
  if (candidate === null || !isValidRepositoryForProvider("github", candidate)) {
    return null;
  }
  const slash = candidate.indexOf("/");
  return {
    owner: candidate.slice(0, slash),
    repo: candidate.slice(slash + 1),
    repository: candidate,
  };
}

/** The id a new entry gets: explicit --id (validated) or the repo slug. */
export function projectIdFor(parsed: ParsedRepoInput, explicitId?: string | null): string {
  const explicit = explicitId?.trim() ?? "";
  if (explicit.length > 0) {
    if (!ID_PATTERN.test(explicit)) {
      throw new Error(
        `--id "${explicit}" is not a valid project id (expected kebab-case: ${ID_PATTERN.source})`,
      );
    }
    return explicit;
  }
  const derived = projectIdFromRepository("github", parsed.repository);
  if (derived.length === 0) {
    throw new Error(`cannot derive a project id from repository "${parsed.repository}"`);
  }
  return derived;
}

export type DuplicateHit =
  | { kind: "repository"; project: Project }
  | { kind: "id"; project: Project };

/**
 * First duplicate blocking a new entry, or null. Repository identity is
 * case-insensitive (provider-scoped, like the validator/dedupe); ids are
 * compared case-insensitively too. Repository is reported first when an
 * existing entry matches on both.
 */
export function findDuplicate(
  projects: readonly Project[],
  repository: string,
  id: string,
): DuplicateHit | null {
  const wantedKey = repositoryKey("github", repository);
  for (const project of projects) {
    if (repositoryKey(project.provider, project.repository) === wantedKey) {
      return { kind: "repository", project };
    }
  }
  const wantedId = id.toLowerCase();
  for (const project of projects) {
    if (project.id.toLowerCase() === wantedId) {
      return { kind: "id", project };
    }
  }
  return null;
}

export interface BuildEntryOptions {
  /** Explicit project id; defaults to the slug derived from the repository. */
  id?: string | null;
  /** Display name; defaults to the repository name segment (case preserved). */
  name?: string | null;
  /** Original game title, or null when unknown/not applicable. */
  originalGame?: string | null;
  /** Original platform slug; defaults to "pc". Normalised via slugify. */
  console?: string | null;
  requiresOriginalGame?: boolean;
  /** True when GET .../releases/latest answered 200 -> status "available". */
  hasRelease?: boolean;
  description?: string | null;
  /** Kept only when https (the schema rejects http homepages). */
  homepage?: string | null;
  /** SPDX id; "NOASSERTION"/missing become null. */
  license?: string | null;
}

/**
 * Build one projects.json entry in the file's exact key order.
 * Empty/unknown fields use the values existing entries carry for
 * not-yet-curated data (nulls and empty lists); players/downloads start
 * at 0 per the add-project contract. Pure: no I/O, throws on a bad id
 * or an un-slugifiable --console.
 */
export function buildEntry(
  input: ParsedRepoInput | string,
  options: BuildEntryOptions = {},
): Project {
  const parsed = typeof input === "string" ? parseRepoInput(input) : input;
  if (parsed === null) {
    throw new Error(`invalid repository "${input}" (expected owner/repo or a github.com URL)`);
  }
  const id = projectIdFor(parsed, options.id);

  let consoleSlug = "pc";
  if (options.console !== undefined && options.console !== null) {
    consoleSlug = slugifyText(options.console);
    if (consoleSlug.length === 0) {
      throw new Error(`--console "${options.console}" does not produce a usable console slug`);
    }
  }

  const homepage = nonEmptyString(options.homepage);
  const licenseRaw = nonEmptyString(options.license);
  return {
    id,
    name: nonEmptyString(options.name) ?? parsed.repo,
    aliases: [],
    console: consoleSlug,
    developer: parsed.owner,
    description: nonEmptyString(options.description),
    provider: "github",
    repository: parsed.repository,
    homepage: homepage !== null && isHttpsUrl(homepage) ? homepage : null,
    license: licenseRaw === "NOASSERTION" ? null : licenseRaw,
    status: options.hasRelease === true ? "available" : "soon",
    requires_original_game: options.requiresOriginalGame === true,
    original_game: nonEmptyString(options.originalGame),
    cover: null,
    hero: null,
    media: [],
    icon: null,
    genres: ["other"],
    tags: [],
    players: 0,
    downloads: 0,
    features: [],
    credits: null,
    released: null,
    platforms: [],
    release_policy: { match: {}, exclude: [] },
    last_checked_at: null,
    source_refs: {},
    launcher: null,
  };
}

/**
 * Append `entry` at the end of the projects array in `content`,
 * preserving the existing formatting byte-for-byte outside the inserted
 * block (2-space JSON; entry key order comes from buildEntry). Falls
 * back to a full re-serialisation only for an empty array or a file not
 * laid out one-entry-per-block.
 */
export function appendProjectEntry(content: string, entry: Project): string {
  let parsedFile: ProjectsFile | Project[];
  try {
    parsedFile = JSON.parse(content) as ProjectsFile | Project[];
  } catch {
    throw new Error("projects file is not valid JSON — nothing written");
  }
  const projects = Array.isArray(parsedFile) ? parsedFile : parsedFile?.projects;
  if (!Array.isArray(projects)) {
    throw new Error("projects file has no projects array — nothing written");
  }
  if (projects.length === 0) {
    const empty: ProjectsFile = { schema_version: 1, projects: [entry] };
    return `${JSON.stringify(empty, null, 2)}\n`;
  }

  const lines = content.split("\n");
  let closingIndex = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if ((lines[i] as string).trim() === "]") {
      closingIndex = i;
      break;
    }
  }
  const head = closingIndex === -1 ? [] : lines.slice(0, closingIndex);
  const lastLine = head[head.length - 1] ?? "";
  if (closingIndex === -1 || !lastLine.trim().endsWith("}")) {
    // Unexpected layout (e.g. minified): rewrite canonically rather than
    // guessing where the array ends.
    if (Array.isArray(parsedFile)) {
      return `${JSON.stringify([...parsedFile, entry], null, 2)}\n`;
    }
    const rewritten: ProjectsFile = {
      schema_version: 1,
      projects: [...parsedFile.projects, entry],
    };
    return `${JSON.stringify(rewritten, null, 2)}\n`;
  }

  const closingLine = lines[closingIndex] as string;
  const closingIndent = closingLine.slice(0, closingLine.length - closingLine.trimStart().length);
  const entryIndent = `${closingIndent}  `;
  const entryLines = JSON.stringify(entry, null, 2)
    .split("\n")
    .map((line) => `${entryIndent}${line}`);
  head[head.length - 1] = `${lastLine},`;
  return [...head, ...entryLines, ...lines.slice(closingIndex)].join("\n");
}

/** First positional token (owner/repo), mirroring parseArgs' value rules. */
function findRepoArgument(argv: string[]): string[] {
  const valueSet = new Set(VALUE_FLAGS);
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (arg === "--") {
      continue;
    }
    if (arg.startsWith("--")) {
      const body = arg.slice(2);
      const eq = body.indexOf("=");
      if (eq === -1 && valueSet.has(body)) {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          i += 1;
        }
      }
      continue;
    }
    positionals.push(arg);
  }
  return positionals;
}

function readProjects(projectsPath: string): { content: string; projects: Project[] } {
  const content = readFileSync(projectsPath, "utf8");
  let parsedFile: ProjectsFile | Project[];
  try {
    parsedFile = JSON.parse(content) as ProjectsFile | Project[];
  } catch {
    throw new Error(`${projectsPath} is not valid JSON — nothing written`);
  }
  const projects = Array.isArray(parsedFile) ? parsedFile : parsedFile?.projects;
  if (!Array.isArray(projects)) {
    throw new Error(`${projectsPath} has no projects array — nothing written`);
  }
  return { content, projects };
}

async function fetchRepositoryMeta(
  parsed: ParsedRepoInput,
  token: string | null,
): Promise<GithubRepository> {
  let result;
  try {
    result = await fetchGithubJson(
      githubApiUrl(
        `/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}`,
      ),
      { token },
    );
  } catch (error) {
    throw new Error(
      `network error fetching repository ${parsed.repository}: ` +
        `${error instanceof Error ? error.message : String(error)} — nothing written`,
    );
  }
  if (result.rateLimited) {
    throw new Error(
      `GitHub API rate limit hit fetching ${parsed.repository} (HTTP ${result.status}) — ` +
        `nothing written; re-run with GITHUB_TOKEN set`,
    );
  }
  if (result.status !== 200) {
    throw new Error(
      `GitHub API returned HTTP ${result.status} for ${parsed.repository} — nothing written`,
    );
  }
  const meta = parseGithubRepository(result.data);
  if (meta === null) {
    throw new Error(`GitHub returned an unusable repository payload for ${parsed.repository}`);
  }
  return meta;
}

async function fetchHasRelease(parsed: ParsedRepoInput, token: string | null): Promise<boolean> {
  let result;
  try {
    result = await fetchGithubJson(
      githubApiUrl(
        `/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/releases/latest`,
      ),
      { token },
    );
  } catch (error) {
    throw new Error(
      `network error fetching the latest release of ${parsed.repository}: ` +
        `${error instanceof Error ? error.message : String(error)} — nothing written`,
    );
  }
  if (result.rateLimited) {
    throw new Error(
      `GitHub API rate limit hit fetching ${parsed.repository} releases (HTTP ${result.status}) — ` +
        `nothing written; re-run with GITHUB_TOKEN set`,
    );
  }
  if (result.status !== 200 && result.status !== 404) {
    console.warn(
      `warning: releases/latest returned HTTP ${result.status} for ${parsed.repository}; ` +
        `treating it as release-less (status "soon")`,
    );
  }
  return result.status === 200;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const args = parseArgs(argv, VALUE_FLAGS);
  const dryRun = args.flags.has("dry-run");

  const positionals = findRepoArgument(argv);
  if (positionals.length !== 1) {
    throw new Error(`${USAGE}\nExpected exactly one owner/repo argument, got ${positionals.length}.`);
  }
  const parsed = parseRepoInput(positionals[0] as string);
  if (parsed === null) {
    throw new Error(
      `invalid repository "${positionals[0]}" (expected owner/repo or a github.com URL) — nothing written`,
    );
  }

  const projectsOption = args.options.get("projects");
  const projectsPath =
    projectsOption !== undefined && projectsOption.length > 0
      ? path.isAbsolute(projectsOption)
        ? projectsOption
        : path.resolve(process.cwd(), projectsOption)
      : dataPath("projects.json");

  const { content, projects } = readProjects(projectsPath);
  const id = projectIdFor(parsed, args.options.get("id"));

  const duplicate = findDuplicate(projects, parsed.repository, id);
  if (duplicate !== null) {
    if (duplicate.kind === "repository") {
      throw new Error(
        `repository ${parsed.repository} is already listed as project "${duplicate.project.id}" — nothing written`,
      );
    }
    throw new Error(
      `project id "${id}" is already taken by ${duplicate.project.repository} — nothing written`,
    );
  }

  const sharedOptions: BuildEntryOptions = {
    id,
    name: args.options.get("name") ?? null,
    originalGame: args.options.get("original") ?? null,
    console: args.options.get("console") ?? null,
    requiresOriginalGame: args.flags.has("requires-original"),
  };

  if (dryRun) {
    const preview = buildEntry(parsed, { ...sharedOptions, hasRelease: false });
    console.log(JSON.stringify(preview, null, 2));
    return;
  }

  const token = process.env.GITHUB_TOKEN?.trim() ? process.env.GITHUB_TOKEN.trim() : null;
  if (token === null) {
    console.warn(
      "warning: GITHUB_TOKEN is not set — anonymous GitHub API use (60 requests/hour). " +
        "Set GITHUB_TOKEN for full reliability.",
    );
  }
  const meta = await fetchRepositoryMeta(parsed, token);
  const hasRelease = await fetchHasRelease(parsed, token);

  const entry = buildEntry(parsed, {
    ...sharedOptions,
    hasRelease,
    description: meta.description,
    homepage: meta.homepage,
    license: meta.license,
  });

  writeFileSync(projectsPath, appendProjectEntry(content, entry), "utf8");
  console.log(`Added project "${entry.id}" (${entry.repository}) to ${projectsPath}.`);
  console.log("Next: npm run resolve -- --ids " + entry.id + " && npm run build && npm run validate");
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  main().catch((error: unknown) => {
    console.error(`add-project failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
