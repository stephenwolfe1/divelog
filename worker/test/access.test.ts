import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { roleFor, verifyAccessJwt } from "../src/access";
import { app } from "../src/index";

const TEAM = "team.cloudflareaccess.com";
const AUD = "site-aud";
const b64url = (b: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const enc = (o: unknown) => b64url(new TextEncoder().encode(JSON.stringify(o)));

let keys: CryptoKeyPair;
async function token(claims: Record<string, unknown>) {
  const head = enc({ alg: "RS256", kid: "k1" });
  const body = enc({ iss: `https://${TEAM}`, aud: [AUD], exp: Date.now() / 1000 + 600, ...claims });
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keys.privateKey, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${b64url(sig)}`;
}

// Signs tokens with a throwaway key and serves its public half as the Access certs. The first
// verify caches the key, so the app's own requests below check against it too.
beforeAll(async () => {
  keys = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = { ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), kid: "k1" };
  const certs = (async () => Response.json({ keys: [jwk] })) as unknown as typeof fetch;
  expect(await verifyAccessJwt(await token({ email: "a@b.c" }), TEAM, AUD, certs)).toBe("a@b.c");
});

describe("roles", () => {
  it("makes only listed emails editors, ignoring case and spaces", () => {
    expect(roleFor("Me@Example.com", " me@example.com, other@example.com")).toBe("editor");
    expect(roleFor("friend@example.com", "me@example.com")).toBe("viewer");
    expect(roleFor(null, "me@example.com")).toBe("viewer");
    expect(roleFor("me@example.com", undefined)).toBe("viewer");
  });
});

describe("verifying the Access token", () => {
  it("rejects a wrong audience, issuer or an expired token", async () => {
    expect(await verifyAccessJwt(await token({ email: "a@b.c", aud: ["other"] }), TEAM, AUD)).toBeNull();
    expect(await verifyAccessJwt(await token({ email: "a@b.c", iss: "https://evil" }), TEAM, AUD)).toBeNull();
    expect(await verifyAccessJwt(await token({ email: "a@b.c", exp: 1 }), TEAM, AUD)).toBeNull();
  });

  it("accepts any of several audiences", async () => {
    expect(await verifyAccessJwt(await token({ email: "a@b.c", aud: "login-aud" }), TEAM, `${AUD}, login-aud`)).toBe("a@b.c");
  });
});

describe("Access in front of the site", () => {
  const site = { ...env, ACCESS_AUD: AUD, ACCESS_TEAM_DOMAIN: TEAM, EDITOR_EMAILS: "me@example.com" };
  const req = async (path: string, email: string | null, init: RequestInit = {}, e: Record<string, unknown> = site) =>
    app.request(path, {
      ...init,
      headers: { ...(email ? { "cf-access-jwt-assertion": await token({ email }) } : {}), ...(init.headers ?? {}) },
    }, e);

  it("lets editors change things", async () => {
    const res = await req("/dive/102", "Me@example.com",
      { method: "POST", body: new URLSearchParams({ site: "Salt Pier" }), headers: { "x-autosave": "1" } });
    expect(res.status).toBe(200);
  });

  it("gives viewers read-only pages and refuses their changes", async () => {
    const page = await req("/dive/101", "friend@example.com");
    expect(page.status).toBe(200);
    expect(await page.text()).not.toContain("<form method=\"post\"");
    const res = await req("/dive/102", "friend@example.com", { method: "POST", body: new URLSearchParams({ site: "x" }) });
    expect(res.status).toBe(403);
  });

  it("reads the CF_Authorization cookie when Access sends no header", async () => {
    const res = await app.request("/dive/102/hide", {
      method: "POST", body: new URLSearchParams({ hidden: "0" }),
      headers: { cookie: `CF_Authorization=${await token({ email: "me@example.com" })}` },
    }, site);
    expect(res.status).toBe(303);
  });

  it("lets anonymous visitors read, and only read, when the site is public", async () => {
    const pub = { ...site, PUBLIC: "true" };
    expect((await req("/", null, {}, site)).status).toBe(403);
    expect((await req("/", null, {}, pub)).status).toBe(200);
    expect((await req("/fill-locations", null, { method: "POST" }, pub)).status).toBe(403);
  });
});
