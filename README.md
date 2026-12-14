# RecompDeck Catalog

A static JSON catalog of recompilation/decompilation projects — games
recompiled to run natively — with metadata and references to each
project's **official releases only**. No original game files, assets,
dumps, ROMs or keys are ever distributed here; players always bring
their own copy of the game.

Public JSON (served by GitHub Pages from `main`, root):

```
https://sidihakim744-bot.github.io/RecompDeck-Catalog/data/catalog.json
```

Schema: [`schema/catalog.schema.json`](schema/catalog.schema.json).
How the pipeline, caching and trust model work:
[`docs/CATALOG-API.md`](docs/CATALOG-API.md).

## For maintainers

```bash
npm ci
npm run import -- --input <pc-catalog.json>   # reseed from the RecompLauncher catalog
npm run resolve                               # refresh release caches (needs GITHUB_TOKEN in env for full runs)
npm run build                                 # regenerate data/catalog.json (deterministic)
npm run validate                              # schema + semantic checks
npm test
```

- `data/projects.json` is the curated source of truth (hand-editable).
- `data/manual-overrides.json` holds small corrections applied at
  resolve/build time — see the section in
  [`docs/CATALOG-API.md`](docs/CATALOG-API.md).
- `data/catalog.json` is generated. Never edit it by hand.
- Workflows: validate on push/PR, resolve+build+commit every 3 days,
  discovery weekly. Commits to `main` redeploy GitHub Pages by themselves.

## Updating the catalog (no app release needed)

- **Automatic:** the `Update catalog` workflow runs every 3 days
  (`0 6 */3 * *` — ETags make the steady state nearly free, so the catalog
  stays fresh without an app release): resolve → build → validate →
  commit-if-changed → push to `main`, and GitHub Pages redeploys on its
  own. Trigger it manually anytime via Actions → **Update catalog** →
  Run workflow.
- **Local:** `npm run update` (resolve + build + validate), then check
  `git diff data/catalog.json` before committing/pushing. Or
  `npm run update-push`: it refuses to start when `data/projects.json`,
  `data/catalog.json`, `data/releases/` or `data/test-source.json` carry
  uncommitted changes, then runs the same update, commits the generated
  data if it changed, rebases onto `origin/main` and pushes.
  `data/test-source.json` is never included automatically.
- **Adding a project:** `npm run add-project -- owner/repo --original "Game Title" --console n64`
  (`--dry-run` previews the entry without writing; `--requires-original`
  and `--id` are also supported), then
  `npm run resolve -- --ids <id> && npm run build && npm run validate`,
  review the diff by hand, and commit/push.
- **Client side:** the apps re-read this catalog at their TTL (6 hours
  by default, adjustable from 1 to 168 hours) or immediately via
  Settings → Catalog → Refresh now — no release of the apps is ever
  required to publish catalog changes. Never edit `data/catalog.json`
  by hand: it is generated and deterministic.

## Contributing a project

Open an issue with the **Submit a recompilation project** form
(metadata + official repository link only — no game files), or send a PR
that adds the entry to `data/projects.json`, runs
`npm run build && npm run validate`, and commits the result. Corrections
that the import keeps getting wrong belong in
`data/manual-overrides.json`.

## License

- Code (the scripts in this repository): MIT — see [`LICENSE`](LICENSE).
- Data (the catalog metadata in `data/`): CC0 1.0 — see
  [`LICENSE-DATA.txt`](LICENSE-DATA.txt). Project names, artwork URLs and
  release metadata belong to their respective projects; CC0 covers this
  compilation/database, not the underlying works.

Releases linked from the catalog are third-party artifacts published by
each project and are installed at your own risk. When a release carries
a `sha256:` digest, clients should verify the download against it.
