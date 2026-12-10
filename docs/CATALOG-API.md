# Catalog API

RecompDeck Catalog is a **static JSON catalog** of recompilation projects
(games/sources recompiled or decompiled to run natively), served by GitHub
Pages from this repository. It contains **metadata and references to the
projects' own official releases only — never original game files, assets,
dumps, ROMs, ISOs or keys.** Players always bring their own copy of a game.

- Public catalog URL: <https://sidihakim744-bot.github.io/RecompDeck-Catalog/data/catalog.json>
- Schema: [`schema/catalog.schema.json`](../schema/catalog.schema.json)
  (JSON Schema draft 2020-12), served next to the data.

## Files

| File | Role | Edited by |
|---|---|---|
| `data/projects.json` | Curated source of truth: one entry per project, **without** a resolved release | Import script, then hand curation / PRs |
| `data/manual-overrides.json` | Small hand-written corrections applied at resolve/build time | Humans |
| `data/releases/<id>.json` | Per-project release cache (etag, fetched release, error state) | `resolve` script (seeded by `import`) |
| `data/catalog.json` | **Generated** public document: projects + embedded release, sorted by `id` | `build` script only — never hand-edit |
| `data/candidates.json` | Discovery queue of not-yet-curated repositories | `discover` script only |

## Schema and fields

Root of `catalog.json`: `{ "schema_version": 1, "generated_at": …, "projects": […] }`.
`projects.json` has the same envelope minus `generated_at`, and its project
entries must **not** carry the `release` key (the build adds it).

Project fields:

| Field | Type | Notes |
|---|---|---|
| `id` | string | Stable kebab-case slug derived from the repository (`owner-repo`, collapsing to `owner` when owner = repo). Renaming an id is a breaking change: caches are keyed by it. |
| `name` | string | Display name of the recompilation project. |
| `aliases` | string[] | Alternative names; merged entries contribute their names here. |
| `console` | string \| null | Slug of the original platform (`n64`, `gc`, `ps2`, `pc`, …). |
| `developer` | string \| null | Who maintains the recompilation. |
| `description` | string \| null | Short player-facing description. |
| `provider` | enum | `github`, `gitlab`, `codeberg`, `other`. |
| `repository` | string | `owner/repo` for github/codeberg, possibly nested `group/sub/repo` for gitlab, free-form (no whitespace) for other. |
| `homepage` | string \| null | Project homepage, https only. |
| `license` | string \| null | License of the recompilation project, as written upstream. |
| `status` | enum | `available`, `experimental`, `abandoned`, `unknown`. `available` must have a resolved release or a non-empty asset pattern (validator-enforced). |
| `requires_original_game` | boolean | Heuristic at import: a `recomplauncher.json` manifest is present or setup is required. Curate via overrides when wrong. |
| `original_game` | string \| null | Title of the original game the player must supply. |
| `cover` | string \| null | Cover artwork URL, https only. |
| `platforms` | enum[] | Subset of `windows`, `linux`, `macos`, `android`, `ios`. |
| `release_policy` | object | `{ match: { <platform>: [glob, …] }, exclude: [glob, …] }`. Simple `*`/`?` globs, case-insensitive. |
| `last_checked_at` | string \| null | ISO date-time of the last manual check, if any. |
| `source_refs` | object | Provenance: `{ upstream_id?, upstream_url? }` pointing at the RecompLauncher catalog entry this project was imported from. |
| `manual_notes` | string \| null | Optional (absent allowed). Free-form curator notes; not shown as player text by convention. |
| `launcher` | object \| null | The project's `recomplauncher.json` manifest passed through **verbatim** (free-form object owned by the launcher standard) so Easy Setup works from this catalog alone. |
| `release` | object \| null | Build output only. `{ tag_name, name, published_at, assets[] }` resolved from the project's official releases; `null` when none is known. |

Release assets: `{ name, size, digest, browser_download_url, platform }`.
`digest` is `sha256:<64 lowercase hex>` or `null` (some providers publish
no digest). `size` is bytes or `null`. `platform` is forced by the
`release_policy` pattern that matched the file.

The schema is strict (`additionalProperties: false` on projects) except
`launcher`, whose shape belongs to the launcher standard. New top-level
project fields therefore require a schema change in the same commit.

`data/candidates.json` has its **own** schema file,
[`schema/candidates.schema.json`](../schema/candidates.schema.json) — a
deliberate choice: candidates are an operations queue for curators, never
client-facing catalog data, so they should not tighten or loosen the
public contract. Root: `{ schema_version, generated_at, candidates[] }`
with `{ repository, provider, query, discovered_at, confidence, reason,
status }`, where `status` is `candidate` or `already-listed` (already in
the curated catalog; kept for audit instead of silently dropped).

## Pipeline

```
upstream pc-catalog.json ──import──▶ data/projects.json ──┐
                                                          ├─resolve─▶ data/releases/<id>.json
data/manual-overrides.json ───────────────────────────────┘   (applied by resolve AND build)
data/projects.json + data/releases/ + overrides ──build──▶ data/catalog.json ──validate──▶ GitHub Pages (main, root)
GitHub Search API ──discover──▶ data/candidates.json   (side queue, never auto-promoted)
```

1. **import** (`scripts/import-recomplauncher.ts`) converts the
   RecompLauncher public catalog (`https://recomplauncher.com/pc-catalog.json`,
   taken from `list_url()` in the launcher's `catalog.rs`) into normalised
   projects, de-duplicates same-repository entries (`scripts/dedupe.ts`),
   writes `data/projects.json` and seeds `data/releases/<id>.json` from
   upstream tag/version + known file names (`source: "upstream-import"`,
   digests null until resolved).
2. **manual overrides** (`data/manual-overrides.json`) correct individual
   fields (see below). Applied by both `resolve` and `build`.
3. **resolve** (`scripts/resolve-releases.ts`) asks GitHub for each
   project's latest official release (`/releases/latest`, falling back to
   `/releases`: newest non-draft stable, else newest prerelease), selects
   assets through `release_policy` (plus default source/debug/symbols
   exclusions) and refreshes the caches. Runs every 6 hours in CI.
4. **build** (`scripts/build-catalog.ts`) merges projects + overrides +
   caches into `data/catalog.json`.
5. **validate** (`scripts/validate-catalog.ts`) checks schemas and the
   semantic rules below. `--check-remote` additionally verifies every
   GitHub repository exists (manual only; see Rate limits).

`generated_at` is **deterministic**: the maximum `published_at` of the
embedded releases, else the maximum `last_checked_at`, else the epoch.
Nothing depends on the wall clock, so two builds of unchanged data are
byte-identical — that is what lets the update workflow commit on a plain
`git diff`, and lets you verify with `sha256sum data/catalog.json` before
and after a rebuild.

## `data/manual-overrides.json`

Starts as `{}`. Shape: `{ "<project id>": { "<field>": <value>, … } }`.
Overrides replace whole fields (simple fields only): scalars, arrays,
`release_policy`, `launcher`, `source_refs`, … Two fields are refused
with a warning: `id` (it is the lookup key) and `release` (build output).
Unknown ids and unknown fields are ignored with warnings — the build
never guesses.

```json
{
  "some-project": {
    "status": "experimental",
    "requires_original_game": true,
    "release_policy": {
      "match": { "windows": ["Some-*-win64.zip"] },
      "exclude": ["*-debug-*"]
    }
  }
}
```

Remember: overrides are applied at build time, so fix the curated
`projects.json` entry when you can and keep overrides for things the
import gets wrong repeatedly or that only curation knows.

## Consuming the catalog (clients)

- Fetch `https://sidihakim744-bot.github.io/RecompDeck-Catalog/data/catalog.json`.
- Check `schema_version === 1` before trusting the shape.
- Cache aggressively (the file changes at most every few hours): serving
  headers are GitHub Pages' defaults; treat `Cache-Control`/ETag as the
  freshness signal and keep the last good copy on disk as the offline
  fallback. `generated_at` is informational only — it is derived from the
  data, not from when the file was served.
- `release` may be `null`, and `digest` may be `null`: degrade gracefully.

## Trust model

- **No client token, ever.** Clients never need (and must never embed) a
  GitHub token. `GITHUB_TOKEN` exists only in CI/workflow environments
  and in a maintainer's shell; it is never committed.
- Releases are **third-party artifacts published by each project**.
  Installing one is at the user's own risk, exactly as downloading it
  from the project's own repository would be. The catalog only mirrors
  the metadata (name, size, digest, official download URL).
- When `digest` is present, clients **should verify** the downloaded
  file's SHA-256 against it before use. When it is absent, there is
  nothing to verify against — say so in the UI rather than pretending.
- All URLs in the catalog are https. This catalog distributes no game
  files and no setup/input files of any kind.

## Adding or fixing a project

Via issue: use the “Submit a recompilation project” form. Via PR:

1. Add/edit the entry in `data/projects.json` following the schema
   (`npm run validate` will tell you exactly what is wrong).
2. If the import keeps getting a field wrong, add a
   `data/manual-overrides.json` entry instead of fighting the import.
3. Run: `npm run test`, `npm run build`, `npm run validate`
   (build must be idempotent: rebuild and compare hashes).
4. Commit `data/projects.json` (+ overrides). `data/catalog.json` and
   `data/releases/*.json` are refreshed by the update workflow; run
   `npm run resolve` locally (with `GITHUB_TOKEN` in your env only) if
   you want the resolved release committed too.

## Commands

| Command | What it does |
|---|---|
| `npm run import -- --input <file>` / `-- --url <url>` | Re-import from the RecompLauncher catalog (`--dry-run` to preview) |
| `npm run resolve -- [--limit N] [--ids a,b] [--dry-run]` | Refresh `data/releases/*.json` from the GitHub API |
| `npm run build` | Regenerate `data/catalog.json` |
| `npm run validate [-- --check-remote]` | Schema + semantic validation (exit 1 on errors) |
| `npm run discover [-- --dry-run]` | Refresh `data/candidates.json` from GitHub Search |
| `npm run dedupe -- --dry-run` | Report duplicate repositories/ids in `projects.json` (`--write` to merge in place) |
| `npm run test` | `node:test` suites via `tsx` |
| `npm run typecheck` | `tsc --noEmit` |

## Providers beyond GitHub (extensibility)

GitLab and Codeberg repositories are valid catalog entries today:
validation checks their repository shapes and the import maps upstream
`host` hints to them. But only GitHub has a resolver — non-GitHub caches
keep their `upstream-import` seed until a resolver is added. Adding one
means: a fetcher beside `scripts/lib/github.ts`, a new `source` value in
the cache files, and per-provider repository validation (already done).
`other` (e.g. a bare project website) stays resolvable only by hand via
overrides. Third-party file hosts (MediaFire and friends) are out of
scope forever: only official project releases are referenced.

## Rate limits and workflows

- `update-catalog.yml` runs every 6 hours: resolve → build → validate →
  commit-if-changed → push. GitHub Pages (branch `main`, root) redeploys
  on its own; there is deliberately no deploy job.
- The resolver stops cleanly on GitHub rate limits (403/429 with
  `x-ratelimit-remaining: 0` or `Retry-After`), keeps previous caches and
  exits 0; the partial progress is still built, validated and committed.
- `--check-remote` costs one API request per GitHub project on top of
  the resolver's. It is therefore manual-dispatch-only in
  `validate.yml`, never part of the 6-hour update.
- `discover.yml` runs weekly (Mondays 06:00 UTC) plus manual dispatch,
  and only ever commits `data/candidates.json`.
