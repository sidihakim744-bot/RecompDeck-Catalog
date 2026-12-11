// Validation shared by the CLI and the tests: JSON Schema (Ajv, draft
// 2020-12) for projects/catalog/candidates, then the semantic rules a
// schema cannot express well — duplicates, per-provider repository shape,
// https URLs, digest shape, the status/available invariant, and the
// projects-vs-catalog split of the `release` key. Every error names the
// file and the project/id so a maintainer can fix it without guessing.

import { Ajv2020 } from "ajv/dist/2020.js";
import type { ErrorObject, ValidateFunction } from "ajv";
import { readFileSync } from "node:fs";
import path from "node:path";
import { SCHEMA_DIR, fileExists } from "./io.js";
import { PLATFORMS, type Project } from "./types.js";
import {
  isHttpOrHttpsUrl,
  isHttpsUrl,
  isValidRepositoryForProvider,
  isValidTimestamp,
  repositoryKey,
} from "./repository.js";

export interface ValidationReport {
  errors: string[];
  warnings: string[];
}

interface Validators {
  catalog: ValidateFunction;
  projectsFile: ValidateFunction;
  candidates: ValidateFunction;
}

let cachedValidators: Validators | null = null;

function loadSchema(fileName: string): unknown {
  return JSON.parse(readFileSync(path.join(SCHEMA_DIR, fileName), "utf8")) as unknown;
}

/**
 * Compile the three schemas. `strict: false` because format keywords
 * (uri/date-time) are validated semantically below — Ajv core ships no
 * format validators, and a missing plugin must not fail schema loading.
 */
export function compileValidators(): Validators {
  if (cachedValidators !== null) {
    return cachedValidators;
  }
  // logger:false silences Ajv's "unknown format ignored" notices: format
  // keywords are validated semantically in this module instead.
  const ajv = new Ajv2020({ strict: false, allErrors: true, logger: false });
  const catalogSchema = loadSchema("catalog.schema.json") as Record<string, unknown>;
  const candidatesSchema = loadSchema("candidates.schema.json") as Record<string, unknown>;
  const catalog = ajv.compile(catalogSchema);
  const projectsFile = ajv.compile({
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: "https://sidihakim744-bot.github.io/RecompDeck-Catalog/schema/projects.schema.json",
    $ref: "#/$defs/projectsFile",
    $defs: catalogSchema.$defs,
  });
  const candidates = ajv.compile(candidatesSchema);
  cachedValidators = { catalog, projectsFile, candidates };
  return cachedValidators;
}

function formatAjvErrors(errors: ErrorObject[] | null | undefined, label: string): string[] {
  if (errors === null || errors === undefined) {
    return [];
  }
  return errors.map((error) => {
    const where = error.instancePath.length > 0 ? error.instancePath : "";
    const params = error.params as Record<string, unknown>;
    const detail =
      typeof params.allowedValues === "string"
        ? `${error.message} (${params.allowedValues})`
        : (error.message ?? "is invalid");
    return `${label}${where} ${detail}`.trim();
  });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function projectsOf(file: unknown): Project[] {
  const record = asRecord(file);
  if (record === null || !Array.isArray(record.projects)) {
    return [];
  }
  return record.projects as Project[];
}

function checkDuplicates(projects: Project[], label: string, errors: string[]): void {
  const byId = new Map<string, string>();
  const byRepository = new Map<string, string>();
  for (const project of projects) {
    if (typeof project?.id !== "string") {
      continue; // the schema error already says what is wrong
    }
    const idKey = project.id.toLowerCase();
    const previousId = byId.get(idKey);
    if (previousId !== undefined) {
      errors.push(`${label}: duplicate project id "${project.id}" (already used by "${previousId}")`);
    } else {
      byId.set(idKey, project.id);
    }
    const repoKey = repositoryKey(project.provider ?? "other", String(project.repository ?? ""));
    const previousRepo = byRepository.get(repoKey);
    if (previousRepo !== undefined) {
      errors.push(
        `${label}: duplicate repository ${project.provider}:${project.repository} for "${project.id}" and "${previousRepo}" — merge them into one entry (see scripts/dedupe.ts)`,
      );
    } else {
      byRepository.set(repoKey, project.id);
    }
  }
}

function checkHttpsField(value: string | null, label: string, errors: string[]): void {
  if (value !== null && !isHttpsUrl(value)) {
    errors.push(`${label}: must be an https URL, got "${value}"`);
  }
}

const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;

/**
 * media/icon are http(s) (unlike cover/homepage they may keep an upstream
 * plain-http scheme, like `hero`). The schema additionally caps `media`
 * at 12 unique items; these semantic checks give actionable messages for
 * the URL shape in both projects.json and the built catalog.json (an
 * override could introduce a bad value into the catalog only).
 */
function checkMediaIcon(project: Project, label: string, errors: string[]): void {
  if (project.icon !== null && project.icon !== undefined && !isHttpOrHttpsUrl(project.icon)) {
    errors.push(`${label} icon: must be an http(s) URL or null, got "${project.icon}"`);
  }
  if (Array.isArray(project.media)) {
    for (const url of project.media) {
      if (typeof url !== "string" || !isHttpOrHttpsUrl(url)) {
        errors.push(`${label} media: every entry must be an http(s) URL, got "${String(url)}"`);
      }
    }
    if (project.media.length > 12) {
      errors.push(`${label} media: at most 12 entries allowed, got ${project.media.length}`);
    }
  } else if (project.media !== undefined) {
    errors.push(`${label} media: must be an array of http(s) URLs`);
  }
}

function checkProjectsSemantics(projects: Project[], errors: string[]): void {
  for (const project of projects) {
    if (typeof project?.id !== "string") {
      continue;
    }
    const label = `projects.json: project "${project.id}"`;
    if (!isValidRepositoryForProvider(project.provider, project.repository)) {
      errors.push(
        `${label}: repository "${project.repository}" does not have the ${project.provider} shape (github/codeberg: owner/repo; gitlab: owner/repo possibly nested; other: no whitespace)`,
      );
    }
    checkHttpsField(project.homepage, `${label} homepage`, errors);
    checkHttpsField(project.cover, `${label} cover`, errors);
    // hero keeps upstream's scheme: http is allowed there only.
    if (project.hero !== null && project.hero !== undefined && !isHttpOrHttpsUrl(project.hero)) {
      errors.push(`${label} hero: must be an http(s) URL, got "${project.hero}"`);
    }
    checkMediaIcon(project, label, errors);
    for (const countField of ["players", "downloads"] as const) {
      const value = project[countField];
      if (typeof value === "number" && (!Number.isFinite(value) || value < 0)) {
        errors.push(`${label} ${countField}: must be a number >= 0 or null, got ${value}`);
      }
    }
    if (project.last_checked_at !== null && !isValidTimestamp(project.last_checked_at)) {
      errors.push(`${label}: last_checked_at is not a date-time: "${project.last_checked_at}"`);
    }
    const discoveredAt = project.source_refs?.discovered_at;
    if (discoveredAt !== null && discoveredAt !== undefined && !isValidTimestamp(discoveredAt)) {
      errors.push(`${label}: source_refs.discovered_at is not a date-time: "${discoveredAt}"`);
    }
    for (const pattern of project.release_policy?.exclude ?? []) {
      if (pattern.trim().length === 0) {
        errors.push(`${label}: release_policy.exclude contains an empty pattern`);
      }
    }
    if ("release" in project) {
      errors.push(
        `${label}: data/projects.json must not carry a "release" key (the build adds it to catalog.json)`,
      );
    }
  }
}

function hasAssetPattern(project: Project): boolean {
  return PLATFORMS.some(
    (platform) => (project.release_policy?.match?.[platform] ?? []).length > 0,
  );
}

function checkCatalogSemantics(projects: Project[], errors: string[]): void {
  for (const project of projects) {
    if (typeof project?.id !== "string") {
      continue;
    }
    const label = `catalog.json: project "${project.id}"`;
    checkMediaIcon(project, label, errors);
    if (!("release" in project)) {
      errors.push(`${label}: missing "release" key (must be an object or null in catalog.json)`);
      continue;
    }
    const release = project.release ?? null;
    if (project.status === "available") {
      const releaseResolved =
        release !== null && (release.tag_name !== null || (release.assets ?? []).length > 0);
      if (!releaseResolved && !hasAssetPattern(project)) {
        errors.push(
          `${label}: status "available" requires a resolved release or a non-empty release_policy.match pattern`,
        );
      }
    }
    if (release === null) {
      continue;
    }
    if (release.published_at !== null && !isValidTimestamp(release.published_at)) {
      errors.push(`${label}: release.published_at is not a date-time: "${release.published_at}"`);
    }
    for (const asset of release.assets ?? []) {
      if (asset.digest !== null && !DIGEST_PATTERN.test(asset.digest)) {
        errors.push(
          `${label}: asset "${asset.name}" digest must match ^sha256:[a-f0-9]{64}$ or be null, got "${asset.digest}"`,
        );
      }
      if (asset.browser_download_url !== null && !isHttpsUrl(asset.browser_download_url)) {
        errors.push(
          `${label}: asset "${asset.name}" browser_download_url must be an https URL or null`,
        );
      }
    }
  }
}

/**
 * Full validation of the three data files plus the overrides file.
 * Schema errors first, then semantic errors; warnings never fail a run.
 */
export function validateData(
  projectsFile: unknown,
  catalogFile: unknown,
  candidatesFile: unknown,
  overridesFile: unknown,
): ValidationReport {
  const errors: string[] = [];
  const warnings: string[] = [];
  const validators = compileValidators();

  if (!validators.projectsFile(projectsFile)) {
    errors.push(...formatAjvErrors(validators.projectsFile.errors, "projects.json:"));
  }
  if (!validators.catalog(catalogFile)) {
    errors.push(...formatAjvErrors(validators.catalog.errors, "catalog.json:"));
  }
  if (!validators.candidates(candidatesFile)) {
    errors.push(...formatAjvErrors(validators.candidates.errors, "candidates.json:"));
  }

  const projects = projectsOf(projectsFile);
  const catalogProjects = projectsOf(catalogFile);
  checkDuplicates(projects, "projects.json", errors);
  checkDuplicates(catalogProjects, "catalog.json", errors);
  checkProjectsSemantics(projects, errors);
  checkCatalogSemantics(catalogProjects, errors);

  const catalogRecord = asRecord(catalogFile);
  const generatedAt = catalogRecord?.generated_at;
  if (typeof generatedAt === "string" && !isValidTimestamp(generatedAt)) {
    errors.push(`catalog.json: generated_at is not a date-time: "${generatedAt}"`);
  }
  const candidatesRecord = asRecord(candidatesFile);
  const candidatesGeneratedAt = candidatesRecord?.generated_at;
  if (typeof candidatesGeneratedAt === "string" && !isValidTimestamp(candidatesGeneratedAt)) {
    errors.push(`candidates.json: generated_at is not a date-time: "${candidatesGeneratedAt}"`);
  }

  const projectIds = new Set(
    projects.flatMap((project) => (typeof project?.id === "string" ? [project.id] : [])),
  );
  const catalogIds = new Set(
    catalogProjects.flatMap((project) => (typeof project?.id === "string" ? [project.id] : [])),
  );
  for (const id of projectIds) {
    if (!catalogIds.has(id)) {
      errors.push(`catalog.json: project "${id}" from projects.json is missing (run npm run build)`);
    }
  }
  for (const id of catalogIds) {
    if (!projectIds.has(id)) {
      errors.push(`catalog.json: project "${id}" has no entry in projects.json (run npm run build)`);
    }
  }

  const overrides = asRecord(overridesFile);
  if (overrides === null) {
    errors.push("manual-overrides.json: must be a JSON object keyed by project id");
  } else {
    for (const overrideId of Object.keys(overrides)) {
      if (!projectIds.has(overrideId)) {
        warnings.push(`manual-overrides.json: unknown project id "${overrideId}" (ignored by the build)`);
      }
    }
  }

  return { errors, warnings };
}

export { fileExists };
