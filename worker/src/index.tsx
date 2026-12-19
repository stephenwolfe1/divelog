// divelog Worker: the dive log website on Cloudflare (ported from app.py).
import { Hono } from "hono";
import type { Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { type Role, roleFor, verifyAccessJwt } from "./access";
import {
  all, COUNTED, countTags, DIVE_SELECT, type Dive, diveContext, ENRICH_FIELDS, first, LIST_META_SQL, type ListMeta,
  locationHint, NEEDS_SITE, now, RENUMBER_SQL, saveGeo, type LookupResult,
} from "./db";
import { Fmt, meaningfulName, mostCommon, parseTags } from "./fmt";
import { Locator } from "./locate";
import { media } from "./media";
import { DivePage, type ViewHint } from "./views/dive";
import { ListPage } from "./views/list";
import { StatsPage, type YearStats } from "./views/stats";

export interface Env {
  DB: D1Database;
  MEDIA: R2Bucket;
  ACCESS_TEAM_DOMAIN?: string;
  /** Access audience tag(s), comma-separated. Unset turns the Access check off (local dev, tests). */
  ACCESS_AUD?: string;
  /** Emails that may change things, comma-separated (a Worker secret). Everyone else who gets in can only read. */
  EDITOR_EMAILS?: string;
  /** "true" lets requests with no valid Access token in as anonymous viewers (a public site). */
  PUBLIC?: string;
  /** Role to use when ACCESS_AUD is unset: "viewer" to try the read-only site locally. Default editor. */
  LOCAL_ROLE?: string;
}

type AppEnv = { Bindings: Env; Variables: { role: Role } };
type C = Context<AppEnv>;

export const app = new Hono<AppEnv>();

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

app.use("*", async (c, next) => {
  let role: Role;
  if (c.env.ACCESS_AUD) {
    // Behind Access the token comes as a header. On paths Access bypasses (a public site) there is no
    // header, but a signed-in editor still has the CF_Authorization cookie, which is verified the same way.
    const token = c.req.header("Cf-Access-Jwt-Assertion") ?? getCookie(c, "CF_Authorization");
    const email = await verifyAccessJwt(token, c.env.ACCESS_TEAM_DOMAIN ?? "", c.env.ACCESS_AUD);
    if (email === null && c.env.PUBLIC !== "true") return c.text("Forbidden", 403);
    role = roleFor(email, c.env.EDITOR_EMAILS);
  } else {
    role = c.env.LOCAL_ROLE === "viewer" ? "viewer" : "editor";
  }
  // One rule for every route, including ones added later: only editors can change anything.
  if (role !== "editor" && !READ_METHODS.has(c.req.method)) return c.text("This dive log is read-only for you.", 403);
  c.set("role", role);
  await next();
});

const canEdit = (c: C) => c.get("role") === "editor";

app.route("/", media);

const fmt = (c: C) => new Fmt(getCookie(c, "units"));
const notFound = (c: C) => c.text("Dive not found", 404);
const diveId = (c: C) => {
  const id = Number(c.req.param("id"));
  return Number.isSafeInteger(id) ? id : null;
};
const formStr = (v: unknown) => (typeof v === "string" ? v : "");

// ---------------------------------------------------------------- units

app.get("/units/:units", (c) => {
  setCookie(c, "units", c.req.param("units") === "imperial" ? "imperial" : "metric", {
    maxAge: 400 * 86400, // browsers cap cookies at 400 days
    path: "/",
  });
  return c.redirect(c.req.header("referer") || "/", 303);
});

// ---------------------------------------------------------------- list

const ORDER: Record<string, string> = {
  newest: "d.start_gmt DESC",
  oldest: "d.start_gmt ASC",
  deepest: "d.max_depth_m DESC",
  longest: "d.duration_min DESC",
};

app.get("/", async (c) => {
  const db = c.env.DB;
  const q = c.req.query("q") ?? "", year = c.req.query("year") ?? "", source = c.req.query("source") ?? "";
  const sort = c.req.query("sort") ?? "newest", needs = c.req.query("needs") ?? "";
  const filledRaw = c.req.query("filled");
  const filled = filledRaw != null && /^\d+$/.test(filledRaw) ? Number(filledRaw) : null;
  const activeTags = parseTags((c.req.queries("tag") ?? []).join(","));

  const editor = canEdit(c);
  // Viewers never see hidden dives (they're usually someone else's).
  const where = [needs === "hidden" && editor ? "COALESCE(e.hidden, 0) = 1" : COUNTED];
  const params: unknown[] = [];
  if (q) {
    where.push("(d.name LIKE ? OR d.garmin_location LIKE ? OR e.site LIKE ? OR e.location LIKE ? " +
      "OR e.country LIKE ? OR e.buddy LIKE ? OR e.operator LIKE ? OR e.tags LIKE ? OR e.notes LIKE ?)");
    params.push(...Array(9).fill(`%${q}%`));
  }
  if (/^\d+$/.test(year)) { where.push("substr(d.start_local, 1, 4) = ?"); params.push(year); }
  if (source === "watch" || source === "manual") { where.push("d.source = ?"); params.push(source); }
  if (needs === "site" && editor) where.push(NEEDS_SITE);
  const sql = `${DIVE_SELECT} WHERE ${where.join(" AND ")} ORDER BY ${ORDER[sort] ?? ORDER.newest}`;

  // Two statements in one D1 round trip: each separate D1 call costs CPU on the free plan's 10 ms budget.
  const [divesRes, metaRes] = await db.batch([
    db.prepare(sql).bind(...params),
    db.prepare(LIST_META_SQL),
  ]);
  const divesAll = divesRes.results as Dive[];
  const meta = metaRes.results[0] as ListMeta;
  const tagCounts = countTags(JSON.parse(meta.tags) as (string | null)[]);
  const years = meta.years ? meta.years.split(",") : [];
  // A dive must have every selected tag.
  const dives = activeTags.length
    ? divesAll.filter((d) => { const t = parseTags(d.tags); return activeTags.every((a) => t.includes(a)); })
    : divesAll;

  const url = new URL(c.req.url);
  const tagUrl = (tag: string | null, only = false) => {
    const out = new URLSearchParams();
    for (const [k, v] of url.searchParams) if (k !== "tag" && k !== "filled" && v) out.append(k, v);
    let tags: string[];
    if (only) tags = tag ? [tag] : [];
    else if (tag && activeTags.includes(tag)) tags = activeTags.filter((t) => t !== tag);
    else tags = [...activeTags, ...(tag ? [tag] : [])];
    for (const t of tags) out.append("tag", t);
    const s = out.toString();
    return "/" + (s ? `?${s}` : "");
  };

  return c.html(<ListPage
    path={url.pathname} f={fmt(c)} dives={dives} years={years}
    total={meta.total} missingSite={meta.missing} hidden={meta.hidden} geoReady={meta.geo > 0}
    filled={filled} q={q} year={year} source={source} sort={sort} needs={editor ? needs : ""} canEdit={editor}
    tagCounts={tagCounts} activeTags={activeTags} tagUrl={tagUrl}
  />);
});

// ---------------------------------------------------------------- dive page

function mapSetup(dive: Dive, hint: { lat: number | null; lon: number | null } | null) {
  const watch = dive.lat != null ? [dive.lat, dive.lon] : null;
  const picked = dive.pick_lat != null ? [dive.pick_lat, dive.pick_lon] : null;
  let center: unknown[], zoom: number;
  if (picked || watch) { center = (picked || watch)!; zoom = 13; }
  else if (hint && hint.lat != null) { center = [hint.lat, hint.lon]; zoom = 11; }
  else { center = [20, -40]; zoom = 2; }
  return { watch, picked, center, zoom };
}

app.get("/dive/:id", async (c) => {
  const db = c.env.DB, id = diveId(c);
  if (id == null) return notFound(c);
  const dive = await first<Dive>(db, `${DIVE_SELECT} WHERE d.id = ?`, id);
  if (!dive || (dive.hidden && !canEdit(c))) return notFound(c);
  const ctx = await diveContext(db, dive);
  const { samples, prev, next, hint, knownTags, suggestions, prevEnrich, mediaItems } = ctx;

  const f = fmt(c);
  // Samples arrive already downsampled to ~600 points, as [t_s, depth_m, temp_c, hr] arrays.
  const profile = samples.length ? {
    t: samples.map((r) => Math.round((r[0] / 60) * 100) / 100),
    depth: samples.map((r) => f.depthVal(r[1])),
    temp: samples.map((r) => f.tempVal(r[2])),
    hr: samples.map((r) => r[3]),
    depth_unit: f.depthUnit,
    temp_unit: f.tempUnit,
  } : null;

  let viewHint: ViewHint | null = null;
  if (hint) {
    const own = hint.via == null;
    viewHint = {
      ...hint,
      sites_pending: own && hint.nearby_sites == null,
      nearby_sites: own ? JSON.parse(hint.nearby_sites || "[]") : [],
      dive_centres: JSON.parse(hint.dive_centres || "[]"),
    };
  }
  return c.html(<DivePage
    path={new URL(c.req.url).pathname} f={f} dive={dive} profile={profile} hint={viewHint}
    nameHint={meaningfulName(dive.name)} located={c.req.query("located") ?? ""} locatedCount={c.req.query("n") ?? null}
    knownTags={knownTags} map={{ ...mapSetup(dive, hint), readonly: !canEdit(c) }} prev={prev} next={next}
    prevEnrich={prevEnrich} suggestions={suggestions} saved={c.req.query("saved") === "1"} media={mediaItems}
    canEdit={canEdit(c)}
  />);
});

app.post("/dive/:id", async (c) => {
  const db = c.env.DB, id = diveId(c);
  if (id == null) return notFound(c);
  const form = await c.req.parseBody();
  const values: Record<string, string | number | null> = {};
  for (const k of ENRICH_FIELDS) values[k] = formStr(form[k]).trim() || null;
  values.tags = parseTags(values.tags as string | null).join(", ") || null;
  if (values.rating != null) {
    const r = Number(values.rating);
    values.rating = Number.isInteger(r) ? Math.max(1, Math.min(5, r)) : null;
  }
  values.updated_at = now();
  const cols = Object.keys(values);
  if (!(await first(db, "SELECT 1 AS x FROM dives WHERE id = ?", id))) return notFound(c);
  await db.prepare(
    `INSERT INTO enrichment (dive_id, ${cols.join(",")}) VALUES (?, ${cols.map(() => "?").join(",")}) ` +
    `ON CONFLICT(dive_id) DO UPDATE SET ${cols.map((k) => `${k}=excluded.${k}`).join(",")}`,
  ).bind(id, ...Object.values(values)).run();
  if (c.req.header("x-autosave")) return c.json({ ok: true, saved_at: values.updated_at, tags: values.tags });
  return c.redirect(`/dive/${id}?saved=1`, 303);
});

// ---------------------------------------------------------------- location

const LOC_UPSERT = "INSERT INTO enrichment (dive_id, lat, lon, updated_at) VALUES (?,?,?,?) " +
  "ON CONFLICT(dive_id) DO UPDATE SET lat = excluded.lat, lon = excluded.lon, updated_at = excluded.updated_at";

async function lookUp(lat: number, lon: number): Promise<[LookupResult, string]> {
  try {
    return [await new Locator().lookUp(lat, lon), "ok"];
  } catch (exc) {
    return [{ lat, lon, error: String((exc as Error).message ?? exc).slice(0, 300) }, "lookup-failed"];
  }
}

app.post("/dive/:id/location", async (c) => {
  const db = c.env.DB, id = diveId(c);
  if (id == null) return notFound(c);
  const form = await c.req.parseBody();
  const ts = now();
  const dive = await first<Dive>(db, "SELECT * FROM dives WHERE id = ?", id);
  if (!dive) return notFound(c);
  if (form.action === "clear") {
    await db.batch([
      db.prepare(LOC_UPSERT).bind(id, null, null, ts),
      dive.lat == null
        ? db.prepare("DELETE FROM geo WHERE dive_id = ?").bind(id)
        // fall back to the watch's own fix
        : db.prepare("DELETE FROM geo WHERE dive_id = ? AND (lat != ? OR lon != ?)").bind(id, dive.lat, dive.lon),
    ]);
    return c.redirect(`/dive/${id}?located=cleared`, 303);
  }
  const latS = formStr(form.lat).trim(), lonS = formStr(form.lon).trim();
  const lat = Math.round(Number(latS) * 1e6) / 1e6, lon = Math.round(Number(lonS) * 1e6) / 1e6;
  if (!latS || !lonS || !Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
    return c.text("Bad coordinates", 400);
  }
  const targets = [id];
  if (form.scope === "day") {
    // Other counted dives that day with no GPS fix and no picked spot of their own.
    const rows = await all<{ id: number }>(db,
      "SELECT d.id FROM dives d LEFT JOIN enrichment e ON e.dive_id = d.id " +
      "WHERE d.id != ? AND substr(d.start_local, 1, 10) = substr(?, 1, 10) " +
      "AND d.lat IS NULL AND e.lat IS NULL AND COALESCE(e.hidden, 0) = 0", id, dive.start_local);
    targets.push(...rows.map((r) => r.id));
  }
  await db.batch(targets.map((t) => db.prepare(LOC_UPSERT).bind(t, lat, lon, ts)));
  const [res, status] = await lookUp(lat, lon);
  await db.batch(targets.map((t) => saveGeo(db, t, { ...res, lat, lon })));
  const extra = targets.length > 1 ? `&n=${targets.length}` : "";
  return c.redirect(`/dive/${id}?located=${status}${extra}`, 303);
});

app.post("/dive/:id/lookup", async (c) => {
  const db = c.env.DB, id = diveId(c);
  if (id == null) return notFound(c);
  const d = await first<Dive>(db, `${DIVE_SELECT} WHERE d.id = ?`, id);
  if (!d) return notFound(c);
  if (d.eff_lat == null || d.eff_lon == null) return c.redirect(`/dive/${id}`, 303);
  const [res, status] = await lookUp(d.eff_lat, d.eff_lon);
  await saveGeo(db, id, { ...res, lat: d.eff_lat, lon: d.eff_lon }).run();
  return c.redirect(`/dive/${id}?located=${status}`, 303);
});

app.post("/fill-locations", async (c) => {
  // Fill empty Area and Country fields from GPS lookups (own or same-trip).
  const db = c.env.DB, ts = now();
  const dives = await all<Dive>(db, `${DIVE_SELECT} WHERE ${COUNTED}`);
  const writes: D1PreparedStatement[] = [];
  for (const d of dives) {
    if (d.location && d.country) continue;
    const hint = await locationHint(db, d);
    if (!hint) continue;
    const area = d.location || hint.area, country = d.country || hint.country;
    if (area === d.location && country === d.country) continue;
    writes.push(db.prepare(
      "INSERT INTO enrichment (dive_id, location, country, updated_at) VALUES (?,?,?,?) " +
      "ON CONFLICT(dive_id) DO UPDATE SET location = COALESCE(NULLIF(enrichment.location, ''), excluded.location), " +
      "country = COALESCE(NULLIF(enrichment.country, ''), excluded.country), updated_at = excluded.updated_at",
    ).bind(d.id, area ?? null, country ?? null, ts));
  }
  if (writes.length) await db.batch(writes);
  return c.redirect(`/?filled=${writes.length}`, 303);
});

app.post("/dive/:id/hide", async (c) => {
  const db = c.env.DB, id = diveId(c);
  if (id == null) return notFound(c);
  const form = await c.req.parseBody();
  if (!(await first(db, "SELECT 1 AS x FROM dives WHERE id = ?", id))) return notFound(c);
  await db.batch([
    db.prepare(
      "INSERT INTO enrichment (dive_id, hidden, updated_at) VALUES (?, ?, ?) " +
      "ON CONFLICT(dive_id) DO UPDATE SET hidden = excluded.hidden, updated_at = excluded.updated_at",
    ).bind(id, form.hidden === "1" ? 1 : 0, now()),
    db.prepare(RENUMBER_SQL),
  ]);
  return c.redirect(`/dive/${id}`, 303);
});

// ---------------------------------------------------------------- stats

app.get("/stats", async (c) => {
  const f = fmt(c), path = new URL(c.req.url).pathname;
  const dives = await all<Dive>(c.env.DB, `${DIVE_SELECT} WHERE ${COUNTED} ORDER BY d.start_gmt`);
  if (!dives.length) return c.html(<StatsPage path={path} f={f} empty={true} />);

  const maxBy = (key: (d: Dive) => number) => dives.reduce((a, d) => (key(d) > key(a) ? d : a));
  const deepest = maxBy((d) => d.max_depth_m ?? 0);
  const longest = maxBy((d) => d.duration_min ?? 0);
  const temps = dives.filter((d) => d.min_temp_c != null);
  const coldest = temps.length ? temps.reduce((a, d) => (d.min_temp_c! < a.min_temp_c! ? d : a)) : null;

  const byYear = new Map<string, YearStats>();
  for (const d of dives) {
    const y = String(d.start_local).slice(0, 4);
    const v = byYear.get(y) ?? { dives: 0, minutes: 0, max: 0 };
    v.dives += 1;
    v.minutes += d.duration_min ?? 0;
    v.max = Math.max(v.max, d.max_depth_m ?? 0);
    byYear.set(y, v);
  }
  const ys = [...byYear.keys()].map(Number);
  const years: string[] = [];
  for (let y = Math.min(...ys); y <= Math.max(...ys); y++) years.push(String(y));

  // Depth buckets in display units.
  const step = f.imperial ? 10 : 5;
  const buckets = new Map<number, number>();
  for (const d of dives) {
    const v = f.depthVal(d.max_depth_m);
    if (v != null) { const k = Math.floor(v / step) * step; buckets.set(k, (buckets.get(k) ?? 0) + 1); }
  }
  const top = buckets.size ? Math.max(...buckets.keys()) : 0;
  const bucketKeys: number[] = [];
  for (let k = 0; k < top + step; k += step) bucketKeys.push(k);

  const buddies: string[] = [];
  for (const d of dives) for (const b of (d.buddy ?? "").split(",")) if (b.trim()) buddies.push(b.trim());

  return c.html(<StatsPage
    path={path} f={f} empty={false} n={dives.length}
    watch={dives.filter((d) => d.source === "watch").length}
    totalMin={dives.reduce((a, d) => a + (d.duration_min ?? 0), 0)}
    deepest={deepest} longest={longest} coldest={coldest}
    avgMax={dives.reduce((a, d) => a + (d.max_depth_m ?? 0), 0) / dives.length}
    places={mostCommon(dives.map((d) => d.area || d.place).filter((p): p is string => !!p), 12)}
    gases={mostCommon(dives.filter((d) => d.o2_pct != null).map((d) => f.gas(d.o2_pct, d.he_pct)))}
    buddies={mostCommon(buddies, 10)}
    byYear={[...byYear].sort((a, b) => (a[0] < b[0] ? 1 : -1))}
    charts={{
      years,
      dives_per_year: years.map((y) => byYear.get(y)?.dives ?? 0),
      hours_per_year: years.map((y) => Math.round(((byYear.get(y)?.minutes ?? 0) / 60) * 10) / 10),
      depth_labels: bucketKeys.map((k) => `${k}–${k + step}`),
      depth_counts: bucketKeys.map((k) => buckets.get(k) ?? 0),
      depth_unit: f.depthUnit,
    }}
  />);
});

export default app;
