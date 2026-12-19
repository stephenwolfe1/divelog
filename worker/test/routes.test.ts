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

describe("viewers", () => {
  const viewer = { ...env, LOCAL_ROLE: "viewer" };
  const vget = (path: string) => app.request(path, {}, viewer);
  const vsend = (path: string, method = "POST", body: BodyInit = new URLSearchParams({ x: "1" })) =>
    app.request(path, { method, body }, viewer);

  it("refuses every change", async () => {
    const before = await env.DB.prepare("SELECT * FROM enrichment ORDER BY dive_id").all();
    for (const path of ["/dive/101", "/dive/101/location", "/dive/101/lookup", "/fill-locations", "/dive/101/hide",
      "/dive/101/media", "/media/m1/complete", "/media/m1/caption", "/media/m1/move", "/media/m1/delete"]) {
      expect((await vsend(path)).status, path).toBe(403);
    }
    for (const path of ["/media/m1/part/1", "/media/m1/thumb"]) expect((await vsend(path, "PUT")).status, path).toBe(403);
    expect((await vsend("/dive/101", "DELETE")).status).toBe(403);
    expect(await env.DB.prepare("SELECT * FROM enrichment ORDER BY dive_id").all()).toEqual(before);
  });

  it("shows the list without edit prompts or hidden dives", async () => {
    const html = await (await vget("/")).text();
    expect(html).toContain("2 of 2 dives");
    expect(html).not.toContain("hidden</a>");
    expect(html).not.toContain("/fill-locations");
    expect(await (await vget("/?needs=hidden")).text()).not.toContain("/dive/103");
    expect((await vget("/dive/103")).status).toBe(404);
  });

  it("shows dive details read-only", async () => {
    const html = await (await vget("/dive/101")).text();
    expect(html).toContain("1000 Steps");
    expect(html).toContain("Sam, Alex");
    expect(html).toContain('id="map-data"');
    expect(html).toContain('"readonly":true');
    expect(html).not.toContain('method="post"');
    expect(html).not.toContain("mediaInput");
    expect(html).not.toContain("Location suggestions");
  });

  it("can still use GET-only routes like switching units", async () => {
    expect((await vget("/units/imperial")).status).toBe(303);
    expect((await vget("/stats")).status).toBe(200);
  });
});
