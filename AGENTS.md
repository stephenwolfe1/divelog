# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

Python (uv; scripts declare deps inline or via `pyproject.toml`):

```sh
uv run garmin_export.py sync     # pull new dives from Garmin (needs GARMIN_PERSONAL_API_KEY, via .env or env)
uv run build_db.py               # build data/divelog.db from data/dives/
uv run locate.py                 # GPS -> place lookups (Nominatim/Overpass)
uv run app.py [--reload]         # local FastAPI site on :8000
uv run pytest                    # Python tests (tests/test_push_d1.py)
uv run pytest tests/test_push_d1.py -k name   # single test
uv run push_d1.py --dry-run      # preview the D1 sync (needs CF/D1 env vars)
```

Worker (run from `worker/`):

```sh
npm ci
npm test                          # Vitest in the Workers runtime (local D1)
npx vitest run test/fmt.test.ts   # single test file; add -t "name" for one test
npm run typecheck                 # tsc --noEmit
npm run migrate:local && npx wrangler dev   # local site on :8787
```

## Architecture

Two parallel implementations of the same site share one data model:

- **Python pipeline + local app (repo root):** `garmin_export.py` downloads dives (summary/details JSON plus `.fit`) into `data/dives/<id>/` → `build_db.py` normalizes them into SQLite `data/divelog.db` (tables `dives`, `samples`, `enrichment`, `geo`) → `app.py` (FastAPI + Jinja `templates/`) serves it. `locate.py` fills `geo`; `import_uddf.py` copies coordinates from UDDF exports.
- **Cloudflare Worker (`worker/`):** a TypeScript/Hono/JSX port of `app.py` and the templates, using the same routes and SQL against D1. `static/` (including `static/js/`) is shared and served as the Worker's assets. **When changing routes, SQL, or page behavior, update both `app.py`/`templates/` and `worker/src/` to keep them in sync.**
- **Production data flow:** `.github/workflows/sync.yml` (daily) restores raw Garmin files from R2, runs `garmin_export.py` → `build_db.py` into a fresh DB → `push_d1.py`, which upserts into D1 over the Cloudflare API. `deploy.yml` (on `develop`) tests, applies D1 migrations, deploys, and checks the Access redirect.

Key invariants:

- `enrichment` (user-entered details) and `geo` are never rebuilt or overwritten by `build_db.py` or `push_d1.py`; only `dives` and `samples` are derived. A pin picked on the site wins over the watch's GPS.
- D1 schema changes go in `worker/migrations/` as new numbered SQL files. `tests/test_push_d1.py` runs `push_d1.py` against an in-memory copy of that schema, so keep them consistent.
- The Worker verifies the Cloudflare Access token on every request (`worker/src/access.ts`), in addition to Access itself.
- Roles come from the verified Access email: `EDITOR_EMAILS` (a Worker secret, never in the repo) are editors, everyone else Access lets in is a read-only viewer. The Worker middleware refuses every non-GET request from a viewer, so new mutating routes are covered automatically; views take a `canEdit` flag to hide edit controls, and viewers never see hidden dives. `PUBLIC=true` would admit requests with no token as anonymous viewers. The local `app.py` has no auth and is always an editor.
- Infrastructure (Worker, domain, Access, D1, R2, tokens) is managed by Terraform in the separate `terraform` repo (`services/divelog`); wrangler only ships code. Secrets never go in this repo.
- Garmin JSON reports depth in cm and surface interval in ms; `build_db.py` normalizes to m, °C, minutes (preferring FIT `dive_summary`).
