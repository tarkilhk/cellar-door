import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Tests for `@/server/actions/ai` — the wrapAI gate, refund-on-failure
 * path, and barcode lookup cache flow.
 *
 * Heavy mocking: we stub tier-check, auth-guard, the AI provider, and
 * the demo helper so each test deterministically exercises one branch.
 */

process.env.DATABASE_URL = "postgresql://stub";

// ─── Spy fns ──────────────────────────────────────────────────────────

const isDemoRequestSpy = vi.fn().mockResolvedValue(false);
const getAuthenticatedUserIdSpy = vi.fn().mockResolvedValue(null as string | null);
const resolveServerUserIdSpy = vi.fn();
const requireFeatureSpy = vi.fn().mockResolvedValue("PRO");
const reserveAiCreditsSpy = vi.fn();
const refundOnFailureSpy = vi.fn().mockResolvedValue(undefined);
const getAiCreditsRemainingSpy = vi.fn().mockResolvedValue({
  used: 0,
  limit: 300,
  remaining: 300,
  extraCredits: 0,
  tier: "PRO",
});
const searchWineSpy = vi.fn();
const enrichWineSpy = vi.fn();
const fetchWineImageSpy = vi.fn();
const isAIAvailableSpy = vi.fn().mockResolvedValue(true);
const isTextAIAvailableSpy = vi.fn().mockResolvedValue(true);
const barcodeFindUniqueSpy = vi.fn();
const barcodeCreateSpy = vi.fn().mockResolvedValue({});
const wineMetadataFindFirstSpy = vi.fn().mockResolvedValue(null);
const saveWineMetadataSpy = vi.fn().mockResolvedValue(undefined);
const saveWineMetadataImageSpy = vi.fn().mockResolvedValue(undefined);
const getEnrichmentCacheSpy = vi.fn().mockResolvedValue(null);
const setEnrichmentCacheSpy = vi.fn().mockResolvedValue(undefined);

class MockTierError extends Error {
  code: string;
  requiredTier: string;
  constructor(code: string, requiredTier: string, message: string) {
    super(message);
    this.code = code;
    this.requiredTier = requiredTier;
    this.name = "TierError";
  }
}

// Mock Sentry so the per-test `vi.resetModules()` re-import (below) doesn't pull
// in the heavy real @sentry/nextjs module tree each time — that re-import under
// parallel load occasionally blew past the 5s test timeout.
vi.mock("@sentry/nextjs", () => ({
  captureMessage: vi.fn(),
  captureException: vi.fn(),
}));

vi.mock("@/lib/demo", () => ({
  isDemoRequest: () => isDemoRequestSpy(),
  DEMO_COOKIE: "demo_mode",
  assertNotDemo: vi.fn(),
}));

vi.mock("@/server/auth-guard", () => ({
  getAuthenticatedUserId: () => getAuthenticatedUserIdSpy(),
  resolveServerUserId: (...a: unknown[]) => resolveServerUserIdSpy(...a),
}));

vi.mock("@/server/tier-check", () => ({
  requireFeature: (...a: unknown[]) => requireFeatureSpy(...a),
  reserveAiCredits: (...a: unknown[]) => reserveAiCreditsSpy(...a),
  getAiCreditsRemaining: (...a: unknown[]) => getAiCreditsRemainingSpy(...a),
  TierError: MockTierError,
}));

vi.mock("@/lib/ai", () => ({
  getAIProvider: () => ({
    searchWine: (...a: unknown[]) => searchWineSpy(...a),
    enrichWine: (...a: unknown[]) => enrichWineSpy(...a),
    fetchWineImage: (...a: unknown[]) => fetchWineImageSpy(...a),
  }),
  isAIAvailable: () => isAIAvailableSpy(),
  isTextAIAvailable: () => isTextAIAvailableSpy(),
}));

vi.mock("@/lib/ai/mock", () => ({
  MockAIProvider: class {
    searchWine = (...a: unknown[]) => searchWineSpy(...a);
    enrichWine = (...a: unknown[]) => enrichWineSpy(...a);
    fetchWineImage = (...a: unknown[]) => fetchWineImageSpy(...a);
  },
}));

vi.mock("@/lib/ai/cache", () => ({
  getEnrichmentCache: (...a: unknown[]) => getEnrichmentCacheSpy(...a),
  setEnrichmentCache: (...a: unknown[]) => setEnrichmentCacheSpy(...a),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    barcodeCache: {
      findUnique: (...a: unknown[]) => barcodeFindUniqueSpy(...a),
      create: (...a: unknown[]) => barcodeCreateSpy(...a),
    },
    wineMetadata: {
      findFirst: (...a: unknown[]) => wineMetadataFindFirstSpy(...a),
    },
  },
}));

vi.mock("@/server/wine-metadata-store", () => ({
  saveWineMetadata: (...a: unknown[]) => saveWineMetadataSpy(...a),
  saveWineMetadataImage: (...a: unknown[]) => saveWineMetadataImageSpy(...a),
}));

// ─── Defaults ─────────────────────────────────────────────────────────

beforeEach(() => {
  vi.clearAllMocks();
  // Reset module registry so each test re-imports `@/server/actions/ai` with
  // EMPTY module-level caches (wineIdCache + inflightRequests dedup map). Those
  // caches are correct production behavior, but without this a query/barcode
  // used by an earlier test is served from cache in later tests — the gate
  // (requireFeature/reserveAiCredits) is skipped, so the spies show 0 calls.
  // vi.mock factories are hoisted and survive resetModules, so the spies below
  // still intercept after the fresh import.
  vi.resetModules();
  isDemoRequestSpy.mockResolvedValue(false);
  getAuthenticatedUserIdSpy.mockResolvedValue(null);
  resolveServerUserIdSpy.mockReset();
  requireFeatureSpy.mockResolvedValue("PRO");
  isAIAvailableSpy.mockResolvedValue(true);
  isTextAIAvailableSpy.mockResolvedValue(true);
  searchWineSpy.mockResolvedValue({ name: "Chateau X", winery: "Wx" });
  enrichWineSpy.mockResolvedValue({
    description: "Rich Cabernet",
    foodPairings: "Grilled steak",
    pairingNotes: "",
    estimatedPrice: 65,
    priceRange: { low: 50, high: 80 },
    disposition: "D",
    drinkBy: "2030",
    drinkWindow: "2025-2030",
    ratings: { rating_ws: 92 },
    confidence: "high",
  });
  fetchWineImageSpy.mockResolvedValue({
    imageUrl: "data:image/jpeg;base64,abc",
    source: "google",
  });
  getEnrichmentCacheSpy.mockResolvedValue(null);
  setEnrichmentCacheSpy.mockResolvedValue(undefined);
  wineMetadataFindFirstSpy.mockResolvedValue(null);
  reserveAiCreditsSpy.mockResolvedValue({
    ok: true,
    tier: "PRO",
    remaining: 299,
    chargedMonthly: 1,
    chargedExtra: 0,
    refundOnFailure: refundOnFailureSpy,
  });
  refundOnFailureSpy.mockResolvedValue(undefined);
  barcodeFindUniqueSpy.mockResolvedValue(null);
  // Suppress noisy console.error from wrapAI:
  vi.spyOn(console, "error").mockImplementation(() => {});
});

// ─── Tests ────────────────────────────────────────────────────────────

describe("aiSearchWine — gate building", () => {
  it("cookie auth path: gate built from verified userId, not client param", async () => {
    getAuthenticatedUserIdSpy.mockResolvedValue("verified-uid");
    const { aiSearchWine } = await import("@/server/actions/ai");
    const result = await aiSearchWine("Bordeaux", "client-uid");
    expect(result.success).toBe(true);
    // requireFeature should have been called with the verified id, NOT client-uid.
    expect(requireFeatureSpy).toHaveBeenCalledWith("verified-uid", "barcodeAiLookup");
    expect(reserveAiCreditsSpy).toHaveBeenCalledWith("verified-uid", "auto_fill", 1);
  });

  it("cookie missing → Unauthorized even with a client id (no fallback)", async () => {
    getAuthenticatedUserIdSpy.mockResolvedValue(null);
    const { aiSearchWine } = await import("@/server/actions/ai");
    const result = await aiSearchWine("Bordeaux", "victim-uid");
    expect(result).toMatchObject({ success: false, error: "Unauthorized" });
    expect(requireFeatureSpy).not.toHaveBeenCalled();
    expect(reserveAiCreditsSpy).not.toHaveBeenCalled();
    expect(searchWineSpy).not.toHaveBeenCalled();
  });

  it("anonymous (no cookie + no client) → success:false Unauthorized", async () => {
    getAuthenticatedUserIdSpy.mockResolvedValue(null);
    const { aiSearchWine } = await import("@/server/actions/ai");
    const result = await aiSearchWine("Bordeaux", undefined);
    expect(result).toMatchObject({ success: false, error: "Unauthorized" });
    expect(requireFeatureSpy).not.toHaveBeenCalled();
    expect(reserveAiCreditsSpy).not.toHaveBeenCalled();
  });

  it("demo mode: skips gate entirely, uses provider mock", async () => {
    isDemoRequestSpy.mockResolvedValue(true);
    const { aiSearchWine } = await import("@/server/actions/ai");
    const result = await aiSearchWine("Bordeaux", undefined);
    expect(result.success).toBe(true);
    expect(getAuthenticatedUserIdSpy).not.toHaveBeenCalled();
    expect(requireFeatureSpy).not.toHaveBeenCalled();
    expect(reserveAiCreditsSpy).not.toHaveBeenCalled();
  });
});

describe("aiSearchWine — refund flow", () => {
  it("AI throws → refundOnFailure called, error returned", async () => {
    getAuthenticatedUserIdSpy.mockResolvedValue("u1");
    searchWineSpy.mockRejectedValueOnce(new Error("Gemini timed out"));
    const { aiSearchWine } = await import("@/server/actions/ai");
    const result = await aiSearchWine("Bordeaux");
    expect(result.success).toBe(false);
    expect(refundOnFailureSpy).toHaveBeenCalledTimes(1);
  });

  it("AI throws + refund itself fails → original error still returned, no crash", async () => {
    getAuthenticatedUserIdSpy.mockResolvedValue("u1");
    searchWineSpy.mockRejectedValueOnce(new Error("Gemini timed out"));
    refundOnFailureSpy.mockRejectedValueOnce(new Error("refund DB write failed"));
    const { aiSearchWine } = await import("@/server/actions/ai");
    const result = await aiSearchWine("Bordeaux");
    expect(result.success).toBe(false);
    if (!result.success) {
      // Should NOT be the refund error message — original AI failure surfaces.
      expect(result.error).not.toBe("refund DB write failed");
    }
  });

  it("TierError(CREDITS_EXHAUSTED) from reservation → returns code:CREDITS_EXHAUSTED", async () => {
    getAuthenticatedUserIdSpy.mockResolvedValue("u1");
    reserveAiCreditsSpy.mockResolvedValueOnce({
      ok: false,
      reason: "CREDITS_EXHAUSTED",
      remaining: 0,
      tier: "PRO",
      message: "Out of credits",
    });
    const { aiSearchWine } = await import("@/server/actions/ai");
    const result = await aiSearchWine("Bordeaux");
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.code).toBe("CREDITS_EXHAUSTED");
    }
    // AI provider should NOT have been called.
    expect(searchWineSpy).not.toHaveBeenCalled();
    // refund should NOT be called — reservation was never made.
    expect(refundOnFailureSpy).not.toHaveBeenCalled();
  });

  it("requireFeature throws UPGRADE_REQUIRED → code surfaces, no AI call, no refund", async () => {
    getAuthenticatedUserIdSpy.mockResolvedValue("u1");
    requireFeatureSpy.mockRejectedValueOnce(
      new MockTierError("UPGRADE_REQUIRED", "PRO", "Upgrade")
    );
    const { aiSearchWine } = await import("@/server/actions/ai");
    const result = await aiSearchWine("Bordeaux");
    expect(result.success).toBe(false);
    if (!result.success) expect(result.code).toBe("UPGRADE_REQUIRED");
    expect(searchWineSpy).not.toHaveBeenCalled();
    expect(refundOnFailureSpy).not.toHaveBeenCalled();
  });
});

describe("aiBarcodeLookup", () => {
  it("cache hit: returns cached data, no reservation, no AI call", async () => {
    barcodeFindUniqueSpy.mockResolvedValueOnce({
      barcode: "0123456789012",
      data: { name: "Cached Wine", winery: "CW" },
    });
    const { aiBarcodeLookup } = await import("@/server/actions/ai");
    const result = await aiBarcodeLookup("0123456789012", "u1");
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).toMatchObject({ name: "Cached Wine" });
    }
    expect(reserveAiCreditsSpy).not.toHaveBeenCalled();
    expect(searchWineSpy).not.toHaveBeenCalled();
    expect(requireFeatureSpy).not.toHaveBeenCalled();
  });

  it("verified userId beats client-supplied id for the gate", async () => {
    barcodeFindUniqueSpy.mockResolvedValueOnce(null);
    getAuthenticatedUserIdSpy.mockResolvedValue("verified");
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new Error("OFF down"));
    const { aiBarcodeLookup } = await import("@/server/actions/ai");
    await aiBarcodeLookup("9990000000001", "client-spoof");
    expect(reserveAiCreditsSpy).toHaveBeenCalledWith("verified", "auto_fill", 1);
  });

  it("anonymous (no cookie + no client) → Unauthorized, no AI call", async () => {
    barcodeFindUniqueSpy.mockResolvedValueOnce(null);
    getAuthenticatedUserIdSpy.mockResolvedValue(null);
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new Error("OFF down"));
    const { aiBarcodeLookup } = await import("@/server/actions/ai");
    const result = await aiBarcodeLookup("8880000000002", undefined);
    expect(result).toMatchObject({ success: false, error: "Unauthorized" });
    expect(searchWineSpy).not.toHaveBeenCalled();
  });

  it("cache miss + Open Food Facts fails → AI fallback builds gate, reserves credits", async () => {
    barcodeFindUniqueSpy.mockResolvedValueOnce(null);
    getAuthenticatedUserIdSpy.mockResolvedValue("u1");
    // Stub global fetch so the OFF call cleanly fails to "no wine".
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValueOnce(new Error("OFF down"));
    const { aiBarcodeLookup } = await import("@/server/actions/ai");
    const result = await aiBarcodeLookup("0123456789012", "u1");
    expect(result.success).toBe(true);
    expect(requireFeatureSpy).toHaveBeenCalledWith("u1", "barcodeAiLookup");
    expect(reserveAiCreditsSpy).toHaveBeenCalledWith("u1", "auto_fill", 1);
    expect(searchWineSpy).toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("rejects an implausible barcode before any cache/fetch/AI", async () => {
    const { aiBarcodeLookup } = await import("@/server/actions/ai");
    const result = await aiBarcodeLookup("../etc/passwd", "u1");
    expect(result).toMatchObject({ success: false, error: "Invalid barcode" });
    expect(barcodeFindUniqueSpy).not.toHaveBeenCalled();
    expect(searchWineSpy).not.toHaveBeenCalled();
  });
});

describe("security: no client-supplied identity (2026-09-10)", () => {
  it("a spoofed client id can't read another user's cached result", async () => {
    const { aiSearchWine } = await import("@/server/actions/ai");
    getAuthenticatedUserIdSpy.mockResolvedValue("victim");
    await aiSearchWine("Rare Query", "victim");
    expect(searchWineSpy).toHaveBeenCalledTimes(1);

    getAuthenticatedUserIdSpy.mockResolvedValue("attacker");
    await aiSearchWine("Rare Query", "victim");
    // The cache is scoped to the verified caller, so the attacker misses the
    // victim's cached result and is gated (and charged) as themselves.
    expect(searchWineSpy).toHaveBeenCalledTimes(2);
    expect(requireFeatureSpy).toHaveBeenLastCalledWith("attacker", "barcodeAiLookup");
  });

  it("getCreditsRemaining reports the verified caller, not the id passed in", async () => {
    resolveServerUserIdSpy.mockResolvedValue("verified");
    const { getCreditsRemaining } = await import("@/server/actions/ai");
    await getCreditsRemaining("victim");
    expect(resolveServerUserIdSpy).toHaveBeenCalledWith("victim");
    expect(getAiCreditsRemainingSpy).toHaveBeenCalledWith("verified");
  });

  it("getCreditsRemaining rejects without a session", async () => {
    resolveServerUserIdSpy.mockRejectedValue(new Error("Unauthorized"));
    const { getCreditsRemaining } = await import("@/server/actions/ai");
    await expect(getCreditsRemaining("victim")).rejects.toThrow("Unauthorized");
    expect(getAiCreditsRemainingSpy).not.toHaveBeenCalled();
  });
});

const SAMPLE_WINE = {
  name: "Cabernet Sauvignon",
  winery: "Ridge",
  vintage: 2019,
  type: "red" as const,
  region: "Napa Valley",
  country: "USA",
  grapeVariety: "Cabernet Sauvignon",
};

describe("aiEnrichWine — provider availability & cache safety", () => {
  it("fails with AI_NOT_CONFIGURED when no real text provider is configured (no mock fallback, no cache write)", async () => {
    getAuthenticatedUserIdSpy.mockResolvedValue("u1");
    isTextAIAvailableSpy.mockResolvedValue(false);
    isAIAvailableSpy.mockResolvedValue(false);
    const { aiEnrichWine } = await import("@/server/actions/ai");

    const result = await aiEnrichWine(SAMPLE_WINE);

    expect(result).toMatchObject({
      success: false,
      code: "AI_NOT_CONFIGURED",
    });
    expect(getEnrichmentCacheSpy).not.toHaveBeenCalled();
    expect(reserveAiCreditsSpy).not.toHaveBeenCalled();
    expect(enrichWineSpy).not.toHaveBeenCalled();
    expect(setEnrichmentCacheSpy).not.toHaveBeenCalled();
  });

  it("rejects unauthenticated callers before revealing AI configuration state", async () => {
    getAuthenticatedUserIdSpy.mockResolvedValue(null);
    isTextAIAvailableSpy.mockResolvedValue(false);
    const { aiEnrichWine } = await import("@/server/actions/ai");

    const result = await aiEnrichWine(SAMPLE_WINE);

    expect(result).toEqual({ success: false, error: "Unauthorized" });
    expect(isTextAIAvailableSpy).not.toHaveBeenCalled();
  });

  it("demo mode returns mock enrichment without touching the shared WineMetadata cache", async () => {
    isDemoRequestSpy.mockResolvedValue(true);
    isTextAIAvailableSpy.mockResolvedValue(true);
    isAIAvailableSpy.mockResolvedValue(true);
    const { aiEnrichWine } = await import("@/server/actions/ai");

    const result = await aiEnrichWine(SAMPLE_WINE);

    expect(result.success).toBe(true);
    if (result.success) expect(result.isMock).toBe(true);
    expect(getEnrichmentCacheSpy).not.toHaveBeenCalled();
    expect(setEnrichmentCacheSpy).not.toHaveBeenCalled();
  });

  it("caches real enrichment results when a text provider is configured", async () => {
    getAuthenticatedUserIdSpy.mockResolvedValue("u1");
    isTextAIAvailableSpy.mockResolvedValue(true);
    isAIAvailableSpy.mockResolvedValue(true);
    const { aiEnrichWine } = await import("@/server/actions/ai");

    const result = await aiEnrichWine(SAMPLE_WINE);

    expect(result.success).toBe(true);
    if (result.success) expect(result.isMock).toBe(false);
    expect(enrichWineSpy).toHaveBeenCalledTimes(1);
    expect(setEnrichmentCacheSpy).toHaveBeenCalledWith(
      "Ridge",
      "Cabernet Sauvignon",
      2019,
      expect.objectContaining({ description: "Rich Cabernet" })
    );
  });

  it("returns cached enrichment by default on cache hit without calling the AI provider", async () => {
    getAuthenticatedUserIdSpy.mockResolvedValue("u1");
    isTextAIAvailableSpy.mockResolvedValue(true);
    isAIAvailableSpy.mockResolvedValue(true);
    getEnrichmentCacheSpy.mockResolvedValueOnce({
      cachedAt: new Date(),
      data: {
        description: "Cached description",
        foodPairings: "Steak",
        pairingNotes: "",
        estimatedPrice: 40,
        priceRange: { low: 35, high: 45 },
        disposition: "D",
        drinkBy: "2028",
        drinkWindow: "2024-2028",
        ratings: { rating_ws: 90 },
        confidence: "high",
      },
    });
    const { aiEnrichWine } = await import("@/server/actions/ai");

    const result = await aiEnrichWine(SAMPLE_WINE);

    expect(result.success).toBe(true);
    if (result.success) expect(result.data.description).toBe("Cached description");
    expect(getEnrichmentCacheSpy).toHaveBeenCalledTimes(1);
    expect(enrichWineSpy).not.toHaveBeenCalled();
  });

  it("bypasses the enrichment cache and updates it when forceRefresh is true", async () => {
    getAuthenticatedUserIdSpy.mockResolvedValue("u1");
    isTextAIAvailableSpy.mockResolvedValue(true);
    isAIAvailableSpy.mockResolvedValue(true);
    getEnrichmentCacheSpy.mockResolvedValue({
      cachedAt: new Date(),
      data: {
        description: "Stale cached description",
        foodPairings: "Old pairing",
        pairingNotes: "",
        estimatedPrice: 20,
        priceRange: { low: 15, high: 25 },
        disposition: "H",
        drinkBy: "2027",
        drinkWindow: "2025-2027",
        ratings: { rating_ws: 85 },
        confidence: "low",
      },
    });
    const { aiEnrichWine } = await import("@/server/actions/ai");

    const result = await aiEnrichWine(SAMPLE_WINE, undefined, { forceRefresh: true });

    expect(result.success).toBe(true);
    if (result.success) expect(result.data.description).toBe("Rich Cabernet");
    expect(getEnrichmentCacheSpy).not.toHaveBeenCalled();
    expect(enrichWineSpy).toHaveBeenCalledTimes(1);
    expect(setEnrichmentCacheSpy).toHaveBeenCalledWith(
      "Ridge",
      "Cabernet Sauvignon",
      2019,
      expect.objectContaining({ description: "Rich Cabernet" })
    );
  });
});

describe("aiFetchWineImage — provider availability & cache safety", () => {
  it("fails with AI_NOT_CONFIGURED when no AI provider is configured (no mock SVG, no cache write)", async () => {
    getAuthenticatedUserIdSpy.mockResolvedValue("u1");
    isAIAvailableSpy.mockResolvedValue(false);
    const { aiFetchWineImage } = await import("@/server/actions/ai");

    const result = await aiFetchWineImage(SAMPLE_WINE);

    expect(result).toMatchObject({
      success: false,
      code: "AI_NOT_CONFIGURED",
    });
    expect(reserveAiCreditsSpy).not.toHaveBeenCalled();
    expect(fetchWineImageSpy).not.toHaveBeenCalled();
    expect(saveWineMetadataImageSpy).not.toHaveBeenCalled();
  });

  it("surfaces a clear Gemini quota/billing error instead of generic busy message when Google returns plan/billing 429", async () => {
    getAuthenticatedUserIdSpy.mockResolvedValue("u1");
    isAIAvailableSpy.mockResolvedValue(true);
    fetchWineImageSpy.mockRejectedValueOnce(
      new Error(
        '{"error":{"code":429,"message":"You exceeded your current quota, please check your plan and billing details. For more information on this error, head to: https://aistudio.google.com/docs/rate-limits.","status":"RESOURCE_EXHAUSTED"}}'
      )
    );
    const { aiFetchWineImage } = await import("@/server/actions/ai");

    const result = await aiFetchWineImage(SAMPLE_WINE);

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toMatch(/Gemini API quota exceeded/i);
      expect(result.error).toMatch(/billing/i);
    }
    expect(refundOnFailureSpy).toHaveBeenCalledTimes(1);
  });
});
