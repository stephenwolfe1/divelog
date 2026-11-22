// D1 queries shared by the routes (ported from app.py and build_db.py).
import { GENERIC_NAMES, parseTags } from "./fmt";
import type { Media } from "./media";

export const COUNTED = "COALESCE(e.hidden, 0) = 0";
export const TRIP_WINDOW_DAYS = 4;
const genericSql = [...GENERIC_NAMES].sort().map((n) => `'${n}'`).join(", ");
// A dive needs a site when you haven't typed one and its Garmin name is generic ("Single-Gas Dive").
export const NEEDS_SITE = `(NULLIF(e.site, '') IS NULL AND (d.name IS NULL OR lower(d.name) IN (${genericSql})))`;

export const ENRICH_FIELDS = ["site", "location", "country", "buddy", "operator", "suit", "weight",
  "tank", "visibility", "rating", "tags", "notes"] as const;
export const SUGGEST_FIELDS = ["site", "location", "country", "buddy", "operator", "suit", "weight", "tank"] as const;

export const DIVE_SELECT = `
SELECT d.*, e.site, e.location, e.country, e.buddy, e.operator, e.suit, e.weight, e.tank,
       e.visibility, e.rating, e.tags, e.notes, COALESCE(e.hidden, 0) AS hidden,
       e.lat AS pick_lat, e.lon AS pick_lon,
       COALESCE(e.lat, d.lat) AS eff_lat, COALESCE(e.lon, d.lon) AS eff_lon,
       COALESCE(NULLIF(e.site, ''), NULLIF(e.location, ''), d.garmin_location) AS place,
       COALESCE(NULLIF(e.location, ''), d.garmin_location) AS area,
       g.area AS geo_area, g.region AS geo_region, g.country AS geo_country,
       (SELECT COUNT(*) FROM media m WHERE m.dive_id = d.id AND m.status = 'ready') AS media_count
FROM dives d LEFT JOIN enrichment e ON e.dive_id = d.id
LEFT JOIN geo g ON g.dive_id = d.id AND g.error IS NULL
`;

export interface Dive {
  id: number;
  seq: number | null;
  start_local: string | null;
  start_gmt: string | null;
  name: string | null;
  source: string | null;
  garmin_location: string | null;
  lat: number | null;
  lon: number | null;
  max_depth_m: number | null;
  avg_depth_m: number | null;
  duration_min: number | null;
  surface_interval_min: number | null;
  min_temp_c: number | null;
  max_temp_c: number | null;
  o2_pct: number | null;
  he_pct: number | null;
  gf_low: number | null;
  gf_high: number | null;
  avg_hr: number | null;
  max_hr: number | null;
  start_cns: number | null;
  end_cns: number | null;
  start_n2: number | null;
  end_n2: number | null;
  device: string | null;
  site: string | null;
  location: string | null;
  country: string | null;
  buddy: string | null;
  operator: string | null;
  suit: string | null;
  weight: string | null;
  tank: string | null;
  visibility: string | null;
  rating: number | null;
  tags: string | null;
  notes: string | null;
  hidden: number;
  pick_lat: number | null;
  pick_lon: number | null;
  eff_lat: number | null;
  eff_lon: number | null;
  place: string | null;
  area: string | null;
  geo_area: string | null;
  geo_region: string | null;
  geo_country: string | null;
  media_count: number;
  [k: string]: unknown;
}

export interface Geo {
  dive_id: number;
  lat: number | null;
  lon: number | null;
  area: string | null;
  region: string | null;
  country: string | null;
  country_code: string | null;
  display_name: string | null;
  nearby_sites: string | null;
  dive_centres: string | null;
  error: string | null;
}

export type Hint = Geo & { via: { seq: number | null; id: number } | null };

export const now = () => new Date().toISOString().slice(0, 19) + "+00:00";

export async function all<T>(db: D1Database, sql: string, ...params: unknown[]): Promise<T[]> {
  const { results } = await db.prepare(sql).bind(...params).all<T>();
  return results;
}

export async function first<T>(db: D1Database, sql: string, ...params: unknown[]): Promise<T | null> {
  return db.prepare(sql).bind(...params).first<T>();
}

/** GPS lookup for this dive, or borrowed from the closest GPS dive on the same trip. */
export async function locationHint(db: D1Database, dive: Pick<Dive, "id" | "start_gmt">): Promise<Hint | null> {
  const [own, near] = await db.batch([
    db.prepare("SELECT * FROM geo WHERE dive_id = ? AND error IS NULL").bind(dive.id),
    db.prepare(NEAR_GEO_SQL).bind(dive.start_gmt),
  ]);
  return pickHint(own.results[0] as Geo | undefined, near.results[0] as NearGeo | undefined);
}

/** Tag counts from a list of tags columns, most used first (ties alphabetical). */
export function countTags(texts: (string | null)[]): [string, number][] {
  const counts = new Map<string, number>();
  for (const text of texts) for (const t of parseTags(text)) counts.set(t, (counts.get(t) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
}

/** Counts, years and tags for the list page, in one row. */
export interface ListMeta { missing: number; total: number; hidden: number; geo: number; years: string | null; tags: string }
export const LIST_META_SQL = `
SELECT
  (SELECT COUNT(*) FROM dives d LEFT JOIN enrichment e ON e.dive_id = d.id WHERE ${COUNTED} AND ${NEEDS_SITE}) AS missing,
  (SELECT COUNT(*) FROM dives d LEFT JOIN enrichment e ON e.dive_id = d.id WHERE ${COUNTED}) AS total,
  (SELECT COUNT(*) FROM enrichment WHERE hidden = 1) AS hidden,
  (SELECT COUNT(*) FROM geo WHERE error IS NULL) AS geo,
  (SELECT group_concat(y, ',') FROM (SELECT DISTINCT substr(start_local, 1, 4) AS y FROM dives ORDER BY y DESC)) AS years,
  (SELECT json_group_array(e.tags) FROM dives d JOIN enrichment e ON e.dive_id = d.id WHERE ${COUNTED} AND e.tags IS NOT NULL) AS tags
`;

const MAX_PROFILE_POINTS = 600;
const NEAR_GEO_SQL =
  "SELECT g.*, d.seq AS via_seq, d.id AS via_id, " +
  "ABS(julianday(d.start_gmt) - julianday(?)) AS gap " +
  "FROM geo g JOIN dives d ON d.id = g.dive_id " +
  "LEFT JOIN enrichment e ON e.dive_id = d.id " +
  "WHERE g.error IS NULL AND COALESCE(e.hidden, 0) = 0 " +
  "ORDER BY gap LIMIT 1";

type NearGeo = Geo & { via_seq: number | null; via_id: number; gap: number | null };

function pickHint(own: Geo | undefined, near: NearGeo | undefined): Hint | null {
  if (own) return { ...own, via: null };
  if (near && near.gap != null && near.gap <= TRIP_WINDOW_DAYS) return { ...near, via: { seq: near.via_seq, id: near.via_id } };
  return null;
}

export type SampleRow = [number, number | null, number | null, number | null];

/** Everything the dive page needs besides the dive itself, in one D1 round trip. */
export async function diveContext(db: D1Database, dive: Dive) {
  const seq = dive.seq ?? -1;
  const res = await db.batch([
    // Every Nth sample so the chart gets at most ~600 points; arrays rather than objects to keep it cheap.
    db.prepare(
      "SELECT t_s, depth_m, temp_c, hr FROM (SELECT *, ROW_NUMBER() OVER (ORDER BY t_s) - 1 AS rn, COUNT(*) OVER () AS n " +
      "FROM samples WHERE dive_id = ?) WHERE rn % MAX(1, n / ?) = 0 ORDER BY t_s",
    ).bind(dive.id, MAX_PROFILE_POINTS),
    db.prepare("SELECT id FROM dives WHERE seq = ?").bind(seq - 1),
    db.prepare("SELECT id FROM dives WHERE seq = ?").bind(seq + 1),
    // Values from the previous dive, offered as one-click fill for the edit form.
    db.prepare("SELECT e.* FROM enrichment e JOIN dives d ON d.id = e.dive_id WHERE d.seq = ?").bind(seq - 1),
    db.prepare("SELECT * FROM geo WHERE dive_id = ? AND error IS NULL").bind(dive.id),
    db.prepare(NEAR_GEO_SQL).bind(dive.start_gmt),
    db.prepare("SELECT tags FROM enrichment WHERE tags IS NOT NULL"),
    // Most used values per field, for the form's suggestion lists (D1 caps UNION terms, so unpivot with json_each).
    db.prepare(
      "SELECT col, v FROM (SELECT j.key AS col, j.value AS v, " +
      "ROW_NUMBER() OVER (PARTITION BY j.key ORDER BY COUNT(*) DESC, j.value) AS rank " +
      `FROM enrichment e, json_each(json_object(${SUGGEST_FIELDS.map((c) => `'${c}', e.${c}`).join(", ")})) j ` +
      "WHERE j.value IS NOT NULL AND j.value != '' GROUP BY j.key, j.value) WHERE rank <= 50 ORDER BY col, rank",
    ),
    db.prepare("SELECT * FROM media WHERE dive_id = ? AND status = 'ready' ORDER BY sort, created_at").bind(dive.id),
  ]);
  const rows = <T>(i: number) => res[i].results as T[];
  const suggestions: Record<string, string[]> = Object.fromEntries(SUGGEST_FIELDS.map((c) => [c, [] as string[]]));
  for (const r of rows<{ col: string; v: string }>(7)) suggestions[r.col].push(r.v);
  const hasSeq = dive.seq != null;
  return {
    samples: rows<{ t_s: number; depth_m: number | null; temp_c: number | null; hr: number | null }>(0)
      .map((r): SampleRow => [r.t_s, r.depth_m, r.temp_c, r.hr]),
    prev: hasSeq ? rows<{ id: number }>(1)[0] ?? null : null,
    next: hasSeq ? rows<{ id: number }>(2)[0] ?? null : null,
    prevEnrich: hasSeq ? rows<Record<string, unknown>>(3)[0] ?? null : null,
    hint: pickHint(rows<Geo>(4)[0], rows<NearGeo>(5)[0]),
    knownTags: countTags(rows<{ tags: string | null }>(6).map((r) => r.tags)).map(([t]) => t),
    suggestions,
    mediaItems: rows<Media>(8),
  };
}

/** Number counted dives 1..N by start time. Hidden dives get no number. */
export const RENUMBER_SQL = `
UPDATE dives SET seq = (
  SELECT n FROM (
    SELECT d.id, ROW_NUMBER() OVER (ORDER BY COALESCE(d.start_gmt, d.start_local)) AS n
    FROM dives d LEFT JOIN enrichment e ON e.dive_id = d.id
    WHERE COALESCE(e.hidden, 0) = 0
  ) x WHERE x.id = dives.id
)`;

export interface LookupResult {
  lat: number;
  lon: number;
  area?: string | null;
  region?: string | null;
  country?: string | null;
  country_code?: string | null;
  display_name?: string | null;
  nearby_sites?: unknown[] | null;
  dive_centres?: unknown[] | null;
  error?: string | null;
}

export function saveGeo(db: D1Database, diveId: number, r: LookupResult): D1PreparedStatement {
  return db.prepare("INSERT OR REPLACE INTO geo VALUES (?,?,?,?,?,?,?,?,?,?,?,?)").bind(
    diveId, r.lat, r.lon, r.area ?? null, r.region ?? null, r.country ?? null, r.country_code ?? null,
    r.display_name ?? null,
    r.nearby_sites == null ? null : JSON.stringify(r.nearby_sites),
    r.dive_centres == null ? null : JSON.stringify(r.dive_centres),
    now(), r.error ?? null,
  );
}
