// Build data/catalog.json (the file GitHub Pages serves) from the curated
// data/projects.json, the per-project release caches in data/releases/ and
// data/manual-overrides.json. Pure and deterministic: no wall clock, so
// rebuilding unchanged inputs yields byte-identical output (generated_at
// is derived from the release data itself). See lib/build.ts.

import { readdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { buildCatalog } from "./lib/build.js";
import { dataPath, fileExists, readJsonFile, writeJsonFile } from "./lib/io.js";
import type { ManualOverrides, Project, ProjectsFile, ReleaseCache } from "./lib/types.js";

function readProjects(): Project[] {
  const file = readJsonFile<ProjectsFile | Project[]>(dataPath("projects.json"));
  return Array.isArray(file) ? file : file.projects;
}

function readOverrides(): ManualOverrides {
  const file = dataPath("manual-overrides.json");
  if (!fileExists(file)) {
    console.warn("warning: data/manual-overrides.json is missing — building without overrides");
    return {};
  }
  return readJsonFile<ManualOverrides>(file);
}

function readCaches(): Map<string, ReleaseCache> {
  const dir = dataPath("releases");
  const caches = new Map<string, ReleaseCache>();
  if (!fileExists(dir)) {
    console.warn("warning: data/releases/ does not exist — building with no release data");
    return caches;
  }
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".json")) {
      continue;
    }
    const id = file.slice(0, -".json".length);
    try {
      caches.set(id, readJsonFile<ReleaseCache>(path.join(dir, file)));
    } catch {
      console.warn(`warning: ignoring unreadable release cache data/releases/${file}`);
    }
  }
  return caches;
}

function main(): void {
  const projects = readProjects();
  const overrides = readOverrides();
  const caches = readCaches();

  const knownIds = new Set(projects.map((project) => project.id));
  for (const id of caches.keys()) {
    if (!knownIds.has(id)) {
      console.warn(`warning: data/releases/${id}.json has no matching project in projects.json (ignored)`);
    }
  }
  for (const project of projects) {
    const cache = caches.get(project.id);
    if (
      cache !== undefined &&
      cache.repository.toLowerCase() !== project.repository.toLowerCase()
    ) {
      console.warn(
        `warning: cache for "${project.id}" names repository "${cache.repository}" but projects.json says "${project.repository}" (cache still embedded — check for a stale cache)`,
      );
    }
  }

  const { catalog, warnings } = buildCatalog(projects, caches, overrides);
  for (const warning of warnings) {
    console.warn(`warning: ${warning}`);
  }
  writeJsonFile(dataPath("catalog.json"), catalog);
  const embedded = catalog.projects.filter((project) => project.release !== null).length;
  console.log(
    `Built data/catalog.json: ${catalog.projects.length} projects, ${embedded} with a release, generated_at=${catalog.generated_at}`,
  );
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  main();
}
