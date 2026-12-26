import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { NextResponse } from "next/server";

const { authMock, prismaMock } = vi.hoisted(() => ({
  authMock: vi.fn(),
  prismaMock: {
    wine: {
      findMany: vi.fn(),
      count: vi.fn(),
      create: vi.fn(),
      findFirst: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      delete: vi.fn(),
      deleteMany: vi.fn(),
    },
    cabinet: { findFirst: vi.fn() },
    wineHistory: { create: vi.fn() },
    apiIdempotencyKey: { findUnique: vi.fn(), create: vi.fn() },
    $transaction: vi.fn(),
  },
}));
vi.mock("@/lib/api-auth", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api-auth")>("@/lib/api-auth");
  return { ...actual, authenticateApiKey: (...args: unknown[]) => authMock(...args) };
});
vi.mock("@/lib/db", () => ({ prisma: prismaMock }));

import { GET, POST } from "@/app/api/v1/wines/route";
import { GET as GET_WINE, PUT, DELETE } from "@/app/api/v1/wines/[id]/route";
import { POST as CONSUME_WINE } from "@/app/api/v1/wines/[id]/consume/route";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function req(url: string, init?: any): NextRequest {
  return new NextRequest(url, init);
}

const okUser = { ok: true as const, user: { id: "user_1", email: "u@e.com", tier: "PREMIUM" } };
function unauthorized(status = 401, message = "fail") {
  return {
    ok: false as const,
    response: NextResponse.json({ error: message }, { status }),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.wine.findMany.mockResolvedValue([]);
  prismaMock.wine.count.mockResolvedValue(0);
  prismaMock.wine.updateMany.mockResolvedValue({ count: 0 });
  prismaMock.$transaction.mockImplementation((arr: unknown) => Promise.resolve(arr));
});

describe("/api/v1/wines auth", () => {
  it("401 when authenticateApiKey rejects (missing header)", async () => {
    authMock.mockResolvedValue(unauthorized(401, "Missing or invalid Authorization header. Use: Bearer cd_xxx"));
    const res = await GET(req("http://localhost/api/v1/wines"));
    expect(res.status).toBe(401);
  });

  it("401 when key has invalid format (not cd_)", async () => {
    authMock.mockResolvedValue(unauthorized(401, "Invalid API key format."));
    const res = await GET(req("http://localhost/api/v1/wines", { headers: { Authorization: "Bearer abc_xxx" } }));
    expect(res.status).toBe(401);
  });

  it("401 when key expired", async () => {
    authMock.mockResolvedValue(unauthorized(401, "API key has expired."));
    const res = await GET(req("http://localhost/api/v1/wines", { headers: { Authorization: "Bearer cd_xxx" } }));
    expect(res.status).toBe(401);
    expect((await res.json()).error).toMatch(/expired/i);
  });

  it("403 when tier is FREE/PRO (not PREMIUM)", async () => {
    authMock.mockResolvedValue(unauthorized(403, "API access requires an active Cellar Pro (PREMIUM) subscription."));
    const res = await GET(req("http://localhost/api/v1/wines", { headers: { Authorization: "Bearer cd_xxx" } }));
    expect(res.status).toBe(403);
  });
});

describe("/api/v1/wines GET (PREMIUM)", () => {
  it("returns wines scoped to authenticated user", async () => {
    authMock.mockResolvedValue(okUser);
    prismaMock.wine.findMany.mockResolvedValue([{ id: "w1", name: "Test", addedAt: new Date() }]);
    prismaMock.wine.count.mockResolvedValue(1);
    const res = await GET(req("http://localhost/api/v1/wines"));
    expect(res.status).toBe(200);
    expect(prismaMock.wine.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ userId: "user_1" }) })
    );
    const json = await res.json();
    expect(json.data.total).toBe(1);
  });
});

describe("/api/v1/wines POST", () => {
  it("creates wine with userId scope", async () => {
    authMock.mockResolvedValue(okUser);
    prismaMock.wine.create.mockResolvedValue({ id: "w_new", name: "Pinot", addedAt: new Date() });
    const res = await POST(
      req("http://localhost/api/v1/wines", {
        method: "POST",
        headers: { Authorization: "Bearer cd_xxx", "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Pinot" }),
      })
    );
    expect(res.status).toBe(201);
    expect(prismaMock.wine.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ userId: "user_1", name: "Pinot" }),
      })
    );
  });

  it("400 when name missing", async () => {
    authMock.mockResolvedValue(okUser);
    const res = await POST(
      req("http://localhost/api/v1/wines", {
        method: "POST",
        headers: { Authorization: "Bearer cd_xxx", "Content-Type": "application/json" },
        body: JSON.stringify({}),
      })
    );
    expect(res.status).toBe(400);
  });

  it("400 when the placement falls outside the cabinet grid (orphaned slots never render)", async () => {
    authMock.mockResolvedValue(okUser);
    prismaMock.cabinet.findFirst.mockResolvedValue({ id: "c1", rows: 8, cols: 8, depth: 1 });
    const res = await POST(
      req("http://localhost/api/v1/wines", {
        method: "POST",
        headers: { Authorization: "Bearer cd_xxx", "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Pinot", cabinetId: "c1", row: 8, col: 3 }),
      })
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/Row 8 is outside/);
    expect(prismaMock.wine.create).not.toHaveBeenCalled();
  });

  it("creates a wine on the edge slot of the grid (8×8×1 cabinet)", async () => {
    authMock.mockResolvedValue(okUser);
    prismaMock.cabinet.findFirst.mockResolvedValue({ id: "c1", rows: 8, cols: 8, depth: 1 });
    prismaMock.wine.create.mockResolvedValue({ id: "w_new", name: "Pinot", addedAt: new Date() });
    const res = await POST(
      req("http://localhost/api/v1/wines", {
        method: "POST",
        headers: { Authorization: "Bearer cd_xxx", "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Pinot", cabinetId: "c1", row: 7, col: 7, depth: 0 }),
      })
    );
    expect(res.status).toBe(201);
  });
});

describe("/api/v1/wines/[id] GET", () => {
  it("returns the wine including barcode (fields are read-writable, not write-only)", async () => {
    authMock.mockResolvedValue(okUser);
    prismaMock.wine.findFirst.mockResolvedValue({
      id: "w1",
      name: "Estate",
      winery: "Kanon",
      vintage: null,
      type: "red",
      barcode: "0123456789",
      addedAt: new Date(),
    });
    const res = await GET_WINE(req("http://localhost/api/v1/wines/w1"), {
      params: Promise.resolve({ id: "w1" }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).data.barcode).toBe("0123456789");
  });
});

describe("/api/v1/wines/[id] PUT", () => {
  it("404 when wine not owned (returns 404 'not found')", async () => {
    authMock.mockResolvedValue(okUser);
    prismaMock.wine.findFirst.mockResolvedValue(null);
    const res = await PUT(
      req("http://localhost/api/v1/wines/w_other", {
        method: "PUT",
        body: JSON.stringify({ name: "X" }),
      }),
      { params: Promise.resolve({ id: "w_other" }) }
    );
    expect(res.status).toBe(404);
    expect(prismaMock.wine.update).not.toHaveBeenCalled();
  });

  it("writes AI enrichment fields to the addressed bottle and propagates the same values to duplicates", async () => {
    authMock.mockResolvedValue(okUser);
    prismaMock.wine.findFirst.mockResolvedValue({
      id: "w1",
      userId: "user_1",
      name: "Estate",
      winery: "Kanon",
      vintage: 2019,
    });
    prismaMock.wine.update.mockResolvedValue({ id: "w1" });
    const res = await PUT(
      req("http://localhost/api/v1/wines/w1", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          aiRatings: { rating_ws: 90 },
          tastingNotes: "silky",
          aiEnrichedAt: "2026-09-12T00:00:00.000Z",
        }),
      }),
      { params: Promise.resolve({ id: "w1" }) }
    );
    expect(res.status).toBe(200);
    const coerced = {
      aiRatings: { rating_ws: 90 },
      tastingNotes: "silky",
      aiEnrichedAt: new Date("2026-09-12T00:00:00.000Z"),
    };
    expect(prismaMock.wine.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "w1" },
        data: expect.objectContaining(coerced),
      })
    );
    expect(prismaMock.wine.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ userId: "user_1", id: { not: "w1" } }),
        data: expect.objectContaining(coerced),
      })
    );
  });

  it("clears AI fields on the addressed bottle when the body sends nulls", async () => {
    authMock.mockResolvedValue(okUser);
    prismaMock.wine.findFirst.mockResolvedValue({
      id: "w1",
      userId: "user_1",
      name: "Estate",
      winery: "Kanon",
      vintage: 2019,
    });
    prismaMock.wine.update.mockResolvedValue({ id: "w1" });
    const res = await PUT(
      req("http://localhost/api/v1/wines/w1", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ aiRatings: null, tastingNotes: null }),
      }),
      { params: Promise.resolve({ id: "w1" }) }
    );
    expect(res.status).toBe(200);
    expect(prismaMock.wine.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ aiRatings: null, tastingNotes: null }),
      })
    );
  });

  it("400 when an in-place move targets a slot outside the wine's current cabinet", async () => {
    authMock.mockResolvedValue(okUser);
    prismaMock.wine.findFirst.mockResolvedValue({
      id: "w1",
      userId: "user_1",
      name: "Estate",
      cabinetId: "c1",
    });
    prismaMock.cabinet.findFirst.mockResolvedValue({ id: "c1", rows: 8, cols: 8, depth: 1 });
    const res = await PUT(
      req("http://localhost/api/v1/wines/w1", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ col: 8 }),
      }),
      { params: Promise.resolve({ id: "w1" }) }
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/Column 8 is outside/);
    expect(prismaMock.wine.update).not.toHaveBeenCalled();
  });

  it("400 when moving to a new cabinet with out-of-bounds depth", async () => {
    authMock.mockResolvedValue(okUser);
    prismaMock.wine.findFirst.mockResolvedValue({
      id: "w1",
      userId: "user_1",
      name: "Estate",
      cabinetId: null,
    });
    prismaMock.cabinet.findFirst.mockResolvedValue({ id: "c2", rows: 8, cols: 8, depth: 1 });
    const res = await PUT(
      req("http://localhost/api/v1/wines/w1", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cabinetId: "c2", depth: 1 }),
      }),
      { params: Promise.resolve({ id: "w1" }) }
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/Depth 1 is outside/);
    expect(prismaMock.wine.update).not.toHaveBeenCalled();
  });

  it("allows in-bounds moves and coordinate clears inside a cabinet", async () => {
    authMock.mockResolvedValue(okUser);
    prismaMock.wine.findFirst.mockResolvedValue({
      id: "w1",
      userId: "user_1",
      name: "Estate",
      winery: "Kanon",
      vintage: 2019,
      cabinetId: "c1",
    });
    prismaMock.cabinet.findFirst.mockResolvedValue({ id: "c1", rows: 8, cols: 8, depth: 1 });
    prismaMock.wine.update.mockResolvedValue({ id: "w1" });
    const res = await PUT(
      req("http://localhost/api/v1/wines/w1", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ row: 3, col: null }),
      }),
      { params: Promise.resolve({ id: "w1" }) }
    );
    expect(res.status).toBe(200);
    expect(prismaMock.wine.update).toHaveBeenCalled();
  });
});

describe("/api/v1/wines/[id] DELETE", () => {
  it("403/404 when wine not owned (returns 404 'not found')", async () => {
    authMock.mockResolvedValue(okUser);
    prismaMock.wine.findFirst.mockResolvedValue(null);
    const res = await DELETE(req("http://localhost/api/v1/wines/w_other", { method: "DELETE" }), {
      params: Promise.resolve({ id: "w_other" }),
    });
    expect(res.status).toBe(404);
    expect(prismaMock.wine.delete).not.toHaveBeenCalled();
  });

  it("deletes when owned and writes history", async () => {
    authMock.mockResolvedValue(okUser);
    prismaMock.wine.findFirst.mockResolvedValue({
      id: "w1",
      userId: "user_1",
      name: "X",
      winery: "",
      vintage: null,
      type: "red",
      region: "",
      country: "",
      grapeVariety: "",
      userRating: null,
      price: null,
      imageUrl: "",
      addedAt: new Date(),
    });
    prismaMock.wine.delete.mockResolvedValue({});
    prismaMock.wineHistory.create.mockResolvedValue({});
    const res = await DELETE(req("http://localhost/api/v1/wines/w1", { method: "DELETE" }), {
      params: Promise.resolve({ id: "w1" }),
    });
    expect(res.status).toBe(200);
    expect(prismaMock.wine.delete).toHaveBeenCalledWith({ where: { id: "w1" } });
  });

  it("archives through the shared wine-history store, so the REST row matches the app's removal path", async () => {
    authMock.mockResolvedValue(okUser);
    const addedAt = new Date("2026-01-02T03:04:05.000Z");
    prismaMock.wine.findFirst.mockResolvedValue({
      id: "w1",
      userId: "user_1",
      name: "Estate",
      winery: "Kanon",
      vintage: 2019,
      type: "red",
      region: "WA",
      country: "USA",
      grapeVariety: "Cabernet",
      userRating: 4.5,
      price: 50,
      retailPrice: 60,
      imageUrl: "",
      description: "d",
      foodPairings: "f",
      alcohol: "14%",
      disposition: "ready",
      drinkWindow: "2024-2030",
      aiRatings: { rating_ws: 92 },
      addedAt,
    });
    prismaMock.wine.delete.mockResolvedValue({});
    prismaMock.wineHistory.create.mockResolvedValue({});
    const res = await DELETE(req("http://localhost/api/v1/wines/w1", { method: "DELETE" }), {
      params: Promise.resolve({ id: "w1" }),
    });
    expect(res.status).toBe(200);
    // Same snapshot the removeWine server action writes: fields the inline
    // copy used to omit (consumeRating/consumeNotes) are pinned here so the
    // two removal paths cannot drift apart again.
    expect(prismaMock.wineHistory.create).toHaveBeenCalledWith({
      data: {
        userId: "user_1",
        originalId: "w1",
        name: "Estate",
        winery: "Kanon",
        vintage: 2019,
        type: "red",
        region: "WA",
        country: "USA",
        grapeVariety: "Cabernet",
        rating: 4.5,
        consumeRating: null,
        consumeNotes: "",
        price: 50,
        retailPrice: 60,
        imageUrl: "",
        description: "d",
        foodPairings: "f",
        alcohol: "14%",
        disposition: "ready",
        drinkWindow: "2024-2030",
        aiRatings: { rating_ws: 92 },
        addedAt,
        reason: "api_delete",
      },
    });
  });
});

describe("POST /api/v1/wines/:id/consume backdating", () => {
  it("records backdated consumedAt timestamp in WineHistory and rejects future dates", async () => {
    authMock.mockResolvedValue(okUser);
    prismaMock.$transaction.mockImplementation(async (arg: unknown) =>
      typeof arg === "function" ? arg(prismaMock) : Promise.all(arg as Promise<unknown>[])
    );
    const addedAt = new Date("2025-01-01T00:00:00Z");
    prismaMock.wine.findFirst.mockResolvedValue({
      id: "w1",
      userId: "user_1",
      name: "Estate",
      winery: "Kanon",
      vintage: 2019,
      type: "red",
      sparkling: false,
      bottleSize: "standard",
      region: "WA",
      country: "USA",
      grapeVariety: "Cabernet",
      userRating: 4.5,
      price: 50,
      retailPrice: 60,
      imageUrl: "",
      notes: "",
      description: "d",
      foodPairings: "f",
      alcohol: "14%",
      disposition: "D",
      drinkWindow: "2024-2030",
      aiRatings: null,
      cabinetId: null,
      row: null,
      col: null,
      depth: 0,
      orientation: null,
      addedAt,
    });
    prismaMock.wine.deleteMany.mockResolvedValue({ count: 1 });
    prismaMock.wineHistory.create.mockImplementation(async ({ data }: { data: { removedAt?: Date } }) => ({
      id: "hist_backdated",
      removedAt: data.removedAt ?? new Date(),
    }));

    // Future date rejected before any delete
    const futureRes = await CONSUME_WINE(
      req("http://localhost/api/v1/wines/w1/consume", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "drank", consumedAt: "2099-05-01" }),
      }),
      { params: Promise.resolve({ id: "w1" }) }
    );
    expect(futureRes.status).toBe(400);
    expect(prismaMock.wine.deleteMany).not.toHaveBeenCalled();

    // Past date accepted and stored on WineHistory.removedAt
    const okRes = await CONSUME_WINE(
      req("http://localhost/api/v1/wines/w1/consume", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          reason: "drank",
          rating: 4.5,
          notes: "Drank last week",
          consumedAt: "2026-12-18",
        }),
      }),
      { params: Promise.resolve({ id: "w1" }) }
    );
    expect(okRes.status).toBe(200);
    const json = await okRes.json();
    expect(json.data.removedAt).toBe("2026-12-18T12:00:00.000Z");
    expect(prismaMock.wineHistory.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        reason: "drank",
        consumeRating: 4.5,
        consumeNotes: "Drank last week",
        removedAt: new Date("2026-12-18T12:00:00.000Z"),
      }),
    });
  });
});

describe("REST API v1 inline image storage when editing metadata", () => {
  const TINY_PNG_B64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_B64}`;

  it("stores a normalized image alongside metadata edits in PUT /api/v1/wines/:id and propagates it", async () => {
    authMock.mockResolvedValue(okUser);
    prismaMock.wine.findFirst.mockResolvedValue({
      id: "w1",
      userId: "user_1",
      name: "Estate",
      winery: "Kanon",
      vintage: 2019,
      imageUrl: "",
    });
    prismaMock.wine.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      id: "w1",
      name: "Estate",
      winery: "Kanon",
      vintage: 2019,
      type: "red",
      region: "Stellenbosch",
      country: "South Africa",
      grapeVariety: "",
      barcode: "",
      userRating: null,
      price: null,
      retailPrice: null,
      purchaseDate: "",
      drinkBy: "",
      notes: "",
      description: "",
      foodPairings: "",
      alcohol: "",
      disposition: "",
      drinkWindow: "",
      tags: [],
      tastingNotes: null,
      aiRatings: null,
      cabinetId: null,
      row: null,
      col: null,
      depth: 0,
      zone: "",
      addedAt: new Date(),
      updatedAt: new Date(),
      ...data,
    }));

    const res = await PUT(
      req("http://localhost/api/v1/wines/w1", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          region: "Stellenbosch",
          imageBase64: TINY_PNG_B64,
          imageMimeType: "image/png",
        }),
      }),
      { params: Promise.resolve({ id: "w1" }) }
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data.hasImage).toBe(true);
    expect(json.data.imageUrl).toMatch(/^\/api\/v1\/wines\/w1\/image\?v=/);
    expect(prismaMock.wine.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          region: "Stellenbosch",
          imageUrl: expect.stringMatching(/^data:image\/png;base64,/),
        }),
      })
    );
    expect(prismaMock.wine.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          region: "Stellenbosch",
          imageUrl: expect.stringMatching(/^data:image\/png;base64,/),
        }),
      })
    );
  });

  it("preserves stored image when PUT receives the wine's own /api/v1/wines/:id/image ref back", async () => {
    authMock.mockResolvedValue(okUser);
    prismaMock.wine.findFirst.mockResolvedValue({
      id: "w1",
      userId: "user_1",
      name: "Estate",
      winery: "Kanon",
      vintage: 2019,
      imageUrl: TINY_PNG_DATA_URL,
    });
    prismaMock.wine.update.mockResolvedValue({
      id: "w1",
      name: "Estate",
      winery: "Kanon",
      vintage: 2019,
      notes: "Updated note",
      imageUrl: TINY_PNG_DATA_URL,
      addedAt: new Date(),
      updatedAt: new Date(),
    });

    const res = await PUT(
      req("http://localhost/api/v1/wines/w1", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          notes: "Updated note",
          imageUrl: "/api/v1/wines/w1/image?v=abc",
        }),
      }),
      { params: Promise.resolve({ id: "w1" }) }
    );
    expect(res.status).toBe(200);
    const updateArg = prismaMock.wine.update.mock.calls[0][0].data as Record<string, unknown>;
    expect(updateArg.notes).toBe("Updated note");
    expect(updateArg).not.toHaveProperty("imageUrl");
    expect(prismaMock.wine.updateMany).not.toHaveBeenCalled();
  });

  it("rejects SVG data URLs in PUT /api/v1/wines/:id without writing any metadata", async () => {
    authMock.mockResolvedValue(okUser);
    prismaMock.wine.findFirst.mockResolvedValue({
      id: "w1",
      userId: "user_1",
      name: "Estate",
      winery: "Kanon",
      vintage: 2019,
    });

    const res = await PUT(
      req("http://localhost/api/v1/wines/w1", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          region: "New Region",
          imageUrl: "data:image/svg+xml;base64,PHN2Zy8+",
        }),
      }),
      { params: Promise.resolve({ id: "w1" }) }
    );
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("INVALID_IMAGE");
    expect(prismaMock.wine.update).not.toHaveBeenCalled();
  });

  it("GET /api/v1/wines/:id returns short route ref by default and raw data URL with ?includeImageData=true", async () => {
    authMock.mockResolvedValue(okUser);
    prismaMock.wine.findFirst.mockResolvedValue({
      id: "w1",
      name: "Estate",
      winery: "Kanon",
      vintage: 2019,
      type: "red",
      imageUrl: TINY_PNG_DATA_URL,
      addedAt: new Date(),
      updatedAt: new Date(),
    });

    const defaultRes = await GET_WINE(req("http://localhost/api/v1/wines/w1"), {
      params: Promise.resolve({ id: "w1" }),
    });
    const defaultJson = await defaultRes.json();
    expect(defaultJson.data.hasImage).toBe(true);
    expect(defaultJson.data.imageUrl).toMatch(/^\/api\/v1\/wines\/w1\/image\?v=/);

    const rawRes = await GET_WINE(
      req("http://localhost/api/v1/wines/w1?includeImageData=true"),
      { params: Promise.resolve({ id: "w1" }) }
    );
    const rawJson = await rawRes.json();
    expect(rawJson.data.imageUrl).toBe(TINY_PNG_DATA_URL);
  });
});
