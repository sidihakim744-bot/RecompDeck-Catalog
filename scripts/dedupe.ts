// De-duplication: the one place that decides when two project entries are
// the same project (same provider + same repository, case-insensitive) and
// how their fields merge. The import uses it; the CLI below reuses it on
// data/projects.json. Tests pin the merge rules.
//
// Merge rule summary (first entry in a group is canonical):
// - scalar fields: first non-null value wins
// - aliases: union, plus the names of merged-away entries
// - genres / tags / features: union preserving first-seen order
// - media: union preserving first-seen order, capped at 12 (schema cap)
// - icon: first non-null wins (scalar rule below)
// - platforms / release_policy: union per platform
// - requires_original_game: OR;  status: highest rank wins
//   (available > experimental > abandoned > soon > unknown)
// - launcher / source_refs / manual_notes: first present wins
//   (manual_notes of several entries are joined with newlines)
// - last_checked_at: latest wins
// After merging, ids colliding across different repositories get a
// deterministic "-2", "-3", … suffix in repository order.

import path from "node:path";
import { pathToFileURL } from "node:url";
import { PLATFORMS, type Project, type ProjectStatus, type ProjectsFile } from "./lib/types.js";
import { dataPath, parseArgs, readJsonFile, writeJsonFile } from "./lib/io.js";
import {
  compareStrings,
  projectIdFromRepository,
  repositoryKey,
} from "./lib/repository.js";
import { compareProjectsById } from "./lib/build.js";

export interface DedupeGroup {
  key: string;
  provider: Project["provider"];
  repository: string;
  memberIds: string[];
  count: number;
}

export interface DedupeResult {
  projects: Project[];
  groups: DedupeGroup[];
  /** Entries merged away (input count - output count). */
  mergedCount: number;
  /** Id renames caused by cross-repository slug collisions. */
  idRenames: Array<{ from: string; to: string; repository: string }>;
}

const STATUS_RANK: Record<ProjectStatus, number> = {
  unknown: 0,
  soon: 1,
  abandoned: 2,
  experimental: 3,
  available: 4,
};

function firstNonNull<T>(values: Array<T | null | undefined>): T | null {
  for (const value of values) {
    if (value !== null && value !== undefined) {
      return value;
    }
  }
  return null;
}

function mergeAliases(members: Project[]): string[] {
  const canonical = members[0] as Project;
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (alias: string): void => {
    const key = alias.toLowerCase();
    if (key === canonical.name.toLowerCase() || seen.has(key)) {
      return;
    }
    seen.add(key);
    out.push(alias);
  };
  for (const member of members) {
    for (const alias of member.aliases) {
      push(alias);
    }
  }
  // A merged-away entry's own name is the most useful alias it leaves behind.
  for (const member of members.slice(1)) {
    push(member.name);
  }
  return out;
}

function mergeStringLists(members: Project[], pick: (project: Project) => string[] | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const member of members) {
    for (const value of pick(member) ?? []) {
      const key = value.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        out.push(value);
      }
    }
  }
  return out;
}

function mergePlatforms(members: Project[]): Project["platforms"] {
  const union = new Set<import("./lib/types.js").Platform>();
  for (const member of members) {
    for (const platform of member.platforms) {
      union.add(platform);
    }
  }
  return PLATFORMS.filter((platform) => union.has(platform));
}

function mergePatterns(members: Array<string[] | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const patterns of members) {
    for (const pattern of patterns ?? []) {
      const key = pattern.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        out.push(pattern);
      }
    }
  }
  return out;
}

function mergeReleasePolicy(members: Project[]): Project["release_policy"] {
  const match: Project["release_policy"]["match"] = {};
  for (const platform of PLATFORMS) {
    const merged = mergePatterns(members.map((member) => member.release_policy.match[platform]));
    if (merged.length > 0) {
      match[platform] = merged;
    }
  }
  const exclude = mergePatterns(members.map((member) => member.release_policy.exclude));
  return { match, exclude };
}

function mergeManualNotes(members: Project[]): string | null {
  const notes: string[] = [];
  for (const member of members) {
    const note = member.manual_notes?.trim();
    if (note && !notes.includes(note)) {
      notes.push(note);
    }
  }
  return notes.length > 0 ? notes.join("\n") : null;
}

function mergeSourceRefs(members: Project[]): Project["source_refs"] {
  const refs: Project["source_refs"] = {};
  const upstreamId = firstNonNull(members.map((member) => member.source_refs.upstream_id));
  const upstreamUrl = firstNonNull(members.map((member) => member.source_refs.upstream_url));
  if (upstreamId !== null) {
    refs.upstream_id = upstreamId;
  }
  if (upstreamUrl !== null) {
    refs.upstream_url = upstreamUrl;
  }
  const discoveryQuery = firstNonNull(members.map((member) => member.source_refs.discovery_query));
  if (discoveryQuery !== null) {
    refs.discovery_query = discoveryQuery;
  }
  const discoveredAt = firstNonNull(members.map((member) => member.source_refs.discovered_at));
  if (discoveredAt !== null) {
    refs.discovered_at = discoveredAt;
  }
  return refs;
}

function mergeGroup(members: Project[]): Project {
  const canonical = members[0] as Project;
  let status: ProjectStatus = canonical.status;
  for (const member of members) {
    if (STATUS_RANK[member.status] > STATUS_RANK[status]) {
      status = member.status;
    }
  }
  const merged: Project = {
    ...canonical,
    aliases: mergeAliases(members),
    console: firstNonNull(members.map((member) => member.console)),
    developer: firstNonNull(members.map((member) => member.developer)),
    description: firstNonNull(members.map((member) => member.description)),
    homepage: firstNonNull(members.map((member) => member.homepage)),
    license: firstNonNull(members.map((member) => member.license)),
    status,
    requires_original_game: members.some((member) => member.requires_original_game),
    original_game: firstNonNull(members.map((member) => member.original_game)),
    cover: firstNonNull(members.map((member) => member.cover)),
    hero: firstNonNull(members.map((member) => member.hero)),
    media: mergeStringLists(members, (member) => member.media).slice(0, 12),
    icon: firstNonNull(members.map((member) => member.icon)),
    genres: mergeStringLists(members, (member) => member.genres),
    tags: mergeStringLists(members, (member) => member.tags),
    players: firstNonNull(members.map((member) => member.players)),
    downloads: firstNonNull(members.map((member) => member.downloads)),
    features: mergeStringLists(members, (member) => member.features),
    credits: firstNonNull(members.map((member) => member.credits)),
    released: firstNonNull(members.map((member) => member.released)),
    platforms: mergePlatforms(members),
    release_policy: mergeReleasePolicy(members),
    last_checked_at: latestTimestamp(members.map((member) => member.last_checked_at)),
    source_refs: mergeSourceRefs(members),
    launcher: firstNonNull(members.map((member) => member.launcher)),
  };
  const notes = mergeManualNotes(members);
  if (notes !== null) {
    merged.manual_notes = notes;
  } else {
    delete merged.manual_notes;
  }
  return merged;
}

function latestTimestamp(values: Array<string | null>): string | null {
  let best: string | null = null;
  let bestTime = -1;
  for (const value of values) {
    if (value === null) {
      continue;
    }
    const time = Date.parse(value);
    if (!Number.isNaN(time) && time > bestTime) {
      bestTime = time;
      best = value;
    }
  }
  return best;
}

/**
 * Two different repositories can slugify to the same project id (a/b-c and
 * a-b/c). Rename deterministically: in repository-key order, later entries
 * get "-2", "-3", … until the id is free.
 */
function resolveIdCollisions(projects: Project[]): Array<{ from: string; to: string; repository: string }> {
  const renames: Array<{ from: string; to: string; repository: string }> = [];
  const byKey = [...projects].sort((a, b) =>
    compareStrings(
      repositoryKey(a.provider, a.repository),
      repositoryKey(b.provider, b.repository),
    ),
  );
  const taken = new Map<string, string>();
  for (const project of byKey) {
    const base = project.id.length > 0 ? project.id : projectIdFromRepository(project.provider, project.repository);
    let candidate = base;
    let suffix = 2;
    while (taken.has(candidate)) {
      candidate = `${base}-${suffix}`;
      suffix += 1;
    }
    taken.set(candidate, repositoryKey(project.provider, project.repository));
    if (candidate !== project.id) {
      renames.push({ from: project.id, to: candidate, repository: project.repository });
      project.id = candidate;
    }
  }
  return renames;
}

/** Group by repository identity and merge each group into one project. */
export function dedupeProjects(input: Project[]): DedupeResult {
  const groupsByKey = new Map<string, Project[]>();
  for (const project of input) {
    const key = repositoryKey(project.provider, project.repository);
    const group = groupsByKey.get(key);
    if (group === undefined) {
      groupsByKey.set(key, [project]);
    } else {
      group.push(project);
    }
  }
  const projects: Project[] = [];
  const groups: DedupeGroup[] = [];
  for (const [key, members] of groupsByKey) {
    const merged = mergeGroup(members);
    projects.push(merged);
    if (members.length > 1) {
      groups.push({
        key,
        provider: merged.provider,
        repository: merged.repository,
        memberIds: members.map((member) => member.id),
        count: members.length,
      });
    }
  }
  const idRenames = resolveIdCollisions(projects);
  return {
    projects,
    groups,
    mergedCount: input.length - projects.length,
    idRenames,
  };
}

function readProjectsFile(file: string): Project[] {
  const data = readJsonFile<ProjectsFile | Project[]>(file);
  if (Array.isArray(data)) {
    return data;
  }
  return data.projects;
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const input = args.options.get("input") ?? dataPath("projects.json");
  const dryRun = args.flags.has("dry-run") || !args.flags.has("write");
  const projects = readProjectsFile(input);
  const result = dedupeProjects(projects);
  console.log(`projects.json: ${projects.length} entries`);
  if (result.groups.length === 0 && result.idRenames.length === 0) {
    console.log("No duplicates by repository or id.");
  }
  for (const group of result.groups) {
    console.log(
      `duplicate repository ${group.provider}:${group.repository} x${group.count} (ids: ${group.memberIds.join(", ")})`,
    );
  }
  for (const rename of result.idRenames) {
    console.log(`id collision: ${rename.from} -> ${rename.to} (${rename.repository})`);
  }
  console.log(`Merged away: ${result.mergedCount} entr${result.mergedCount === 1 ? "y" : "ies"}.`);
  if (dryRun) {
    console.log("Dry run: nothing written. Pass --write to rewrite the file with merged entries.");
    return;
  }
  const sorted = [...result.projects].sort(compareProjectsById);
  const file: ProjectsFile = { schema_version: 1, projects: sorted };
  writeJsonFile(input.startsWith("/") ? input : path.join(process.cwd(), input), file);
  console.log(`Wrote ${sorted.length} deduplicated projects to ${input}.`);
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  main();
}
