// Schema + semantic validation: one explicit fixture per rule, matching
// how scripts/lib/validate.ts is meant to be used by the CLI.

import assert from "node:assert/strict";
import { test } from "node:test";
import { validateData } from "../scripts/lib/validate.js";
import type { Project } from "../scripts/lib/types.js";
import { makeProject } from "./helpers.js";

const DIGEST = `sha256:${"a".repeat(64)}`;

function catalogProject(project: Project): Project {
  return {
    ...project,
    release: {
      tag_name: "v1.0.0",
      name: "v1.0.0",
      published_at: "2026-01-01T00:00:00.000Z",
      assets: [
        {
          name: "Game-v1.0.0-Windows.zip",
          size: 1234,
          digest: DIGEST,
          browser_download_url: "https://github.com/Owner/Game/releases/download/v1.0.0/Game-v1.0.0-Windows.zip",
          platform: "windows",
        },
      ],
    },
  };
}

function validFiles(project: Project = makeProject()) {
  return {
    projectsFile: { schema_version: 1, projects: [project] },
    catalogFile: {
      schema_version: 1,
      generated_at: "2026-01-01T00:00:00.000Z",
      projects: [catalogProject(project)],
    },
    candidatesFile: {
      schema_version: 1,
      generated_at: "2026-01-01T00:00:00.000Z",
      candidates: [
        {
          repository: "Someone/NewRecomp",
          provider: "github",
          query: "recompilation",
          discovered_at: "2026-01-01T00:00:00.000Z",
          confidence: 0.8,
          reason: 'GitHub search "recompilation" (stars 42).',
          status: "candidate",
        },
      ],
    },
    overridesFile: {},
  };
}

test("a fully valid projects/catalog/candidates set passes", () => {
  const files = validFiles();
  const report = validateData(files.projectsFile, files.catalogFile, files.candidatesFile, files.overridesFile);
  assert.deepEqual(report.errors, []);
});

test("a malformed digest is rejected", () => {
  const files = validFiles();
  const project = files.catalogFile.projects[0] as Project;
  const release = project.release as NonNullable<Project["release"]>;
  release.assets[0] = { ...(release.assets[0] as (typeof release.assets)[number]), digest: "sha256:not-hex" };
  const report = validateData(files.projectsFile, files.catalogFile, files.candidatesFile, files.overridesFile);
  assert.ok(report.errors.length > 0, "expected validation errors");
  assert.ok(report.errors.some((error) => error.includes("digest")), "error should mention the digest");
});

test("duplicate project ids are rejected", () => {
  const project = makeProject();
  const files = validFiles(project);
  files.projectsFile.projects.push(project);
  files.catalogFile.projects.push(catalogProject(project));
  const report = validateData(files.projectsFile, files.catalogFile, files.candidatesFile, files.overridesFile);
  assert.ok(report.errors.some((error) => error.includes("duplicate project id")));
});

test("duplicate repositories (different case) are rejected", () => {
  const first = makeProject({ id: "owner-game", repository: "Owner/Game" });
  const second = makeProject({ id: "other-game", repository: "owner/game" });
  const projectsFile = { schema_version: 1, projects: [first, second] };
  const catalogFile = {
    schema_version: 1,
    generated_at: "2026-01-01T00:00:00.000Z",
    projects: [catalogProject(first), catalogProject(second)],
  };
  const files = validFiles();
  const report = validateData(projectsFile, catalogFile, files.candidatesFile, {});
  assert.ok(report.errors.some((error) => error.includes("duplicate repository")));
});

test("status available without a release or asset pattern is rejected", () => {
  const project = makeProject({ release_policy: { match: {}, exclude: [] } });
  const catalogFile = {
    schema_version: 1,
    generated_at: "2026-01-01T00:00:00.000Z",
    projects: [{ ...project, release: null }],
  };
  const projectsFile = { schema_version: 1, projects: [project] };
  const files = validFiles();
  const report = validateData(projectsFile, catalogFile, files.candidatesFile, {});
  assert.ok(report.errors.some((error) => error.includes('status "available"')));
});

test("status soon is accepted by the schema and passes without any release", () => {
  const project = makeProject({ status: "soon", release_policy: { match: {}, exclude: [] } });
  const catalogFile = {
    schema_version: 1,
    generated_at: "2026-01-01T00:00:00.000Z",
    projects: [{ ...project, release: null }],
  };
  const projectsFile = { schema_version: 1, projects: [project] };
  const files = validFiles();
  const report = validateData(projectsFile, catalogFile, files.candidatesFile, {});
  assert.deepEqual(report.errors, []);
});

test("a release key inside projects.json is rejected", () => {
  const project = catalogProject(makeProject());
  const files = validFiles();
  const projectsFile = { schema_version: 1, projects: [project] };
  const report = validateData(projectsFile, files.catalogFile, files.candidatesFile, {});
  assert.ok(report.errors.some((error) => error.includes("must not carry a \"release\" key")));
});

test("a non-https homepage is rejected", () => {
  const project = makeProject({ homepage: "http://example.com/game" });
  const files = validFiles(project);
  const report = validateData(files.projectsFile, files.catalogFile, files.candidatesFile, {});
  assert.ok(report.errors.some((error) => error.includes("homepage")));
});

test("a structurally broken project yields errors instead of crashing", () => {
  const broken = { id: "broken-game" }; // everything else missing
  const projectsFile = { schema_version: 1, projects: [broken] };
  const files = validFiles();
  const report = validateData(projectsFile, files.catalogFile, files.candidatesFile, {});
  assert.ok(report.errors.length > 0);
  assert.ok(report.errors.some((error) => error.includes("broken-game") || error.includes("projects.json")));
});

test("the richer metadata fields accept valid values", () => {
  const project = makeProject({
    genres: ["rpg"],
    tags: ["Mods", "Widescreen"],
    players: 42,
    downloads: 123456,
    features: ["Save states"],
    hero: "https://example.com/hero.jpg",
    media: ["https://www.youtube.com/watch?v=abc123", "http://example.com/plain-http"],
    icon: "https://example.com/icon.png",
    credits: "Alice\nBob",
    released: "2024-03-02",
  });
  const files = validFiles(project);
  const report = validateData(files.projectsFile, files.catalogFile, files.candidatesFile, files.overridesFile);
  assert.deepEqual(report.errors, []);
});

test("a non-http(s) icon or media entry is rejected", () => {
  const badIcon = makeProject({ icon: "ftp://example.com/icon.png" });
  const iconFiles = validFiles(badIcon);
  const iconReport = validateData(
    iconFiles.projectsFile,
    iconFiles.catalogFile,
    iconFiles.candidatesFile,
    iconFiles.overridesFile,
  );
  assert.ok(iconReport.errors.length > 0, "ftp icon should be rejected");
  assert.ok(iconReport.errors.some((error) => error.includes("icon")));

  const badMedia = makeProject({ media: ["https://example.com/ok", "ftp://example.com/no"] });
  const mediaFiles = validFiles(badMedia);
  const mediaReport = validateData(
    mediaFiles.projectsFile,
    mediaFiles.catalogFile,
    mediaFiles.candidatesFile,
    mediaFiles.overridesFile,
  );
  assert.ok(mediaReport.errors.length > 0, "ftp media entry should be rejected");
  assert.ok(mediaReport.errors.some((error) => error.includes("media")));
});

test("media is capped at 12 unique entries", () => {
  const tooMany = makeProject({
    media: Array.from({ length: 13 }, (_, i) => `https://example.com/m/${i}`),
  });
  const files = validFiles(tooMany);
  const report = validateData(files.projectsFile, files.catalogFile, files.candidatesFile, files.overridesFile);
  assert.ok(report.errors.length > 0, "13 media entries should be rejected");

  const duplicated = makeProject({ media: ["https://example.com/m", "https://example.com/m"] });
  const dupFiles = validFiles(duplicated);
  const dupReport = validateData(
    dupFiles.projectsFile,
    dupFiles.catalogFile,
    dupFiles.candidatesFile,
    dupFiles.overridesFile,
  );
  assert.ok(dupReport.errors.length > 0, "duplicate media entries should be rejected");
});

test("negative players/downloads are rejected", () => {
  for (const field of ["players", "downloads"] as const) {
    const project = makeProject({ [field]: -1 });
    const files = validFiles(project);
    const report = validateData(files.projectsFile, files.catalogFile, files.candidatesFile, files.overridesFile);
    assert.ok(report.errors.length > 0, `${field} = -1 should be rejected`);
  }
});

test("non-numeric players/downloads are rejected", () => {
  const project = makeProject();
  (project as unknown as Record<string, unknown>).players = "many";
  const files = validFiles(project);
  const report = validateData(files.projectsFile, files.catalogFile, files.candidatesFile, files.overridesFile);
  assert.ok(report.errors.length > 0);
});

test("a non-http(s) hero is rejected", () => {
  const project = makeProject({ hero: "ftp://example.com/hero.jpg" });
  const files = validFiles(project);
  const report = validateData(files.projectsFile, files.catalogFile, files.candidatesFile, files.overridesFile);
  assert.ok(report.errors.some((error) => error.includes("hero")));
});

test("genres, tags and features must be arrays of non-empty strings", () => {
  for (const field of ["genres", "tags", "features"] as const) {
    const emptyItem = makeProject({ [field]: [""] });
    const emptyFiles = validFiles(emptyItem);
    const emptyReport = validateData(
      emptyFiles.projectsFile,
      emptyFiles.catalogFile,
      emptyFiles.candidatesFile,
      emptyFiles.overridesFile,
    );
    assert.ok(emptyReport.errors.length > 0, `${field} with an empty string should be rejected`);
    const notArray = makeProject();
    (notArray as unknown as Record<string, unknown>)[field] = "rpg";
    const notArrayFiles = validFiles(notArray);
    const notArrayReport = validateData(
      notArrayFiles.projectsFile,
      notArrayFiles.catalogFile,
      notArrayFiles.candidatesFile,
      notArrayFiles.overridesFile,
    );
    assert.ok(notArrayReport.errors.length > 0, `${field} as a bare string should be rejected`);
  }
});

test("an invalid provider is rejected by the schema", () => {
  const project = makeProject();
  (project as unknown as Record<string, unknown>).provider = "sourceforge";
  const files = validFiles();
  const projectsFile = { schema_version: 1, projects: [project] };
  const report = validateData(projectsFile, files.catalogFile, files.candidatesFile, {});
  assert.ok(report.errors.length > 0);
});
