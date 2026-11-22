// Formatting and small helpers shared by the views (ported from app.py).

export const GENERIC_NAMES = new Set([
  "single-gas dive", "multi-gas dive", "gauge dive", "apnea dive", "ccr dive", "dive", "diving",
]);

export type Units = "metric" | "imperial";

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August",
  "September", "October", "November", "December"];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const pad = (n: number) => String(n).padStart(2, "0");
/** Rounds like Python's format(x, ".0f"): exact halves go to the even number (50.5 -> 50). */
const roundHalfEven = (x: number) => {
  const r = Math.round(x);
  return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
};

/** Formats values in the viewer's chosen units (cookie `units`). */
export class Fmt {
  readonly imperial: boolean;
  readonly units: Units;
  readonly depthUnit: string;
  readonly tempUnit: string;

  constructor(units?: string | null) {
    this.imperial = units === "imperial";
    this.units = this.imperial ? "imperial" : "metric";
    this.depthUnit = this.imperial ? "ft" : "m";
    this.tempUnit = this.imperial ? "°F" : "°C";
  }

  depthVal(m: number | null | undefined): number | null {
    if (m == null) return null;
    return this.imperial ? Math.round(m * 3.28084) : Math.round(m * 10) / 10;
  }

  depth(m: number | null | undefined): string {
    const v = this.depthVal(m);
    if (v == null) return "–";
    return this.imperial ? `${v.toFixed(0)} ft` : `${v.toFixed(1)} m`;
  }

  tempVal(c: number | null | undefined): number | null {
    if (c == null) return null;
    return this.imperial ? Math.round((c * 9) / 5 + 32) : Math.round(c * 10) / 10;
  }

  temp(c: number | null | undefined): string {
    const v = this.tempVal(c);
    return v == null ? "–" : `${v}${this.tempUnit}`;
  }

  minutes(m: number | null | undefined): string {
    if (m == null) return "–";
    if (m >= 60 * 24) return `${(m / 1440).toFixed(1)} days`;
    if (m >= 60) return `${Math.floor(m / 60)}h ${pad(Math.floor(m % 60))}m`;
    return `${roundHalfEven(m)} min`;
  }

  gas(o2: number | null | undefined, he?: number | null): string {
    if (o2 == null) return "–";
    if (he) return `Tx ${o2}/${he}`;
    return Math.trunc(o2) === 21 ? "Air" : `EAN${o2}`;
  }

  /** Garmin local times look like "2019-03-13 14:37:00". Formats: date, time, long. */
  date(s: string | null | undefined, style: "date" | "time" | "long" = "date"): string {
    const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(String(s ?? ""));
    if (!m) return s || "–";
    const [y, mo, d, h, mi] = m.slice(1).map(Number);
    const month = MONTHS[mo - 1];
    if (style === "time") return `${pad(h)}:${pad(mi)}`;
    if (style === "long") {
      const dow = DAYS[new Date(Date.UTC(y, mo - 1, d)).getUTCDay()];
      return `${dow}, ${month} ${pad(d)}, ${y} at ${pad(h)}:${pad(mi)}`;
    }
    return `${month.slice(0, 3)} ${pad(d)}, ${y}`;
  }
}

/** 'Wreck, night ,turtle, wreck' -> ['wreck', 'night', 'turtle'] (lowercase, trimmed, unique, in order). */
export function parseTags(text: string | null | undefined): string[] {
  const out: string[] = [];
  for (const raw of (text ?? "").replaceAll(";", ",").split(",")) {
    const t = raw.trim().toLowerCase().replace(/^#+/, "").split(/\s+/).filter(Boolean).join(" ");
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

export function meaningfulName(name: string | null | undefined): string | null {
  return name && !GENERIC_NAMES.has(name.trim().toLowerCase()) ? name : null;
}

export interface PlaceFields {
  site?: string | null;
  place?: string | null;
  name?: string | null;
  area?: string | null;
  geo_region?: string | null;
  country?: string | null;
  geo_country?: string | null;
}

/** [title, subtitle] for a dive: the site (or area) as the title, then where it is. */
export function placeLines(d: PlaceFields): [string | null, string | null] {
  const title = d.site || d.place || meaningfulName(d.name);
  const parts = [d.area, d.geo_region, d.country || d.geo_country];
  const seen = new Set([(title ?? "").toLowerCase()]);
  const sub: string[] = [];
  for (const p of parts) {
    if (p && !seen.has(p.toLowerCase()) && !sub.some((x) => x.toLowerCase().includes(p.toLowerCase()))) {
      seen.add(p.toLowerCase());
      sub.push(p);
    }
  }
  return [title ?? null, sub.join(", ") || null];
}

/** Python's Counter.most_common(): sorted by count desc, ties in first-seen order. */
export function mostCommon(items: Iterable<string>, n?: number): [string, number][] {
  const counts = new Map<string, number>();
  for (const k of items) counts.set(k, (counts.get(k) ?? 0) + 1);
  const sorted = [...counts].sort((a, b) => b[1] - a[1]);
  return n == null ? sorted : sorted.slice(0, n);
}
