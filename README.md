# divelog

A personal dive log. It pulls dives from Garmin Connect via the [Garmin Personal API](https://developer.garmin.com/gc-developer-program/personal/personal-api).
and serves a small local website to browse, search, enrich, and chart them.

## Quick start

```sh
uv run garmin_export.py sync   # pull new dives from Garmin
uv run build_db.py             # load them into data/divelog.db
uv run locate.py               # look up places for dives with GPS (optional)
uv run app.py                  # open http://127.0.0.1:8000
```

Re-run the first two any time you've logged new dives. The export only downloads dives it hasn't saved yet, and the DB build never touches the details you've added in the site.

## Setup

The script runs with [uv](https://docs.astral.sh/uv/) (`brew install uv`). Its dependencies are declared inline at the top of `garmin_export.py`, so uv installs them on first run. There's no venv or pip step.

Give the script your API key (from https://connect.garmin.com/app/settings/personalApiToken) in one of three ways:

```sh
# Option 0: a .env file next to the script (git-ignored)
echo 'GARMIN_PERSONAL_API_KEY=...' > .env
```

```sh
# Option 1: key file (same location Garmin's own client uses)
mkdir -p ~/.config/garmin && pbpaste > ~/.config/garmin/connect-personal-api-key && chmod 600 ~/.config/garmin/connect-personal-api-key

# Option 2: environment variable for this shell only
export GARMIN_PERSONAL_API_KEY=...
```

The key never goes in the repo. The script swaps it for a 24-hour access token and caches that in `data/.token.json`, which is git-ignored.

## Usage

```sh
uv run garmin_export.py types              # list activity types; dive types are marked
uv run garmin_export.py -v sync --max 3    # first test: grab just 3 dives
uv run garmin_export.py sync               # grab everything new
uv run garmin_export.py report             # what fields the dives actually contain
```

Each dive goes into `data/dives/<activityId>/` with:

- `summary.json` from the activity list
- `details.json` from the activity detail endpoint
- the original `.fit` file, which holds the full depth and temperature profile

`data/dives.csv` is a one-row-per-dive index. `data/report.md` lists every field found and how many dives have it, plus the FIT message types (look for `dive_summary`, `dive_gas` and `record`).

Useful `sync` options: `--start-date YYYY-MM-DD`, `--end-date`, `--refresh` (download again), `--no-fit`, `--all-types`.

## Notes

- Garmin doesn't publish rate limits, so the script waits 0.5s between calls and backs off on HTTP 429 or 5xx errors.
- A dive is any activity whose type key contains "div" (for example `single_gas_diving` or `apnea_diving`). Run `types` to see what your account uses.
- If a dive fails partway, it isn't marked complete, so the next run tries it again.

## Website

`uv run app.py` (add `--reload` to restart automatically when the code changes) serves the log at http://127.0.0.1:8000 (dependencies come from `pyproject.toml`).

- **Dives**: search across site, area, buddy, shop, tags, and notes, and filter by year or by watch vs. manual. The "dives need a site" link lists dives with no location.
- **Dive page**: tiles for depth, time, temperature, gas, surface interval, HR, CNS/N₂, and gradient factors. Watch dives get a depth profile chart with optional temperature and heart-rate overlays. The **Your details** form adds site, area, country, buddy, shop, suit, weight, tank, visibility, rating, tags, and notes. "Copy from previous dive" fills a boat day quickly.
- **Stats**: totals, records, dives per year, max-depth distribution, places, gas, buddies, and a by-year table.
- A units toggle in the header switches between m/°C and ft/°F.

### Locations from GPS

```sh
uv run locate.py
```

For each dive that has GPS (Garmin records a surface fix on some dives, not all), this looks up the nearest town or island, the region, and the country with OpenStreetMap Nominatim. It also lists mapped dive sites and dive shops within 2 km from OpenStreetMap Overpass. Results are cached in the `geo` table, so re-runs only look up new dives. It sends only coordinates, about one request per second.

In the site:
- Each dive page shows **Location suggestions**: area, country, nearby sites and shops, and the Garmin activity name ("Montego Bay 1"). Click one to put it in the form. Dives without GPS borrow from the nearest GPS dive within 4 days, so a boat day with only one fix still gets suggestions.
- On the dive list, **Fill empty area & country from GPS** fills those two fields for every dive at once. It never overwrites anything you've typed.

**No GPS fix?** Each dive page has a **Location** map. Search for a place, click or drag the pin, and save. You can also apply the spot to every other dive that day that has no location. Saving looks up area, country, and nearby sites straight away, and `locate.py` uses picked spots too. Map tiles and place search load from OpenStreetMap in your browser, and Leaflet is bundled in `static/leaflet/`.

OpenStreetMap's coverage of named dive sites is patchy, so expect good area and country results but only occasional site names.

### Locations from other dive apps (UDDF)

```sh
uv run import_uddf.py exports/*.uddf            # dry run: shows the matches
uv run import_uddf.py exports/*.uddf --apply    # save, then run locate.py
```

This matches each dive in a UDDF export (for example Oceanic+ on Apple Watch) to a Garmin dive by local start time, within 5 minutes. It copies the coordinates onto dives that have no location yet. Put exports in `exports/`, which git ignores.

### Where the data lives

`data/divelog.db` (SQLite, git-ignored) has three tables:

| table | contents | rebuilt by `build_db.py`? |
|---|---|---|
| `dives` | one row per dive, normalized to metres, °C, and minutes | yes |
| `samples` | per-second depth, temperature, and heart rate from the watch FIT files | yes |
| `enrichment` | everything you type into the site | **never** |
| `geo` | GPS lookups from `locate.py` | **never** (`locate.py --refresh` redoes them) |

Back up `data/divelog.db` (or just its `enrichment` table) to keep your edits.

### Units

Garmin's JSON reports depth in centimetres and surface interval in milliseconds. The build prefers the FIT `dive_summary` values (metres and seconds) when available, and they agree.

### Serving it elsewhere

Set `DIVELOG_HOST=0.0.0.0` (and optionally `DIVELOG_PORT`) to serve on your network, for example in the homelab behind a Cloudflare Tunnel with Zero Trust. Chart.js is bundled in `static/`, so the site needs no internet access.

## Cloudflare

The site also runs on Cloudflare at https://divelog.swolfe.io, as a TypeScript Worker (Hono) in `worker/` with the dive data in D1. Cloudflare Access lets in the owner plus any viewer emails listed in Terraform (`access.viewer_emails`), who sign in with a one-time PIN. The Worker checks the Access token on every request as well and gives each request a role from its email: only `EDITOR_EMAILS` (a Worker secret, set with `npx wrangler secret put EDITOR_EMAILS`) can change anything, and everyone else gets read-only pages without hidden dives. To try the read-only site locally, run `npx wrangler dev --var ACCESS_AUD: --var LOCAL_ROLE:viewer`. The Worker, its domain, Access, D1, the R2 buckets and the API tokens are managed with Terraform in the `terraform` repo (`services/divelog`), which writes the tokens and IDs to Vault at `terraform/divelog`. Wrangler only ships the code.

`worker/` is a port of `app.py` and the templates, using the same routes and SQL. The page scripts live in `static/js/`, and `static/` is served as the Worker's assets. The Python app still works locally.

```sh
cd worker
npm ci
npm test                      # Vitest in the Workers runtime, with a local D1
npm run migrate:local && npx wrangler dev   # local site on http://localhost:8787
```

Schema changes go in `worker/migrations/` as new numbered files; the deploy workflow applies them to D1 before deploying.

GitHub Actions:

- `ci.yml`: Python tests, plus the Worker's type check, tests and a dry-run build, on every push and pull request.
- `deploy.yml`: on `develop`, runs the tests, applies D1 migrations, deploys, and checks that the site still redirects to the Access login. It needs the repo secrets `CF_DEPLOY_TOKEN` (`deploy_token` in Vault) and `CLOUDFLARE_ACCOUNT_ID`.

### Photos and videos

Each dive page on the Cloudflare site has a **Photos & videos** card: pick files or drop them in, add captions, reorder, and click one to view it full size (videos stream and can seek). Files go to the private R2 bucket `divelog-media` through the Worker in 20 MB parts, so large videos work, and they are only ever served through the Worker, behind Access. The browser makes a small JPEG preview of each photo or video frame; for files it can't read (HEIC photos outside Safari) the file is still saved, just without a preview. The dive list shows a 📷 count. This is only on the Cloudflare site, not in the local Python app.

### Daily sync

`sync.yml` runs every morning (and on demand from the Actions tab):

1. Restores the saved Garmin files from the private R2 bucket `divelog-raw`, so the export only downloads new dives.
2. `garmin_export.py sync`, then uploads any new dive folders back to R2.
3. `build_db.py` into a fresh database on the runner.
4. `push_d1.py`: upserts dives, sends profiles only for dives whose sample count changed, looks up places for new coordinates (a pin picked on the site wins over the watch's GPS), and renumbers dives in D1. It never writes `enrichment`, so your edits on the site are safe. `--dry-run` reports without writing.
5. Sundays, or when asked: exports D1 to `divelog-raw/backups/`.

Each run writes a summary of new dives, profiles sent and lookups done. It needs these repo secrets: `GARMIN_PERSONAL_API_KEY`, `CF_SYNC_TOKEN` (`sync_token` in Vault), `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY` (`r2_raw_access_key` and `r2_raw_secret_key`), and `CLOUDFLARE_ACCOUNT_ID`. Run it locally the same way with those variables set (and `D1_DATABASE_ID`): `uv run push_d1.py --dry-run`.

Python tests: `uv run pytest` (they run `push_d1.py` against an in-memory copy of the D1 schema).

Free-plan check (2026-11-22): the Worker used 0 to 4 ms of CPU per page, inside the free plan's 10 ms. A Python Worker running the FastAPI app used 13 to 181 ms, which is why the site was ported.
