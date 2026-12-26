/**
 * AI Provider Router — delegates to the right provider per operation type.
 *
 * Text operations → textProvider (with textFailover)
 * Vision operations → visionProvider (with visionFailover)
 */

import type { AIProvider } from "./provider";
import type { AIConfigData, ProviderSlot } from "./config";
import { GeminiProvider } from "./gemini";
import { OpenAICompatibleProvider } from "./deepseek";
import { OpenAIOAuthProvider } from "./openai-oauth-provider";
import { MockAIProvider } from "./mock";
import type {
  WineIdentification, AiTastingNotesResult, AiFoodPairingsResult,
  AiPriceEstimation, AiDrinkWindowResult, AiCriticScoresResult,
  AiWineEnrichmentResult, AiWineImageResult, WineListExtractionResult,
  AiRecommendationResult, AiDecantRecommendationResult, BatchDispositionResult,
  WineDataInput, AiMealPairingResult, MealPairingWineInput, AiTerroirTwinResult,
  AiPourCostResult, PourCostWineInput, WineSuggestionsResult,
  VintageStoryResult,
} from "./types";

function buildProvider(slot: ProviderSlot, hasOpenAIOAuth: boolean): AIProvider | null {
  if (!slot.provider || slot.provider === "mock") return null;
  if (slot.provider === "gemini") {
    const key = slot.apiKey || process.env.GEMINI_API_KEY;
    if (!key) return null;
    return new GeminiProvider(key, slot.model);
  }
  if (slot.provider === "openai-oauth") {
    if (!hasOpenAIOAuth) return null;
    return new OpenAIOAuthProvider(slot.model);
  }
  if (slot.provider === "deepseek" || slot.provider === "alibaba" || slot.provider === "minimax") {
    if (!slot.apiKey) return null;
    const supportsVision = slot.provider === "alibaba" || slot.provider === "minimax";
    return new OpenAICompatibleProvider({
      config: slot,
      label: slot.provider,
      supportsVision,
    });
  }
  return null;
}

/** Redact key-shaped strings so a logged provider error can never leak a secret. */
function redactSecrets(msg: string): string {
  return msg.replace(/\b(?:sk-[A-Za-z0-9]{8,}|AIza[A-Za-z0-9_-]{10,}|ghp_[A-Za-z0-9]{20,})/g, "[redacted]");
}

async function tryWithFailover<T>(
  fn: (provider: AIProvider) => Promise<T>,
  primary: AIProvider | null,
  failover: AIProvider | null,
  primaryLabel: string,
  failoverLabel: string
): Promise<T> {
  if (primary) {
    try {
      return await fn(primary);
    } catch (err) {
      // Only fall through to failover if primary threw a network/API error
      const msg = err instanceof Error ? err.message : String(err);
      if (failover && !msg.includes("does not support image")) {
        // A dead primary key used to be silent: the failover answered, the
        // primary's error was discarded, and nobody checked /admin for months.
        console.warn(
          `[ai-router] ${primaryLabel} failed, falling back to ${failoverLabel}: ${redactSecrets(msg)}`
        );
        try {
          return await fn(failover);
        } catch (failoverErr) {
          const failoverMsg = failoverErr instanceof Error ? failoverErr.message : String(failoverErr);
          console.warn(
            `[ai-router] ${failoverLabel} failover also failed: ${redactSecrets(failoverMsg)}`
          );
        }
      }
      throw err; // re-throw original if no failover or failover also failed
    }
  }
  if (failover) return fn(failover);
  throw new Error("No AI provider configured for this operation");
}

/** Whether a provider slot's model can handle image (vision) operations.
 *  Gemini is multimodal; Alibaba, MiniMax, and OpenAI OAuth are vision-capable.
 *  Deepseek and others are text-only. */
function isVisionCapableSlot(slot: ProviderSlot): boolean {
  return (
    slot.provider === "gemini" ||
    slot.provider === "alibaba" ||
    slot.provider === "minimax" ||
    slot.provider === "openai-oauth"
  );
}

/** Whether a provider slot supports label-image web search (`fetchWineImage`).
 *  Gemini uses Google Search grounding; OpenAI OAuth uses Responses web_search. */
function isImageSearchCapableSlot(slot: ProviderSlot): boolean {
  return slot.provider === "gemini" || slot.provider === "openai-oauth";
}

/** Wrap a text-only provider's vision methods to throw a clear error */
function textOnlyProxy(provider: AIProvider): AIProvider {
  return new Proxy(provider, {
    get(target, prop) {
      if (prop === "scanLabel" || prop === "extractWineList" || prop === "fetchWineImage") {
        return () => Promise.reject(new Error("This provider does not support image operations"));
      }
      return (target as unknown as Record<string | symbol, unknown>)[prop];
    },
  });
}

export class ProviderRouter implements AIProvider {
  private textPrimary: AIProvider | null;
  private textFailover: AIProvider | null;
  private visionPrimary: AIProvider | null;
  private visionFailover: AIProvider | null;
  private textPrimaryLabel: string;
  private textFailoverLabel: string;
  private visionPrimaryLabel: string;
  private visionFailoverLabel: string;
  /** Ordered list of search-capable providers (`openai-oauth` web_search and
   *  `gemini` Google Search grounding), respecting configured slot priority:
   *  vision primary → vision failover → text primary → text failover, with
   *  `process.env.GEMINI_API_KEY` appended last only when no Gemini slot is configured. */
  private imageSearchProviders: Array<[AIProvider, string]>;

  constructor(config: AIConfigData, options?: { hasOpenAIOAuth?: boolean }) {
    const hasOpenAIOAuth = options?.hasOpenAIOAuth ?? true;
    this.textPrimary = buildProvider(config.text, hasOpenAIOAuth);
    this.textFailover = buildProvider(config.textFailover, hasOpenAIOAuth);
    this.visionPrimary = buildProvider(config.vision, hasOpenAIOAuth);
    this.visionFailover = buildProvider(config.visionFailover, hasOpenAIOAuth);
    // Labels for failover logs — which SLOT failed matters more than the class.
    this.textPrimaryLabel = config.text.provider || "text-primary";
    this.textFailoverLabel = config.textFailover.provider || "text-failover";
    this.visionPrimaryLabel = config.vision.provider || "vision-primary";
    this.visionFailoverLabel = config.visionFailover.provider || "vision-failover";

    const orderedSlots: Array<[ProviderSlot, string]> = [
      [config.vision, this.visionPrimaryLabel],
      [config.visionFailover, this.visionFailoverLabel],
      [config.text, this.textPrimaryLabel],
      [config.textFailover, this.textFailoverLabel],
    ];
    this.imageSearchProviders = [];
    const seenImageSearchKeys = new Set<string>();
    const addImageSearchProvider = (key: string, provider: AIProvider | null, label: string) => {
      if (!provider || seenImageSearchKeys.has(key)) return;
      seenImageSearchKeys.add(key);
      this.imageSearchProviders.push([provider, label]);
    };

    for (const [slot, label] of orderedSlots) {
      if (!isImageSearchCapableSlot(slot)) continue;
      const effectiveKey =
        slot.provider === "gemini" ? (slot.apiKey || process.env.GEMINI_API_KEY || "") : "";
      const dedupKey = `${slot.provider}|${effectiveKey}|${slot.model.trim()}`;
      addImageSearchProvider(dedupKey, buildProvider(slot, hasOpenAIOAuth), label);
    }

    if (process.env.GEMINI_API_KEY && !orderedSlots.some(([s]) => s.provider === "gemini")) {
      const envKey = process.env.GEMINI_API_KEY;
      addImageSearchProvider(`gemini|${envKey}|`, new GeminiProvider(envKey), "gemini-env");
    }

    // If no vision provider is configured, fall back to the text provider for
    // vision — but only use it directly when it's actually vision-capable
    // (Gemini/Alibaba). A text-only provider (e.g. Deepseek) is wrapped so
    // vision ops fail with a clear message instead of garbage. Previously EVERY
    // text provider was wrapped, so a Gemini-only config couldn't scan labels.
    if (!this.visionPrimary && this.textPrimary) {
      this.visionPrimary = isVisionCapableSlot(config.text)
        ? this.textPrimary
        : textOnlyProxy(this.textPrimary);
    }
    if (!this.visionFailover && this.textFailover) {
      this.visionFailover = isVisionCapableSlot(config.textFailover)
        ? this.textFailover
        : textOnlyProxy(this.textFailover);
    }
  }

  /** Resolve which provider to use for a text operation */
  private textProvider(): AIProvider {
    if (!this.textPrimary && !this.textFailover) {
      // Fall back to Gemini env var
      const key = process.env.GEMINI_API_KEY;
      if (key) return new GeminiProvider(key);
      return new MockAIProvider();
    }
    // Return a proxy that tries primary then failover
    const primary = this.textPrimary;
    const failover = this.textFailover;
    const primaryLabel = this.textPrimaryLabel;
    const failoverLabel = this.textFailoverLabel;
    return new Proxy({} as AIProvider, {
      get(_, prop) {
        return (...args: unknown[]) => {
          const fn = (p: AIProvider) => {
            const method = (p as unknown as Record<string | symbol, (...a: unknown[]) => unknown>)[prop];
            if (typeof method !== "function") throw new Error(`Method ${String(prop)} not found`);
            return method.call(p, ...args) as Promise<unknown>;
          };
          return tryWithFailover(fn, primary, failover, primaryLabel, failoverLabel);
        };
      },
    });
  }

  /** Resolve which provider to use for a vision operation */
  private visionProvider(): AIProvider {
    const primary = this.visionPrimary;
    const failover = this.visionFailover;
    const primaryLabel = this.visionPrimaryLabel;
    const failoverLabel = this.visionFailoverLabel;
    return new Proxy({} as AIProvider, {
      get(_, prop) {
        return (...args: unknown[]) => {
          const fn = (p: AIProvider) => {
            const method = (p as unknown as Record<string | symbol, (...a: unknown[]) => unknown>)[prop];
            if (typeof method !== "function") throw new Error(`Method ${String(prop)} not found`);
            return method.call(p, ...args) as Promise<unknown>;
          };
          return tryWithFailover(fn, primary, failover, primaryLabel, failoverLabel);
        };
      },
    });
  }

  // ─── Text operations → textProvider ──────────────────────
  searchWine(query: string): Promise<WineIdentification> { return this.textProvider().searchWine(query); }
  searchWineSuggestions(query: string, limit?: number): Promise<WineSuggestionsResult> { return this.textProvider().searchWineSuggestions(query, limit); }
  generateTastingNotes(wine: WineDataInput): Promise<AiTastingNotesResult> { return this.textProvider().generateTastingNotes(wine); }
  generateFoodPairings(wine: WineDataInput): Promise<AiFoodPairingsResult> { return this.textProvider().generateFoodPairings(wine); }
  estimatePrice(wine: WineDataInput): Promise<AiPriceEstimation> { return this.textProvider().estimatePrice(wine); }
  suggestDrinkWindow(wine: WineDataInput): Promise<AiDrinkWindowResult> { return this.textProvider().suggestDrinkWindow(wine); }
  estimateCriticScores(wine: WineDataInput): Promise<AiCriticScoresResult> { return this.textProvider().estimateCriticScores(wine); }
  enrichWine(wine: WineDataInput): Promise<AiWineEnrichmentResult> { return this.textProvider().enrichWine(wine); }
  recommend(occasion: string, wines: Array<{ id: string; name: string; winery: string; vintage: number | null; type: string; disposition: string; drinkWindow: string }>): Promise<AiRecommendationResult> { return this.textProvider().recommend(occasion, wines); }
  decantRecommendation(wine: WineDataInput): Promise<AiDecantRecommendationResult> { return this.textProvider().decantRecommendation(wine); }
  batchDisposition(wines: Array<{ id: string; name: string; winery: string; vintage: number | null; type: string; region: string; drinkBy: string }>): Promise<BatchDispositionResult> { return this.textProvider().batchDisposition(wines); }
  mealPairing(meal: string, wines: MealPairingWineInput[]): Promise<AiMealPairingResult> { return this.textProvider().mealPairing(meal, wines); }
  terroirTwins(wine: WineDataInput, userWines: Array<{ id: string; name: string; winery: string; region: string; country: string; grapeVariety: string }>): Promise<AiTerroirTwinResult> { return this.textProvider().terroirTwins(wine, userWines); }
  pourCostCalculation(params: { guestCount: number; duration: number; budget?: number; courseCount: number; style: "casual" | "formal" | "mixed" }, wines: PourCostWineInput[]): Promise<AiPourCostResult> { return this.textProvider().pourCostCalculation(params, wines); }
  vintageStory(region: string, country: string, vintage: number): Promise<VintageStoryResult> { return this.textProvider().vintageStory(region, country, vintage); }
  chat(systemPrompt: string, messages: Array<{ role: string; content: string }>): Promise<string> { return this.textProvider().chat(systemPrompt, messages); }
  completeJSON(prompt: string, temperature?: number): Promise<string> { return this.textProvider().completeJSON(prompt, temperature); }

  /** Streamed chat with failover: the failover provider is tried only if the
   *  primary fails before producing any text (a half-sent reply can't be retried). */
  async *chatStream(
    systemPrompt: string,
    messages: Array<{ role: string; content: string }>
  ): AsyncGenerator<string> {
    const providers: Array<[AIProvider, string]> = [];
    if (this.textPrimary) providers.push([this.textPrimary, this.textPrimaryLabel]);
    if (this.textFailover) providers.push([this.textFailover, this.textFailoverLabel]);
    if (providers.length === 0) throw new Error("No AI provider configured for this operation");
    let lastError: unknown;
    for (let i = 0; i < providers.length; i++) {
      const [provider, label] = providers[i];
      let yielded = false;
      try {
        if (provider.chatStream) {
          for await (const chunk of provider.chatStream(systemPrompt, messages)) {
            yielded = true;
            yield chunk;
          }
        } else {
          const reply = await provider.chat(systemPrompt, messages);
          yielded = true;
          yield reply;
        }
        return;
      } catch (err) {
        if (yielded) throw err;
        lastError = err;
        // Same silence bug as tryWithFailover: only the last provider's error
        // ever surfaced. Log each pre-stream failure as it happens.
        if (i < providers.length - 1) {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn(`[ai-router] ${label} failed before streaming, trying next: ${redactSecrets(msg)}`);
        }
      }
    }
    throw lastError;
  }

  // ─── Vision operations → visionProvider ──────────────────
  scanLabel(imageBase64: string, mimeType: string): Promise<WineIdentification> { return this.visionProvider().scanLabel(imageBase64, mimeType); }
  async fetchWineImage(wine: WineDataInput): Promise<AiWineImageResult> {
    // Try search-capable providers in configured slot priority order
    // (vision primary → vision failover → text primary → text failover → env Gemini),
    // failing over on errors just like text/vision operations.
    if (this.imageSearchProviders.length > 0) {
      let firstError: unknown;
      for (let i = 0; i < this.imageSearchProviders.length; i++) {
        const [provider, label] = this.imageSearchProviders[i];
        try {
          return await provider.fetchWineImage(wine);
        } catch (err) {
          if (i === 0) firstError = err;
          const msg = err instanceof Error ? err.message : String(err);
          if (i < this.imageSearchProviders.length - 1) {
            const nextLabel = this.imageSearchProviders[i + 1][1];
            console.warn(
              `[ai-router] ${label} image search failed, falling back to ${nextLabel}: ${redactSecrets(msg)}`
            );
          } else if (i > 0) {
            console.warn(
              `[ai-router] ${label} image search failover also failed: ${redactSecrets(msg)}`
            );
          }
        }
      }
      throw firstError;
    }
    return this.visionProvider().fetchWineImage(wine);
  }
  extractWineList(imageBase64: string, mimeType: string): Promise<WineListExtractionResult> { return this.visionProvider().extractWineList(imageBase64, mimeType); }
}
