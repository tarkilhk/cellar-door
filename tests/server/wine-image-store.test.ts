import { describe, it, expect, vi, beforeEach } from "vitest";
import sharp from "sharp";

const prismaMock = vi.hoisted(() => ({
  wine: { findFirst: vi.fn() },
  wineHistory: { findFirst: vi.fn() },
}));

vi.mock("@/lib/db", () => ({ prisma: prismaMock }));

import {
  detectRasterImageMime,
  fetchAndNormalizeImageUrl,
  MAX_WINE_IMAGE_BYTES,
  normalizeImageBytes,
  resolveWineImageInput,
  WINE_IMAGE_MAX_DIM,
} from "@/server/wine-image-store";

// Valid 1x1 red PNG (70 bytes)
const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const TINY_PNG_BYTES = Buffer.from(TINY_PNG_B64, "base64");
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_B64}`;

beforeEach(() => {
  vi.clearAllMocks();
});

describe("detectRasterImageMime", () => {
  it("recognizes PNG, JPEG, GIF, WebP, and rejects SVG/HTML", async () => {
    expect(detectRasterImageMime(TINY_PNG_BYTES)).toBe("image/png");

    const jpegBuf = await sharp({
      create: { width: 4, height: 4, channels: 3, background: { r: 120, g: 20, b: 30 } },
    })
      .jpeg()
      .toBuffer();
    expect(detectRasterImageMime(jpegBuf)).toBe("image/jpeg");

    const webpBuf = await sharp({
      create: { width: 4, height: 4, channels: 3, background: { r: 120, g: 20, b: 30 } },
    })
      .webp()
      .toBuffer();
    expect(detectRasterImageMime(webpBuf)).toBe("image/webp");

    const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    expect(detectRasterImageMime(svgBytes)).toBeNull();
    expect(detectRasterImageMime(Buffer.from("<html><body>nope</body></html>"))).toBeNull();
  });
});

describe("normalizeImageBytes", () => {
  it("downscales large images to <= 800px JPEG", async () => {
    const largePng = await sharp({
      create: { width: 1600, height: 1200, channels: 3, background: { r: 114, g: 47, b: 55 } },
    })
      .png()
      .toBuffer();

    const res = await normalizeImageBytes(largePng, "image/png");
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.contentType).toBe("image/jpeg");
    expect(res.dataUrl.startsWith("data:image/jpeg;base64,")).toBe(true);
    expect(res.width).toBeLessThanOrEqual(WINE_IMAGE_MAX_DIM);
    expect(res.height).toBeLessThanOrEqual(WINE_IMAGE_MAX_DIM);
    expect(res.width).toBe(800);
    expect(res.height).toBe(600);
  });

  it("rejects SVG, corrupt image bytes, empty buffers, and >5MB buffers", async () => {
    const svg = await normalizeImageBytes(
      Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"),
      "image/svg+xml"
    );
    expect(svg).toMatchObject({ ok: false, code: "INVALID_IMAGE" });

    // Spoofed PNG magic header followed by garbage
    const corrupt = await normalizeImageBytes(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xde, 0xad, 0xbe, 0xef, 0x00, 0x01])
    );
    expect(corrupt).toMatchObject({ ok: false, code: "INVALID_IMAGE" });

    const empty = await normalizeImageBytes(new Uint8Array(0));
    expect(empty).toMatchObject({ ok: false, code: "INVALID_IMAGE" });

    const huge = await normalizeImageBytes(new Uint8Array(MAX_WINE_IMAGE_BYTES + 1));
    expect(huge).toMatchObject({ ok: false, code: "IMAGE_TOO_LARGE" });
  });
});

describe("fetchAndNormalizeImageUrl (SSRF & redirects)", () => {
  it("blocks private, loopback, and cloud metadata IPs before calling fetch", async () => {
    const fetchSpy = vi.fn();
    for (const url of [
      "http://127.0.0.1/admin.jpg",
      "http://169.254.169.254/latest/meta-data/",
      "https://10.0.0.5/internal.png",
      "https://192.168.1.10/cam.jpg",
      "http://[::ffff:169.254.169.254]/secret",
    ]) {
      const res = await fetchAndNormalizeImageUrl(url, fetchSpy);
      expect(res).toMatchObject({ ok: false, code: "INVALID_IMAGE" });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("blocks redirects pointing to private networks", async () => {
    const fetchSpy = vi.fn().mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { Location: "http://127.0.0.1:8080/secret.jpg" },
      })
    );
    const res = await fetchAndNormalizeImageUrl("https://93.184.216.34/redirect", fetchSpy);
    expect(res).toMatchObject({ ok: false, code: "INVALID_IMAGE" });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("follows a safe public redirect and stores the downloaded image", async () => {
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 301,
          headers: { Location: "https://93.184.216.34/cdn/label.png" },
        })
      )
      .mockResolvedValueOnce(
        new Response(TINY_PNG_BYTES, {
          status: 200,
          headers: { "Content-Type": "image/png" },
        })
      );

    const res = await fetchAndNormalizeImageUrl("https://93.184.216.34/label", fetchSpy);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.dataUrl.startsWith("data:image/")).toBe(true);
    expect(res.width).toBe(1);
    expect(res.height).toBe(1);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("rejects non-image Content-Type, HTTP errors, and oversized Content-Length", async () => {
    const htmlFetch = vi.fn().mockResolvedValue(
      new Response("<html>not an image</html>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      })
    );
    expect(await fetchAndNormalizeImageUrl("https://93.184.216.34/page", htmlFetch)).toMatchObject({
      ok: false,
      code: "INVALID_IMAGE",
    });

    const notFoundFetch = vi.fn().mockResolvedValue(new Response(null, { status: 404 }));
    expect(await fetchAndNormalizeImageUrl("https://93.184.216.34/missing.jpg", notFoundFetch)).toMatchObject({
      ok: false,
      code: "IMAGE_FETCH_FAILED",
    });

    const bigHeaderFetch = vi.fn().mockResolvedValue(
      new Response(TINY_PNG_BYTES, {
        status: 200,
        headers: {
          "Content-Type": "image/png",
          "Content-Length": String(MAX_WINE_IMAGE_BYTES + 1024),
        },
      })
    );
    expect(await fetchAndNormalizeImageUrl("https://93.184.216.34/big.png", bigHeaderFetch)).toMatchObject({
      ok: false,
      code: "IMAGE_TOO_LARGE",
    });
  });
});

describe("resolveWineImageInput", () => {
  it("handles data URLs, raw base64, clearing, and conflict errors", async () => {
    const fromDataUrl = await resolveWineImageInput("u1", { imageDataUrl: TINY_PNG_DATA_URL });
    expect(fromDataUrl).toMatchObject({ ok: true, action: "set", source: "data_url" });

    const fromBase64 = await resolveWineImageInput("u1", {
      imageBase64: TINY_PNG_B64,
      imageMimeType: "image/png",
    });
    expect(fromBase64).toMatchObject({ ok: true, action: "set", source: "base64" });

    const cleared = await resolveWineImageInput("u1", { imageUrl: null });
    expect(cleared).toEqual({ ok: true, action: "clear", dataUrl: "" });

    const clearedEmpty = await resolveWineImageInput("u1", { imageBase64: "" });
    expect(clearedEmpty).toEqual({ ok: true, action: "clear", dataUrl: "" });

    const conflict = await resolveWineImageInput("u1", {
      imageUrl: TINY_PNG_DATA_URL,
      imageBase64: TINY_PNG_B64,
    });
    expect(conflict).toMatchObject({ ok: false, code: "INVALID_ARGUMENTS" });

    const badScheme = await resolveWineImageInput("u1", { imageUrl: "javascript:alert(1)" });
    expect(badScheme).toMatchObject({ ok: false, code: "INVALID_IMAGE" });
  });

  it("treats own image ref as unchanged and resolves another owned wine's ref safely", async () => {
    const selfApiRef = await resolveWineImageInput(
      "u1",
      { imageUrl: "/api/v1/wines/w1/image?v=abc" },
      { currentWineId: "w1" }
    );
    expect(selfApiRef).toEqual({ ok: true, action: "unchanged" });

    const selfWebRef = await resolveWineImageInput(
      "u1",
      { imageUrl: "/api/wine-image/w1?v=abc" },
      { currentWineId: "w1" }
    );
    expect(selfWebRef).toEqual({ ok: true, action: "unchanged" });

    prismaMock.wine.findFirst.mockResolvedValueOnce({ imageUrl: TINY_PNG_DATA_URL });
    const otherOwned = await resolveWineImageInput(
      "u1",
      { imageUrl: "/api/v1/wines/w2/image?v=xyz" },
      { currentWineId: "w1" }
    );
    expect(otherOwned).toMatchObject({ ok: true, action: "set", source: "ref" });
    expect(prismaMock.wine.findFirst).toHaveBeenCalledWith({
      where: { id: "w2", userId: "u1" },
      select: { imageUrl: true },
    });

    prismaMock.wine.findFirst.mockResolvedValueOnce(null);
    const otherUnowned = await resolveWineImageInput(
      "u1",
      { imageUrl: "/api/v1/wines/w_stranger/image" },
      { currentWineId: "w1" }
    );
    expect(otherUnowned).toMatchObject({ ok: false, code: "INVALID_IMAGE" });
  });
});
