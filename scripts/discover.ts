// Discovery: find recompilation/decompilation projects on GitHub that are
// not in the catalog yet, and write them to data/candidates.json as a
// curation queue. This script NEVER touches projects.json or catalog.json
// and never publishes anything — a human promotes candidates by hand.
//
//   npm run discover -- [--dry-run]
//
// Choice made here (documented in docs/CATALOG-API.md): a candidate whose
// repository is already curated is kept with status "already-listed"
// instead of being silently dropped, so the queue stays auditable.
// generated_at is the newest discovered_at (data-derived), so a weekly
// run that finds nothing new produces no diff.

import path from "node:path";
import { pathToFileURL } from "node:url";
import { fetchGithubJson, githubApiUrl } from "./lib/github.js";
import { dataPath, fileExists, parseArgs, readJsonFile, writeJsonFile } from "./lib/io.js";
import { isValidTimestamp, nonEmptyString, repositoryKey } from "./lib/repository.js";
import { EPOCH_GENERATED_AT } from "./lib/build.js";
import type { Candidate, CandidatesFile, Project, ProjectsFile } from "./lib/types.js";

// Search queries are edited here on purpose: one obvious place to tune.
// Results are sorted by stars by the API and capped per query, because the
// authenticated search budget is only 30 requests/minute.
const QUERIES = [
  "recompilation",
  "recompiled",
  '"static recompilation"',
  "topic:recompilation",
  "topic:decompilation",
];
const PER_PAGE = 30;
const MAX_PER_QUERY = 30;

interface SearchItem {
  fullName: string;
  description: string;
  topics: string[];
  stars: number;
}

function parseSearchItem(raw: unknown): SearchItem | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const item = raw as Record<string, unknown>;
  const fullName = nonEmptyString(item.full_name);
  if (fullName === null || !/^[^/\s]+\/[^/\s]+$/.test(fullName)) {
    return null;
  }
  const topics = Array.isArray(item.topics)
    ? item.topics.flatMap((topic) => {
        const text = nonEmptyString(topic);
        return text === null ? [] : [text.toLowerCase()];
      })
    : [];
  return {
    fullName,
    description: nonEmptyString(item.description) ?? "",
    topics,
    stars: typeof item.stargazers_count === "number" ? item.stargazers_count : 0,
  };
}

/** Deterministic heuristic confidence in [0.4, 0.95]; see docs. */
export function confidenceFor(item: SearchItem): number {
  let score = 0.4;
  if (item.topics.includes("recompilation") || item.topics.includes("decompilation")) {
    score += 0.3;
  }
  const haystack = `${item.fullName} ${item.description}`.toLowerCase();
  if (haystack.includes("recompil")) {
    score += 0.2;
  }
  if (haystack.includes("decompil")) {
    score += 0.15;
  }
  return Math.min(0.95, Math.round(score * 100) / 100);
}

function listedRepositoryKeys(): Set<string> {
  const keys = new Set<string>();
  const collect = (projects: Project[]): void => {
    for (const project of projects) {
      keys.add(repositoryKey(project.provider, project.repository));
    }
  };
  const projectsPath = dataPath("projects.json");
  if (fileExists(projectsPath)) {
    const file = readJsonFile<ProjectsFile | Project[]>(projectsPath);
    collect(Array.isArray(file) ? file : file.projects);
  }
  const catalogPath = dataPath("catalog.json");
  if (fileExists(catalogPath)) {
    try {
      const file = readJsonFile<ProjectsFile>(catalogPath);
      collect(file.projects);
    } catch {
      // A stale/broken catalog must not block discovery; projects.json is canonical.
    }
  }
  return keys;
}

function readExistingCandidates(): Candidate[] {
  const file = dataPath("candidates.json");
  if (!fileExists(file)) {
    return [];
  }
  try {
    const parsed = readJsonFile<CandidatesFile>(file);
    return Array.isArray(parsed.candidates) ? parsed.candidates : [];
  } catch {
    console.warn("warning: existing candidates.json is unreadable — starting from an empty queue");
    return [];
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const dryRun = args.flags.has("dry-run");
  const token = process.env.GITHUB_TOKEN?.trim() ? process.env.GITHUB_TOKEN.trim() : null;
  if (token === null) {
    console.warn(
      "warning: GITHUB_TOKEN is not set — anonymous GitHub search (very low limits).",
    );
  }

  const listed = listedRepositoryKeys();
  const existing = readExistingCandidates();
  const merged = new Map<string, Candidate>();
  for (const candidate of existing) {
    merged.set(repositoryKey(candidate.provider, candidate.repository), candidate);
  }

  const now = new Date().toISOString();
  let newCount = 0;
  let successfulQueries = 0;
  let rateLimited = false;

  for (const query of QUERIES) {
    const url = githubApiUrl(
      `/search/repositories?q=${encodeURIComponent(query)}&sort=stars&order=desc&per_page=${PER_PAGE}`,
    );
    let result;
    try {
      result = await fetchGithubJson(url, { token });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`warning: search "${query}" failed (${message}); continuing`);
      continue;
    }
    if (result.rateLimited) {
      console.warn(
        `warning: GitHub search rate limit hit on "${query}" (HTTP ${result.status}) — stopping discovery with what was collected.`,
      );
      rateLimited = true;
      break;
    }
    if (result.status !== 200) {
      console.warn(`warning: search "${query}" returned HTTP ${result.status}; skipping`);
      continue;
    }
    successfulQueries += 1;
    const rawItems =
      result.data !== null &&
      typeof result.data === "object" &&
      Array.isArray((result.data as Record<string, unknown>).items)
        ? ((result.data as Record<string, unknown>).items as unknown[])
        : [];
    let taken = 0;
    for (const raw of rawItems) {
      if (taken >= MAX_PER_QUERY) {
        break;
      }
      const item = parseSearchItem(raw);
      if (item === null) {
        continue;
      }
      taken += 1;
      const key = repositoryKey("github", item.fullName);
      if (merged.has(key)) {
        continue;
      }
      const status = listed.has(key) ? "already-listed" : "candidate";
      const topicNote =
        item.topics.length > 0 ? ` topics: ${item.topics.slice(0, 5).join(", ")}.` : "";
      merged.set(key, {
        repository: item.fullName,
        provider: "github",
        query,
        discovered_at: now,
        confidence: confidenceFor(item),
        reason: `GitHub search "${query}" (stars ${item.stars}).${topicNote}`,
        status,
      });
      newCount += 1;
    }
  }

  // Refresh already-listed flags for previously discovered candidates.
  for (const candidate of merged.values()) {
    const key = repositoryKey(candidate.provider, candidate.repository);
    candidate.status = listed.has(key) ? "already-listed" : "candidate";
  }

  const candidates = [...merged.values()].sort((a, b) =>
    a.repository.toLowerCase() < b.repository.toLowerCase()
      ? -1
      : a.repository.toLowerCase() > b.repository.toLowerCase()
        ? 1
        : 0,
  );
  let generatedAt = EPOCH_GENERATED_AT;
  let bestTime = -1;
  for (const candidate of candidates) {
    if (isValidTimestamp(candidate.discovered_at)) {
      const time = Date.parse(candidate.discovered_at);
      if (time > bestTime) {
        bestTime = time;
        generatedAt = candidate.discovered_at;
      }
    }
  }

  const candidateCount = candidates.filter((c) => c.status === "candidate").length;
  const alreadyListedCount = candidates.length - candidateCount;
  console.log(
    `Discovery: ${successfulQueries}/${QUERIES.length} queries answered, ${newCount} new candidate(s), ` +
      `${candidateCount} candidate(s) total, ${alreadyListedCount} already-listed${rateLimited ? " (partial: rate limited)" : ""}`,
  );

  if (successfulQueries === 0) {
    console.warn("No search query succeeded — leaving candidates.json untouched.");
    return;
  }
  if (dryRun) {
    console.log("Dry run: nothing written.");
    return;
  }
  const file: CandidatesFile = { schema_version: 1, generated_at: generatedAt, candidates };
  writeJsonFile(dataPath("candidates.json"), file);
  console.log(`Wrote data/candidates.json (${candidates.length} entries).`);
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  main().catch((error: unknown) => {
    console.error(`discover failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
