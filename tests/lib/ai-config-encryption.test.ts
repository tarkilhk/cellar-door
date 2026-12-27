import { describe, it, expect, vi, afterEach } from "vitest";

/**
 * AI provider keys are secrets. In production they must be encrypted at rest,
 * so saving one without a valid ENCRYPTION_KEY fails instead of silently
 * storing plaintext.
 */

const findUnique = vi.fn();
const upsert = vi.fn();
vi.mock("@/lib/db", () => ({
  prisma: {
    aIConfig: {
      findUnique: (...a: unknown[]) => findUnique(...a),
      upsert: (...a: unknown[]) => upsert(...a),
    },
  },
}));

const slot = { provider: "gemini", apiKey: "secret-key", model: "", baseUrl: "" };

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  findUnique.mockReset();
  upsert.mockReset();
});

describe("setAIConfig and ENCRYPTION_KEY", () => {
  it("refuses to store provider keys unencrypted in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("ENCRYPTION_KEY", "");
    findUnique.mockResolvedValue(null);
    const { setAIConfig } = await import("@/lib/ai/config");
    await expect(setAIConfig({ text: slot } as never)).rejects.toThrow(/ENCRYPTION_KEY/);
    expect(upsert).not.toHaveBeenCalled();
  });

  it("encrypts provider keys when ENCRYPTION_KEY is set", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("ENCRYPTION_KEY", "a".repeat(64));
    findUnique.mockResolvedValue(null);
    upsert.mockResolvedValue({});
    const { setAIConfig } = await import("@/lib/ai/config");
    await setAIConfig({ text: slot } as never);
    const row = upsert.mock.calls[0][0].create;
    expect(row.textApiKey).not.toBe("secret-key");
    expect(row.textApiKey.split(":")).toHaveLength(3);
  });

  it("aborts setAIConfig on transient DB read failure instead of wiping stored keys", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("ENCRYPTION_KEY", "a".repeat(64));
    findUnique.mockRejectedValue(new Error("connection timeout"));
    const { setAIConfig } = await import("@/lib/ai/config");
    await expect(setAIConfig({ enabled: false })).rejects.toThrow(/connection timeout/);
    expect(upsert).not.toHaveBeenCalled();
  });

  it("refuses to double-encrypt ciphertext when ENCRYPTION_KEY does not match", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("ENCRYPTION_KEY", "a".repeat(64));
    const { encrypt } = await import("@/lib/encryption");
    const encryptedWithKeyA = encrypt("sk-original-secret");

    vi.stubEnv("ENCRYPTION_KEY", "b".repeat(64));
    findUnique.mockResolvedValue({
      id: "default",
      textProvider: "deepseek",
      textApiKey: encryptedWithKeyA,
      textModel: "deepseek-chat",
      textBaseUrl: "",
      textFailoverProvider: "",
      textFailoverApiKey: null,
      textFailoverModel: "",
      textFailoverBaseUrl: "",
      visionProvider: "",
      visionApiKey: null,
      visionModel: "",
      visionBaseUrl: "",
      visionFailoverProvider: "",
      visionFailoverApiKey: null,
      visionFailoverModel: "",
      visionFailoverBaseUrl: "",
      enabled: true,
    });
    const { setAIConfig } = await import("@/lib/ai/config");
    await expect(setAIConfig({ enabled: true })).rejects.toThrow(/ENCRYPTION_KEY/);
    expect(upsert).not.toHaveBeenCalled();
  });
});
