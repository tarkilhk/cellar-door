"use server";

import { requireAdmin } from "@/server/auth-guard";
import { getAIConfig, setAIConfig } from "@/lib/ai/config";
import type { AIConfigData, ProviderSlot } from "@/lib/ai/config";
import { resetAIProvider } from "@/lib/ai";
import { openAIDefaultBaseUrl } from "@/lib/ai/deepseek";
import { OpenAIOAuthProvider } from "@/lib/ai/openai-oauth-provider";
import {
  getOpenAIOAuthStatus,
  startOpenAIOAuth,
  completeOpenAIOAuth,
  importOpenAIOAuthSession,
  getValidOpenAIAccessToken,
  disconnectOpenAIOAuth,
  OPENAI_RESOURCE,
  type OpenAIOAuthStatus,
  type StartOpenAIOAuthResult,
} from "@/lib/ai/openai-oauth";

/** Sentinels used in the admin UI for API keys that are already set and should be preserved. */
const API_KEY_PLACEHOLDER = "••••••••••••••••";

/**
 * Mask API keys for client-side display so plaintext keys never leave the server.
 * Replaces a non-empty key with a placeholder sentinel.
 */
function maskApiKey(val: string): string {
  return val ? API_KEY_PLACEHOLDER : "";
}

function maskConfig(config: AIConfigData): AIConfigData {
  return {
    ...config,
    text: { ...config.text, apiKey: maskApiKey(config.text.apiKey) },
    textFailover: { ...config.textFailover, apiKey: maskApiKey(config.textFailover.apiKey) },
    vision: { ...config.vision, apiKey: maskApiKey(config.vision.apiKey) },
    visionFailover: { ...config.visionFailover, apiKey: maskApiKey(config.visionFailover.apiKey) },
  };
}

/**
 * Get the current AI provider configuration.
 * Admin-only. API keys are masked for client-side display.
 */
export async function getAdminAIConfig(
  idToken: string
): Promise<{ error?: string; data?: AIConfigData }> {
  try {
    const admin = await requireAdmin(idToken);
    if (!admin.ok) return { error: admin.error };
    const config = await getAIConfig();
    return { data: maskConfig(config) };
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Failed to read AI config" };
  }
}

/** Normalise a base URL the way the request builder does, so two spellings of
 *  the same endpoint (trailing slash, trailing /v1) compare equal. */
function normalizeBaseUrl(url: string | undefined, provider: string): string {
  return (url || openAIDefaultBaseUrl(provider))
    .replace(/\/+$/, "")
    .replace(/\/v1$/, "");
}

/** Providers whose key travels to a configurable base URL. Gemini always goes
 *  to Google's fixed host, so its key cannot be redirected. */
const SENDS_KEY_TO_BASE_URL = new Set(["deepseek", "alibaba", "minimax"]);

type OpenAICompatProvider = "deepseek" | "alibaba" | "minimax";
const isOpenAICompat = (p: string): p is OpenAICompatProvider => SENDS_KEY_TO_BASE_URL.has(p);

/**
 * Resolve the key and endpoint for a test/model-fetch call. The UI shows
 * stored keys as the masked placeholder, so when the sentinel arrives here the
 * real key must be pulled from the stored config (first slot using this
 * provider that has a key) — otherwise the literal "••••" went straight into
 * an Authorization header, which crashes fetch with a cryptic ByteString
 * error (bullets aren't Latin-1).
 *
 * A key resolved from storage may only be sent to the base URL it was stored
 * against. `baseUrl` comes from the caller, so honouring it alongside a stored
 * key would turn this action into a way to read the decrypted key back out:
 * point it at any host and the key arrives in its Authorization header. Keys
 * are encrypted at rest and masked on read precisely so that cannot happen.
 * It matters most in single-user mode, where there is no admin sign-in and
 * anyone who can load /admin can call this.
 */
async function resolveTestApiKey(
  apiKey: string | undefined,
  provider: string,
  baseUrl: string | undefined
): Promise<{ key?: string; baseUrl?: string; error?: string }> {
  if (apiKey && apiKey !== API_KEY_PLACEHOLDER) {
    // HTTP header values must be Latin-1; real provider keys are printable
    // ASCII. Reject anything else with a readable message instead of letting
    // fetch throw "Cannot convert argument to a ByteString…".
    if (/[^\x21-\x7e]/.test(apiKey)) {
      return { error: "API key contains invalid characters — re-paste the key" };
    }
    // The caller supplied the key, so it is theirs to send where they like.
    return { key: apiKey, baseUrl };
  }
  if (apiKey === API_KEY_PLACEHOLDER) {
    const config = await getAIConfig();
    const slots = [config.text, config.textFailover, config.vision, config.visionFailover];
    const match = slots.find((s) => s.provider === provider && s.apiKey);
    if (!match) {
      return { error: "No stored API key found for this provider — re-enter the key" };
    }
    if (
      SENDS_KEY_TO_BASE_URL.has(provider) &&
      normalizeBaseUrl(baseUrl, provider) !== normalizeBaseUrl(match.baseUrl, provider)
    ) {
      return {
        error:
          "Save the new base URL before testing it, or re-enter the API key to test a different endpoint.",
      };
    }
    return { key: match.apiKey, baseUrl: match.baseUrl };
  }
  return { baseUrl };
}

/**
 * If an incoming apiKey is still the placeholder sentinel, replace it with the
 * existing decrypted key so the key is preserved on write.
 *
 * The placeholder only stands for "the key stored for THIS provider". It used
 * to resolve to whatever key the slot held, so switching a slot from Alibaba
 * to MiniMax without retyping the key saved the Alibaba key under MiniMax and
 * sent it there. After a provider switch, borrow the key another slot stored
 * for the new provider — only if that slot points at the same endpoint (the
 * same rule as resolveTestApiKey) — else refuse and ask for the key.
 */
function preserveUnchangedKeys(
  incoming: Partial<AIConfigData>,
  existing: AIConfigData
): string | undefined {
  const slotNames: Array<"text" | "textFailover" | "vision" | "visionFailover"> = ["text", "textFailover", "vision", "visionFailover"];
  for (const slot of slotNames) {
    const slotData = incoming[slot] as ProviderSlot | undefined;
    if (!slotData || slotData.apiKey !== API_KEY_PLACEHOLDER) continue;
    const own = existing[slot];
    if (!slotData.provider || slotData.provider === "mock" || slotData.provider === "openai-oauth") {
      slotData.apiKey = ""; // slot cleared or OAuth-backed — don't keep an API key nothing uses
      continue;
    }
    if (own.provider === slotData.provider) {
      if (
        SENDS_KEY_TO_BASE_URL.has(own.provider) &&
        own.apiKey &&
        normalizeBaseUrl(own.baseUrl, own.provider) !==
          normalizeBaseUrl(slotData.baseUrl, slotData.provider)
      ) {
        return `Re-enter the ${slotData.provider} API key for the ${slot} slot when changing its endpoint.`;
      }
      slotData.apiKey = own.apiKey;
      continue;
    }
    const donor = slotNames
      .map((name) => existing[name])
      .find((s) =>
        s.provider === slotData.provider && s.apiKey &&
        (!SENDS_KEY_TO_BASE_URL.has(s.provider) ||
          normalizeBaseUrl(s.baseUrl, s.provider) === normalizeBaseUrl(slotData.baseUrl, s.provider)));
    if (!donor) {
      return `Enter the ${slotData.provider} API key for the ${slot} slot — no saved ${slotData.provider} key matches its endpoint.`;
    }
    slotData.apiKey = donor.apiKey;
  }
  return undefined;
}

/**
 * Update the AI provider configuration.
 * API key placeholders from the admin form are resolved to the existing decrypted
 * key before saving, so stored encrypted keys are never accidentally overwritten with
 * the placeholder sentinel.
 */
export async function updateAdminAIConfig(
  idToken: string,
  updates: Partial<AIConfigData> & { updatedBy?: string }
): Promise<{ error?: string; data?: AIConfigData }> {
  try {
    const admin = await requireAdmin(idToken);
    if (!admin.ok) return { error: admin.error };

    // Resolve placeholder values to existing decrypted keys before saving
    const existing = await getAIConfig();
    const keyError = preserveUnchangedKeys(updates, existing);
    if (keyError) return { error: keyError };

    const config = await setAIConfig({ ...updates, updatedBy: admin.uid });
    resetAIProvider();
    return { data: maskConfig(config) };
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Failed to update AI config" };
  }
}

// ─── Model Info ─────────────────────────────────────────────

export interface ModelInfo {
  id: string;
  displayName: string;
  supportsVision: boolean;
  /** True for "thinking"/reasoning models (deepseek-reasoner, *-thinking,
   *  *-r1, qwq, …). They return their answer in a separate `reasoning_content`
   *  field and leave `content` empty/slow, which breaks the app's text
   *  extraction — flagged so admins steer clear. */
  isReasoning: boolean;
}

/** Detect reasoning / "thinking" models by id — incompatible with the app's
 *  content-based text path (they leave `content` empty). */
function isReasoningModel(id: string): boolean {
  return /(thinking|reasoner|reasoning|[-_]r1\b|qwq)/i.test(id);
}

/** Surface appropriate (non-reasoning) models first in the picker. */
function sortModels(models: ModelInfo[]): ModelInfo[] {
  return [...models].sort((a, b) =>
    a.isReasoning === b.isReasoning ? a.id.localeCompare(b.id) : a.isReasoning ? 1 : -1
  );
}

/**
 * Fetch available models from a given provider's API.
 */
export async function fetchAvailableModels(
  idToken: string,
  provider: "gemini" | OpenAICompatProvider | "openai-oauth",
  apiKey?: string,
  baseUrl?: string
): Promise<{ error?: string; data?: ModelInfo[] }> {
  try {
    const admin = await requireAdmin(idToken);
    if (!admin.ok) return { error: admin.error };

    if (provider === "openai-oauth") {
      const fetchWithToken = async (forceRefresh: boolean) => {
        const token = await getValidOpenAIAccessToken({ forceRefresh });
        return fetch(`${OPENAI_RESOURCE}/models`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(10_000),
        });
      };
      let res = await fetchWithToken(false);
      if (res.status === 401) {
        res = await fetchWithToken(true);
      }
      if (!res.ok) {
        const body = await res.text().catch(() => "no body");
        return { error: `OpenAI API returned ${res.status}: ${body.substring(0, 300)}` };
      }
      const json = (await res.json()) as {
        models?: Array<{ slug?: string; display_name?: string; visibility?: string; input_modalities?: string[] }>;
        data?: Array<{ id: string }>;
      };
      let models: ModelInfo[];
      if (Array.isArray(json.models)) {
        // SIWC catalog: filter visibility === "list" and preserve server order
        models = json.models
          .filter((m) => (!m.visibility || m.visibility === "list") && !!m.slug)
          .map((m) => ({
            id: m.slug!,
            displayName: m.display_name || m.slug!,
            supportsVision: Array.isArray(m.input_modalities)
              ? m.input_modalities.includes("image")
              : true,
            isReasoning: false,
          }));
      } else {
        models = (json.data || []).map((m) => ({
          id: m.id,
          displayName: m.id,
          supportsVision: true,
          isReasoning: false,
        }));
      }
      return { data: models };
    }

    const resolved = await resolveTestApiKey(apiKey, provider, baseUrl);
    if (resolved.error) return { error: resolved.error };
    apiKey = resolved.key;
    baseUrl = resolved.baseUrl;

    if (isOpenAICompat(provider)) {
      if (!apiKey) return { error: "API key is required" };
      const url = normalizeBaseUrl(baseUrl, provider) + "/v1/models";
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => "no body");
        return { error: `API returned ${res.status}: ${body.substring(0, 300)}` };
      }
      const json = await res.json();
      // Alibaba qwen-vl-* and MiniMax M3+ support vision; flag them. (MiniMax
      // M2.x is text-only — verified 2026-10-27: it can't see the image.)
      const models: ModelInfo[] = (json.data || []).map((m: { id: string }) => ({
        id: m.id,
        displayName: m.id,
        supportsVision:
          (provider === "alibaba" && /vl|vision|multimodal/i.test(m.id)) ||
          (provider === "minimax" && /^MiniMax-M([3-9]|\d{2})/i.test(m.id)),
        isReasoning: isReasoningModel(m.id),
      }));
      return { data: sortModels(models) };
    }

    if (provider === "gemini") {
      const key = apiKey || process.env.GEMINI_API_KEY;
      if (!key) return { error: "Gemini API key is not configured" };
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models?key=${key}`,
        { signal: AbortSignal.timeout(10000) }
      );
      if (!res.ok) return { error: `Gemini API returned status ${res.status}` };
      const json = await res.json();
      const models: ModelInfo[] = (json.models || [])
        .filter(
          (m: { name: string; supportedGenerationMethods?: string[] }) =>
            m.name.startsWith("models/gemini-") &&
            (!m.supportedGenerationMethods ||
              m.supportedGenerationMethods.includes("generateContent"))
        )
        .map((m: { name: string; displayName: string; supportedGenerationMethods?: string[] }) => ({
          id: m.name.replace("models/", ""),
          displayName: m.displayName || m.name.replace("models/", ""),
          supportsVision: (m.supportedGenerationMethods || []).includes("generateContent"),
          isReasoning: isReasoningModel(m.name),
        }));
      return { data: sortModels(models) };
    }

    return { error: `Unsupported provider: ${provider}` };
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Failed to fetch models" };
  }
}

// ─── Connection Test ────────────────────────────────────────

/**
 * Test a provider's API connection. When `model` is specified, tests that exact
 * model (running a minimal inference request for OpenAI OAuth and OpenAI-compat
 * providers, or checking the model endpoint for Gemini) so invalid model names
 * fail immediately instead of falsely reporting OK.
 */
export async function testProviderConnection(
  idToken: string,
  provider: "gemini" | OpenAICompatProvider | "openai-oauth" | "mock",
  apiKey?: string,
  baseUrl?: string,
  model?: string
): Promise<{ error?: string; data?: { success: boolean; latency: number } }> {
  try {
    const admin = await requireAdmin(idToken);
    if (!admin.ok) return { error: admin.error };

    if (provider === "mock") return { data: { success: true, latency: 0 } };

    const trimmedModel = model?.trim() || "";

    if (provider === "openai-oauth") {
      const start = Date.now();
      if (trimmedModel) {
        // Run a tiny live Responses API request so both the model slug AND
        // ChatGPT plan usage inference admission are verified end-to-end.
        const client = new OpenAIOAuthProvider(trimmedModel);
        await client.chat("Reply with OK.", [{ role: "user", content: "Ping" }]);
        return { data: { success: true, latency: Date.now() - start } };
      }
      const attempt = async (forceRefresh: boolean) => {
        const token = await getValidOpenAIAccessToken({ forceRefresh });
        return fetch(`${OPENAI_RESOURCE}/models`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(10_000),
        });
      };
      let res = await attempt(false);
      if (res.status === 401) {
        res = await attempt(true);
      }
      const latency = Date.now() - start;
      if (!res.ok) {
        const body = await res.text().catch(() => "no body");
        return { error: `OpenAI API returned ${res.status}: ${body.substring(0, 300)}` };
      }
      return { data: { success: true, latency } };
    }

    const resolved = await resolveTestApiKey(apiKey, provider, baseUrl);
    if (resolved.error) return { error: resolved.error };
    apiKey = resolved.key;
    baseUrl = resolved.baseUrl;

    if (isOpenAICompat(provider)) {
      if (!apiKey) return { error: "API key is not configured" };
      const root = normalizeBaseUrl(baseUrl, provider);
      const start = Date.now();
      const res = trimmedModel
        ? await fetch(`${root}/v1/chat/completions`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify({
              model: trimmedModel,
              messages: [{ role: "user", content: "Reply with OK" }],
              max_tokens: 8,
              ...(provider === "minimax" ? { reasoning_effort: "low" } : {}),
            }),
            signal: AbortSignal.timeout(15_000),
          })
        : await fetch(`${root}/v1/models`, {
            headers: { Authorization: `Bearer ${apiKey}` },
            signal: AbortSignal.timeout(10_000),
          });
      const latency = Date.now() - start;
      if (!res.ok) {
        const body = await res.text().catch(() => "no body");
        return { error: `API returned ${res.status}: ${body.substring(0, 300)}` };
      }
      return { data: { success: true, latency } };
    }
    if (provider === "gemini") {
      const key = apiKey || process.env.GEMINI_API_KEY;
      if (!key) return { error: "Gemini API key is not configured" };
      const start = Date.now();
      const geminiModel = trimmedModel.replace(/^models\//, "");
      const url = geminiModel
        ? `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(geminiModel)}?key=${key}`
        : `https://generativelanguage.googleapis.com/v1beta/models?key=${key}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
      const latency = Date.now() - start;
      if (!res.ok) {
        const body = await res.text().catch(() => "no body");
        return { error: `Gemini API returned ${res.status}: ${body.substring(0, 300)}` };
      }
      return { data: { success: true, latency } };
    }
    return { error: `Unknown provider: ${provider}` };
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Connection test failed" };
  }
}

// ─── OpenAI OAuth ("Sign in with ChatGPT") Admin Actions ────

export async function getOpenAIOAuthAdminStatus(
  idToken: string
): Promise<{ error?: string; data?: OpenAIOAuthStatus }> {
  try {
    const admin = await requireAdmin(idToken);
    if (!admin.ok) return { error: admin.error };
    return { data: await getOpenAIOAuthStatus() };
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Failed to read OpenAI OAuth status" };
  }
}

export async function startOpenAIOAuthFlow(
  idToken: string,
  options?: { redirectUri?: string; forceReconsent?: boolean; startFreshRegistration?: boolean }
): Promise<{ error?: string; data?: StartOpenAIOAuthResult }> {
  try {
    const admin = await requireAdmin(idToken);
    if (!admin.ok) return { error: admin.error };
    return { data: await startOpenAIOAuth(options) };
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Failed to start OpenAI sign-in" };
  }
}

export async function completeOpenAIOAuthFlow(
  idToken: string,
  callbackUrl: string
): Promise<{ error?: string; data?: OpenAIOAuthStatus }> {
  try {
    const admin = await requireAdmin(idToken);
    if (!admin.ok) return { error: admin.error };
    return { data: await completeOpenAIOAuth(callbackUrl) };
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Failed to complete OpenAI sign-in" };
  }
}

export async function importOpenAIOAuthCredentials(
  idToken: string,
  jsonPayload: string
): Promise<{ error?: string; data?: OpenAIOAuthStatus }> {
  try {
    const admin = await requireAdmin(idToken);
    if (!admin.ok) return { error: admin.error };
    return { data: await importOpenAIOAuthSession(jsonPayload) };
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Failed to import credentials" };
  }
}

export async function refreshOpenAIOAuthNow(
  idToken: string
): Promise<{ error?: string; data?: OpenAIOAuthStatus }> {
  try {
    const admin = await requireAdmin(idToken);
    if (!admin.ok) return { error: admin.error };
    await getValidOpenAIAccessToken({ forceRefresh: true });
    return { data: await getOpenAIOAuthStatus() };
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Failed to refresh token" };
  }
}

export async function disconnectOpenAIOAuthSession(
  idToken: string,
  options?: { clearClientRegistration?: boolean }
): Promise<{ error?: string; data?: { status: OpenAIOAuthStatus; remoteRevoked: boolean } }> {
  try {
    const admin = await requireAdmin(idToken);
    if (!admin.ok) return { error: admin.error };
    return { data: await disconnectOpenAIOAuth(options) };
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Failed to disconnect OpenAI OAuth" };
  }
}
