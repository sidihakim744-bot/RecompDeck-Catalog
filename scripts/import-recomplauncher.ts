// Import the RecompLauncher public catalog into this repository's curated
// shape. Source of truth for the upstream URL: `list_url()` in the
// launcher's src-tauri/src/catalog.rs returns `{base}/pc-catalog.json`
// with base() = https://recomplauncher.com (src-tauri/src/net.rs), i.e.
// https://recomplauncher.com/pc-catalog.json. That is UPSTREAM_URL below.
//
// Usage:
//   npm run import -- --input <pc-catalog.json file>
//   npm run import -- --url <url>          (default: UPSTREAM_URL)
//   npm run import -- --dry-run            (summary only, no writes)
//
// Mapping (upstream apps[] entry -> project):
//   id        slug(owner/repo) via projectIdFromRepository
//   name      name, else game, else repo segment
//   aliases   alias | aliases | alternate_titles (string or string[])
//   console   origin normalised through CONSOLE_ALIASES (long names map to
//             the upstream short codes, short codes are never renamed);
//             when origin is absent/unexploitable, derived from the first
//             mappable about.platforms label (unmapped labels fall back to
//             their kebab slug; no platforms at all stays null)
//   developer author, else dev
//   description  blurb, else about.summary
//   provider  repository URL host, else upstream `host`, else owner/repo => github,
//             else other with the repository kept verbatim
//   homepage  homepage, else url — only well-formed https URLs survive
//   license   license, empty => null
//   requires_original_game  launcher/ours manifest present or setup_required
//   original_game  game
//   cover     cover (https only)
//   hero      hero (http or https, scheme kept as provided upstream)
//   media     media[] entry URLs: upstream entries are objects
//             ({host, type, url, ...}) whose `url` is kept; plain string
//             entries are also accepted. Only http(s) URLs survive,
//             de-duplicated (first-seen order), capped at 12
//   icon      icon (http or https, scheme kept as provided upstream)
//   genres    genres, else the single upstream `genre` ([genre])
//   tags      tags (upstream tag list)
//   players   players (finite number >= 0, floored), else null
//   downloads downloads (finite number >= 0, floored), else null
//   features  features (non-empty strings, de-duplicated)
//   credits   credits as provided, empty => null
//   released  released verbatim (date or year), empty => null
//   platforms systems ∪ platforms with a non-empty assets pattern
//   release_policy.match  assets.{windows,linux,macos,android,ios} string patterns
//   status    available when assets or a tag are present, else soon
//             (a known project with nothing downloadable yet — clients show
//             it as "Coming Soon"; "unknown" is no longer emitted here and
//             stays only for hand-curated entries whose repository itself
//             is unusable, a case the import skips instead of emitting)
//   launcher  upstream `launcher` object verbatim; else `ours.profile`
//             (the catalog-owned manifest) when only that exists
//   source_refs { upstream_id: upstream id, upstream_url }
// Entries without an exploitable repository (or name/id) are skipped and
// counted by reason. Same-repository entries are merged by dedupe.ts.
// Release caches are seeded from the upstream tag/version, released_at and
// the concrete asset file names upstream lists under `files` (digests are
// seeded null on purpose: they come from the GitHub API at resolve time).
// Exception: a cache already resolved from the GitHub API (or carrying
// fetched repository metadata) is preserved across re-imports — see
// preservedCache() — seeds only fill in new or never-resolved projects.

import { existsSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { dedupeProjects } from "./dedupe.js";
import { platformOrder } from "./lib/glob.js";
import { classifyPlatform } from "./lib/glob.js";
import { dataPath, parseArgs, readJsonFile, writeJsonFile } from "./lib/io.js";
import {
  firstHttpsUrl,
  isHttpOrHttpsUrl,
  isHttpsUrl,
  nonEmptyString,
  normalizeTimestamp,
  parseRepository,
  projectIdFromRepository,
  repositoryKey,
  slugify,
} from "./lib/repository.js";
import {
  PLATFORMS,
  type JsonObject,
  type Platform,
  type Project,
  type ReleaseCache,
  type RepositoryMetaCache,
} from "./lib/types.js";

export const UPSTREAM_URL = "https://recomplauncher.com/pc-catalog.json";

export interface SeedAsset {
  name: string;
  platform: Platform | null;
}

export interface SeedInfo {
  tag_name: string | null;
  published_at: string | null;
  assets: SeedAsset[];
}

export type NormalizeResult =
  | { ok: true; project: Project; seed: SeedInfo; consoleSource: ConsoleDerivationSource }
  | { ok: false; reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasValue(value: unknown): boolean {
  if (value === null || value === undefined || value === "") {
    return false;
  }
  if (typeof value === "object") {
    return Object.keys(value as Record<string, unknown>).length > 0;
  }
  return true;
}

function textList(value: unknown): string[] {
  if (typeof value === "string") {
    const single = nonEmptyString(value);
    return single === null ? [] : [single];
  }
  if (Array.isArray(value)) {
    const out: string[] = [];
    for (const item of value) {
      const text = nonEmptyString(item);
      if (text !== null) {
        out.push(text);
      }
    }
    return out;
  }
  return [];
}

/** Case-insensitive de-duplication preserving first-seen order and casing. */
function dedupeTextList(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const key = value.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(value);
    }
  }
  return out;
}

/**
 * Console alias table: final slug -> every label known to denote that same
 * console (upstream short codes, site long names and IGDB `about.platforms`
 * labels). Keys are matched after slugify(), so case/punctuation variants
 * converge automatically.
 *
 * Invariants pinned by tests:
 * - The final slugs are the short codes upstream already uses in `origin`
 *   (from the upstream `origins` taxonomy: n64, ps2, x360, switch, snes,
 *   gba, dc, pce, s32x, vb, gg, xone, xseries, ...). Existing codes are
 *   never renamed: "n64" stays "n64".
 * - Only consoles with no upstream short code get a readable kebab slug
 *   (here: atari-2600).
 * - Two labels for the same console always resolve to the same final slug
 *   ("Nintendo 64"/"n64", "PlayStation"/"ps1", "Sega Mega Drive/Genesis"/
 *   "Genesis", ...).
 * - Computer labels without a distinct upstream origin bucket: Windows/
 *   DOS PCs map to `pc`; Android/iOS-class labels map to `mobile` (the
 *   upstream mobile bucket). Other computer labels (Mac, Linux, Amiga
 *   variants beyond plain "Amiga", ...) are deliberately unmapped and fall
 *   back to their kebab slug if ever derived.
 */
export const CONSOLE_ALIASES: Readonly<Record<string, readonly string[]>> = {
  pc: ["PC", "PC (Microsoft Windows)", "Microsoft Windows", "Windows", "DOS", "MS-DOS", "Personal Computer"],
  x360: ["Xbox 360", "x360", "X360"],
  ps1: ["PlayStation", "PlayStation 1", "PS1", "ps1", "PSX"],
  xbox: ["Xbox", "xbox", "Xbox (original)"],
  ps2: ["PlayStation 2", "ps2", "PS2"],
  n64: ["Nintendo 64", "Nintendo64", "n64", "N64", "64DD"],
  switch: ["Nintendo Switch", "NintendoSwitch", "Switch", "switch"],
  snes: [
    "Super Nintendo",
    "Super Nintendo Entertainment System",
    "Super NES",
    "SNES",
    "snes",
    "Super Famicom",
    "Satellaview",
  ],
  ps4: ["PlayStation 4", "ps4", "PS4"],
  arcade: ["Arcade", "arcade"],
  gc: ["GameCube", "Game Cube", "Nintendo GameCube", "GC", "gc"],
  ps3: ["PlayStation 3", "ps3", "PS3"],
  mobile: [
    "Mobile",
    "mobile",
    "Android",
    "iOS",
    "Legacy Mobile Device",
    "Windows Phone",
    "Windows Mobile",
    "BlackBerry OS",
  ],
  gba: ["Game Boy Advance", "GBA", "gba"],
  wii: ["Wii", "wii"],
  psp: ["PSP", "psp", "PlayStation Portable"],
  "3ds": ["Nintendo 3DS", "3DS", "3ds", "New Nintendo 3DS"],
  ds: ["Nintendo DS", "Nintendo DSi", "DS", "ds", "DSi"],
  genesis: [
    "Genesis",
    "genesis",
    "Sega Genesis",
    "Mega Drive",
    "Sega Mega Drive",
    "Mega Drive/Genesis",
    "Sega Mega Drive/Genesis",
  ],
  nes: [
    "NES",
    "nes",
    "Nintendo Entertainment System",
    "Family Computer",
    "Famicom",
    "Family Computer Disk System",
    "Famicom Disk System",
  ],
  dc: ["Dreamcast", "dreamcast", "Sega Dreamcast", "DC", "dc"],
  switch2: ["Nintendo Switch 2", "Switch 2", "Switch2", "switch2"],
  gb: ["Game Boy", "GB", "gb"],
  amiga: ["Amiga", "amiga"],
  vita: ["PS Vita", "PlayStation Vita", "PSVita", "Vita", "vita"],
  cdi: ["CD-i", "CDi", "CDI", "cdi", "Philips CD-i"],
  gbc: ["Game Boy Color", "GBC", "gbc"],
  wiiu: ["Wii U", "WiiU", "wiiu"],
  saturn: ["Saturn", "saturn", "Sega Saturn"],
  ps5: ["PlayStation 5", "ps5", "PS5"],
  pce: [
    "TurboGrafx-16",
    "TurboGrafx 16",
    "TurboGrafx-16/PC Engine",
    "Turbografx-16/PC Engine CD",
    "PC Engine",
    "PC Engine CD",
    "PCE",
    "pce",
  ],
  "atari-2600": ["Atari 2600", "Atari2600"],
  s32x: ["32X", "32x", "Sega 32X", "s32x"],
  vb: ["Virtual Boy", "VirtualBoy", "vb"],
  gg: ["Game Gear", "Sega Game Gear", "gg"],
  xone: ["Xbox One", "XboxOne", "xone"],
  xseries: ["Xbox Series X|S", "Xbox Series X/S", "Xbox Series X", "Xbox Series", "xseries"],
  other: ["Other", "other", "Autre"],
};

/** slugify(alias) -> final console slug, built once from CONSOLE_ALIASES. */
export const CONSOLE_SLUG_BY_ALIAS: ReadonlyMap<string, string> = (() => {
  const map = new Map<string, string>();
  for (const [slug, aliases] of Object.entries(CONSOLE_ALIASES)) {
    for (const alias of aliases) {
      map.set(slugify(alias), slug);
    }
  }
  return map;
})();

/** Table-only lookup: the final slug for a label, or null when unmapped. */
export function mappedConsoleSlug(label: string): string | null {
  const key = slugify(label);
  if (key.length === 0) {
    return null;
  }
  return CONSOLE_SLUG_BY_ALIAS.get(key) ?? null;
}

/**
 * Normalise one console label: mapped labels resolve to their final slug,
 * anything else becomes its kebab slug (never an arbitrary null). Returns
 * null only when no usable slug remains (e.g. "!!!").
 */
export function normalizeConsoleLabel(label: string): string | null {
  const slug = slugify(label);
  if (slug.length === 0) {
    return null;
  }
  return CONSOLE_SLUG_BY_ALIAS.get(slug) ?? slug;
}

export type ConsoleDerivationSource = "origin" | "derived-mapped" | "derived-unmapped" | "none";

export interface ConsoleDerivation {
  console: string | null;
  source: ConsoleDerivationSource;
}

function platformLabels(value: unknown): string[] {
  if (typeof value === "string") {
    const single = nonEmptyString(value);
    return single === null ? [] : [single];
  }
  if (!Array.isArray(value)) {
    return [];
  }
  const out: string[] = [];
  for (const item of value) {
    const text = nonEmptyString(item);
    if (text !== null) {
      out.push(text);
    }
  }
  return out;
}

/**
 * Resolve a project's console. A present, exploitable `origin` always wins
 * (long names are normalised through the same alias table; short upstream
 * codes pass through unchanged). Only when origin is absent/empty (or has
 * no usable slug) do we derive from `about.platforms`: the first label
 * that maps through CONSOLE_ALIASES wins; if no label maps, the first
 * label's kebab slug is used; with no labels at all the console stays null
 * — it is never guessed from the title or the repository.
 */
export function deriveConsole(origin: unknown, platforms: unknown): ConsoleDerivation {
  const originText = nonEmptyString(origin);
  if (originText !== null) {
    const slug = normalizeConsoleLabel(originText);
    if (slug !== null) {
      return { console: slug, source: "origin" };
    }
  }
  const labels = platformLabels(platforms);
  for (const label of labels) {
    const mapped = mappedConsoleSlug(label);
    if (mapped !== null) {
      return { console: mapped, source: "derived-mapped" };
    }
  }
  for (const label of labels) {
    const slug = normalizeConsoleLabel(label);
    if (slug !== null) {
      return { console: slug, source: "derived-unmapped" };
    }
  }
  return { console: null, source: "none" };
}

/**
 * Reclassification of an `other` project from its upstream platforms.
 * Returns the single console slug only when there is proof: the current
 * console is exactly "other", at least one platform label is present, and
 * *every* label maps through CONSOLE_ALIASES to one and the same slug
 * (other than "other" itself). Any unmapped label, any second distinct
 * mapped slug, an empty/absent list, or a non-"other" current console
 * yields null (no reclassification) — an explicit non-other origin is
 * never overwritten, and a lone mappable label among unmapped ones is
 * not proof (e.g. ["Commodore C64/128/MAX", "Amiga"] stays "other").
 * Pure; used to curate manual overrides for projects imported as "other".
 */
export function otherConsoleReclassification(
  currentConsole: unknown,
  platforms: unknown,
): string | null {
  if (currentConsole !== "other") {
    return null;
  }
  const labels = platformLabels(platforms);
  if (labels.length === 0) {
    return null;
  }
  let slug: string | null = null;
  for (const label of labels) {
    const mapped = mappedConsoleSlug(label);
    if (mapped === null || mapped === "other") {
      return null;
    }
    if (slug === null) {
      slug = mapped;
    } else if (slug !== mapped) {
      return null;
    }
  }
  return slug;
}

/** Schema cap for `media` (mirrored in schema/catalog.schema.json). */
export const MEDIA_MAX_ITEMS = 12;

/**
 * Extract media URLs from the upstream `media` field. Its real shape is a
 * list of objects (`{ host, type, url, id?, title? }`); a bare string entry
 * or a bare string field is also accepted defensively. Only http(s) URLs
 * survive (anything else — ftp:, javascript:, relative paths, objects
 * without a string `url` — is dropped), de-duplicated in first-seen order
 * and capped at MEDIA_MAX_ITEMS.
 */
export function mediaUrls(value: unknown): string[] {
  const candidates: unknown[] =
    typeof value === "string" ? [value] : Array.isArray(value) ? value : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const candidate of candidates) {
    const raw =
      typeof candidate === "string"
        ? candidate
        : isRecord(candidate)
          ? candidate.url
          : null;
    const url = nonEmptyString(raw);
    if (url === null || !isHttpOrHttpsUrl(url) || seen.has(url)) {
      continue;
    }
    seen.add(url);
    out.push(url);
    if (out.length >= MEDIA_MAX_ITEMS) {
      break;
    }
  }
  return out;
}

/** Upstream counts (players/downloads): finite numbers >= 0, floored; else null. */
function countOrNull(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return Math.floor(value);
}

function nonEmptyRecord(value: unknown): JsonObject | null {
  if (!isRecord(value) || Object.keys(value).length === 0) {
    return null;
  }
  return value as JsonObject;
}

/** Rebuild the cache asset download URL where the provider scheme is known. */
export function seedDownloadUrl(
  provider: Project["provider"],
  repository: string,
  tag: string | null,
  assetName: string,
): string | null {
  if (tag === null) {
    return null;
  }
  const encodeSegments = (value: string): string =>
    value.split("/").map((segment) => encodeURIComponent(segment)).join("/");
  if (provider === "github") {
    return `https://github.com/${repository}/releases/download/${encodeSegments(tag)}/${encodeSegments(assetName)}`;
  }
  if (provider === "codeberg") {
    return `https://codeberg.org/${repository}/releases/download/${encodeSegments(tag)}/${encodeSegments(assetName)}`;
  }
  // gitlab instances vary (self-hosted) and "other" is unknown territory:
  // no URL is better than a guessed one. The resolver fills real URLs in.
  return null;
}

function seedAssetsFromFiles(entry: Record<string, unknown>): SeedAsset[] {
  const files = entry.files;
  if (!isRecord(files)) {
    return [];
  }
  const out: SeedAsset[] = [];
  const seen = new Set<string>();
  for (const [platformKey, info] of Object.entries(files)) {
    if (!isRecord(info)) {
      continue;
    }
    const name = nonEmptyString(info.name);
    if (name === null) {
      continue;
    }
    const platform = (PLATFORMS as readonly string[]).includes(platformKey)
      ? (platformKey as Platform)
      : classifyPlatform(name);
    const key = `${platform ?? ""}:${name.toLowerCase()}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push({ name, platform });
  }
  return out;
}

export function normalizeUpstreamEntry(
  entry: unknown,
  upstreamUrl: string,
): NormalizeResult {
  if (!isRecord(entry)) {
    return { ok: false, reason: "entry is not an object" };
  }
  const rawRepo = nonEmptyString(entry.repo) ?? nonEmptyString(entry.repository);
  if (rawRepo === null) {
    return { ok: false, reason: "missing repository" };
  }
  const parsed = parseRepository(rawRepo, nonEmptyString(entry.host));
  if (parsed === null) {
    return { ok: false, reason: `malformed repository "${rawRepo}"` };
  }
  const id = projectIdFromRepository(parsed.provider, parsed.repository);
  if (id.length === 0) {
    return { ok: false, reason: `cannot derive a project id from "${parsed.repository}"` };
  }
  const repoSegment = parsed.repository.split("/").pop() ?? parsed.repository;
  const name =
    nonEmptyString(entry.name) ?? nonEmptyString(entry.game) ?? nonEmptyString(repoSegment);
  if (name === null) {
    return { ok: false, reason: "missing name" };
  }

  const aliases: string[] = [];
  const seenAliases = new Set<string>();
  const aliasSources = [
    ...textList(entry.alias),
    ...textList(entry.aliases),
    ...textList(entry.alternate_titles),
  ];
  for (const alias of aliasSources) {
    const key = alias.toLowerCase();
    if (key !== name.toLowerCase() && !seenAliases.has(key)) {
      seenAliases.add(key);
      aliases.push(alias);
    }
  }

  const about = isRecord(entry.about) ? entry.about : null;
  const consoleDerivation = deriveConsole(entry.origin, about?.platforms);
  const consoleSlug = consoleDerivation.console;
  const description =
    nonEmptyString(entry.blurb) ??
    (about === null ? null : nonEmptyString(about.summary));
  const developer = nonEmptyString(entry.author) ?? nonEmptyString(entry.dev);
  const homepage = firstHttpsUrl(nonEmptyString(entry.homepage), nonEmptyString(entry.url));
  const coverValue = nonEmptyString(entry.cover);
  const cover = coverValue !== null && isHttpsUrl(coverValue) ? coverValue : null;
  const heroValue = nonEmptyString(entry.hero);
  const hero = heroValue !== null && isHttpOrHttpsUrl(heroValue) ? heroValue : null;
  const media = mediaUrls(entry.media);
  const iconValue = nonEmptyString(entry.icon);
  const icon = iconValue !== null && isHttpOrHttpsUrl(iconValue) ? iconValue : null;
  const listedGenres = textList(entry.genres);
  const genres = dedupeTextList(listedGenres.length > 0 ? listedGenres : textList(entry.genre));
  const tags = dedupeTextList(textList(entry.tags));
  const features = dedupeTextList(textList(entry.features));
  const players = countOrNull(entry.players);
  const downloads = countOrNull(entry.downloads);
  const credits = nonEmptyString(entry.credits);
  const released = nonEmptyString(entry.released);

  const assetsRecord = isRecord(entry.assets) ? entry.assets : null;
  const match: Partial<Record<Platform, string[]>> = {};
  let hasAssetPatterns = false;
  if (assetsRecord !== null) {
    for (const platform of PLATFORMS) {
      const pattern = nonEmptyString(assetsRecord[platform]);
      if (pattern !== null) {
        match[platform] = [pattern];
        hasAssetPatterns = true;
      }
    }
  }
  const hasAssetList = Array.isArray(entry.assets) && entry.assets.length > 0;
  const tag = nonEmptyString(entry.tag);
  const version = nonEmptyString(entry.version);

  const requiresOriginalGame =
    hasValue(entry.launcher) || hasValue(entry.ours) || entry.setup_required === true;

  const platformSet = new Set<Platform>();
  for (const system of textList(entry.systems)) {
    const lower = system.toLowerCase();
    if ((PLATFORMS as readonly string[]).includes(lower)) {
      platformSet.add(lower as Platform);
    }
  }
  for (const platform of Object.keys(match) as Platform[]) {
    platformSet.add(platform);
  }
  const platforms = PLATFORMS.filter((platform) => platformSet.has(platform));

  let launcher = nonEmptyRecord(entry.launcher);
  if (launcher === null && isRecord(entry.ours)) {
    launcher = nonEmptyRecord(entry.ours.profile);
  }

  const sourceRefs: Project["source_refs"] = {};
  const upstreamId = nonEmptyString(entry.id);
  if (upstreamId !== null) {
    sourceRefs.upstream_id = upstreamId;
  }
  sourceRefs.upstream_url = upstreamUrl;

  const project: Project = {
    id,
    name,
    aliases,
    console: consoleSlug,
    developer,
    description,
    provider: parsed.provider,
    repository: parsed.repository,
    homepage,
    license: nonEmptyString(entry.license),
    status: hasAssetPatterns || hasAssetList || tag !== null ? "available" : "soon",
    requires_original_game: requiresOriginalGame,
    original_game: nonEmptyString(entry.game),
    cover,
    hero,
    media,
    icon,
    genres,
    tags,
    players,
    downloads,
    features,
    credits,
    released,
    platforms,
    release_policy: { match, exclude: [] },
    last_checked_at: null,
    source_refs: sourceRefs,
    launcher,
  };

  const seed: SeedInfo = {
    tag_name: tag ?? version,
    published_at: normalizeTimestamp(nonEmptyString(entry.released_at)),
    assets: seedAssetsFromFiles(entry),
  };
  return { ok: true, project, seed, consoleSource: consoleDerivation.source };
}

/** Fields whose fill counts the import summary reports (post-dedupe projects). */
export const FILLED_FIELDS = [
  "genres",
  "tags",
  "players",
  "downloads",
  "features",
  "hero",
  "media",
  "icon",
  "credits",
  "released",
] as const;
export type FilledField = (typeof FILLED_FIELDS)[number];
export type FilledCounts = Record<FilledField, number>;

function isFilled(project: Project, field: FilledField): boolean {
  const value = project[field];
  return Array.isArray(value) ? value.length > 0 : value !== null;
}

export function countFilledFields(projects: Project[]): FilledCounts {
  const counts = {} as FilledCounts;
  for (const field of FILLED_FIELDS) {
    counts[field] = 0;
  }
  for (const project of projects) {
    for (const field of FILLED_FIELDS) {
      if (isFilled(project, field)) {
        counts[field] += 1;
      }
    }
  }
  return counts;
}

export interface ImportResult {
  projects: Project[];
  caches: Map<string, ReleaseCache>;
  stats: {
    total: number;
    normalized: number;
    skippedByReason: Map<string, number>;
    deduped: number;
    /** Projects (after dedupe) with each new metadata field filled. */
    filled: FilledCounts;
    /** Console resolution over normalized entries (before dedupe). */
    consoleDerivation: Record<ConsoleDerivationSource, number>;
  };
}

function mergeSeeds(seeds: SeedInfo[]): SeedInfo {
  const merged: SeedInfo = { tag_name: null, published_at: null, assets: [] };
  const seen = new Set<string>();
  for (const seed of seeds) {
    if (merged.tag_name === null) {
      merged.tag_name = seed.tag_name;
    }
    if (merged.published_at === null) {
      merged.published_at = seed.published_at;
    }
    for (const asset of seed.assets) {
      const key = `${asset.platform ?? ""}:${asset.name.toLowerCase()}`;
      if (!seen.has(key)) {
        seen.add(key);
        merged.assets.push(asset);
      }
    }
  }
  return merged;
}

function compareSeedAssets(a: SeedAsset, b: SeedAsset): number {
  const orderA = a.platform === null ? PLATFORMS.length : platformOrder(a.platform);
  const orderB = b.platform === null ? PLATFORMS.length : platformOrder(b.platform);
  if (orderA !== orderB) {
    return orderA - orderB;
  }
  return a.name.toLowerCase() < b.name.toLowerCase()
    ? -1
    : a.name.toLowerCase() > b.name.toLowerCase()
      ? 1
      : 0;
}

export type PreservedKind = "resolved" | "repository-meta" | null;

/**
 * What a re-import writes for one project, given the cache already on disk.
 * Re-importing must never destroy resolved release data: an existing
 * `github-api` cache for the same repository is kept verbatim, and any
 * `repository_meta` block already fetched is carried into the fresh seed.
 * Anything else (missing, unreadable, different repository, plain seed)
 * falls back to the seed built from upstream. Pure decision, unit-tested.
 */
export function preservedCache(
  existing: unknown,
  seeded: ReleaseCache,
  repository: string,
): { cache: ReleaseCache; preserved: PreservedKind } {
  if (!isRecord(existing)) {
    return { cache: seeded, preserved: null };
  }
  const existingRepository = nonEmptyString(existing.repository);
  if (
    existingRepository === null ||
    existingRepository.toLowerCase() !== repository.trim().toLowerCase()
  ) {
    return { cache: seeded, preserved: null };
  }
  if (existing.source === "github-api") {
    return { cache: existing as unknown as ReleaseCache, preserved: "resolved" };
  }
  const meta = existing.repository_meta;
  if (
    isRecord(meta) &&
    typeof meta.fetched_at === "string" &&
    Array.isArray(meta.topics)
  ) {
    return {
      cache: { ...seeded, repository_meta: meta as unknown as RepositoryMetaCache },
      preserved: "repository-meta",
    };
  }
  return { cache: seeded, preserved: null };
}

export function convertUpstreamCatalog(payload: unknown, upstreamUrl: string): ImportResult {
  if (!isRecord(payload) || !Array.isArray(payload.apps)) {
    throw new Error("upstream payload has no apps[] array");
  }
  const fetchedAt = normalizeTimestamp(nonEmptyString(payload.updated)) ?? "1970-01-01T00:00:00.000Z";
  const projects: Project[] = [];
  const seedsByKey = new Map<string, SeedInfo[]>();
  const skippedByReason = new Map<string, number>();
  const consoleDerivation: Record<ConsoleDerivationSource, number> = {
    origin: 0,
    "derived-mapped": 0,
    "derived-unmapped": 0,
    none: 0,
  };

  for (const entry of payload.apps) {
    const normalized = normalizeUpstreamEntry(entry, upstreamUrl);
    if (!normalized.ok) {
      skippedByReason.set(normalized.reason, (skippedByReason.get(normalized.reason) ?? 0) + 1);
      continue;
    }
    consoleDerivation[normalized.consoleSource] += 1;
    projects.push(normalized.project);
    const key = repositoryKey(normalized.project.provider, normalized.project.repository);
    const list = seedsByKey.get(key);
    if (list === undefined) {
      seedsByKey.set(key, [normalized.seed]);
    } else {
      list.push(normalized.seed);
    }
  }

  const deduped = dedupeProjects(projects);
  const sorted = [...deduped.projects].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const caches = new Map<string, ReleaseCache>();
  for (const project of sorted) {
    const key = repositoryKey(project.provider, project.repository);
    const seed = mergeSeeds(seedsByKey.get(key) ?? []);
    const assets = [...seed.assets].sort(compareSeedAssets).map((asset) => ({
      name: asset.name,
      size: null,
      digest: null,
      browser_download_url: seedDownloadUrl(
        project.provider,
        project.repository,
        seed.tag_name,
        asset.name,
      ),
      platform: asset.platform,
    }));
    const cache: ReleaseCache = {
      repository: project.repository,
      etag: null,
      fetched_at: fetchedAt,
      tag_name: seed.tag_name,
      name: seed.tag_name,
      published_at: seed.published_at,
      assets,
      source: "upstream-import",
    };
    caches.set(project.id, cache);
  }

  return {
    projects: sorted,
    caches,
    stats: {
      total: payload.apps.length,
      normalized: projects.length,
      skippedByReason,
      deduped: deduped.mergedCount,
      filled: countFilledFields(sorted),
      consoleDerivation,
    },
  };
}

async function loadPayload(args: { input?: string; url?: string }): Promise<unknown> {
  if (args.input !== undefined) {
    return readJsonFile<unknown>(args.input);
  }
  const url = args.url ?? UPSTREAM_URL;
  const response = await fetch(url, { signal: AbortSignal.timeout(60000) });
  if (!response.ok) {
    throw new Error(`failed to fetch ${url}: HTTP ${response.status}`);
  }
  return (await response.json()) as unknown;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const input = args.options.get("input");
  const url = args.options.get("url");
  if (input !== undefined && url !== undefined) {
    throw new Error("pass either --input or --url, not both");
  }
  const dryRun = args.flags.has("dry-run");
  const upstreamUrl = url ?? UPSTREAM_URL;
  const payload = await loadPayload({ input, url });
  const result = convertUpstreamCatalog(payload, upstreamUrl);
  const { stats } = result;
  const skippedTotal = [...stats.skippedByReason.values()].reduce((sum, n) => sum + n, 0);

  console.log(`Upstream entries (apps[]): ${stats.total}`);
  console.log(`Normalized: ${stats.normalized}`);
  console.log(`Skipped: ${skippedTotal}`);
  for (const [reason, count] of [...stats.skippedByReason.entries()].sort()) {
    console.log(`  - ${reason}: ${count}`);
  }
  console.log(`Deduplicated (merged same-repository entries): ${stats.deduped}`);
  console.log(`Projects: ${result.projects.length}`);
  for (const field of FILLED_FIELDS) {
    console.log(`Filled ${field}: ${stats.filled[field]}`);
  }
  console.log(
    `Console from origin: ${stats.consoleDerivation.origin} ` +
      `(derived from about.platforms: ${stats.consoleDerivation["derived-mapped"]} mapped, ` +
      `${stats.consoleDerivation["derived-unmapped"]} unmapped kebab slug; ` +
      `null: ${stats.consoleDerivation.none})`,
  );

  if (dryRun) {
    console.log("Dry run: nothing written.");
    return;
  }

  writeJsonFile(dataPath("projects.json"), { schema_version: 1, projects: result.projects });

  // Seed one cache per project, and drop cache files of projects that are
  // no longer imported so a re-import never leaves orphans behind.
  const releasesDir = dataPath("releases");
  let removed = 0;
  if (existsSync(releasesDir)) {
    for (const file of readdirSync(releasesDir)) {
      if (!file.endsWith(".json")) {
        continue;
      }
      const id = file.slice(0, -".json".length);
      if (!result.caches.has(id)) {
        rmSync(path.join(releasesDir, file));
        removed += 1;
      }
    }
  }
  // Resolved github-api caches (and any fetched repository metadata) are
  // preserved across re-imports: reseeding them would throw away ETags,
  // digests and fetched metadata that only the resolver can rebuild.
  let preservedResolved = 0;
  let preservedMeta = 0;
  for (const [id, cache] of result.caches) {
    const file = path.join(releasesDir, `${id}.json`);
    let existing: unknown = null;
    if (existsSync(file)) {
      try {
        existing = readJsonFile<unknown>(file);
      } catch {
        existing = null;
      }
    }
    const { cache: finalCache, preserved } = preservedCache(existing, cache, cache.repository);
    if (preserved === "resolved") {
      preservedResolved += 1;
    } else if (preserved === "repository-meta") {
      preservedMeta += 1;
    }
    writeJsonFile(file, finalCache);
  }
  console.log(
    `Seeded ${result.caches.size} release caches in data/releases/ (removed ${removed} stale; ` +
      `preserved ${preservedResolved} resolved caches, carried repository metadata into ${preservedMeta} seeds).`,
  );

  // Overrides are curated by hand: create an empty file once, never clobber.
  const overridesPath = dataPath("manual-overrides.json");
  if (!existsSync(overridesPath)) {
    writeJsonFile(overridesPath, {});
    console.log("Created empty data/manual-overrides.json.");
  }
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  main().catch((error: unknown) => {
    console.error(`import failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
