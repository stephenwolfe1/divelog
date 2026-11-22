// Verifies the Cloudflare Access JWT on every request, so the Worker fails closed if a route
// ever bypasses Access. Skipped when ACCESS_AUD is unset (local dev and tests).

interface Jwk extends JsonWebKey { kid: string }

let keyCache: { at: number; keys: Map<string, CryptoKey> } | null = null;

async function accessKeys(teamDomain: string, fetcher: typeof fetch): Promise<Map<string, CryptoKey>> {
  if (keyCache && Date.now() - keyCache.at < 3600_000) return keyCache.keys;
  const resp = await fetcher(`https://${teamDomain}/cdn-cgi/access/certs`);
  if (!resp.ok) throw new Error(`Access certs ${resp.status}`);
  const { keys } = (await resp.json()) as { keys: Jwk[] };
  const map = new Map<string, CryptoKey>();
  for (const jwk of keys) {
    map.set(jwk.kid, await crypto.subtle.importKey(
      "jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]));
  }
  keyCache = { at: Date.now(), keys: map };
  return map;
}

const b64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

/** Returns the signed-in email, or null if the token is missing or invalid. */
export async function verifyAccessJwt(
  token: string | undefined, teamDomain: string, aud: string, fetcher: typeof fetch = fetch,
): Promise<string | null> {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(new TextDecoder().decode(b64url(parts[0])));
    const payload = JSON.parse(new TextDecoder().decode(b64url(parts[1])));
    const key = (await accessKeys(teamDomain, fetcher)).get(header.kid);
    if (!key) return null;
    const ok = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5", key, b64url(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
    const auds: string[] = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    const now = Date.now() / 1000;
    if (!ok || !auds.includes(aud) || payload.iss !== `https://${teamDomain}` || !(payload.exp > now)) return null;
    return payload.email ?? "";
  } catch {
    return null;
  }
}
