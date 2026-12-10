// Validate data/projects.json, data/catalog.json and data/candidates.json
// against schema/ (+ semantic rules in lib/validate.ts). Exit 1 on any
// error; warnings are printed but never fail the run.
//
//   npm run validate                 fast, local (the CI default)
//   npm run validate -- --check-remote   also asks the GitHub API whether
//                                      every github repository exists
//                                      (one request per project: reserve
//                                      it for manual dispatches and the
//                                      weekly check, not the 6h update)

import path from "node:path";
import { pathToFileURL } from "node:url";
import { fetchGithubJson, githubApiUrl } from "./lib/github.js";
import { dataPath, parseArgs, readJsonFile } from "./lib/io.js";
import { ownerRepo } from "./lib/repository.js";
import { validateData } from "./lib/validate.js";
import type { ManualOverrides, Project, ProjectsFile } from "./lib/types.js";

function readRequiredJson<T>(file: string, label: string): T {
  try {
    return readJsonFile<T>(file);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${label} cannot be read (${file}): ${message}`);
  }
}

interface RemoteResult {
  checked: number;
  missing: string[];
  rateLimitedAt: string | null;
  failures: string[];
}

async function checkRemote(projects: Project[], token: string | null): Promise<RemoteResult> {
  const result: RemoteResult = { checked: 0, missing: [], rateLimitedAt: null, failures: [] };
  const githubProjects = projects.filter((project) => project.provider === "github");
  for (const project of githubProjects) {
    const parsed = ownerRepo(project.repository);
    if (parsed === null) {
      result.failures.push(`${project.id}: repository "${project.repository}" is not owner/repo`);
      continue;
    }
    let response;
    try {
      response = await fetchGithubJson(
        githubApiUrl(`/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}`),
        { token },
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result.failures.push(`${project.id}: network error (${message})`);
      continue;
    }
    result.checked += 1;
    if (response.rateLimited) {
      result.rateLimitedAt = project.id;
      break;
    }
    if (response.status === 404) {
      result.missing.push(`${project.id}: ${project.provider}:${project.repository} not found (404)`);
    } else if (response.status !== 200) {
      result.failures.push(
        `${project.id}: GitHub API returned HTTP ${response.status} for ${project.repository}`,
      );
    }
  }
  return result;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const checkRemoteFlag = args.flags.has("check-remote");

  const projectsFile = readRequiredJson<ProjectsFile>(dataPath("projects.json"), "projects.json");
  const catalogFile = readRequiredJson<unknown>(dataPath("catalog.json"), "catalog.json");
  const candidatesFile = readRequiredJson<unknown>(dataPath("candidates.json"), "candidates.json");
  let overridesFile: ManualOverrides = {};
  try {
    overridesFile = readRequiredJson<ManualOverrides>(
      dataPath("manual-overrides.json"),
      "manual-overrides.json",
    );
  } catch (error) {
    console.warn(`warning: ${error instanceof Error ? error.message : String(error)}`);
  }

  const report = validateData(projectsFile, catalogFile, candidatesFile, overridesFile);
  for (const warning of report.warnings) {
    console.warn(`warning: ${warning}`);
  }
  for (const error of report.errors) {
    console.error(`error: ${error}`);
  }

  let exitCode = report.errors.length > 0 ? 1 : 0;

  if (checkRemoteFlag) {
    const token = process.env.GITHUB_TOKEN?.trim() ? process.env.GITHUB_TOKEN.trim() : null;
    if (token === null) {
      console.warn(
        "warning: GITHUB_TOKEN is not set — anonymous GitHub API use (60 requests/hour); " +
          "the remote check will stop early on a large catalog.",
      );
    }
    const remote = await checkRemote(
      Array.isArray(projectsFile.projects) ? projectsFile.projects : [],
      token,
    );
    for (const failure of remote.failures) {
      console.error(`error: remote check: ${failure}`);
      exitCode = 1;
    }
    for (const missing of remote.missing) {
      console.error(`error: remote check: repository missing: ${missing}`);
      exitCode = 1;
    }
    if (remote.rateLimitedAt !== null) {
      console.error(
        `error: remote check stopped at "${remote.rateLimitedAt}" (GitHub API rate limit) — result is incomplete`,
      );
      exitCode = 1;
    } else {
      console.log(`Remote check: ${remote.checked} GitHub repositories reachable.`);
    }
  }

  const projectCount = projectsFile.projects.length;
  if (exitCode === 0) {
    console.log(
      `Validation OK: ${projectCount} projects, catalog and candidates conform to the schemas.`,
    );
  } else {
    console.error(
      `Validation FAILED with ${report.errors.length} local error(s)${checkRemoteFlag ? " (plus any remote-check errors above)" : ""}.`,
    );
  }
  process.exitCode = exitCode;
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  main().catch((error: unknown) => {
    console.error(`validation crashed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
