import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { AIConfigCard } from "@/components/admin/ai-config-card";
import type { AIConfigData } from "@/lib/ai/config";
import type { OpenAIOAuthStatus } from "@/lib/ai/openai-oauth";

const emptySlot = { provider: "" as const, apiKey: "", model: "", baseUrl: "" };

function makeConfig(overrides: Partial<AIConfigData> = {}): AIConfigData {
  return {
    text: { provider: "openai-oauth", apiKey: "", model: "sovgbhl-6.1", baseUrl: "" },
    textFailover: emptySlot,
    vision: emptySlot,
    visionFailover: emptySlot,
    enabled: true,
    ...overrides,
  };
}

const connectedOAuth: OpenAIOAuthStatus = {
  connected: true,
  hasClientId: true,
  email: "tarkil@gmail.com",
  planUsageEnabled: true,
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  lastRefreshedAt: new Date().toISOString(),
  lastError: null,
  hostId: "urn:uuid:test-host",
  pendingActive: false,
};

describe("AIConfigCard — model dropdown & test validation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("auto-fetches available models for connected OpenAI OAuth, warns on unknown model, and passes model to Test", async () => {
    const onFetchModels = vi.fn().mockResolvedValue({
      data: [
        { id: "gpt-5.4", displayName: "GPT-5.4", supportsVision: true, isReasoning: false },
        { id: "gpt-5.4-mini", displayName: "GPT-5.4 Mini", supportsVision: true, isReasoning: false },
      ],
    });
    const onTestConnection = vi.fn().mockResolvedValue({
      error: "OpenAI Responses API error 400 (model_not_found)",
    });

    render(
      <AIConfigCard
        config={makeConfig()}
        onSave={vi.fn().mockResolvedValue({})}
        onFetchModels={onFetchModels}
        onTestConnection={onTestConnection}
        openAIOAuth={connectedOAuth}
      />
    );

    // Auto-fetches models without needing the user to click "Models"
    await waitFor(() =>
      expect(onFetchModels).toHaveBeenCalledWith("openai-oauth", undefined, undefined)
    );

    // Warns that the saved fake model isn't in the provider's available list
    expect(
      await screen.findByText(/is not in this provider's available models/i)
    ).toBeTruthy();

    // Clicking Test forwards the entered model name and surfaces the server error
    fireEvent.click(screen.getByRole("button", { name: /^Test$/i }));
    await waitFor(() =>
      expect(onTestConnection).toHaveBeenCalledWith(
        "openai-oauth",
        undefined,
        undefined,
        "sovgbhl-6.1"
      )
    );
    expect(
      await screen.findByText(/OpenAI Responses API error 400/i)
    ).toBeTruthy();
  });
});
