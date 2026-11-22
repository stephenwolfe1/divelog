import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { app } from "../src/index";

const get = (path: string, headers: Record<string, string> = {}) =>
  app.request(path, { headers }, env);
const post = (path: string, form: Record<string, string>, headers: Record<string, string> = {}) =>
  app.request(path, { method: "POST", body: new URLSearchParams(form), headers }, env);

describe("dive list", () => {
  it("lists counted dives and leaves out hidden ones", async () => {
    const res = await get("/");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain("2 of 2 dives");
    expect(html).toContain("1000 Steps");
    expect(html).toContain("Salt Pier");
    expect(html).not.toContain("/dive/103");
    expect(html).toContain("1 hidden");
  });

  it("searches buddies and filters by tag", async () => {
    expect(await (await get("/?q=Alex")).text()).toContain("1 of 2 dives");
    const tagged = await (await get("/?tag=night")).text();
    expect(tagged).toContain("1 of 2 dives");
    expect(tagged).toContain("/dive/102");
    expect(tagged).not.toContain("location.href='/dive/101'");
  });

  it("shows hidden dives on request", async () => {
    const html = await (await get("/?needs=hidden")).text();
    expect(html).toContain("/dive/103");
  });

  it("switches units with a cookie", async () => {
    const res = await get("/units/imperial", { referer: "/stats" });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/stats");
    expect(res.headers.get("set-cookie")).toContain("units=imperial");
    expect(await (await get("/", { cookie: "units=imperial" })).text()).toContain("60 ft");
  });
});

describe("dive page", () => {
  it("renders details, profile data and location hints", async () => {
    const html = await (await get("/dive/101")).text();
    expect(html).toContain("1000 Steps");
    expect(html).toContain('id="profile-data"');
    expect(html).toContain("Buddy Dive");
    expect(html).toContain("Dive 2 ›");
    expect(html).toContain('<option value="turtle">');
  });

  it("borrows a location hint from the same trip", async () => {
    const html = await (await get("/dive/102")).text();
    expect(html).toContain("No GPS on this dive");
    expect(html).toContain("Country: Caribbean Netherlands");
  });

  it("returns 404 for unknown dives", async () => {
    expect((await get("/dive/999")).status).toBe(404);
    expect((await get("/dive/abc")).status).toBe(404);
  });
});

describe("editing", () => {
  it("autosaves details and normalises tags and rating", async () => {
    const res = await post("/dive/102", { site: " Salt Pier ", tags: "Night, Tarpon,night", rating: "9", notes: "" },
      { "x-autosave": "1" });
    expect(res.status).toBe(200);
    const body = await res.json<{ ok: boolean; tags: string }>();
    expect(body).toMatchObject({ ok: true, tags: "night, tarpon" });
    const row = await env.DB.prepare("SELECT site, tags, rating, notes FROM enrichment WHERE dive_id = 102").first();
    expect(row).toEqual({ site: "Salt Pier", tags: "night, tarpon", rating: 5, notes: null });
  });

  it("hides a dive and renumbers the log", async () => {
    const res = await post("/dive/101/hide", { hidden: "1" });
    expect(res.status).toBe(303);
    const { results } = await env.DB.prepare("SELECT id, seq FROM dives ORDER BY id").all();
    expect(results).toEqual([{ id: 101, seq: null }, { id: 102, seq: 1 }, { id: 103, seq: null }]);
    await post("/dive/101/hide", { hidden: "0" });
    const after = await env.DB.prepare("SELECT id, seq FROM dives ORDER BY id").all();
    expect(after.results).toEqual([{ id: 101, seq: 1 }, { id: 102, seq: 2 }, { id: 103, seq: null }]);
  });

  it("rejects bad coordinates", async () => {
    expect((await post("/dive/102/location", { action: "save", lat: "", lon: "" })).status).toBe(400);
    expect((await post("/dive/102/location", { action: "save", lat: "95", lon: "0" })).status).toBe(400);
  });

  it("clears a picked location", async () => {
    await env.DB.prepare("UPDATE enrichment SET lat = 1, lon = 2 WHERE dive_id = 102").run();
    const res = await post("/dive/102/location", { action: "clear" });
    expect(res.headers.get("location")).toBe("/dive/102?located=cleared");
    expect(await env.DB.prepare("SELECT lat, lon FROM enrichment WHERE dive_id = 102").first()).toEqual({ lat: null, lon: null });
  });

  it("fills empty area and country from GPS without overwriting", async () => {
    const res = await post("/fill-locations", {});
    expect(res.headers.get("location")).toBe("/?filled=2");
    const rows = await env.DB.prepare("SELECT dive_id, location, country FROM enrichment WHERE dive_id IN (101, 102) ORDER BY dive_id").all();
    expect(rows.results).toEqual([
      { dive_id: 101, location: "Kralendijk", country: "Caribbean Netherlands" },
      { dive_id: 102, location: "Kralendijk", country: "Caribbean Netherlands" },
    ]);
  });
});

describe("stats", () => {
  it("summarises counted dives", async () => {
    const html = await (await get("/stats")).text();
    expect(html).toContain("1 watch · 1 manual");
    expect(html).toContain("1.9 h");
    expect(html).toContain("EAN32");
    expect(html).toContain('id="charts-data"');
  });
});

describe("access", () => {
  it("rejects requests without a valid Access token when ACCESS_AUD is set", async () => {
    const res = await app.request("/", {}, { ...env, ACCESS_AUD: "aud", ACCESS_TEAM_DOMAIN: "example.cloudflareaccess.com" });
    expect(res.status).toBe(403);
  });
});
