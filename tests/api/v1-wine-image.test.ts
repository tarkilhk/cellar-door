import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest, NextResponse } from "next/server";

const { authMock, prismaMock, idemStore } = vi.hoisted(() => ({
  authMock: vi.fn(),
  idemStore: new Map<string, { statusCode: number; response: unknown; requestHash: string }>(),
  prismaMock: {
    wine: {
      findFirst: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    wineHistory: {
      findFirst: vi.fn(),
    },
    apiIdempotencyKey: {
      findUnique: vi.fn(),
      create: vi.fn(),
    },
    $transaction: vi.fn(),
  },
}));

vi.mock("@/lib/api-auth", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api-auth")>("@/lib/api-auth");
  return { ...actual, authenticateApiKey: (...args: unknown[]) => authMock(...args) };
});
vi.mock("@/lib/db", () => ({ prisma: prismaMock }));

import { GET, PUT, DELETE } from "@/app/api/v1/wines/[id]/image/route";

const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const TINY_PNG_BYTES = Buffer.from(TINY_PNG_B64, "base64");
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_B64}`;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function req(url: string, init?: any): NextRequest {
  return new NextRequest(url, init);
}

const okUser = {
  ok: true as const,
  user: {
    id: "user_1",
    email: "u@e.com",
    tier: "PREMIUM",
    keyId: "k1",
    scopes: ["read", "inventory:write"],
    mcpEnabled: false,
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  idemStore.clear();
  prismaMock.wine.updateMany.mockResolvedValue({ count: 0 });
  prismaMock.apiIdempotencyKey.findUnique.mockImplementation(
    async ({ where }: { where: { userId_key_method_path: { userId: string; key: string; method: string; path: string } } }) => {
      const k = where.userId_key_method_path;
      return idemStore.get(`${k.userId}:${k.key}:${k.method}:${k.path}`) ?? null;
    }
  );
  prismaMock.apiIdempotencyKey.create.mockImplementation(
    async ({ data }: { data: { userId: string; key: string; method: string; path: string; statusCode: number; response: unknown; requestHash: string } }) => {
      idemStore.set(`${data.userId}:${data.key}:${data.method}:${data.path}`, {
        statusCode: data.statusCode,
        response: data.response,
        requestHash: data.requestHash,
      });
      return data;
    }
  );
  prismaMock.$transaction.mockImplementation(async (arg: unknown) =>
    typeof arg === "function" ? arg(prismaMock) : Promise.all(arg as Promise<unknown>[])
  );
});

describe("GET /api/v1/wines/:id/image", () => {
  it("returns 401 when unauthenticated", async () => {
    authMock.mockResolvedValue({
      ok: false as const,
      response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    });
    const res = await GET(req("http://localhost/api/v1/wines/w1/image"), {
      params: Promise.resolve({ id: "w1" }),
    });
    expect(res.status).toBe(401);
  });

  it("serves stored raster bytes with security headers", async () => {
    authMock.mockResolvedValue(okUser);
    prismaMock.wine.findFirst.mockResolvedValue({ id: "w1", imageUrl: TINY_PNG_DATA_URL });
    const res = await GET(req("http://localhost/api/v1/wines/w1/image?v=123"), {
      params: Promise.resolve({ id: "w1" }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toContain("immutable");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'");
    expect(Buffer.from(await res.arrayBuffer())).toEqual(TINY_PNG_BYTES);
  });

  it("returns 404 when wine has no stored image", async () => {
    authMock.mockResolvedValue(okUser);
    prismaMock.wine.findFirst.mockResolvedValue({ id: "w1", imageUrl: "" });
    const res = await GET(req("http://localhost/api/v1/wines/w1/image"), {
      params: Promise.resolve({ id: "w1" }),
    });
    expect(res.status).toBe(404);
  });

  it("redirects legacy external https image URLs", async () => {
    authMock.mockResolvedValue(okUser);
    prismaMock.wine.findFirst.mockResolvedValue({
      id: "w1",
      imageUrl: "https://cdn.example.com/label.jpg",
    });
    const res = await GET(req("http://localhost/api/v1/wines/w1/image"), {
      params: Promise.resolve({ id: "w1" }),
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://cdn.example.com/label.jpg");
  });
});

describe("PUT /api/v1/wines/:id/image", () => {
  const existingWine = {
    id: "w1",
    userId: "user_1",
    name: "Estate Cabernet",
    winery: "Kanon",
    vintage: 2019,
    imageUrl: "",
    updatedAt: new Date("2026-10-01T00:00:00.000Z"),
  };

  it("stores raw binary image/* upload and propagates to siblings", async () => {
    authMock.mockResolvedValue(okUser);
    prismaMock.wine.findFirst.mockResolvedValue(existingWine);
    prismaMock.wine.update.mockImplementation(async ({ data }: { data: { imageUrl: string } }) => ({
      ...existingWine,
      imageUrl: data.imageUrl,
      updatedAt: new Date("2026-10-02T00:00:00.000Z"),
    }));

    const res = await PUT(
      req("http://localhost/api/v1/wines/w1/image", {
        method: "PUT",
        headers: { "Content-Type": "image/png" },
        body: TINY_PNG_BYTES,
      }),
      { params: Promise.resolve({ id: "w1" }) }
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data.hasImage).toBe(true);
    expect(json.data.imageUrl).toMatch(/^\/api\/v1\/wines\/w1\/image\?v=/);
    expect(json.data.contentType).toBe("image/png");
    expect(json.data.width).toBe(1);
    expect(prismaMock.wine.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "w1" },
        data: { imageUrl: expect.stringMatching(/^data:image\/png;base64,/) },
      })
    );
    expect(prismaMock.wine.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { imageUrl: expect.stringMatching(/^data:image\/png;base64,/) },
      })
    );
  });

  it("stores multipart/form-data upload and respects propagateToSiblings=false", async () => {
    authMock.mockResolvedValue(okUser);
    prismaMock.wine.findFirst.mockResolvedValue(existingWine);
    prismaMock.wine.update.mockImplementation(async ({ data }: { data: { imageUrl: string } }) => ({
      ...existingWine,
      imageUrl: data.imageUrl,
      updatedAt: new Date("2026-10-02T00:00:00.000Z"),
    }));

    const form = new FormData();
    form.append("file", new File([TINY_PNG_BYTES], "label.png", { type: "image/png" }));
    form.append("propagateToSiblings", "false");

    const res = await PUT(
      req("http://localhost/api/v1/wines/w1/image", {
        method: "PUT",
        body: form,
      }),
      { params: Promise.resolve({ id: "w1" }) }
    );
    expect(res.status).toBe(200);
    expect(prismaMock.wine.update).toHaveBeenCalledTimes(1);
    expect(prismaMock.wine.updateMany).not.toHaveBeenCalled();
  });

  it("stores JSON imageBase64, enforces Idempotency-Key replay/conflict, and rejects stale expectedUpdatedAt", async () => {
    authMock.mockResolvedValue(okUser);
    prismaMock.wine.findFirst.mockResolvedValue(existingWine);
    prismaMock.wine.update.mockImplementation(async ({ data }: { data: { imageUrl: string } }) => ({
      ...existingWine,
      imageUrl: data.imageUrl,
      updatedAt: new Date("2026-10-02T00:00:00.000Z"),
    }));

    // Stale expectedUpdatedAt -> 409 STALE_STATE
    const staleRes = await PUT(
      req("http://localhost/api/v1/wines/w1/image", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          imageBase64: TINY_PNG_B64,
          expectedUpdatedAt: "2020-01-01T00:00:00.000Z",
        }),
      }),
      { params: Promise.resolve({ id: "w1" }) }
    );
    expect(staleRes.status).toBe(409);
    expect((await staleRes.json()).code).toBe("STALE_STATE");
    expect(prismaMock.wine.update).not.toHaveBeenCalled();

    // Fresh upload with Idempotency-Key
    const first = await PUT(
      req("http://localhost/api/v1/wines/w1/image", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": "img-key-1",
        },
        body: JSON.stringify({
          imageBase64: TINY_PNG_B64,
          imageMimeType: "image/png",
          expectedUpdatedAt: existingWine.updatedAt.toISOString(),
        }),
      }),
      { params: Promise.resolve({ id: "w1" }) }
    );
    expect(first.status).toBe(200);
    expect(prismaMock.wine.update).toHaveBeenCalledTimes(1);

    // Identical replay returns cached result without touching DB again
    const replay = await PUT(
      req("http://localhost/api/v1/wines/w1/image", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": "img-key-1",
        },
        body: JSON.stringify({
          imageBase64: TINY_PNG_B64,
          imageMimeType: "image/png",
          expectedUpdatedAt: existingWine.updatedAt.toISOString(),
        }),
      }),
      { params: Promise.resolve({ id: "w1" }) }
    );
    expect(replay.status).toBe(200);
    expect(prismaMock.wine.update).toHaveBeenCalledTimes(1);

    // Different payload with same Idempotency-Key -> 409 IDEMPOTENCY_CONFLICT
    const conflict = await PUT(
      req("http://localhost/api/v1/wines/w1/image", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": "img-key-1",
        },
        body: JSON.stringify({ imageUrl: null }),
      }),
      { params: Promise.resolve({ id: "w1" }) }
    );
    expect(conflict.status).toBe(409);
    expect((await conflict.json()).code).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("rejects SVG uploads without touching DB", async () => {
    authMock.mockResolvedValue(okUser);
    const res = await PUT(
      req("http://localhost/api/v1/wines/w1/image", {
        method: "PUT",
        headers: { "Content-Type": "image/svg+xml" },
        body: "<svg xmlns='http://www.w3.org/2000/svg'/>",
      }),
      { params: Promise.resolve({ id: "w1" }) }
    );
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("INVALID_IMAGE");
    expect(prismaMock.wine.update).not.toHaveBeenCalled();
  });
});

describe("DELETE /api/v1/wines/:id/image", () => {
  it("clears the stored image and propagates to siblings", async () => {
    authMock.mockResolvedValue(okUser);
    prismaMock.wine.findFirst.mockResolvedValue({
      id: "w1",
      userId: "user_1",
      name: "Estate Cabernet",
      winery: "Kanon",
      vintage: 2019,
      imageUrl: TINY_PNG_DATA_URL,
      updatedAt: new Date("2026-10-01T00:00:00.000Z"),
    });
    prismaMock.wine.update.mockResolvedValue({
      id: "w1",
      imageUrl: "",
      updatedAt: new Date("2026-10-02T00:00:00.000Z"),
    });

    const res = await DELETE(req("http://localhost/api/v1/wines/w1/image", { method: "DELETE" }), {
      params: Promise.resolve({ id: "w1" }),
    });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data).toMatchObject({ wineId: "w1", hasImage: false, imageUrl: "" });
    expect(prismaMock.wine.update).toHaveBeenCalledWith({
      where: { id: "w1" },
      data: { imageUrl: "" },
    });
    expect(prismaMock.wine.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { imageUrl: "" } })
    );
  });
});
