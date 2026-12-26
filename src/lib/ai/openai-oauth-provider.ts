/**
 * OpenAI OAuth ("Sign in with ChatGPT" — ChatGPT plan usage) AIProvider.
 *
 * Uses OpenAI's public Responses API (`POST https://api.openai.com/v1/responses`)
 * with an auto-refreshed OAuth Bearer token. Strictly follows OpenAI's SIWC
 * preview requirements:
 *   - Always sets `store: false` and `stream: true`
 *   - Passes system guidance via top-level `instructions` (never a `system` item in `input`)
 *   - Omits unsupported fields (`temperature`, `max_output_tokens`, `top_p`, `user`, etc.)
 *   - Streams SSE events through `response.completed` and surfaces structured errors
 *   - Retries once with a forced token refresh on HTTP 401
 */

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
  tastingNotesPrompt,
  foodPairingsPrompt,
  priceEstimationPrompt,
  drinkWindowPrompt,
  criticScoresPrompt,
  wineEnrichmentPrompt,
  recommendationPrompt,
  batchDispositionPrompt,
  decantRecommendationPrompt,
  mealPairingPrompt,
  terroirTwinPrompt,
  pourCostPrompt,
  labelScanPrompt,
  wineListExtractionPrompt,
  vintageStoryPrompt,
} from "./prompts";
import { getValidOpenAIAccessToken } from "./openai-oauth";
import { scrapeFirstWineImage } from "./image-scrape";
import { DEFAULT_OPENAI_OAUTH_MODEL } from "./defaults";

const RESPONSES_URL = "https://api.openai.com/v1/responses";
const DEFAULT_MODEL = DEFAULT_OPENAI_OAUTH_MODEL;

type ResponsesInputContent =
  | string
  | Array<
      | { type: "input_text"; text: string }
      | { type: "input_image"; image_url: string }
    >;

interface ResponsesInputItem {
  role: "user" | "assistant";
  content: ResponsesInputContent;
}

/** Map structured OpenAI SIWC error codes to clear, actionable messages. */
function formatResponsesError(code: string | undefined, message: string | undefined, status?: number): string {
  switch (code) {
    case "subscription_sharing_usage_limit_exceeded":
      return "ChatGPT plan usage limit reached for Cellar Door. Review limits in ChatGPT Settings → Usage (https://chatgpt.com/settings/usage).";
    case "subscription_sharing_user_not_eligible":
      return "Your ChatGPT account or workspace is not eligible for ChatGPT plan usage.";
    case "subscription_sharing_usage_unavailable":
    case "subscription_sharing_user_unavailable":
      return "ChatGPT plan usage check is temporarily unavailable. Please retry in a moment.";
    case "subscription_sharing_invalid_user":
    case "chatpass_v2_scope_not_authorized":
    case "chatpass_v2_invalid_authorization_context":
      return "ChatGPT OAuth authorization is no longer valid. Reconnect in /admin.";
    case "subscription_sharing_unsupported_capability":
      return `Selected model or input is not supported for ChatGPT plan usage${message ? `: ${message}` : ""}.`;
    default: {
      const prefix = status ? `OpenAI Responses API error ${status}` : "OpenAI Responses API error";
      const suffix = [code, message].filter(Boolean).join(": ");
      return suffix ? `${prefix} (${suffix})` : prefix;
    }
  }
}

export class OpenAIOAuthProvider implements AIProvider {
  private model: string;

  constructor(model?: string) {
    this.model = model?.trim() || DEFAULT_MODEL;
  }

  private async openResponsesStream(
    instructions: string,
    input: ResponsesInputItem[],
    timeoutMs = 90_000,
    tools?: Array<Record<string, unknown>>
  ): Promise<Response> {
    const bodyObj: Record<string, unknown> = {
      model: this.model,
      instructions,
      input,
      store: false,
      stream: true,
    };
    if (tools && tools.length > 0) {
      bodyObj.tools = tools;
    }
    const payload = JSON.stringify(bodyObj);

    const attempt = async (forceRefresh: boolean) => {
      const token = await getValidOpenAIAccessToken({ forceRefresh });
      return fetch(RESPONSES_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: payload,
        signal: AbortSignal.timeout(timeoutMs),
      });
    };

    let res = await attempt(false);
    if (res.status === 401) {
      // Token may have been revoked or rotated slightly early — refresh once and retry.
      res = await attempt(true);
    }

    if (!res.ok) {
      const rawText = await res.text().catch(() => "");
      let code: string | undefined;
      let msg: string | undefined;
      try {
        const parsed = JSON.parse(rawText) as {
          error?: { code?: string; message?: string };
          detail?: string;
        };
        code = parsed.error?.code;
        msg = parsed.error?.message || parsed.detail;
      } catch {
        msg = rawText.slice(0, 300);
      }
      throw new Error(formatResponsesError(code, msg, res.status));
    }

    if (!res.body) {
      throw new Error("OpenAI Responses API returned an empty stream body");
    }

    return res;
  }

  /** Stream output_text deltas from an SSE Responses API stream, verifying response.completed. */
  private async *streamResponses(
    instructions: string,
    input: ResponsesInputItem[],
    timeoutMs = 90_000
  ): AsyncGenerator<string> {
    const res = await this.openResponsesStream(instructions, input, timeoutMs);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();

    let buffer = "";
    let completed = false;

    const processEventBlock = (block: string): string | null => {
      const dataLines: string[] = [];
      for (const line of block.split("\n")) {
        const trimmed = line.trim();
        if (trimmed.startsWith("data:")) {
          dataLines.push(trimmed.slice(5).trim());
        }
      }
      if (dataLines.length === 0) return null;
      const dataStr = dataLines.join("\n");
      if (!dataStr || dataStr === "[DONE]") return null;

      let evt: {
        type?: string;
        delta?: string;
        error?: { code?: string; message?: string };
        response?: {
          error?: { code?: string; message?: string };
          incomplete_details?: { reason?: string };
        };
      };
      try {
        evt = JSON.parse(dataStr);
      } catch {
        return null;
      }

      if (evt.type === "response.output_text.delta" && typeof evt.delta === "string") {
        return evt.delta;
      }
      if (evt.type === "response.completed") {
        completed = true;
        return null;
      }
      if (evt.type === "response.failed") {
        throw new Error(
          formatResponsesError(evt.response?.error?.code, evt.response?.error?.message)
        );
      }
      if (evt.type === "response.incomplete") {
        const reason = evt.response?.incomplete_details?.reason || "incomplete";
        throw new Error(`OpenAI response ended incomplete (${reason})`);
      }
      if (evt.type === "error") {
        throw new Error(formatResponsesError(evt.error?.code, evt.error?.message));
      }
      return null;
    };

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
        let sepIdx: number;
        while ((sepIdx = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, sepIdx);
          buffer = buffer.slice(sepIdx + 2);
          const delta = processEventBlock(block);
          if (delta) yield delta;
        }
      }
      if (buffer.trim()) {
        const delta = processEventBlock(buffer);
        if (delta) yield delta;
      }
    } finally {
      reader.releaseLock();
    }

    if (!completed) {
      throw new Error("OpenAI Responses stream ended before response.completed");
    }
  }

  private async collectText(
    instructions: string,
    input: ResponsesInputItem[],
    timeoutMs = 90_000
  ): Promise<string> {
    let out = "";
    for await (const delta of this.streamResponses(instructions, input, timeoutMs)) {
      out += delta;
    }
    const trimmed = out.trim();
    if (!trimmed) throw new Error("Empty response from OpenAI OAuth");
    return trimmed;
  }

  private parseJSON<T>(text: string): T {
    if (!text?.trim()) throw new Error("Empty response");
    try {
      return JSON.parse(text) as T;
    } catch {
      // fall through
    }
    const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence) {
      try {
        return JSON.parse(fence[1].trim()) as T;
      } catch {
        // continue
      }
    }
    const obj = text.match(/(\{[\s\S]*\}|\[[\s\S]*\])/);
    if (obj) {
      try {
        return JSON.parse(obj[1]) as T;
      } catch {
        // continue
      }
    }
    throw new Error(`Could not parse JSON from OpenAI response. Preview: ${text.substring(0, 200)}`);
  }

  private async generateJSON<T>(instructions: string, prompt: string, timeoutMs = 60_000): Promise<T> {
    const text = await this.collectText(
      `${instructions} Return ONLY valid JSON with no markdown or code fences.`,
      [{ role: "user", content: prompt }],
      timeoutMs
    );
    return this.parseJSON<T>(text);
  }

  private async generateVisionJSON<T>(
    instructions: string,
    imageBase64: string,
    mimeType: string,
    userText: string
  ): Promise<T> {
    const text = await this.collectText(
      `${instructions} Return ONLY valid JSON with no markdown or code fences.`,
      [
        {
          role: "user",
          content: [
            { type: "input_image", image_url: `data:${mimeType};base64,${imageBase64}` },
            { type: "input_text", text: userText },
          ],
        },
      ],
      90_000
    );
    return this.parseJSON<T>(text);
  }

  // ─── Text operations ────────────────────────────────────────────────

  async searchWine(query: string): Promise<WineIdentification> {
    return this.generateJSON<WineIdentification>(
      "You are a wine identification assistant.",
      wineSearchPrompt(query)
    );
  }

  async searchWineSuggestions(query: string, limit?: number): Promise<WineSuggestionsResult> {
    const trimmed = query.trim();
    if (trimmed.length < 2) return { suggestions: [] };
    return this.generateJSON<WineSuggestionsResult>(
      "You are a wine autocomplete assistant.",
      wineSuggestionsPrompt(trimmed, limit)
    );
  }

  async generateTastingNotes(wine: WineDataInput): Promise<AiTastingNotesResult> {
    return this.generateJSON<AiTastingNotesResult>(
      "You are a master sommelier.",
      tastingNotesPrompt(wine)
    );
  }

  async generateFoodPairings(wine: WineDataInput): Promise<AiFoodPairingsResult> {
    return this.generateJSON<AiFoodPairingsResult>(
      "You are a master sommelier specializing in food pairings.",
      foodPairingsPrompt(wine)
    );
  }

  async estimatePrice(wine: WineDataInput): Promise<AiPriceEstimation> {
    return this.generateJSON<AiPriceEstimation>(
      "You are a wine market pricing expert.",
      priceEstimationPrompt(wine)
    );
  }

  async suggestDrinkWindow(wine: WineDataInput): Promise<AiDrinkWindowResult> {
    return this.generateJSON<AiDrinkWindowResult>(
      "You are a master sommelier specializing in wine aging.",
      drinkWindowPrompt(wine)
    );
  }

  async estimateCriticScores(wine: WineDataInput): Promise<AiCriticScoresResult> {
    return this.generateJSON<AiCriticScoresResult>(
      "You are a wine critic score researcher.",
      criticScoresPrompt(wine)
    );
  }

  async enrichWine(wine: WineDataInput): Promise<AiWineEnrichmentResult> {
    return this.generateJSON<AiWineEnrichmentResult>(
      "You are a master sommelier, wine critic researcher, and market expert.",
      wineEnrichmentPrompt(wine)
    );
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
      "You are a personal sommelier.",
      recommendationPrompt(occasion, wines)
    );
  }

  async decantRecommendation(wine: WineDataInput): Promise<AiDecantRecommendationResult> {
    return this.generateJSON<AiDecantRecommendationResult>(
      "You are a master sommelier specializing in wine service and decanting.",
      decantRecommendationPrompt(wine)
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
      "You analyze wine drinking windows and dispositions.",
      batchDispositionPrompt(wines)
    );
    return { dispositions };
  }

  async mealPairing(meal: string, wines: MealPairingWineInput[]): Promise<AiMealPairingResult> {
    return this.generateJSON<AiMealPairingResult>(
      "You are a master sommelier.",
      mealPairingPrompt(meal, wines)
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
      "You are a terroir expert.",
      terroirTwinPrompt(wine, userWines)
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
      "You are a wine service and event planner.",
      pourCostPrompt(params, wines)
    );
  }

  async vintageStory(region: string, country: string, vintage: number): Promise<VintageStoryResult> {
    return this.generateJSON<VintageStoryResult>(
      "You are a wine historian and meteorologist.",
      vintageStoryPrompt(region, country, vintage)
    );
  }

  async chat(
    systemPrompt: string,
    messages: Array<{ role: string; content: string }>
  ): Promise<string> {
    const input: ResponsesInputItem[] = messages.map((m) => ({
      role: m.role === "assistant" ? "assistant" : "user",
      content: m.content,
    }));
    return this.collectText(systemPrompt, input, 90_000);
  }

  chatStream(
    systemPrompt: string,
    messages: Array<{ role: string; content: string }>
  ): AsyncGenerator<string> {
    const input: ResponsesInputItem[] = messages.map((m) => ({
      role: m.role === "assistant" ? "assistant" : "user",
      content: m.content,
    }));
    return this.streamResponses(systemPrompt, input, 90_000);
  }

  async completeJSON(prompt: string, _temperature?: number): Promise<string> {
    return this.collectText(
      "Return ONLY valid JSON with no markdown or code fences.",
      [{ role: "user", content: prompt }],
      90_000
    );
  }

  // ─── Vision operations ──────────────────────────────────────────────

  async scanLabel(imageBase64: string, mimeType: string): Promise<WineIdentification> {
    const result = await this.generateVisionJSON<WineIdentification | { error: string }>(
      labelScanPrompt(),
      imageBase64,
      mimeType,
      "Analyze this wine label image and return the JSON object described in the instructions."
    );
    if ("error" in result) {
      throw new Error(result.error);
    }
    return result;
  }

  async extractWineList(
    imageBase64: string,
    mimeType: string
  ): Promise<WineListExtractionResult> {
    const result = await this.generateVisionJSON<WineListExtractionResult | { error: string }>(
      wineListExtractionPrompt(),
      imageBase64,
      mimeType,
      "Extract every wine listed in this document and return the JSON object described in the instructions."
    );
    if ("error" in result) {
      throw new Error(String(result.error) || "not_a_wine_list");
    }
    return result;
  }

  async fetchWineImage(wine: WineDataInput): Promise<AiWineImageResult> {
    // Strategy mirrors GeminiProvider: run web_search to discover wine retail /
    // producer product pages, collect every cited/source HTTPS URL from the
    // Responses stream, and scrape the first valid og:image via the shared
    // SSRF-guarded helper.
    const query = `${wine.name} ${wine.winery}${wine.vintage ? ` ${wine.vintage}` : ""}`;
    const res = await this.openResponsesStream(
      "Use web search to find official winery or retail product pages for the wine. Return brief links to product pages.",
      [{ role: "user", content: `Find the product page for this wine: "${query}".` }],
      45_000,
      [{ type: "web_search" }]
    );

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let completed = false;
    let textOut = "";
    const candidateUrls: string[] = [];

    const collectUrlsFromOutputItems = (items: unknown) => {
      if (!Array.isArray(items)) return;
      for (const item of items) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        // web_search_call sources
        const action = rec.action as { sources?: Array<{ url?: string }> } | undefined;
        if (Array.isArray(action?.sources)) {
          for (const src of action.sources) {
            if (typeof src?.url === "string") candidateUrls.push(src.url);
          }
        }
        // message content annotations (url_citation)
        const content = rec.content;
        if (Array.isArray(content)) {
          for (const part of content) {
            if (!part || typeof part !== "object") continue;
            const annotations = (part as { annotations?: Array<{ type?: string; url?: string }> }).annotations;
            if (Array.isArray(annotations)) {
              for (const ann of annotations) {
                if (typeof ann?.url === "string") candidateUrls.push(ann.url);
              }
            }
          }
        }
      }
    };

    const processBlock = (block: string) => {
      const dataLines: string[] = [];
      for (const line of block.split("\n")) {
        const trimmed = line.trim();
        if (trimmed.startsWith("data:")) dataLines.push(trimmed.slice(5).trim());
      }
      if (dataLines.length === 0) return;
      const dataStr = dataLines.join("\n");
      if (!dataStr || dataStr === "[DONE]") return;

      let evt: {
        type?: string;
        delta?: string;
        annotation?: { type?: string; url?: string };
        item?: Record<string, unknown>;
        error?: { code?: string; message?: string };
        response?: {
          output?: unknown[];
          error?: { code?: string; message?: string };
          incomplete_details?: { reason?: string };
        };
      };
      try {
        evt = JSON.parse(dataStr);
      } catch {
        return;
      }

      if (evt.type === "response.output_text.delta" && typeof evt.delta === "string") {
        textOut += evt.delta;
      } else if (evt.type === "response.output_text.annotation.added" && typeof evt.annotation?.url === "string") {
        candidateUrls.push(evt.annotation.url);
      } else if (evt.type === "response.output_item.done" && evt.item) {
        collectUrlsFromOutputItems([evt.item]);
      } else if (evt.type === "response.completed") {
        completed = true;
        collectUrlsFromOutputItems(evt.response?.output);
      } else if (evt.type === "response.failed") {
        throw new Error(
          formatResponsesError(evt.response?.error?.code, evt.response?.error?.message)
        );
      } else if (evt.type === "response.incomplete") {
        const reason = evt.response?.incomplete_details?.reason || "incomplete";
        throw new Error(`OpenAI web search response ended incomplete (${reason})`);
      } else if (evt.type === "error") {
        throw new Error(formatResponsesError(evt.error?.code, evt.error?.message));
      }
    };

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
        let sepIdx: number;
        while ((sepIdx = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, sepIdx);
          buffer = buffer.slice(sepIdx + 2);
          processBlock(block);
        }
      }
      if (buffer.trim()) processBlock(buffer);
    } finally {
      reader.releaseLock();
    }

    if (!completed) {
      throw new Error("OpenAI Responses stream ended before response.completed");
    }

    // Fallback: extract any HTTPS links printed directly in the assistant text
    const textUrlMatches = textOut.match(/https:\/\/[^\s)\]"'<>]+/g) || [];
    for (const rawUrl of textUrlMatches) {
      candidateUrls.push(rawUrl.replace(/[.,;:!?]+$/, ""));
    }

    const imageUrl = await scrapeFirstWineImage(candidateUrls, 6);
    return { imageUrl, source: "openai" };
  }
}
