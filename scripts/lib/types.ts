// Shared shapes for the whole catalog pipeline. The JSON Schemas in
// schema/ are the contract served to clients; these types mirror them so
// every script reads and writes the same structure.

export const PLATFORMS = ["windows", "linux", "macos", "android", "ios"] as const;
export type Platform = (typeof PLATFORMS)[number];

export type Provider = "github" | "gitlab" | "codeberg" | "other";
export type ProjectStatus = "available" | "experimental" | "abandoned" | "unknown";

export type JsonObject = Record<string, unknown>;

export interface ReleasePolicy {
  /** Platform -> asset name patterns (simple `*`/`?` globs, case-insensitive). */
  match: Partial<Record<Platform, string[]>>;
  /** Asset name patterns that always exclude a file. */
  exclude: string[];
}

export interface SourceRefs {
  upstream_id?: string | null;
  upstream_url?: string | null;
}

export interface ReleaseAsset {
  name: string;
  size: number | null;
  /** `sha256:<64 lowercase hex>` or null when the provider did not publish one. */
  digest: string | null;
  browser_download_url: string | null;
  platform: Platform | null;
}

export interface Release {
  tag_name: string | null;
  name: string | null;
  published_at: string | null;
  assets: ReleaseAsset[];
}

/** Per-project cache on disk (data/releases/<id>.json). */
export interface ReleaseCache extends Release {
  repository: string;
  etag: string | null;
  fetched_at: string;
  source: "github-api" | "upstream-import";
  /** Set when the last resolve attempt failed; the last good release data is kept. */
  error?: { at: string; message: string; status?: number };
}

export interface Project {
  id: string;
  name: string;
  aliases: string[];
  console: string | null;
  developer: string | null;
  description: string | null;
  provider: Provider;
  repository: string;
  homepage: string | null;
  license: string | null;
  status: ProjectStatus;
  requires_original_game: boolean;
  original_game: string | null;
  cover: string | null;
  platforms: Platform[];
  release_policy: ReleasePolicy;
  last_checked_at: string | null;
  source_refs: SourceRefs;
  manual_notes?: string | null;
  /** recomplauncher.json manifest, passed through verbatim (Easy Setup parity). */
  launcher: JsonObject | null;
  /** Present in data/catalog.json only; absent in data/projects.json. */
  release?: Release | null;
}

export interface ProjectsFile {
  schema_version: 1;
  projects: Project[];
}

export interface CatalogFile {
  schema_version: 1;
  generated_at: string;
  projects: Project[];
}

export interface Candidate {
  repository: string;
  provider: Provider;
  query: string;
  discovered_at: string;
  confidence: number;
  reason: string;
  /** "already-listed" = already in the curated catalog (kept for audit). */
  status: "candidate" | "already-listed";
}

export interface CandidatesFile {
  schema_version: 1;
  generated_at: string;
  candidates: Candidate[];
}

export type ManualOverrides = Record<string, Partial<Project>>;
