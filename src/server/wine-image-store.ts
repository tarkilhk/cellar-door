/**
 * Shared server-side wine image ingestion, validation, SSRF-safe fetching, and
 * compression (single source of truth across REST API v1 and Native MCP).
 *
 * Stored wine label images live in `Wine.imageUrl` as compressed raster data
 * URLs (<= 800px JPEG @ quality 80, matching `src/lib/image-compress.ts` and
 * `scripts/recompress-wine-images.mjs`). They are served to browsers via
 * `/api/wine-image/[id]` and to API clients via `/api/v1/wines/[id]/image`.
 */

import { prisma } from "@/lib/db";
import { assertPublicUrl } from "@/lib/ssrf-guard";
import { parseAnyWineImageRef } from "@/lib/wine-image-ref";

export const MAX_WINE_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MiB raw image limit
export const WINE_IMAGE_MAX_DIM = 800;
export const WINE_IMAGE_QUALITY = 80;
const FETCH_TIMEOUT_MS = 12_000;
const MAX_REDIRECTS = 3;
const MAX_INPUT_PIXELS = 50_000_000; // Guard against decompression bombs

const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export const SUPPORTED_IMAGE_MIME_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/avif",
] as const;

export type SupportedImageMime = (typeof SUPPORTED_IMAGE_MIME_TYPES)[number];

export type WineImageErrorCode =
  | "INVALID_ARGUMENTS"
  | "INVALID_IMAGE"
  | "IMAGE_TOO_LARGE"
  | "IMAGE_FETCH_FAILED";

export interface WineImageInput {
  imageUrl?: unknown;
  imageDataUrl?: unknown;
  imageBase64?: unknown;
  imageMimeType?: unknown;
}

export interface NormalizedWineImage {
  dataUrl: string;
  contentType: SupportedImageMime;
  bytes: number;
  width: number | null;
  height: number | null;
}

export type NormalizeImageResult =
  | ({ ok: true } & NormalizedWineImage)
  | { ok: false; code: WineImageErrorCode; error: string };

export type ResolvedWineImageResult =
  | { ok: true; action: "none" }
  | { ok: true; action: "unchanged" }
  | { ok: true; action: "clear"; dataUrl: "" }
  | ({
      ok: true;
      action: "set";
      source: "data_url" | "base64" | "url" | "ref" | "binary";
    } & NormalizedWineImage)
  | { ok: false; code: WineImageErrorCode; error: string };

export function normalizeDeclaredMime(raw: string): SupportedImageMime | null {
  const base = raw.split(";")[0].trim().toLowerCase();
  if (base === "image/jpg") return "image/jpeg";
  if ((SUPPORTED_IMAGE_MIME_TYPES as readonly string[]).includes(base)) {
    return base as SupportedImageMime;
  }
  return null;
}

/**
 * Sniff actual raster format from magic bytes so spoofed Content-Type headers,
 * HTML error pages, or SVG payloads can never pass as raster images.
 */
export function detectRasterImageMime(bytes: Uint8Array): SupportedImageMime | null {
  if (bytes.length < 12) return null;

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }

  // GIF87a / GIF89a
  if (
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }

  // WebP: RIFF....WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }

  // AVIF (ISO BMFF): ....ftyp(avif|avis|mif1|msf1 with avif/avis brand)
  if (
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    const headerLen = Math.min(bytes.length, 64);
    const ascii = Buffer.from(bytes.subarray(8, headerLen)).toString("ascii");
    if (ascii.includes("avif") || ascii.includes("avis")) {
      return "image/avif";
    }
  }

  return null;
}

type SharpModule = typeof import("sharp");
let sharpLoaderPromise: Promise<SharpModule["default"] | null> | null = null;

async function loadSharp(): Promise<SharpModule["default"] | null> {
  if (!sharpLoaderPromise) {
    sharpLoaderPromise = import("sharp")
      .then((m) => m.default ?? (m as unknown as SharpModule["default"]))
      .catch(() => null);
  }
  return sharpLoaderPromise;
}

/**
 * Validate raw image bytes (size + magic bytes + decode check) and downscale /
 * compress large photos to <= 800px JPEG @ quality 80 for database storage.
 */
export async function normalizeImageBytes(
  rawBytes: Uint8Array,
  declaredMime?: string | null
): Promise<NormalizeImageResult> {
  if (declaredMime) {
    const normalizedDeclared = normalizeDeclaredMime(declaredMime);
    if (!normalizedDeclared) {
      return {
        ok: false,
        code: "INVALID_IMAGE",
        error: `Unsupported image type '${declaredMime}'. Supported raster formats: JPEG, PNG, WebP, GIF, AVIF.`,
      };
    }
  }

  if (rawBytes.byteLength === 0) {
    return {
      ok: false,
      code: "INVALID_IMAGE",
      error: "Image payload is empty.",
    };
  }

  if (rawBytes.byteLength > MAX_WINE_IMAGE_BYTES) {
    return {
      ok: false,
      code: "IMAGE_TOO_LARGE",
      error: `Image exceeds the maximum allowed size of ${Math.round(MAX_WINE_IMAGE_BYTES / (1024 * 1024))} MB.`,
    };
  }

  const detectedMime = detectRasterImageMime(rawBytes);
  if (!detectedMime) {
    return {
      ok: false,
      code: "INVALID_IMAGE",
      error:
        "Image data is not a supported raster format (JPEG, PNG, WebP, GIF, or AVIF). SVG and non-image payloads are not allowed.",
    };
  }

  const inputBuffer = Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
  const sharpFn = await loadSharp();

  if (sharpFn) {
    try {
      const instance = sharpFn(inputBuffer, {
        limitInputPixels: MAX_INPUT_PIXELS,
        failOn: "error",
      });
      const meta = await instance.metadata();
      const origWidth = meta.width ?? null;
      const origHeight = meta.height ?? null;
      const needsResize =
        (origWidth !== null && origWidth > WINE_IMAGE_MAX_DIM) ||
        (origHeight !== null && origHeight > WINE_IMAGE_MAX_DIM);
      const needsRotation = meta.orientation !== undefined && meta.orientation > 1;

      const reencoded = await sharpFn(inputBuffer, {
        limitInputPixels: MAX_INPUT_PIXELS,
        failOn: "error",
      })
        .rotate()
        .resize({
          width: WINE_IMAGE_MAX_DIM,
          height: WINE_IMAGE_MAX_DIM,
          fit: "inside",
          withoutEnlargement: true,
        })
        .flatten({ background: "#ffffff" })
        .jpeg({ quality: WINE_IMAGE_QUALITY, mozjpeg: true })
        .toBuffer({ resolveWithObject: true });

      // Keep the smaller original when it already fits within 800x800 and needs
      // no EXIF orientation fix (matching browser `compressDataUrl` behavior).
      const keepOriginal =
        !needsResize &&
        !needsRotation &&
        inputBuffer.length < reencoded.data.length;

      if (keepOriginal) {
        return {
          ok: true,
          dataUrl: `data:${detectedMime};base64,${inputBuffer.toString("base64")}`,
          contentType: detectedMime,
          bytes: inputBuffer.length,
          width: origWidth,
          height: origHeight,
        };
      }

      return {
        ok: true,
        dataUrl: `data:image/jpeg;base64,${reencoded.data.toString("base64")}`,
        contentType: "image/jpeg",
        bytes: reencoded.data.length,
        width: reencoded.info.width ?? origWidth,
        height: reencoded.info.height ?? origHeight,
      };
    } catch {
      return {
        ok: false,
        code: "INVALID_IMAGE",
        error: "Image data is corrupted or cannot be decoded.",
      };
    }
  }

  // Fallback when sharp is unavailable in the runtime: still magic-byte validated.
  return {
    ok: true,
    dataUrl: `data:${detectedMime};base64,${inputBuffer.toString("base64")}`,
    contentType: detectedMime,
    bytes: inputBuffer.length,
    width: null,
    height: null,
  };
}

function decodeStrictBase64(
  raw: string
): { ok: true; bytes: Buffer } | { ok: false; code: WineImageErrorCode; error: string } {
  const cleaned = raw.replace(/\s+/g, "");
  if (!cleaned) {
    return { ok: false, code: "INVALID_IMAGE", error: "Base64 image payload is empty." };
  }

  // Fail fast before allocating a huge buffer (base64 expands 3 bytes -> 4 chars)
  const maxBase64Chars = Math.ceil((MAX_WINE_IMAGE_BYTES * 4) / 3) + 4;
  if (cleaned.length > maxBase64Chars) {
    return {
      ok: false,
      code: "IMAGE_TOO_LARGE",
      error: `Image exceeds the maximum allowed size of ${Math.round(MAX_WINE_IMAGE_BYTES / (1024 * 1024))} MB.`,
    };
  }

  // Support standard base64 as well as URL-safe base64 (- and _)
  const normalized = cleaned.replace(/-/g, "+").replace(/_/g, "/");
  const padded =
    normalized.length % 4 === 0
      ? normalized
      : normalized + "=".repeat((4 - (normalized.length % 4)) % 4);

  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(padded) || padded.length % 4 !== 0) {
    return {
      ok: false,
      code: "INVALID_IMAGE",
      error: "Invalid base64 encoding in image payload.",
    };
  }

  const bytes = Buffer.from(padded, "base64");
  if (bytes.length > MAX_WINE_IMAGE_BYTES) {
    return {
      ok: false,
      code: "IMAGE_TOO_LARGE",
      error: `Image exceeds the maximum allowed size of ${Math.round(MAX_WINE_IMAGE_BYTES / (1024 * 1024))} MB.`,
    };
  }

  return { ok: true, bytes };
}

async function parseAndNormalizeDataUrl(dataUrl: string): Promise<NormalizeImageResult> {
  const match = dataUrl.match(/^data:([^;,]+);base64,([\s\S]*)$/i);
  if (!match) {
    return {
      ok: false,
      code: "INVALID_IMAGE",
      error:
        "Invalid image data URL. Expected 'data:image/<jpeg|png|webp|gif|avif>;base64,...'.",
    };
  }

  const declaredMime = normalizeDeclaredMime(match[1]);
  if (!declaredMime) {
    return {
      ok: false,
      code: "INVALID_IMAGE",
      error: `Unsupported data URL media type '${match[1]}'. Only JPEG, PNG, WebP, GIF, and AVIF are allowed.`,
    };
  }

  const decoded = decodeStrictBase64(match[2]);
  if (!decoded.ok) return decoded;

  return normalizeImageBytes(decoded.bytes, declaredMime);
}

/**
 * Read a Request or Response body up to `maxBytes`, aborting early if the
 * stream exceeds the limit so a hostile client or server cannot exhaust memory.
 */
export async function readBodyBytesWithLimit(
  message: Pick<Response, "headers" | "body" | "arrayBuffer">,
  maxBytes: number,
  sourceLabel: "Remote image" | "Uploaded image" = "Remote image"
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; code: WineImageErrorCode; error: string }> {
  const contentLength = message.headers.get("content-length");
  if (contentLength) {
    const parsedLen = Number(contentLength);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      return {
        ok: false,
        code: "IMAGE_TOO_LARGE",
        error: `${sourceLabel} exceeds the maximum allowed size of ${Math.round(maxBytes / (1024 * 1024))} MB.`,
      };
    }
  }

  if (message.body && typeof message.body.getReader === "function") {
    const reader = message.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return {
            ok: false,
            code: "IMAGE_TOO_LARGE",
            error: `${sourceLabel} exceeds the maximum allowed size of ${Math.round(maxBytes / (1024 * 1024))} MB.`,
          };
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { ok: true, bytes: merged };
  }

  const arr = new Uint8Array(await message.arrayBuffer());
  if (arr.byteLength > maxBytes) {
    return {
      ok: false,
      code: "IMAGE_TOO_LARGE",
      error: `${sourceLabel} exceeds the maximum allowed size of ${Math.round(maxBytes / (1024 * 1024))} MB.`,
    };
  }
  return { ok: true, bytes: arr };
}

/**
 * Fetch an external http(s) image URL with strict SSRF protection on the
 * initial URL and every redirect hop, then validate & compress for storage.
 */
export async function fetchAndNormalizeImageUrl(
  rawUrl: string,
  fetchFn: typeof globalThis.fetch = globalThis.fetch
): Promise<NormalizeImageResult> {
  let currentUrl = rawUrl;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    try {
      await assertPublicUrl(currentUrl);
    } catch (err) {
      return {
        ok: false,
        code: "INVALID_IMAGE",
        error: `Blocked or invalid image URL: ${err instanceof Error ? err.message : "disallowed URL"}.`,
      };
    }

    let res: Response;
    try {
      res = await fetchFn(currentUrl, {
        headers: {
          "User-Agent": BROWSER_UA,
          Accept: "image/avif,image/webp,image/png,image/jpeg,image/gif,*/*;q=0.5",
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        redirect: "manual",
      });
    } catch (err) {
      return {
        ok: false,
        code: "IMAGE_FETCH_FAILED",
        error: `Failed to fetch image from URL: ${err instanceof Error ? err.message : "network error"}.`,
      };
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) {
        return {
          ok: false,
          code: "IMAGE_FETCH_FAILED",
          error: `Image URL returned redirect (${res.status}) without a Location header.`,
        };
      }
      if (hop === MAX_REDIRECTS) {
        return {
          ok: false,
          code: "IMAGE_FETCH_FAILED",
          error: "Image URL exceeded maximum redirect hops.",
        };
      }
      try {
        currentUrl = new URL(location, currentUrl).toString();
      } catch {
        return {
          ok: false,
          code: "INVALID_IMAGE",
          error: "Image URL returned an invalid redirect Location.",
        };
      }
      continue;
    }

    if (!res.ok) {
      return {
        ok: false,
        code: "IMAGE_FETCH_FAILED",
        error: `Remote server returned HTTP ${res.status} when fetching image.`,
      };
    }

    const contentTypeHeader = res.headers.get("content-type")?.split(";")[0].trim().toLowerCase() ?? "";
    if (
      contentTypeHeader &&
      contentTypeHeader !== "application/octet-stream" &&
      contentTypeHeader !== "binary/octet-stream" &&
      !normalizeDeclaredMime(contentTypeHeader)
    ) {
      return {
        ok: false,
        code: "INVALID_IMAGE",
        error: `Remote URL returned unsupported Content-Type '${contentTypeHeader}'. Expected a raster image (JPEG, PNG, WebP, GIF, or AVIF).`,
      };
    }

    const bodyResult = await readBodyBytesWithLimit(res, MAX_WINE_IMAGE_BYTES, "Remote image");
    if (!bodyResult.ok) return bodyResult;

    return normalizeImageBytes(bodyResult.bytes);
  }

  return {
    ok: false,
    code: "IMAGE_FETCH_FAILED",
    error: "Image URL exceeded maximum redirect hops.",
  };
}

/**
 * Resolve any supported image input field (`imageUrl`, `imageDataUrl`, or
 * `imageBase64` + optional `imageMimeType`) into a ready-to-store value.
 *
 * - Call BEFORE starting a DB transaction / row lock so remote fetches never
 *   hold locks.
 * - Rejects conflicting sources, unsupported formats, SVG/script payloads,
 *   private/SSRF URLs, and oversized images with structured error codes.
 */
export async function resolveWineImageInput(
  userId: string,
  input: WineImageInput,
  options?: {
    currentWineId?: string;
    fetchFn?: typeof globalThis.fetch;
  }
): Promise<ResolvedWineImageResult> {
  const hasImageUrl = input.imageUrl !== undefined;
  const hasImageDataUrl = input.imageDataUrl !== undefined;
  const hasImageBase64 = input.imageBase64 !== undefined;
  const hasImageMimeType = input.imageMimeType !== undefined;

  const providedSources = [hasImageUrl, hasImageDataUrl, hasImageBase64].filter(Boolean).length;
  if (providedSources === 0) {
    if (hasImageMimeType && input.imageMimeType !== null && input.imageMimeType !== "") {
      return {
        ok: false,
        code: "INVALID_ARGUMENTS",
        error: "Field 'imageMimeType' requires 'imageBase64'.",
      };
    }
    return { ok: true, action: "none" };
  }

  if (providedSources > 1) {
    return {
      ok: false,
      code: "INVALID_ARGUMENTS",
      error: "Provide only one image source: 'imageUrl', 'imageDataUrl', or 'imageBase64'.",
    };
  }

  if (hasImageMimeType && input.imageMimeType !== null) {
    if (typeof input.imageMimeType !== "string") {
      return {
        ok: false,
        code: "INVALID_ARGUMENTS",
        error: "Field 'imageMimeType' must be a string or null.",
      };
    }
    if (input.imageMimeType.trim() && !hasImageBase64) {
      return {
        ok: false,
        code: "INVALID_ARGUMENTS",
        error: "Field 'imageMimeType' can only be used with 'imageBase64'.",
      };
    }
  }

  // ── 1. imageBase64 ──────────────────────────────────────────
  if (hasImageBase64) {
    if (input.imageBase64 === null) {
      return { ok: true, action: "clear", dataUrl: "" };
    }
    if (typeof input.imageBase64 !== "string") {
      return {
        ok: false,
        code: "INVALID_ARGUMENTS",
        error: "Field 'imageBase64' must be a base64 string or null.",
      };
    }
    const trimmed = input.imageBase64.trim();
    if (!trimmed) {
      return { ok: true, action: "clear", dataUrl: "" };
    }
    if (trimmed.toLowerCase().startsWith("data:")) {
      const normalized = await parseAndNormalizeDataUrl(trimmed);
      if (!normalized.ok) return normalized;
      return { ...normalized, action: "set", source: "base64" };
    }
    const declaredMime =
      typeof input.imageMimeType === "string" && input.imageMimeType.trim()
        ? input.imageMimeType.trim()
        : undefined;
    const decoded = decodeStrictBase64(trimmed);
    if (!decoded.ok) return decoded;
    const normalized = await normalizeImageBytes(decoded.bytes, declaredMime);
    if (!normalized.ok) return normalized;
    return { ...normalized, action: "set", source: "base64" };
  }

  // ── 2. imageDataUrl ─────────────────────────────────────────
  if (hasImageDataUrl) {
    if (input.imageDataUrl === null) {
      return { ok: true, action: "clear", dataUrl: "" };
    }
    if (typeof input.imageDataUrl !== "string") {
      return {
        ok: false,
        code: "INVALID_ARGUMENTS",
        error: "Field 'imageDataUrl' must be a data URL string or null.",
      };
    }
    const trimmed = input.imageDataUrl.trim();
    if (!trimmed) {
      return { ok: true, action: "clear", dataUrl: "" };
    }
    const normalized = await parseAndNormalizeDataUrl(trimmed);
    if (!normalized.ok) return normalized;
    return { ...normalized, action: "set", source: "data_url" };
  }

  // ── 3. imageUrl ─────────────────────────────────────────────
  if (input.imageUrl === null) {
    return { ok: true, action: "clear", dataUrl: "" };
  }
  if (typeof input.imageUrl !== "string") {
    return {
      ok: false,
      code: "INVALID_ARGUMENTS",
      error: "Field 'imageUrl' must be a string or null.",
    };
  }
  const trimmed = input.imageUrl.trim();
  if (!trimmed) {
    return { ok: true, action: "clear", dataUrl: "" };
  }

  // 3a. Same-origin image reference (web `/api/wine-image/:id` or REST `/api/v1/wines/:id/image`)
  const internalRef = parseAnyWineImageRef(trimmed);
  if (internalRef) {
    if (internalRef.kind === "wine" && options?.currentWineId && internalRef.id === options.currentWineId) {
      return { ok: true, action: "unchanged" };
    }
    const refRow =
      internalRef.kind === "history"
        ? await prisma.wineHistory.findFirst({
            where: { id: internalRef.id, userId },
            select: { imageUrl: true },
          })
        : await prisma.wine.findFirst({
            where: { id: internalRef.id, userId },
            select: { imageUrl: true },
          });
    if (!refRow?.imageUrl) {
      return {
        ok: false,
        code: "INVALID_IMAGE",
        error: "Referenced wine image was not found or has no image.",
      };
    }
    if (refRow.imageUrl.toLowerCase().startsWith("data:")) {
      const normalized = await parseAndNormalizeDataUrl(refRow.imageUrl);
      if (!normalized.ok) return normalized;
      return { ...normalized, action: "set", source: "ref" };
    }
    // Referenced record held a remote http(s) URL — fetch & store a normalized copy
    const fetched = await fetchAndNormalizeImageUrl(refRow.imageUrl, options?.fetchFn);
    if (!fetched.ok) return fetched;
    return { ...fetched, action: "set", source: "ref" };
  }

  // 3b. Data URL
  if (trimmed.toLowerCase().startsWith("data:")) {
    const normalized = await parseAndNormalizeDataUrl(trimmed);
    if (!normalized.ok) return normalized;
    return { ...normalized, action: "set", source: "data_url" };
  }

  // 3c. Remote http(s) URL — SSRF-checked, downloaded, and normalized for local storage
  if (/^https?:\/\//i.test(trimmed)) {
    const fetched = await fetchAndNormalizeImageUrl(trimmed, options?.fetchFn);
    if (!fetched.ok) return fetched;
    return { ...fetched, action: "set", source: "url" };
  }

  return {
    ok: false,
    code: "INVALID_IMAGE",
    error:
      "Unsupported imageUrl value. Provide an http(s) image URL, a raster data URL ('data:image/...;base64,...'), a wine image ref, or empty/null to clear.",
  };
}

/** Map a WineImageErrorCode to its HTTP status code for REST API routes. */
export function imageErrorHttpStatus(code: WineImageErrorCode): number {
  switch (code) {
    case "IMAGE_TOO_LARGE":
      return 413;
    case "IMAGE_FETCH_FAILED":
      return 422;
    case "INVALID_ARGUMENTS":
    case "INVALID_IMAGE":
    default:
      return 400;
  }
}
