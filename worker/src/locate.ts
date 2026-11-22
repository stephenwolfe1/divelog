// Place and dive-site lookups from OpenStreetMap (ported from locate.py).
// Nominatim allows about one request per second, so calls are spaced out; waiting doesn't count as CPU time.
import type { LookupResult } from "./db";

const NOMINATIM = "https://nominatim.openstreetmap.org/reverse";
const OVERPASS_SERVERS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
  "https://overpass.private.coffee/api/interpreter",
];
const RETRY_STATUS = new Set([429, 502, 503, 504]);
const USER_AGENT = "divelog/0.1 (personal dive log)";
const SITE_RADIUS_M = 2000;
const PLACE_RADIUS_M = 30000;

type Json = Record<string, any>;
interface Place { name: string; lat: number; lon: number; distance_m: number }
interface Thing { name: string; distance_m: number; lat: number; lon: number; website?: string | null }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class Locator {
  private last = 0;
  constructor(private fetcher: typeof fetch = fetch) {}

  private async politeGet(url: string, params: Record<string, string>): Promise<Response> {
    const wait = 1100 - (Date.now() - this.last);
    if (wait > 0) await sleep(wait);
    this.last = Date.now();
    const u = new URL(url);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    return this.fetcher(u.toString(), { headers: { "User-Agent": USER_AGENT } });
  }

  async reverse(lat: number, lon: number): Promise<Json | null> {
    const resp = await this.politeGet(NOMINATIM, {
      format: "jsonv2", lat: lat.toFixed(6), lon: lon.toFixed(6),
      zoom: "14", addressdetails: "1", "accept-language": "en",
    });
    if (!resp.ok) throw new Error(`Nominatim ${resp.status}`);
    const data = (await resp.json()) as Json;
    return "error" in data ? null : data;
  }

  async overpass(query: string): Promise<Json[]> {
    let last = "";
    const urls = [...OVERPASS_SERVERS, ...OVERPASS_SERVERS];
    for (const [attempt, url] of urls.entries()) {
      if (attempt >= OVERPASS_SERVERS.length) await sleep(5000);
      const host = url.split("/")[2];
      try {
        const resp = await this.politeGet(url, { data: query });
        if (RETRY_STATUS.has(resp.status)) { last = `${resp.status} from ${host}`; continue; }
        if (!resp.ok) throw new Error(`Overpass ${resp.status}`);
        return ((await resp.json()) as Json).elements ?? [];
      } catch (exc) {
        if (exc instanceof Error && exc.message.startsWith("Overpass ")) throw exc;
        last = `${(exc as Error).name} from ${host}`;
      }
    }
    throw new Error(`Overpass unavailable (${last})`);
  }

  async nearestPlace(lat: number, lon: number): Promise<Place | null> {
    const els = await this.overpass(
      `[out:json][timeout:25];` +
      `(node(around:${PLACE_RADIUS_M},${lat},${lon})[place~"^(city|town|village|hamlet|island|islet)$"];` +
      `way(around:${PLACE_RADIUS_M},${lat},${lon})[place~"^(island|islet)$"];);` +
      `out center tags;`);
    let best: Place | null = null;
    for (const el of els) {
      const c = coords(el);
      const name = el.tags?.["name:en"] || el.tags?.name;
      if (!c || !name) continue;
      const d = haversineM(lat, lon, c[0], c[1]);
      if (!best || d < best.distance_m) best = { name, lat: c[0], lon: c[1], distance_m: d };
    }
    return best && { ...best, distance_m: Math.round(best.distance_m) };
  }

  async nearbyDiveThings(lat: number, lon: number): Promise<[Thing[], Thing[]]> {
    const r = SITE_RADIUS_M;
    const els = await this.overpass(
      `[out:json][timeout:25];(` +
      `nwr(around:${r},${lat},${lon})["sport"="scuba_diving"];` +
      `nwr(around:${r},${lat},${lon})["scuba_diving:divespot"];` +
      `nwr(around:${r},${lat},${lon})["leisure"="dive_centre"];` +
      `nwr(around:${r},${lat},${lon})["amenity"="dive_centre"];` +
      `nwr(around:${r},${lat},${lon})["shop"="scuba_diving"];` +
      `);out center tags;`);
    const sites: Thing[] = [], centres: Thing[] = [], seen = new Set<string>();
    for (const el of els) {
      const tags = el.tags ?? {};
      const name = tags["name:en"] || tags.name;
      const c = coords(el);
      if (!name || !c || seen.has(name)) continue;
      seen.add(name);
      const item: Thing = { name, distance_m: Math.round(haversineM(lat, lon, c[0], c[1])), lat: c[0], lon: c[1] };
      if (tags.leisure === "dive_centre" || tags.amenity === "dive_centre" || tags.shop === "scuba_diving") {
        item.website = tags.website || tags["contact:website"] || null;
        centres.push(item);
      } else sites.push(item);
    }
    sites.sort((a, b) => a.distance_m - b.distance_m);
    centres.sort((a, b) => a.distance_m - b.distance_m);
    return [sites.slice(0, 10), centres.slice(0, 10)];
  }

  /** Place + nearby sites. A failed site lookup keeps the place and leaves sites as null (retried later). */
  async lookUp(lat: number, lon: number): Promise<LookupResult> {
    const result: LookupResult = { lat, lon, nearby_sites: null, dive_centres: null };
    const data = await this.reverse(lat, lon);
    if (data) Object.assign(result, placeFromAddress(data));
    if (!data || !result.country) {
      // Offshore: anchor on the nearest town or island, then geocode that point.
      let place: Place | null = null;
      try { place = await this.nearestPlace(lat, lon); } catch { place = null; }
      if (place) {
        const land = await this.reverse(place.lat, place.lon);
        if (land) Object.assign(result, placeFromAddress(land));
        result.area = place.name;
      }
    }
    if (!result.area && !result.country) result.error = "no place found nearby";
    try {
      [result.nearby_sites, result.dive_centres] = await this.nearbyDiveThings(lat, lon);
    } catch { /* leave as null so a later lookup retries */ }
    return result;
  }
}

export function haversineM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rad = Math.PI / 180, r = 6371000;
  const p1 = lat1 * rad, p2 = lat2 * rad, dp = p2 - p1, dl = (lon2 - lon1) * rad;
  const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * r * Math.asin(Math.sqrt(a));
}

export function placeFromAddress(data: Json) {
  const a: Json = data.address ?? {};
  const area = ["village", "town", "city", "hamlet", "suburb", "municipality", "island", "islet", "county"]
    .map((k) => a[k]).find(Boolean) ?? null;
  const region = ["state", "province", "region", "state_district", "county", "archipelago"]
    .map((k) => a[k]).find((v) => v && v !== area) ?? null;
  return {
    area,
    region,
    country: a.country ?? null,
    country_code: (a.country_code ?? "").toUpperCase() || null,
    display_name: data.display_name ?? null,
  };
}

function coords(el: Json): [number, number] | null {
  if ("lat" in el) return [el.lat, el.lon];
  if (el.center) return [el.center.lat, el.center.lon];
  return null;
}
