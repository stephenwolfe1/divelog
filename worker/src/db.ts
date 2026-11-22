// D1 queries shared by the routes (ported from app.py and build_db.py).
import { GENERIC_NAMES, parseTags } from "./fmt";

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
       g.area AS geo_area, g.region AS geo_region, g.country AS geo_country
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
  const own = await first<Geo>(db, "SELECT * FROM geo WHERE dive_id = ? AND error IS NULL", dive.id);
  if (own) return { ...own, via: null };
  const near = await first<Geo & { via_seq: number | null; via_id: number; gap: number | null }>(db,
    "SELECT g.*, d.seq AS via_seq, d.id AS via_id, " +
    "ABS(julianday(d.start_gmt) - julianday(?)) AS gap " +
    "FROM geo g JOIN dives d ON d.id = g.dive_id " +
    "LEFT JOIN enrichment e ON e.dive_id = d.id " +
    "WHERE g.error IS NULL AND COALESCE(e.hidden, 0) = 0 " +
    "ORDER BY gap LIMIT 1", dive.start_gmt);
  if (near && near.gap != null && near.gap <= TRIP_WINDOW_DAYS) {
    return { ...near, via: { seq: near.via_seq, id: near.via_id } };
  }
  return null;
}

/** Tag counts over the dives matching `where`, most used first. */
export async function allTags(db: D1Database, where = COUNTED): Promise<[string, number][]> {
  const rows = await all<{ tags: string | null }>(db,
    `SELECT e.tags FROM dives d JOIN enrichment e ON e.dive_id = d.id WHERE ${where}`);
  const counts = new Map<string, number>();
  for (const r of rows) for (const t of parseTags(r.tags)) counts.set(t, (counts.get(t) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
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
