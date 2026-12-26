import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

process.env.DATABASE_URL = "postgresql://stub";

// GeminiProvider and OpenAIOAuthProvider instances are markers — we only test ROUTING, not calls.
const geminiFetchImageSpy = vi.fn();
const openAIFetchImageSpy = vi.fn();

vi.mock("@/lib/ai/gemini", () => ({
  GeminiProvider: class {
    key: string;
    model?: string;
    constructor(key: string, model?: string) {
      this.key = key;
      this.model = model;
    }
    fetchWineImage = (...a: unknown[]) => geminiFetchImageSpy(this.key, this.model, ...a);
  },
}));
vi.mock("@/lib/ai/openai-oauth-provider", () => ({
  OpenAIOAuthProvider: class {
    model?: string;
    constructor(model?: string) {
      this.model = model;
    }
    fetchWineImage = (...a: unknown[]) => openAIFetchImageSpy(this.model, ...a);
  },
}));

import { OpenAICompatibleProvider } from "@/lib/ai/deepseek";
import { ProviderRouter } from "@/lib/ai/provider-router";

const WINE = { name: "W", winery: "Y", vintage: 2020, type: "red", region: "", country: "", grapeVariety: "" } as never;

const slot = (provider: string, apiKey = "k", model = "") => ({ provider, apiKey, model, baseUrl: "" });
const emptySlot = { provider: "", apiKey: "", model: "", baseUrl: "" };

function routerConfig(overrides: Record<string, unknown>) {
  return {
    text: emptySlot, textFailover: emptySlot,
    vision: emptySlot, visionFailover: emptySlot,
    enabled: true,
    ...overrides,
  } as never;
}

describe("label-image search routing", () => {
  const OLD_ENV = process.env.GEMINI_API_KEY;
  beforeEach(() => {
    delete process.env.GEMINI_API_KEY;
    geminiFetchImageSpy.mockReset();
    geminiFetchImageSpy.mockResolvedValue({ imageUrl: "https://img", source: "google" });
    openAIFetchImageSpy.mockReset();
    openAIFetchImageSpy.mockResolvedValue({ imageUrl: "data:image/jpeg;base64,oai", source: "openai" });
  });
  afterEach(() => {
    process.env.GEMINI_API_KEY = OLD_ENV;
    vi.restoreAllMocks();
  });

  it("OpenAI-compatible providers THROW on image search instead of empty success", async () => {
    // Regression: Alibaba's stub returned {imageUrl: ""} as a success, which
    // consumed 5 credits per call while every backfill "found nothing".
    const alibaba = new OpenAICompatibleProvider({
      config: slot("alibaba") as never, label: "alibaba", supportsVision: true,
    });
    await expect(alibaba.fetchWineImage(WINE)).rejects.toThrow(/requires Gemini/);
  });

  it("routes fetchWineImage to a Gemini slot even when vision primary is Alibaba", async () => {
    const router = new ProviderRouter(routerConfig({
      vision: slot("alibaba"),
      text: slot("gemini", "gkey"),
    }));
    const result = await router.fetchWineImage(WINE);
    expect(result.imageUrl).toBe("https://img");
  });

  it("falls back to the GEMINI_API_KEY env var when no Gemini slot exists", async () => {
    process.env.GEMINI_API_KEY = "env-key";
    const router = new ProviderRouter(routerConfig({ vision: slot("alibaba") }));
    const result = await router.fetchWineImage(WINE);
    expect(result.imageUrl).toBe("https://img");
  });

  it("with no Gemini anywhere, image search rejects loudly (never empty success)", async () => {
    const router = new ProviderRouter(routerConfig({ vision: slot("alibaba") }));
    await expect(router.fetchWineImage(WINE)).rejects.toThrow(/requires Gemini|cannot search/);
  });

  it("routes fetchWineImage to OpenAI OAuth when no Gemini is configured", async () => {
    const router = new ProviderRouter(
      routerConfig({ text: slot("openai-oauth", "") }),
      { hasOpenAIOAuth: true }
    );
    const result = await router.fetchWineImage(WINE);
    expect(result).toEqual({ imageUrl: "data:image/jpeg;base64,oai", source: "openai" });
  });

  it("respects slot priority: uses OpenAI OAuth primary instead of skipping to Gemini failover", async () => {
    // Regression: when openai-oauth was Primary and gemini was Failover,
    // imageSearch unconditionally picked Gemini first, hitting Gemini's
    // unbilled free-tier 429 quota error and never trying OpenAI OAuth.
    const router = new ProviderRouter(
      routerConfig({
        text: slot("openai-oauth", "", "gpt-5.4-mini"),
        textFailover: slot("gemini", "gkey", "gemini-3.5-flash-lite"),
        vision: slot("openai-oauth", "", "gpt-5.4-mini"),
        visionFailover: slot("gemini", "gkey", "gemini-3.5-flash-lite"),
      }),
      { hasOpenAIOAuth: true }
    );
    const result = await router.fetchWineImage(WINE);
    expect(result).toEqual({ imageUrl: "data:image/jpeg;base64,oai", source: "openai" });
    expect(openAIFetchImageSpy).toHaveBeenCalledTimes(1);
    expect(geminiFetchImageSpy).not.toHaveBeenCalled();
  });

  it("prefers explicit OpenAI OAuth primary over a stale GEMINI_API_KEY env var", async () => {
    process.env.GEMINI_API_KEY = "env-key";
    const router = new ProviderRouter(
      routerConfig({
        vision: slot("openai-oauth", "", "gpt-5.4-mini"),
      }),
      { hasOpenAIOAuth: true }
    );
    const result = await router.fetchWineImage(WINE);
    expect(result).toEqual({ imageUrl: "data:image/jpeg;base64,oai", source: "openai" });
    expect(openAIFetchImageSpy).toHaveBeenCalledTimes(1);
    expect(geminiFetchImageSpy).not.toHaveBeenCalled();
  });

  it("fails over from Gemini primary to OpenAI OAuth failover on error (e.g. Gemini 429)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    geminiFetchImageSpy.mockRejectedValueOnce(new Error("429 RESOURCE_EXHAUSTED"));
    const router = new ProviderRouter(
      routerConfig({
        vision: slot("gemini", "gkey", "gemini-3.5-flash-lite"),
        visionFailover: slot("openai-oauth", "", "gpt-5.4-mini"),
      }),
      { hasOpenAIOAuth: true }
    );
    const result = await router.fetchWineImage(WINE);
    expect(result).toEqual({ imageUrl: "data:image/jpeg;base64,oai", source: "openai" });
    expect(geminiFetchImageSpy).toHaveBeenCalledTimes(1);
    expect(openAIFetchImageSpy).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("falling back to openai-oauth"));
  });

  it("deduplicates identical primary provider across vision and text slots before failing over", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    openAIFetchImageSpy.mockRejectedValueOnce(new Error("OpenAI temporary 503"));
    const router = new ProviderRouter(
      routerConfig({
        vision: slot("openai-oauth", "", "gpt-5.4-mini"),
        text: slot("openai-oauth", "", "gpt-5.4-mini"),
        textFailover: slot("gemini", "gkey", "gemini-3.5-flash-lite"),
      }),
      { hasOpenAIOAuth: true }
    );
    const result = await router.fetchWineImage(WINE);
    expect(result).toEqual({ imageUrl: "https://img", source: "google" });
    expect(openAIFetchImageSpy).toHaveBeenCalledTimes(1);
    expect(geminiFetchImageSpy).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
