// Photos and videos for dive pages. Files go to R2 through the Worker as multipart uploads, so large
// videos work without exposing R2 to the browser; bodies are streamed, which costs no CPU time.
import { Hono } from "hono";
import { now } from "./db";
import type { Env } from "./index";

export const PART_SIZE = 20 * 1024 * 1024; // under the 100 MB request limit, above R2's 5 MB minimum part
const MAX_BYTES = 20 * 1024 * 1024 * 1024; // 20 GB

export interface Media {
  id: string;
  dive_id: number;
  kind: "photo" | "video";
  r2_key: string;
  thumb_key: string | null;
  filename: string | null;
  content_type: string | null;
  bytes: number | null;
  width: number | null;
  height: number | null;
  duration_s: number | null;
  caption: string | null;
  taken_at: string | null;
  sort: number;
  status: string;
  upload_id: string | null;
}

const EXT = /\.([A-Za-z0-9]{1,8})$/;
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v: unknown, max = 500) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);

export const media = new Hono<{ Bindings: Env }>();

const load = (db: D1Database, id: string) => db.prepare("SELECT * FROM media WHERE id = ?").bind(id).first<Media>();

// Start an upload: creates the row and an R2 multipart upload.
media.post("/dive/:id/media", async (c) => {
  const diveId = Number(c.req.param("id"));
  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  const type = str(body?.content_type, 100) ?? "";
  const bytes = num(body?.bytes);
  if (!body || !/^(image|video)\//.test(type) || bytes == null || bytes <= 0 || bytes > MAX_BYTES) {
    return c.json({ error: "Send an image or video with its size" }, 400);
  }
  if (!(await c.env.DB.prepare("SELECT 1 AS x FROM dives WHERE id = ?").bind(diveId).first())) {
    return c.json({ error: "Dive not found" }, 404);
  }
  const id = crypto.randomUUID();
  const filename = str(body.filename, 200);
  const ext = (EXT.exec(filename ?? "")?.[1] ?? type.split("/")[1] ?? "bin").toLowerCase();
  const key = `dives/${diveId}/${id}.${ext}`;
  const upload = await c.env.MEDIA.createMultipartUpload(key, { httpMetadata: { contentType: type } });
  await c.env.DB.prepare(
    "INSERT INTO media (id, dive_id, kind, r2_key, filename, content_type, bytes, width, height, duration_s, " +
    "taken_at, upload_id, created_at, sort) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?, " +
    "(SELECT COALESCE(MAX(sort), 0) + 1 FROM media WHERE dive_id = ?))",
  ).bind(id, diveId, type.startsWith("video/") ? "video" : "photo", key, filename, type, bytes,
    num(body.width), num(body.height), num(body.duration_s), str(body.taken_at, 40), upload.uploadId, now(), diveId).run();
  return c.json({ id, part_size: PART_SIZE, parts: Math.max(1, Math.ceil(bytes / PART_SIZE)) });
});

// One part of the file, streamed straight into R2.
media.put("/media/:mid/part/:n", async (c) => {
  const m = await load(c.env.DB, c.req.param("mid"));
  const n = Number(c.req.param("n"));
  if (!m || m.status !== "uploading" || !m.upload_id) return c.json({ error: "No upload in progress" }, 404);
  if (!Number.isInteger(n) || n < 1 || n > 10000 || !c.req.raw.body) return c.json({ error: "Bad part" }, 400);
  const part = await c.env.MEDIA.resumeMultipartUpload(m.r2_key, m.upload_id).uploadPart(n, c.req.raw.body);
  return c.json({ partNumber: part.partNumber, etag: part.etag });
});

media.post("/media/:mid/complete", async (c) => {
  const m = await load(c.env.DB, c.req.param("mid"));
  if (!m || m.status !== "uploading" || !m.upload_id) return c.json({ error: "No upload in progress" }, 404);
  const body = await c.req.json<{ parts?: R2UploadedPart[] }>().catch(() => null);
  const parts = (body?.parts ?? []).filter((p) => Number.isInteger(p.partNumber) && typeof p.etag === "string");
  if (!parts.length) return c.json({ error: "No parts" }, 400);
  await c.env.MEDIA.resumeMultipartUpload(m.r2_key, m.upload_id).complete(parts);
  await c.env.DB.prepare("UPDATE media SET status = 'ready', upload_id = NULL WHERE id = ?").bind(m.id).run();
  return c.json({ ok: true, id: m.id });
});

// Small JPEG thumbnail the browser made from the photo or a video frame.
media.put("/media/:mid/thumb", async (c) => {
  const m = await load(c.env.DB, c.req.param("mid"));
  if (!m || !c.req.raw.body) return c.json({ error: "Not found" }, 404);
  const key = m.r2_key.replace(/\.[^.]+$/, "") + ".thumb.jpg";
  await c.env.MEDIA.put(key, c.req.raw.body, { httpMetadata: { contentType: "image/jpeg" } });
  await c.env.DB.prepare("UPDATE media SET thumb_key = ? WHERE id = ?").bind(key, m.id).run();
  return c.json({ ok: true });
});

media.post("/media/:mid/caption", async (c) => {
  const form = await c.req.parseBody();
  const res = await c.env.DB.prepare("UPDATE media SET caption = ? WHERE id = ?")
    .bind(str(form.caption, 2000), c.req.param("mid")).run();
  return res.meta.changes ? c.json({ ok: true }) : c.json({ error: "Not found" }, 404);
});

// Swap with the neighbour before or after.
media.post("/media/:mid/move", async (c) => {
  const m = await load(c.env.DB, c.req.param("mid"));
  if (!m) return c.json({ error: "Not found" }, 404);
  const form = await c.req.parseBody();
  const up = form.dir === "up";
  const other = await c.env.DB.prepare(
    `SELECT id, sort FROM media WHERE dive_id = ? AND status = 'ready' AND sort ${up ? "<" : ">"} ? ` +
    `ORDER BY sort ${up ? "DESC" : "ASC"} LIMIT 1`,
  ).bind(m.dive_id, m.sort).first<{ id: string; sort: number }>();
  if (other) {
    await c.env.DB.batch([
      c.env.DB.prepare("UPDATE media SET sort = ? WHERE id = ?").bind(other.sort, m.id),
      c.env.DB.prepare("UPDATE media SET sort = ? WHERE id = ?").bind(m.sort, other.id),
    ]);
  }
  return c.redirect(`/dive/${m.dive_id}#media`, 303);
});

media.post("/media/:mid/delete", async (c) => {
  const m = await load(c.env.DB, c.req.param("mid"));
  if (!m) return c.json({ error: "Not found" }, 404);
  if (m.status === "uploading" && m.upload_id) {
    await c.env.MEDIA.resumeMultipartUpload(m.r2_key, m.upload_id).abort().catch(() => undefined);
  }
  await c.env.MEDIA.delete([m.r2_key, ...(m.thumb_key ? [m.thumb_key] : [])]);
  await c.env.DB.prepare("DELETE FROM media WHERE id = ?").bind(m.id).run();
  return c.redirect(`/dive/${m.dive_id}#media`, 303);
});

// The file itself, with Range support so videos can seek.
async function serve(c: { env: Env; req: { raw: Request } }, key: string | null) {
  if (!key) return new Response("Not found", { status: 404 });
  const range = c.req.raw.headers.get("range");
  const obj = await c.env.MEDIA.get(key, range ? { range: c.req.raw.headers } : undefined);
  if (!obj) return new Response("Not found", { status: 404 });
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set("etag", obj.httpEtag);
  headers.set("accept-ranges", "bytes");
  headers.set("cache-control", "private, max-age=31536000, immutable"); // keys never change
  const r = obj.range as { offset?: number; length?: number; suffix?: number } | undefined;
  if (range && r) {
    const offset = r.suffix != null ? Math.max(0, obj.size - r.suffix) : (r.offset ?? 0);
    const length = r.suffix != null ? obj.size - offset : (r.length ?? obj.size - offset);
    headers.set("content-range", `bytes ${offset}-${offset + length - 1}/${obj.size}`);
    headers.set("content-length", String(length));
    return new Response(obj.body, { status: 206, headers });
  }
  headers.set("content-length", String(obj.size));
  return new Response(obj.body, { headers });
}

media.get("/media/:mid/file", async (c) => serve(c, (await load(c.env.DB, c.req.param("mid")))?.r2_key ?? null));
media.get("/media/:mid/thumb", async (c) => serve(c, (await load(c.env.DB, c.req.param("mid")))?.thumb_key ?? null));
