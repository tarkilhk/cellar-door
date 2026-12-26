// AI provider factory
// Returns the appropriate AI provider based on database-stored admin configuration.
//
// Uses ProviderRouter to delegate text vs vision operations to separate providers,
// each with configurable failover.

import { createHash } from "crypto";
import type { AIProvider } from "./provider";
import { ProviderRouter } from "./provider-router";
import { MockAIProvider } from "./mock";
import type { AIConfigData } from "./config";

let _router: ProviderRouter | null = null;
let _configHash: string = "";

/** Deterministic hash of the relevant config fields for cache invalidation. */
function hashConfig(config: AIConfigData, hasOpenAIOAuth: boolean): string {
  const payload = [
    config.enabled,
    hasOpenAIOAuth,
    config.text.provider, config.text.apiKey, config.text.model, config.text.baseUrl,
    config.textFailover.provider, config.textFailover.apiKey, config.textFailover.model, config.textFailover.baseUrl,
    config.vision.provider, config.vision.apiKey, config.vision.model, config.vision.baseUrl,
    config.visionFailover.provider, config.visionFailover.apiKey, config.visionFailover.model, config.visionFailover.baseUrl,
  ].join("|");
  return createHash("sha256").update(payload).digest("hex").slice(0, 12);
}

function usesOpenAIOAuth(slots: Array<{ provider: string }>): boolean {
  return slots.some((s) => s.provider === "openai-oauth");
}

function isRealSlot(slot: { provider: string }, hasOpenAIOAuth: boolean): boolean {
  if (!slot.provider || slot.provider === "mock") return false;
  if (slot.provider === "openai-oauth") return hasOpenAIOAuth;
  return true;
}

/** Check if a config has at least one usable real (non-mock) provider configured. */
function hasAnyProvider(config: AIConfigData, hasOpenAIOAuth: boolean): boolean {
  return (
    isRealSlot(config.text, hasOpenAIOAuth) ||
    isRealSlot(config.textFailover, hasOpenAIOAuth) ||
    isRealSlot(config.vision, hasOpenAIOAuth) ||
    isRealSlot(config.visionFailover, hasOpenAIOAuth)
  );
}

async function resolveOpenAIOAuthActive(config: AIConfigData): Promise<boolean> {
  const allSlots = [config.text, config.textFailover, config.vision, config.visionFailover];
  if (!usesOpenAIOAuth(allSlots)) return false;
  const { hasActiveOpenAIOAuth } = await import("./openai-oauth");
  return hasActiveOpenAIOAuth();
}

/** Get the singleton provider router instance */
export async function getAIProvider(): Promise<AIProvider> {
  try {
    const { getAIConfig } = await import("./config");
    const config = await getAIConfig();
    const hasOpenAIOAuth = await resolveOpenAIOAuthActive(config);
    const hash = hashConfig(config, hasOpenAIOAuth);

    // Cache hit — same config as last call
    if (_router && _configHash === hash) {
      return _router;
    }

    if (config.enabled && hasAnyProvider(config, hasOpenAIOAuth)) {
      _router = new ProviderRouter(config, { hasOpenAIOAuth });
      _configHash = hash;
      return _router;
    }
  } catch {
    // DB unavailable — fall through
  }

  // Fall back to GEMINI_API_KEY env var (only when no DB provider configured)
  const apiKey = process.env.GEMINI_API_KEY;
  if (apiKey) {
    const { GeminiProvider } = await import("./gemini");
    return new GeminiProvider(apiKey);
  }

  // No real provider configured — use mock
  return new MockAIProvider();
}

/** Invalidate the cached router so the next call re-reads DB config */
export function resetAIProvider(): void {
  _router = null;
  _configHash = "";
}

/**
 * Check if a real AI provider is available.
 * Checks BOTH the GEMINI_API_KEY env var AND any DB-configured provider.
 * Returns true if either a DB provider is configured or the env var is set.
 */
export async function isAIAvailable(): Promise<boolean> {
  // Fast path: env var is set
  if (process.env.GEMINI_API_KEY) return true;

  // Check DB config
  try {
    const { getAIConfig } = await import("./config");
    const config = await getAIConfig();
    const hasOpenAIOAuth = await resolveOpenAIOAuthActive(config);
    return config.enabled && hasAnyProvider(config, hasOpenAIOAuth);
  } catch {
    return false;
  }
}

/**
 * Whether a real provider can answer TEXT operations: a text slot (primary
 * or failover) or the GEMINI_API_KEY fallback. isAIAvailable() is also true
 * for a vision-only config, whose text calls end up at the mock provider.
 */
export async function isTextAIAvailable(): Promise<boolean> {
  if (process.env.GEMINI_API_KEY) return true;
  try {
    const { getAIConfig } = await import("./config");
    const config = await getAIConfig();
    if (!config.enabled) return false;
    const textSlots = [config.text, config.textFailover];
    const hasOpenAIOAuth = usesOpenAIOAuth(textSlots)
      ? (await import("./openai-oauth")).hasActiveOpenAIOAuth()
      : Promise.resolve(false);
    const oauthReady = await hasOpenAIOAuth;
    return isRealSlot(config.text, oauthReady) || isRealSlot(config.textFailover, oauthReady);
  } catch {
    return false;
  }
}

// Re-export types
export type { AIProvider } from "./provider";
export type {
  WineIdentification, AiTastingNotesResult, AiFoodPairingsResult,
  AiPriceEstimation, AiDrinkWindowResult, AiCriticScoresResult,
  AiWineEnrichmentResult, AiWineImageResult, WineListExtractionResult,
  AiRecommendationResult, AiDecantRecommendationResult, BatchDispositionResult,
  WineDataInput, TasteProfileResult, TasteProfileBundle, VintageStoryResult,
  AiMealPairingResult, MealPairingWineInput, MealPairingMatch,
  AiTerroirTwinResult, TerroirTwinMatch, AiPourCostResult, PourCostWine,
  PourCostWineInput, PourCostCourse, PourCostShoppingItem, WineSuggestion,
  WineSuggestionsResult,
} from "./types";
