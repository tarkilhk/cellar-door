import { describe, it, expect, vi, beforeEach } from "vitest";

const generateContentSpy = vi.fn();
const generateContentStreamSpy = vi.fn();

vi.mock("@google/genai", () => ({
  GoogleGenAI: class {
    models = {
      generateContent: (...a: unknown[]) => generateContentSpy(...a),
      generateContentStream: (...a: unknown[]) => generateContentStreamSpy(...a),
    };
  },
}));

import { DEFAULT_GEMINI_MODEL, GeminiProvider } from "@/lib/ai/gemini";
import { ProviderRouter } from "@/lib/ai/provider-router";

const EMPTY_SLOT = { provider: "", apiKey: "", model: "", baseUrl: "" };
const SAMPLE_WINE = {
  name: "N07 Blanc de Blancs Extra Brut",
  winery: "Pierre Gerbais",
  vintage: null,
  type: "white" as const,
  region: "Champagne",
  country: "France",
  grapeVariety: "Chardonnay",
};

beforeEach(() => {
  generateContentSpy.mockReset();
  generateContentStreamSpy.mockReset();
});

describe("GeminiProvider model selection", () => {
  it("defaults to gemini-3.5-flash-lite instead of retired gemini-2.5-flash", async () => {
    expect(DEFAULT_GEMINI_MODEL).toBe("gemini-3.5-flash-lite");
    generateContentSpy.mockResolvedValueOnce({ text: '{"description":"Crisp"}' });

    await new GeminiProvider("test-key").enrichWine(SAMPLE_WINE);

    expect(generateContentSpy.mock.calls[0][0].model).toBe("gemini-3.5-flash-lite");
  });

  it("uses the configured model across text, vision, chat, and streaming calls", async () => {
    const provider = new GeminiProvider("test-key", "  models/gemini-3.5-flash  ");

    generateContentSpy.mockResolvedValueOnce({ text: '{"description":"Crisp"}' });
    await provider.enrichWine(SAMPLE_WINE);
    expect(generateContentSpy.mock.calls[0][0].model).toBe("gemini-3.5-flash");

    generateContentSpy.mockResolvedValueOnce({ text: '{"name":"Test"}' });
    await provider.scanLabel("AAAA", "image/jpeg");
    expect(generateContentSpy.mock.calls[1][0].model).toBe("gemini-3.5-flash");

    generateContentSpy.mockResolvedValueOnce({ text: "Pair with oysters." });
    await provider.chat("sys", [{ role: "user", content: "hi" }]);
    expect(generateContentSpy.mock.calls[2][0].model).toBe("gemini-3.5-flash");

    generateContentStreamSpy.mockResolvedValueOnce(
      (async function* () {
        yield { text: "Hello" };
      })()
    );
    let streamed = "";
    for await (const chunk of provider.chatStream("sys", [{ role: "user", content: "hi" }])) {
      streamed += chunk;
    }
    expect(streamed).toBe("Hello");
    expect(generateContentStreamSpy.mock.calls[0][0].model).toBe("gemini-3.5-flash");
  });

  it("forwards admin-configured Gemini slot models through ProviderRouter", async () => {
    const router = new ProviderRouter({
      text: { provider: "gemini", apiKey: "g-key", model: "hydrogen", baseUrl: "" },
      textFailover: EMPTY_SLOT,
      vision: { provider: "gemini", apiKey: "g-key", model: "gemini-3.5-flash", baseUrl: "" },
      visionFailover: EMPTY_SLOT,
      enabled: true,
    } as never);

    generateContentSpy.mockResolvedValueOnce({ text: '{"description":"Crisp"}' });
    await router.enrichWine(SAMPLE_WINE);
    expect(generateContentSpy.mock.calls[0][0].model).toBe("hydrogen");

    generateContentSpy.mockResolvedValueOnce({ text: '{"name":"Scanned"}' });
    await router.scanLabel("AAAA", "image/jpeg");
    expect(generateContentSpy.mock.calls[1][0].model).toBe("gemini-3.5-flash");
  });
});

describe("GeminiProvider.completeJSON", () => {
  it("uses minimal thinkingLevel for the default Gemini 3.5 Flash-Lite model", async () => {
    generateContentSpy.mockResolvedValueOnce({ text: '{"all":{}}' });
    const text = await new GeminiProvider("test-key").completeJSON("PROMPT", 0.8);
    expect(text).toBe('{"all":{}}');
    const req = generateContentSpy.mock.calls[0][0];
    expect(req.model).toBe("gemini-3.5-flash-lite");
    expect(req.contents).toBe("PROMPT");
    expect(req.config).toEqual({
      responseMimeType: "application/json",
      temperature: 0.8,
      thinkingConfig: { thinkingLevel: "MINIMAL" },
    });
  });

  it("keeps thinkingBudget: 0 when explicitly configured with Gemini 2.5 Flash", async () => {
    generateContentSpy.mockResolvedValueOnce({ text: '{"all":{}}' });
    await new GeminiProvider("test-key", "gemini-2.5-flash").completeJSON("PROMPT", 0.2);
    const req = generateContentSpy.mock.calls[0][0];
    expect(req.model).toBe("gemini-2.5-flash");
    expect(req.config).toEqual({
      responseMimeType: "application/json",
      temperature: 0.2,
      thinkingConfig: { thinkingBudget: 0 },
    });
  });

  it("omits thinkingConfig for custom or non-flash models to avoid 400 errors", async () => {
    generateContentSpy.mockResolvedValueOnce({ text: '{"all":{}}' });
    await new GeminiProvider("test-key", "hydrogen").completeJSON("PROMPT", 0.2);
    const req = generateContentSpy.mock.calls[0][0];
    expect(req.model).toBe("hydrogen");
    expect(req.config).toEqual({
      responseMimeType: "application/json",
      temperature: 0.2,
    });
  });
});
