/**
 * Shared SSRF-guarded wine label image scraper.
 *
 * Used by providers that find retail product pages via search grounding
 * (Gemini Google Search grounding and OpenAI Responses web_search).
 * Follows strict SSRF protections: every page URL and image URL must resolve
 * to a public host via `assertPublicUrl`, and redirects are never followed
 * automatically.
 */

import { assertPublicUrl } from "@/lib/ssrf-guard";

const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const MIN_IMAGE_BYTES = 2048;
const MAX_IMAGE_BYTES = 3_145_728; // 3 MB

/** Download an image from a public URL and encode it as a base64 data URL. */
export async function downloadImageAsDataUrl(
  url: string,
  referer?: string
): Promise<string | null> {
  try {
    await assertPublicUrl(url);
    const res = await fetch(url, {
      headers: {
        "User-Agent": BROWSER_UA,
        Accept: "image/*,*/*;q=0.8",
        Referer: referer || "https://www.google.com/",
      },
      signal: AbortSignal.timeout(12_000),
      redirect: "manual",
    });

    if (!res.ok) return null;

    const contentType = res.headers.get("content-type") || "image/jpeg";
    if (!contentType.startsWith("image/")) return null;

    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length > MAX_IMAGE_BYTES || buffer.length < MIN_IMAGE_BYTES) return null;

    return `data:${contentType};base64,${buffer.toString("base64")}`;
  } catch {
    return null;
  }
}

/** Extract og:image (or twitter:image fallback) from an HTTPS product page and download it. */
export async function fetchOgImageFromPageUrl(pageUrl: string): Promise<string | null> {
  try {
    const parsedPageUrl = await assertPublicUrl(pageUrl);
    if (parsedPageUrl.protocol !== "https:") return null;
  } catch {
    return null; // invalid or private/blocked host
  }

  try {
    const pageRes = await fetch(pageUrl, {
      headers: {
        "User-Agent": BROWSER_UA,
        Accept: "text/html,*/*",
      },
      signal: AbortSignal.timeout(10_000),
      redirect: "manual",
    });

    if (!pageRes.ok) return null;
    const html = await pageRes.text();

    const ogMatch =
      html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) ||
      html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i) ||
      html.match(/<meta[^>]+name=["']twitter:image["'][^>]+content=["']([^"']+)["']/i) ||
      html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']twitter:image["']/i);

    if (!ogMatch) return null;

    const imageUrl = new URL(ogMatch[1], pageUrl).toString();
    return await downloadImageAsDataUrl(imageUrl, pageUrl);
  } catch {
    return null;
  }
}

/** Try up to `maxCandidates` unique HTTPS page URLs and return the first downloadable image data URL. */
export async function scrapeFirstWineImage(
  pageUrls: string[],
  maxCandidates = 6
): Promise<string> {
  const seen = new Set<string>();
  let tried = 0;

  for (const raw of pageUrls) {
    const url = raw.trim();
    if (!url || seen.has(url)) continue;
    seen.add(url);
    if (tried >= maxCandidates) break;
    tried += 1;

    const dataUrl = await fetchOgImageFromPageUrl(url);
    if (dataUrl) return dataUrl;
  }

  return "";
}
