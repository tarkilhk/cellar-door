import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { generateKeyPairSync, sign as cryptoSign } from "crypto";

process.env.DATABASE_URL = "postgresql://stub";
process.env.ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

// In-memory store backing the mocked Prisma OpenAIOAuth singleton row
let storedRow: Record<string, unknown> | null = null;

vi.mock("@/lib/db", () => ({
  prisma: {
    openAIOAuth: {
      findUnique: vi.fn(async () => (storedRow ? { ...storedRow } : null)),
      upsert: vi.fn(async ({ create }: { create: Record<string, unknown> }) => {
        if (!storedRow) storedRow = { planUsageEnabled: false, ...create };
        return { ...storedRow };
      }),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        storedRow = { ...(storedRow || {}), ...data };
        return { ...storedRow };
      }),
    },
  },
}));

const resetAIProviderSpy = vi.fn();
vi.mock("@/lib/ai/index", () => ({
  resetAIProvider: () => resetAIProviderSpy(),
}));

import {
  startOpenAIOAuth,
  completeOpenAIOAuth,
  getValidOpenAIAccessToken,
  importOpenAIOAuthSession,
  disconnectOpenAIOAuth,
  validateLoopbackRedirectUri,
  _resetJwksCache,
  OPENAI_ISSUER,
  OPENAI_TOKEN_URL,
  OPENAI_JWKS_URL,
  OPENAI_REVOKE_URL,
  OPENAI_PLAN_SCOPE,
  DYNAMIC_CLIENT_ID,
} from "@/lib/ai/openai-oauth";

// Generate a real ephemeral RSA keypair for RS256 ID-token signature tests
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const publicJwk = { ...publicKey.export({ format: "jwk" }), kid: "test-kid-1", alg: "RS256", use: "sig" };

function signTestIdToken(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "test-kid-1" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const sig = cryptoSign("RSA-SHA256", Buffer.from(`${header}.${payload}`), privateKey).toString("base64url");
  return `${header}.${payload}.${sig}`;
}

describe("validateLoopbackRedirectUri", () => {
  it("accepts http://127.0.0.1:<port>/auth/callback and rejects localhost or wrong paths", () => {
    expect(validateLoopbackRedirectUri("http://127.0.0.1:3000/auth/callback")).toBe(
      "http://127.0.0.1:3000/auth/callback"
    );
    expect(() => validateLoopbackRedirectUri("http://localhost:3000/auth/callback")).toThrow(/127\.0\.0\.1/);
    expect(() => validateLoopbackRedirectUri("https://127.0.0.1:3000/auth/callback")).toThrow(/http:\/\/127\.0\.0\.1/);
    expect(() => validateLoopbackRedirectUri("http://127.0.0.1:3000/callback")).toThrow(/\/auth\/callback/);
  });
});

describe("OpenAI OAuth PKCE flow & auto-refresh", () => {
  beforeEach(() => {
    storedRow = null;
    resetAIProviderSpy.mockClear();
    _resetJwksCache();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("starts dynamic registration on first sign-in and exchanges code with RS256 ID token validation", async () => {
    const start = await startOpenAIOAuth();
    expect(start.isReauth).toBe(false);

    const authUrl = new URL(start.authorizeUrl);
    expect(authUrl.searchParams.get("client_id")).toBe(DYNAMIC_CLIENT_ID);
    expect(authUrl.searchParams.get("agent_name_hint")).toBe("Cellar Door");
    expect(authUrl.searchParams.get("ext_agent_host_id")).toMatch(/^urn:uuid:/);
    expect(authUrl.searchParams.get("scope")).toContain(OPENAI_PLAN_SCOPE);
    expect(authUrl.searchParams.get("resource")).toBe("https://api.openai.com/v1");
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");

    const state = authUrl.searchParams.get("state")!;
    const nonce = authUrl.searchParams.get("nonce")!;
    const issuedClientId = "oaiapp_test123";
    const idToken = signTestIdToken({
      iss: OPENAI_ISSUER,
      aud: issuedClientId,
      sub: "user-sub-1",
      email: "sommelier@example.com",
      nonce,
      exp: Math.floor(Date.now() / 1000) + 3600,
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === OPENAI_TOKEN_URL) {
        return new Response(
          JSON.stringify({
            access_token: "at-fresh-1",
            refresh_token: "rt-fresh-1",
            id_token: idToken,
            expires_in: 3600,
            scope: `openid profile email offline_access resource.invoke ${OPENAI_PLAN_SCOPE}`,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url === OPENAI_JWKS_URL) {
        return new Response(JSON.stringify({ keys: [publicJwk] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const callbackUrl = `http://127.0.0.1:1455/auth/callback?code=authcode-xyz&state=${state}&client_id=${issuedClientId}`;
    const status = await completeOpenAIOAuth(callbackUrl);

    expect(status.connected).toBe(true);
    expect(status.planUsageEnabled).toBe(true);
    expect(status.email).toBe("sommelier@example.com");
    expect(resetAIProviderSpy).toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    // Tokens must be encrypted at rest, not plaintext
    expect(storedRow?.accessToken).not.toBe("at-fresh-1");
    expect(storedRow?.refreshToken).not.toBe("rt-fresh-1");

    // Subsequent start reuses issued client_id and omits agent_name_hint
    const reauth = await startOpenAIOAuth();
    expect(reauth.isReauth).toBe(true);
    const reauthUrl = new URL(reauth.authorizeUrl);
    expect(reauthUrl.searchParams.get("client_id")).toBe(issuedClientId);
    expect(reauthUrl.searchParams.get("agent_name_hint")).toBeNull();
    expect(reauthUrl.searchParams.get("id_token_hint")).toBe(idToken);
    expect(reauthUrl.searchParams.get("login_hint")).toBe("sommelier@example.com");
  });

  it("serializes concurrent token refreshes so rotating refresh tokens are only exchanged once", async () => {
    const initial = await importOpenAIOAuthSession(
      JSON.stringify({
        client_id: "oaiapp_serial",
        access_token: "at-expiring",
        refresh_token: "rt-1",
        scopes: [OPENAI_PLAN_SCOPE],
        // Already within the 5-minute refresh window
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      })
    );
    expect(initial.connected).toBe(true);

    let refreshCount = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      expect(String(input)).toBe(OPENAI_TOKEN_URL);
      refreshCount += 1;
      await new Promise((r) => setTimeout(r, 20));
      return new Response(
        JSON.stringify({
          access_token: `at-rotated-${refreshCount}`,
          refresh_token: `rt-rotated-${refreshCount}`,
          expires_in: 3600,
          scope: `openid offline_access ${OPENAI_PLAN_SCOPE}`,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

    // 5 concurrent callers (like bulk enrichment CONCURRENCY = 5)
    const tokens = await Promise.all([
      getValidOpenAIAccessToken(),
      getValidOpenAIAccessToken(),
      getValidOpenAIAccessToken(),
      getValidOpenAIAccessToken(),
      getValidOpenAIAccessToken(),
    ]);

    expect(refreshCount).toBe(1);
    expect(tokens).toEqual([
      "at-rotated-1",
      "at-rotated-1",
      "at-rotated-1",
      "at-rotated-1",
      "at-rotated-1",
    ]);
  });

  it("clears unusable tokens on terminal invalid_grant refresh error, but keeps tokens on transient 503", async () => {
    await importOpenAIOAuthSession(
      JSON.stringify({
        client_id: "oaiapp_err",
        access_token: "at-old",
        refresh_token: "rt-old",
        scopes: [OPENAI_PLAN_SCOPE],
        expires_at: new Date(Date.now() - 10_000).toISOString(),
      })
    );

    // 1. Transient 503 preserves credentials
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "temporarily_unavailable" }), { status: 503 })
    );
    await expect(getValidOpenAIAccessToken()).rejects.toThrow(/Temporary OpenAI token refresh error/);
    expect(storedRow?.refreshToken).toBeTruthy();

    // 2. Terminal invalid_grant clears tokens and disables planUsageEnabled
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 })
    );
    await expect(getValidOpenAIAccessToken()).rejects.toThrow(/session expired/i);
    expect(storedRow?.accessToken).toBeNull();
    expect(storedRow?.refreshToken).toBeNull();
    expect(storedRow?.planUsageEnabled).toBe(false);
    // Retains clientId for clean re-auth
    expect(storedRow?.clientId).toBe("oaiapp_err");
  });

  it("preserves this host's ext_agent_host_id on import and revokes refresh token on disconnect", async () => {
    const start = await startOpenAIOAuth();
    const originalHostId = new URL(start.authorizeUrl).searchParams.get("ext_agent_host_id");

    await importOpenAIOAuthSession(
      JSON.stringify({
        client_id: "oaiapp_vm",
        ext_agent_host_id: "urn:uuid:some-laptop-id-that-must-not-overwrite",
        access_token: "at-vm",
        refresh_token: "rt-vm",
        scopes: [OPENAI_PLAN_SCOPE],
      })
    );
    expect(storedRow?.hostId).toBe(originalHostId);

    const revokeSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("", { status: 200 }));
    const { status, remoteRevoked } = await disconnectOpenAIOAuth();
    expect(remoteRevoked).toBe(true);
    expect(status.connected).toBe(false);
    expect(status.hostId).toBe(originalHostId);
    expect(revokeSpy).toHaveBeenCalledWith(
      OPENAI_REVOKE_URL,
      expect.objectContaining({ method: "POST" })
    );
  });
});
