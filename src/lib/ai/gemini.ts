// Google Gemini AI provider implementation
// Uses @google/genai SDK for all AI operations

import { GoogleGenAI, type ThinkingConfig, type ThinkingLevel } from "@google/genai";
import { DEFAULT_GEMINI_MODEL } from "./defaults";
import { fetchOgImageFromPageUrl } from "./image-scrape";
import type { AIProvider } from "./provider";
import type {
  WineIdentification,
  AiTastingNotesResult,
  AiFoodPairingsResult,
  AiPriceEstimation,
  AiDrinkWindowResult,
  AiCriticScoresResult,
  AiWineEnrichmentResult,
  AiWineImageResult,
  WineListExtractionResult,
  AiRecommendationResult,
  AiDecantRecommendationResult,
  BatchDispositionResult,
  WineDataInput,
  AiMealPairingResult,
  MealPairingWineInput,
  AiTerroirTwinResult,
  AiPourCostResult,
  PourCostWineInput,
  WineSuggestionsResult,
  VintageStoryResult,
} from "./types";
import {
  wineSearchPrompt,
  wineSuggestionsPrompt,
  labelScanPrompt,
  tastingNotesPrompt,
  foodPairingsPrompt,
  priceEstimationPrompt,
  drinkWindowPrompt,
  criticScoresPrompt,
  wineEnrichmentPrompt,
  wineListExtractionPrompt,
  recommendationPrompt,
  batchDispositionPrompt,
  decantRecommendationPrompt,
  mealPairingPrompt,
  terroirTwinPrompt,
  pourCostPrompt,
  vintageStoryPrompt,
} from "./prompts";

export { DEFAULT_GEMINI_MODEL };

function normalizeGeminiModel(model?: string): string {
  const trimmed = model?.trim() ?? "";
  if (!trimmed) return "";
  return trimmed.replace(/^models\//, "");
}

function completeJSONThinkingConfig(model: string): ThinkingConfig | undefined {
  // Gemini 2.5 Flash thinks by default and pushed the three-slice taste
  // profile past Gemini's server deadline (2026-09-12 504 DEADLINE_EXCEEDED).
  // 2.5 uses `thinkingBudget: 0`, whereas Gemini 3+ deprecated `thinkingBudget`
  // (can trigger 400 INVALID_ARGUMENT) in favor of `thinkingLevel: "MINIMAL"`.
  if (/^gemini-2\.5-flash/i.test(model)) {
    return { thinkingBudget: 0 };
  }
  if (/^gemini-(?:[3-9]|\d{2})(?:\.\d+)?-flash/i.test(model)) {
    return { thinkingLevel: "MINIMAL" as ThinkingLevel };
  }
  return undefined;
}

export class GeminiProvider implements AIProvider {
  private client: GoogleGenAI;
  private model: string;

  constructor(apiKey: string, model?: string) {
    // Without a timeout a hung connection holds the request (and its AI
    // credit reservation) until the platform kills it.
    this.client = new GoogleGenAI({ apiKey, httpOptions: { timeout: 90_000 } });
    this.model = normalizeGeminiModel(model) || DEFAULT_GEMINI_MODEL;
  }

  /**
   * Extract JSON from a model response that may include markdown code fences,
   * thinking tags, or extra prose around the JSON object/array.
   */
  private parseJSON<T>(text: string): T {
    if (!text || text.trim() === "") {
      throw new Error("Empty response from AI model");
    }
    // 1. Try direct parse first (fast path — works when responseMimeType:"application/json" is honoured)
    try {
      return JSON.parse(text) as T;
    } catch {
      // fall through to extraction
    }
    // 2. Strip markdown code fences: ```json ... ``` or ``` ... ```
    const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenceMatch) {
      try { return JSON.parse(fenceMatch[1].trim()) as T; } catch { /* continue */ }
    }
    // 3. Strip thinking tags (gemini-2.5 thinking model output)
    const noThinking = text.replace(/<thinking>[\s\S]*?<\/thinking>/gi, "").trim();
    try { return JSON.parse(noThinking) as T; } catch { /* continue */ }
    // 4. Extract the first {...} or [...] block
    const objMatch = noThinking.match(/(\{[\s\S]*\}|\[[\s\S]*\])/);
    if (objMatch) {
      try { return JSON.parse(objMatch[1]) as T; } catch { /* continue */ }
    }
    throw new Error(`Could not parse JSON from model response. Preview: ${text.substring(0, 200)}`);
  }

  private async generateJSON<T>(
    prompt: string,
    model: string = this.model,
    temperature: number = 0.1
  ): Promise<T> {
    const response = await this.client.models.generateContent({
      model,
      contents: prompt,
      config: {
        responseMimeType: "application/json",
        temperature,
      },
    });
    const text = response.text ?? "";
    return this.parseJSON<T>(text);
  }

  private async generateVisionJSON<T>(
    prompt: string,
    imageBase64: string,
    mimeType: string,
    temperature: number = 0.1
  ): Promise<T> {
    // Validate image size (max 20MB)
    const decodedSize = Math.ceil((imageBase64.length * 3) / 4);
    const MAX_IMAGE_BYTES = 20 * 1024 * 1024; // 20MB
    if (decodedSize > MAX_IMAGE_BYTES) {
      throw new Error(`Image exceeds maximum size of 20MB (got ~${Math.round(decodedSize / (1024 * 1024))}MB)`);
    }
    // Validate MIME type
    const ALLOWED_MIME_TYPES = ["image/jpeg", "image/png", "image/webp", "image/avif"];
    if (!ALLOWED_MIME_TYPES.includes(mimeType)) {
      throw new Error(`Unsupported image type: ${mimeType}. Allowed: ${ALLOWED_MIME_TYPES.join(", ")}`);
    }

    try {
      const response = await this.client.models.generateContent({
        model: this.model,
        contents: [
          {
            role: "user",
            parts: [
              { text: prompt },
              {
                inlineData: {
                  data: imageBase64,
                  mimeType,
                },
              },
            ],
          },
        ],
        config: {
          responseMimeType: "application/json",
          temperature,
        },
      });
      const text = response.text ?? "";
      return this.parseJSON<T>(text);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[Gemini Vision] FAILED: ${msg.substring(0, 500)}`);
      throw err;
    }
  }

  async searchWine(query: string): Promise<WineIdentification> {
    return this.generateJSON<WineIdentification>(
      wineSearchPrompt(query),
      this.model,
      0.2
    );
  }

  async searchWineSuggestions(query: string, limit?: number): Promise<WineSuggestionsResult> {
    // Short query → empty result; avoid burning an AI call on 0-2 chars
    const trimmed = query.trim();
    if (trimmed.length < 2) return { suggestions: [] };
    return this.generateJSON<WineSuggestionsResult>(
      wineSuggestionsPrompt(trimmed, limit),
      this.model,
      0.1
    );
  }

  async scanLabel(
    imageBase64: string,
    mimeType: string
  ): Promise<WineIdentification> {
    const result = await this.generateVisionJSON<
      WineIdentification | { error: string }
    >(labelScanPrompt(), imageBase64, mimeType, 0.1);

    if ("error" in result) {
      throw new Error(result.error);
    }
    return result;
  }

  async generateTastingNotes(
    wine: WineDataInput
  ): Promise<AiTastingNotesResult> {
    return this.generateJSON<AiTastingNotesResult>(
      tastingNotesPrompt(wine),
      this.model,
      0.3 // Slightly more creative for tasting notes
    );
  }

  async generateFoodPairings(
    wine: WineDataInput
  ): Promise<AiFoodPairingsResult> {
    return this.generateJSON<AiFoodPairingsResult>(
      foodPairingsPrompt(wine),
      this.model,
      0.3
    );
  }

  async estimatePrice(wine: WineDataInput): Promise<AiPriceEstimation> {
    return this.generateJSON<AiPriceEstimation>(
      priceEstimationPrompt(wine),
      this.model,
      0.1
    );
  }

  async suggestDrinkWindow(wine: WineDataInput): Promise<AiDrinkWindowResult> {
    return this.generateJSON<AiDrinkWindowResult>(
      drinkWindowPrompt(wine),
      this.model,
      0.2
    );
  }

  async estimateCriticScores(
    wine: WineDataInput
  ): Promise<AiCriticScoresResult> {
    return this.generateJSON<AiCriticScoresResult>(
      criticScoresPrompt(wine),
      this.model,
      0.1
    );
  }

  async enrichWine(wine: WineDataInput): Promise<AiWineEnrichmentResult> {
    return this.generateJSON<AiWineEnrichmentResult>(
      wineEnrichmentPrompt(wine),
      this.model,
      0.2
    );
  }

  async fetchWineImage(wine: WineDataInput): Promise<AiWineImageResult> {
    // Strategy: Gemini with Google Search grounding can't return direct image
    // URLs, but it CAN find wine product pages. The grounding metadata contains
    // redirect URIs to actual source pages. We follow those redirects, fetch
    // the page HTML, and extract the og:image meta tag — which wine retailers
    // reliably set to their bottle/label photo.
    const query = `${wine.name} ${wine.winery}${wine.vintage ? ` ${wine.vintage}` : ""}`;

    // A failing grounding call (quota, revoked key, network) must THROW, not
    // return an empty success — wrapAI keeps the 5-credit reservation on a
    // success, so the old catch-all burned credits per call while telling the
    // user "No label image found" (same fix deepseek.ts already carries).
    // Per-chunk misses below still just skip to the next chunk.
    const response = await this.client.models.generateContent({
      model: this.model,
      contents: `Find the product page for this wine: "${query}". Describe the wine briefly.`,
      config: { tools: [{ googleSearch: {} }], temperature: 0.1 },
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const candidate = (response as any).candidates?.[0];
    const chunks: Array<{ web?: { uri?: string } }> =
      candidate?.groundingMetadata?.groundingChunks || [];

    for (const chunk of chunks.slice(0, 6)) {
      const redirectUrl = chunk?.web?.uri;
      if (!redirectUrl) continue;

      try {
        const redirectRes = await fetch(redirectUrl, {
          headers: { "User-Agent": "Mozilla/5.0" },
          redirect: "manual",
          signal: AbortSignal.timeout(5000),
        });
        const pageUrl = redirectRes.headers.get("location");
        if (!pageUrl) continue;

        const dataUrl = await fetchOgImageFromPageUrl(pageUrl);
        if (dataUrl) {
          return { imageUrl: dataUrl, source: "google" };
        }
      } catch {
        // Skip this chunk, try next
      }
    }

    // Grounding ran but no chunk produced a usable image — a genuine miss.
    return { imageUrl: "", source: "google" };
  }

  async extractWineList(
    imageBase64: string,
    mimeType: string
  ): Promise<WineListExtractionResult> {
    const result = await this.generateVisionJSON<
      WineListExtractionResult | { error: string }
    >(wineListExtractionPrompt(), imageBase64, mimeType, 0.1);

    if ("error" in result) {
      console.warn("[Gemini] extractWineList rejected:", result.error);
      return { wines: [], sourceName: null, currency: "USD" };
    }
    return result;
  }

  async recommend(
    occasion: string,
    wines: Array<{
      id: string;
      name: string;
      winery: string;
      vintage: number | null;
      type: string;
      disposition: string;
      drinkWindow: string;
    }>
  ): Promise<AiRecommendationResult> {
    return this.generateJSON<AiRecommendationResult>(
      recommendationPrompt(occasion, wines),
      this.model,
      0.4 // More creative for recommendations
    );
  }

  async decantRecommendation(wine: WineDataInput): Promise<AiDecantRecommendationResult> {
    return this.generateJSON<AiDecantRecommendationResult>(
      decantRecommendationPrompt(wine),
      this.model,
      0.2
    );
  }

  async batchDisposition(
    wines: Array<{
      id: string;
      name: string;
      winery: string;
      vintage: number | null;
      type: string;
      region: string;
      drinkBy: string;
    }>
  ): Promise<BatchDispositionResult> {
    const dispositions = await this.generateJSON<Record<string, string>>(
      batchDispositionPrompt(wines),
      this.model,
      0.1
    );
    return { dispositions };
  }

  async mealPairing(
    meal: string,
    wines: MealPairingWineInput[]
  ): Promise<AiMealPairingResult> {
    return this.generateJSON<AiMealPairingResult>(
      mealPairingPrompt(meal, wines),
      this.model,
      0.4
    );
  }

  async terroirTwins(
    wine: WineDataInput,
    userWines: Array<{
      id: string;
      name: string;
      winery: string;
      region: string;
      country: string;
      grapeVariety: string;
    }>
  ): Promise<AiTerroirTwinResult> {
    return this.generateJSON<AiTerroirTwinResult>(
      terroirTwinPrompt(wine, userWines),
      this.model,
      0.5
    );
  }

  async pourCostCalculation(
    params: {
      guestCount: number;
      duration: number;
      budget?: number;
      courseCount: number;
      style: "casual" | "formal" | "mixed";
    },
    wines: PourCostWineInput[]
  ): Promise<AiPourCostResult> {
    return this.generateJSON<AiPourCostResult>(
      pourCostPrompt(params, wines),
      this.model,
      0.3
    );
  }

  async vintageStory(region: string, country: string, vintage: number): Promise<VintageStoryResult> {
    return this.generateJSON<VintageStoryResult>(
      vintageStoryPrompt(region, country, vintage),
      this.model,
      0.3
    );
  }

  async chat(systemPrompt: string, messages: Array<{ role: string; content: string }>): Promise<string> {
    const conversation = messages
      .map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`)
      .join("\n");
    const fullPrompt = `${systemPrompt}\n\nCONVERSATION:\n${conversation}\n\nRespond as the Assistant.`;

    const response = await this.client.models.generateContent({
      model: this.model,
      contents: fullPrompt,
      config: { temperature: 0.7 },
    });
    return response.text ?? "I'm not sure how to respond to that.";
  }

  async completeJSON(prompt: string, temperature = 0.2): Promise<string> {
    const thinkingConfig = completeJSONThinkingConfig(this.model);
    const response = await this.client.models.generateContent({
      model: this.model,
      contents: prompt,
      config: {
        responseMimeType: "application/json",
        temperature,
        ...(thinkingConfig ? { thinkingConfig } : {}),
      },
    });
    return response.text ?? "";
  }

  async *chatStream(
    systemPrompt: string,
    messages: Array<{ role: string; content: string }>
  ): AsyncGenerator<string> {
    const conversation = messages
      .map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`)
      .join("\n");
    const fullPrompt = `${systemPrompt}\n\nCONVERSATION:\n${conversation}\n\nRespond as the Assistant.`;
    const stream = await this.client.models.generateContentStream({
      model: this.model,
      contents: fullPrompt,
      config: { temperature: 0.7 },
    });
    for await (const chunk of stream) {
      const text = chunk.text;
      if (text) yield text;
    }
  }
}
