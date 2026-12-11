// Shared fixture factory for the test suites. One explicit builder so each
// test states only the fields it cares about.

import type { Project } from "../scripts/lib/types.js";

export function makeProject(overrides: Partial<Project> = {}): Project {
  const base: Project = {
    id: "owner-game",
    name: "Owner Game",
    aliases: [],
    console: "n64",
    developer: "Owner",
    description: "A recompilation.",
    provider: "github",
    repository: "Owner/Game",
    homepage: null,
    license: "MIT",
    status: "available",
    requires_original_game: true,
    original_game: "Game (original)",
    cover: null,
    hero: null,
    media: [],
    icon: null,
    genres: [],
    tags: [],
    players: null,
    downloads: null,
    features: [],
    credits: null,
    released: null,
    platforms: ["windows", "linux"],
    release_policy: {
      match: {
        windows: ["Game-*-Windows.zip"],
        linux: ["Game-*-Linux.tar.gz"],
      },
      exclude: [],
    },
    last_checked_at: null,
    source_refs: {},
    launcher: null,
  };
  return { ...base, ...overrides };
}
