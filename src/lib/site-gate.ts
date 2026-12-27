/**
 * Cryptographic token helper for the optional `SITE_PASSWORD` convenience gate.
 * Uses Web Crypto so it runs identically in Edge middleware and Node route handlers.
 */

const GATE_DOMAIN_SEP = "cellar-door:site-gate:v1";

export async function computeSiteAccessToken(sitePassword: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(sitePassword),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(GATE_DOMAIN_SEP));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function verifySiteAccessToken(
  cookieValue: string | undefined,
  sitePassword: string
): Promise<boolean> {
  if (!cookieValue) return false;
  const expected = await computeSiteAccessToken(sitePassword);
  if (cookieValue.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= cookieValue.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}
