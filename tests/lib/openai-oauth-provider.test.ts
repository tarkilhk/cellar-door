import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const getValidTokenSpy = vi.fn();
const scrapeFirstWineImageSpy = vi.fn();
vi.mock("@/lib/ai/openai-oauth", () => ({
  getValidOpenAIAccessToken: (...a: unknown[]) => getValidTokenSpy(...a),
  OPENAI_RESOURCE: "https://api.openai.com/v1",
}));
vi.mock("@/lib/ai/image-scrape", () => ({
  scrapeFirstWineImage: (...a: unknown[]) => scrapeFirstWineImageSpy(...a),
}));

import { OpenAIOAuthProvider } from "@/lib/ai/openai-oauth-provider";

function sseResponse(events: Array<Record<string, unknown>>, status = 200): Response {
  const payload = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(payload));
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { "Content-Type": "text/event-stream" },
  });
}

const SAMPLE_WINE = {
  name: "Monte Bello",
  winery: "Ridge",
  vintage: 2019,
  type: "red" as const,
  region: "Santa Cruz Mountains",
  country: "USA",
  grapeVariety: "Cabernet Sauvignon",
};

describe("OpenAIOAuthProvider (Responses API)", () => {
  beforeEach(() => {
    getValidTokenSpy.mockReset();
    getValidTokenSpy.mockResolvedValue("at-valid");
    scrapeFirstWineImageSpy.mockReset();
    scrapeFirstWineImageSpy.mockResolvedValue("data:image/jpeg;base64,imgdata");
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends store:false, stream:true, top-level instructions, and no unsupported params on enrichWine", async () => {
    const enrichmentJson = JSON.stringify({
      description: "Structured mountain Cabernet.",
      foodPairings: "Grilled ribeye, aged Comté",
      pairingNotes: "Firm tannins pair with marbled beef.",
      estimatedPrice: 240,
      priceRange: { low: 210, high: 280 },
      disposition: "H",
      drinkBy: "2045",
      drinkWindow: "2028-2045",
      ratings: { rating_ws: 96, rating_rp: 97, rating_jd: 97, rating_ag: 98 },
      confidence: "high",
    });

    let capturedBody: Record<string, unknown> = {};
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      expect(String(url)).toBe("https://api.openai.com/v1/responses");
      capturedBody = JSON.parse(String(init?.body));
      return sseResponse([
        { type: "response.output_text.delta", delta: enrichmentJson.slice(0, 40) },
        { type: "response.output_text.delta", delta: enrichmentJson.slice(40) },
        { type: "response.completed" },
      ]);
    });

    const provider = new OpenAIOAuthProvider("gpt-5.4-mini");
    const result = await provider.enrichWine(SAMPLE_WINE);

    expect(result.description).toBe("Structured mountain Cabernet.");
    expect(result.ratings.rating_ws).toBe(96);
    expect(capturedBody.store).toBe(false);
    expect(capturedBody.stream).toBe(true);
    expect(capturedBody.instructions).toEqual(expect.any(String));
    // Must omit unsupported Responses fields per SIWC preview spec
    expect(capturedBody.temperature).toBeUndefined();
    expect(capturedBody.max_output_tokens).toBeUndefined();
    expect(capturedBody.top_p).toBeUndefined();
    // Must not put role:"system" in input array
    const input = capturedBody.input as Array<{ role: string }>;
    expect(input.every((m) => m.role !== "system")).toBe(true);
  });

  it("retries once with forceRefresh:true on HTTP 401", async () => {
    getValidTokenSpy
      .mockResolvedValueOnce("at-stale")
      .mockResolvedValueOnce("at-refreshed");

    const authHeaders: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const h = (init?.headers as Record<string, string>).Authorization;
      authHeaders.push(h);
      if (authHeaders.length === 1) {
        return new Response(JSON.stringify({ detail: "unauthorized" }), { status: 401 });
      }
      return sseResponse([
        { type: "response.output_text.delta", delta: "Hello from refreshed token" },
        { type: "response.completed" },
      ]);
    });

    const provider = new OpenAIOAuthProvider("gpt-5.4-mini");
    const reply = await provider.chat("Be helpful", [{ role: "user", content: "Hi" }]);

    expect(reply).toBe("Hello from refreshed token");
    expect(authHeaders).toEqual(["Bearer at-stale", "Bearer at-refreshed"]);
    expect(getValidTokenSpy).toHaveBeenNthCalledWith(1, { forceRefresh: false });
    expect(getValidTokenSpy).toHaveBeenNthCalledWith(2, { forceRefresh: true });
  });

  it("surfaces actionable error when stream ends with subscription_sharing_usage_limit_exceeded", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      sseResponse([
        {
          type: "response.failed",
          response: { error: { code: "subscription_sharing_usage_limit_exceeded" } },
        },
      ])
    );

    const provider = new OpenAIOAuthProvider("gpt-5.4-mini");
    await expect(provider.chat("sys", [{ role: "user", content: "hi" }])).rejects.toThrow(
      /ChatGPT Settings → Usage/
    );
  });

  it("supports vision via input_image", async () => {
    let capturedBody: Record<string, unknown> = {};
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body));
      return sseResponse([
        {
          type: "response.output_text.delta",
          delta: JSON.stringify({
            name: "Monte Bello",
            winery: "Ridge",
            vintage: 2019,
            type: "red",
            sparkling: false,
            region: "Santa Cruz Mountains",
            country: "USA",
            grapeVariety: "Cabernet Sauvignon",
            description: "Mountain Cab",
            estimatedPrice: 240,
            alcohol: "13.5%",
            disposition: "H",
            drinkBy: "2045",
            drinkWindow: "2028-2045",
            ratings: null,
          }),
        },
        { type: "response.completed" },
      ]);
    });

    const provider = new OpenAIOAuthProvider("gpt-5.4-mini");
    const scanned = await provider.scanLabel("ZmFrZQ==", "image/jpeg");
    expect(scanned.name).toBe("Monte Bello");

    const input = capturedBody.input as Array<{ content: Array<{ type: string; image_url?: string }> }>;
    expect(input[0].content[0]).toEqual({
      type: "input_image",
      image_url: "data:image/jpeg;base64,ZmFrZQ==",
    });
  });

  it("uses web_search tool in fetchWineImage and scrapes og:image from cited URLs", async () => {
    let capturedBody: Record<string, unknown> = {};
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body));
      return sseResponse([
        {
          type: "response.output_item.done",
          item: {
            type: "web_search_call",
            action: {
              sources: [{ url: "https://www.ridgewine.com/wines/2019-monte-bello/" }],
            },
          },
        },
        {
          type: "response.output_text.annotation.added",
          annotation: {
            type: "url_citation",
            url: "https://www.wine.com/product/ridge-monte-bello-2019",
          },
        },
        {
          type: "response.output_text.delta",
          delta: "Found at https://www.klwines.com/p/i?i=12345.",
        },
        { type: "response.completed", response: { output: [] } },
      ]);
    });

    const provider = new OpenAIOAuthProvider("gpt-5.4-mini");
    const result = await provider.fetchWineImage(SAMPLE_WINE);

    expect(capturedBody.tools).toEqual([{ type: "web_search" }]);
    expect(capturedBody.store).toBe(false);
    expect(capturedBody.stream).toBe(true);
    expect(scrapeFirstWineImageSpy).toHaveBeenCalledWith(
      [
        "https://www.ridgewine.com/wines/2019-monte-bello/",
        "https://www.wine.com/product/ridge-monte-bello-2019",
        "https://www.klwines.com/p/i?i=12345",
      ],
      6
    );
    expect(result).toEqual({
      imageUrl: "data:image/jpeg;base64,imgdata",
      source: "openai",
    });
  });
});
