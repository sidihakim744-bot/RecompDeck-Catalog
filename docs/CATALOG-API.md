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
| `data/releases/<id>.json` | Per-project release cache (etag, fetched release, error state), plus a `repository_meta` block for GitHub projects (separate etag/fetched_at, refreshed at most weekly) | `resolve` script (seeded by `import`) |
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
| `status` | enum | `available`, `experimental`, `soon`, `abandoned`, `unknown`. `soon` = a known project with nothing downloadable yet (no exploitable asset/tag at import, or no downloadable asset in the release cache); clients list it as “Coming Soon” instead of excluding it. `available` must have a resolved release or a non-empty asset pattern (validator-enforced); `soon` requires neither. `unknown` is legacy: the import no longer emits it (entries without a usable repository are skipped, entries without assets/tag become `soon`), it is retained only so hand-curated entries with an unusable repository remain representable. |
| `requires_original_game` | boolean | Heuristic at import: a `recomplauncher.json` manifest is present or setup is required. Curate via overrides when wrong. |
| `original_game` | string \| null | Title of the original game the player must supply. |
| `cover` | string \| null | Cover artwork URL, https only. |
| `hero` | string \| null | Hero artwork URL as provided upstream, http or https (kept as provided; see also `media`/`icon`). |
| `media` | string[] | Media page URLs extracted from the upstream `media[]` entries (`{host, type, url, …}` objects — their `url` is kept; bare string entries are also accepted). http(s) only, de-duplicated, at most 12. Empty when upstream carries none. Manual overrides may replace the list wholesale. |
| `icon` | string \| null | Project icon URL as provided upstream, http or https. Manual overrides may replace it wholesale. |
| `genres` | string[] | Genre slugs from the upstream `genre`/`genres`. May contain the upstream `other` bucket verbatim. |
| `tags` | string[] | Display tags: the upstream `tags` list at import; at build, filled from GitHub repository topics when the curated list is empty (see precedence below). |
| `players` | number \| null | Upstream player count, ≥ 0. |
| `downloads` | number \| null | Upstream download count, ≥ 0. |
| `features` | string[] | Upstream feature bullets, verbatim (non-empty strings). |
| `credits` | string \| null | Upstream credits text, verbatim. |
| `released` | string \| null | Upstream release date or year, kept **verbatim** — never normalised to a timestamp. |
| `platforms` | enum[] | Subset of `windows`, `linux`, `macos`, `android`, `ios`. |
| `release_policy` | object | `{ match: { <platform>: [glob, …] }, exclude: [glob, …] }`. Simple `*`/`?` globs, case-insensitive. |
| `last_checked_at` | string \| null | ISO date-time of the last manual check, if any. At build it is advanced to the GitHub repo's `pushed_at` when that is newer (see precedence below). |
| `source_refs` | object | Provenance: `{ upstream_id?, upstream_url? }` pointing at the RecompLauncher catalog entry this project was imported from, or `{ discovery_query?, discovered_at? }` for projects curated from GitHub Search discovery. |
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

### Source precedence and repository enrichment

For the fields enrichment can touch, the build resolves sources in this
order (highest first), per field:

1. **Manual overrides** (`data/manual-overrides.json`) — wholesale. A field
   named by an override is *protected*: enrichment never touches it, even
   when the override deliberately sets it to `null`/empty.
2. **Curated `data/projects.json`** — any non-null/non-empty value wins
   as-is. Enrichment never overwrites a curated value.
3. **Cached GitHub repository metadata** (`repository_meta` in
   `data/releases/<id>.json`, from `GET /repos/{owner}/{repo}`) — fills
   only what is still missing:
   - `description`, `homepage`, `license` (SPDX id; `NOASSERTION`/missing
     becomes null, and a non-https homepage is dropped): filled only when
     the curated value is null/empty.
   - `tags`: filled from the repo's `topics` only when the curated list is
     empty. Topics never merge into a non-empty curated tag list.
   - `last_checked_at`: advanced to the repo's `pushed_at` when newer.
   - `status` (archived derivation, build-only — `projects.json` is never
     rewritten): when the repository is archived, `status` becomes
     `"abandoned"` in `catalog.json`. Precedence for `status` is **manual
     override > archived derivation > soon derivation > curated value**:
     an override that fixes `status` always wins, and the derivation only
     ever downgrades a curated `"available"` (including one upgraded from
     `"soon"` by the derivation below). A curated `"experimental"`,
     `"abandoned"` or `"unknown"` stands as-is — an archived repo never
     makes a project look more abandoned than curation already says, and
     `"unknown"` is not upgraded on this signal alone. A cached meta
     block without an `archived` flag derives nothing (it is refetched as
     incomplete; see Rate limits).
   - `status` (soon derivation, build-only — `projects.json` is never
     rewritten): the import stamps `"soon"` on an upstream entry with no
     asset pattern, asset list or tag (status is born at import, like the
     other import classifications). At build, a curated `"soon"` project
     whose release cache holds at least one downloadable asset (a
     non-empty https `browser_download_url`) becomes `"available"` in
     `catalog.json`; a bare tag, or assets without a URL, is not enough —
     a release that publishes nothing downloadable keeps the project
     `"soon"`. A manual override naming `status` wins over this
     derivation in both directions: it can keep a project `"soon"`
     despite a downloadable asset, or pin any other status regardless of
     the cache. The derivation applies only when the cache names the
     same repository, and it runs before the archived derivation above,
     so an archived `"soon"` project with a downloadable asset ends up
     `"abandoned"`, not `"available"`. A project curated `"available"`
     without a resolved release remains a validation error, as before.

  `media`/`icon` are not repository-enriched: they pass through from the
  curated entry (filled by the import from upstream), and a manual
  override may replace them wholesale.

The metadata block has its **own** ETag and `fetched_at`, separate from the
release fields in the same cache file (the cache's plain `repository`
string keeps its historical owner/repo meaning, hence the distinct name).
The resolver refetches it only when absent/incomplete or at least 7 days
old; a `304` keeps the cached data and advances only its `fetched_at`. A
failed metadata fetch for one repository never fails the run and keeps the
previous block. Only `github` projects are enriched — other providers keep
their import seed/curated values. `projects.json` itself is never rewritten
by enrichment: filled values appear only in the built `catalog.json`.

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
   projects — including `genres` (from `genre`/`genres`), `tags`, `players`,
   `downloads`, `features`, `hero`, `media` (URLs extracted from the
   upstream `media[]` objects, http(s)-filtered, de-duplicated, capped at
   12), `icon`, `credits` and `released` — de-duplicates
   same-repository entries (`scripts/dedupe.ts`), writes
   `data/projects.json` (the summary counts how many projects each new field
   filled) and seeds `data/releases/<id>.json` from upstream tag/version +
   known file names (`source: "upstream-import"`, digests null until
   resolved). A cache already resolved from the GitHub API (and any fetched
   `repository_meta`) is **preserved** across re-imports instead of being
   reseeded away; seeds only fill in new or never-resolved projects.
2. **manual overrides** (`data/manual-overrides.json`) correct individual
   fields (see below). Applied by both `resolve` and `build`.
3. **resolve** (`scripts/resolve-releases.ts`) asks GitHub for each
   project's latest official release (`/releases/latest`, falling back to
   `/releases`: newest non-draft stable, else newest prerelease), selects
   assets through `release_policy` (plus default source/debug/symbols
   exclusions) and refreshes the caches. In the same pass it refreshes the
   per-project repository metadata (see *Source precedence* above) when the
   cached block is absent/incomplete or ≥ 7 days old. Runs every 3 days
   in CI.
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
- `status: "soon"` projects are listed, not excluded: show them in a
  “Coming Soon” surface. Their `release` may still carry a tag with no
  downloadable assets — that is exactly what “soon” means.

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
- All URLs in the catalog are https, except `hero`, `media` and `icon`
  URLs, which keep the http(s) scheme provided upstream. This catalog
  distributes no game files and no setup/input files of any kind.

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
| `npm run resolve -- [--limit N] [--ids a,b] [--dry-run]` | Refresh `data/releases/*.json` (releases + weekly repository metadata) from the GitHub API |
| `npm run update` | `resolve` + `build` + `validate` (the every-3-days workflow's pipeline, locally) |
| `npm run update-push` | `update`, commit generated data if changed, rebase onto `origin/main`, push (dirty-tree guard first; never stages `data/test-source.json`) |
| `npm run add-project -- owner/repo [--id slug] [--name Display] [--original "Game Title"] [--console CODE] [--requires-original] [--dry-run] [--projects PATH]` | Append one curated GitHub entry to `data/projects.json` (metadata from the GitHub API; duplicates/invalid input rejected without writing; `--dry-run` prints the entry and writes nothing) |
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

- `update-catalog.yml` runs every 3 days (`0 6 */3 * *`): resolve → build →
  validate → commit-if-changed → push. ETags make the steady state
  nearly free (most checks are conditional `304`s), and a workflow-level
  `concurrency` group (`catalog-update`, never cancelling in progress)
  serialises runs against each other and manual pushes. GitHub Pages
  (branch `main`, root) redeploys on its own; there is deliberately no
  deploy job. Locally, `npm run update` is the same pipeline and
  `npm run update-push` adds the guarded commit/rebase/push (it refuses
  to start with uncommitted changes under `data/projects.json`,
  `data/catalog.json`, `data/releases/` or `data/test-source.json`, and
  never stages `data/test-source.json`).
- The resolver stops cleanly on GitHub rate limits (403/429 with
  `x-ratelimit-remaining: 0` or `Retry-After`), keeps previous caches and
  exits 0; the partial progress is still built, validated and committed.
  Releases and repository metadata share one session budget: a rate limit
  in either phase stops the whole run (work already fetched for the current
  project is kept).
- Repository metadata costs at most one extra request per GitHub project
  per 7 days: the first enriched run after this feature lands spends up to
  ~1 request per project on top of the release requests (most release
  checks are then conditional `304`s), and steady-state runs inside the
  7-day window spend nothing on metadata. If the first run exhausts its
  budget it simply stops cleanly; the next runs continue where it
  left off, project by project. The `archived` flag rides along in the
  same `GET /repos/{owner}/{repo}` payload, so tracking archived
  repositories costs **no extra request**; the one-off exception is a
  meta block cached before `archived` existed (13 projects when the flag
  landed): those count as incomplete, are refetched once on the next
  resolve without sending their stale ETag, and then return to the
  weekly cadence.
- Failed validation on a scheduled/manual update run opens (or comments
  on) a single `Catalog validation failing` issue via `gh`
  (`scripts/validation-alert.ts`, job permission `issues: write`); the
  next green scheduled run closes it. Detection is an exact-title match
  (`gh issue list --state open`, lowest issue number wins on duplicates),
  so runs never pile up duplicate alert issues. When validation is green
  nothing is created and the commit step behaves exactly as before; a red
  validation still fails the run and is never committed. `validate.yml`
  (push/PR) has no such step on purpose: failures there are already
  visible on the PR.
- `--check-remote` costs one API request per GitHub project on top of
  the resolver's. It is therefore manual-dispatch-only in
  `validate.yml`, never part of the scheduled update.
- `discover.yml` runs weekly (Mondays 06:00 UTC) plus manual dispatch,
  and only ever commits `data/candidates.json`.
