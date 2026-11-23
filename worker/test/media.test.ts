import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { app } from "../src/index";

const req = (path: string, init: RequestInit = {}) => app.request(path, init, env);
const postJson = (path: string, body: unknown) =>
  req(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

async function uploadPhoto(diveId: number, content: string, caption?: string) {
  const start = await (await postJson(`/dive/${diveId}/media`, {
    filename: "turtle.JPG", content_type: "image/jpeg", bytes: content.length, width: 4000, height: 3000,
  })).json<{ id: string; parts: number }>();
  const part = await (await req(`/media/${start.id}/part/1`, { method: "PUT", body: content })).json();
  const done = await postJson(`/media/${start.id}/complete`, { parts: [part] });
  expect(done.status).toBe(200);
  if (caption) await req(`/media/${start.id}/caption`, { method: "POST", body: new URLSearchParams({ caption }) });
  return start.id;
}

describe("media", () => {
  it("rejects files that aren't photos or videos", async () => {
    expect((await postJson("/dive/101/media", { content_type: "application/pdf", bytes: 10 })).status).toBe(400);
    expect((await postJson("/dive/999/media", { content_type: "image/jpeg", bytes: 10 })).status).toBe(404);
  });

  it("uploads, serves with ranges, and shows on the dive and list pages", async () => {
    const id = await uploadPhoto(101, "0123456789", "Hawksbill at 12 m");
    const row = await env.DB.prepare("SELECT kind, r2_key, status, caption FROM media WHERE id = ?").bind(id).first();
    expect(row).toEqual({ kind: "photo", r2_key: `dives/101/${id}.jpg`, status: "ready", caption: "Hawksbill at 12 m" });

    const full = await req(`/media/${id}/file`);
    expect(full.status).toBe(200);
    expect(full.headers.get("content-type")).toBe("image/jpeg");
    expect(await full.text()).toBe("0123456789");

    const part = await req(`/media/${id}/file`, { headers: { range: "bytes=2-5" } });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe("bytes 2-5/10");
    expect(await part.text()).toBe("2345");
    const tail = await req(`/media/${id}/file`, { headers: { range: "bytes=-3" } });
    expect(tail.headers.get("content-range")).toBe("bytes 7-9/10");

    expect((await req(`/media/${id}/thumb`)).status).toBe(404);
    await req(`/media/${id}/thumb`, { method: "PUT", body: "jpegbytes" });
    expect(await (await req(`/media/${id}/thumb`)).text()).toBe("jpegbytes");

    const page = await (await req("/dive/101")).text();
    expect(page).toContain(`/media/${id}/thumb`);
    expect(page).toContain('value="Hawksbill at 12 m"');
    expect(await (await req("/")).text()).toContain("📷 1");
  });

  it("reorders and deletes", async () => {
    const a = await uploadPhoto(102, "aaaaa"), b = await uploadPhoto(102, "bbbbb");
    const order = async () => (await env.DB.prepare("SELECT id FROM media WHERE dive_id = 102 ORDER BY sort").all()).results.map((r) => r.id);
    expect(await order()).toEqual([a, b]);
    const moved = await req(`/media/${b}/move`, { method: "POST", body: new URLSearchParams({ dir: "up" }) });
    expect(moved.headers.get("location")).toBe("/dive/102#media");
    expect(await order()).toEqual([b, a]);

    const key = (await env.DB.prepare("SELECT r2_key FROM media WHERE id = ?").bind(a).first<{ r2_key: string }>())!.r2_key;
    await req(`/media/${a}/delete`, { method: "POST" });
    expect(await order()).toEqual([b]);
    expect(await env.MEDIA.get(key)).toBeNull();
  });

  it("hides unfinished uploads", async () => {
    const start = await (await postJson("/dive/102/media", { content_type: "video/mp4", bytes: 30 * 1024 * 1024, filename: "clip.MP4" }))
      .json<{ id: string; parts: number; part_size: number }>();
    expect(start.parts).toBe(2);
    expect(await (await req("/dive/102")).text()).not.toContain(start.id);
    expect((await req(`/media/${start.id}/delete`, { method: "POST" })).status).toBe(303);
  });
});
