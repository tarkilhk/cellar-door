/**
 * OpenAI OAuth ("Sign in with ChatGPT" — ChatGPT plan usage) manager.
 *
 * Implements OpenAI's documented OAuth 2.0 + PKCE + dynamic client registration
 * flow for open-source / self-hosted apps:
 *   - Authorization: https://auth.openai.com/api/accounts/authorize
 *   - Token / Refresh: https://auth.openai.com/api/accounts/oauth/token
 *   - Revocation: https://auth.openai.com/api/accounts/oauth/revoke
 *   - JWKS: https://auth.openai.com/.well-known/jwks.json
 *   - Resource: https://api.openai.com/v1
 *
 * Tokens and PKCE verifiers are encrypted at rest with ENCRYPTION_KEY.
 * Concurrent refreshes are serialized so rotating refresh tokens cannot race.
 */

import {
  createHash,
  createPublicKey,
  randomBytes,
  randomUUID,
  timingSafeEqual,
  verify as cryptoVerify,
  type JsonWebKey as CryptoJsonWebKey,
} from "crypto";
import { prisma } from "@/lib/db";
import { encrypt, decrypt, looksEncrypted } from "@/lib/encryption";

async function invalidateProviderRouter(): Promise<void> {
  const { resetAIProvider } = await import("./index");
  resetAIProvider();
}

export const OPENAI_ISSUER = "https://auth.openai.com";
export const OPENAI_AUTHORIZE_URL = "https://auth.openai.com/api/accounts/authorize";
export const OPENAI_TOKEN_URL = "https://auth.openai.com/api/accounts/oauth/token";
export const OPENAI_REVOKE_URL = "https://auth.openai.com/api/accounts/oauth/revoke";
export const OPENAI_JWKS_URL = "https://auth.openai.com/.well-known/jwks.json";
export const OPENAI_RESOURCE = "https://api.openai.com/v1";
export const OPENAI_PLAN_SCOPE = "chatgpt.tokens.use.direct";
export const OPENAI_OAUTH_SCOPES = [
  "openid",
  "profile",
  "email",
  "offline_access",
  "resource.invoke",
  OPENAI_PLAN_SCOPE,
].join(" ");
export const DYNAMIC_CLIENT_ID = "dynamic_agent_client";
export const AGENT_NAME_HINT = "Cellar Door";
export const DEFAULT_LOOPBACK_REDIRECT_URI = "http://127.0.0.1:1455/auth/callback";

/** Proactively refresh access tokens this far before expiry (5 minutes). */
const REFRESH_WINDOW_MS = 5 * 60 * 1000;
/** Pending PKCE state validity window (15 minutes). */
const PENDING_TTL_MS = 15 * 60 * 1000;
/** JWKS cache TTL (1 hour). */
const JWKS_TTL_MS = 60 * 60 * 1000;

/** Terminal OAuth refresh error codes that mean the refresh token can no longer be used. */
const TERMINAL_REFRESH_ERRORS = new Set([
  "invalid_grant",
  "invalid_refresh_token",
  "token_expired",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
  "invalid_client",
]);

let warnedPlaintextOAuth = false;

/** Safe, non-secret status returned to the /admin UI. */
export interface OpenAIOAuthStatus {
  connected: boolean;
  hasClientId: boolean;
  email: string | null;
  planUsageEnabled: boolean;
  expiresAt: string | null;
  lastRefreshedAt: string | null;
  lastError: string | null;
  hostId: string | null;
  pendingActive: boolean;
}

export interface StartOpenAIOAuthResult {
  authorizeUrl: string;
  redirectUri: string;
  isReauth: boolean;
}

// ─── Encryption helpers (matches src/lib/ai/config.ts policy) ────────

function encryptSecret(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    return encrypt(value);
  } catch {
    if (process.env.NODE_ENV === "production") {
      throw new Error(
        "ENCRYPTION_KEY is not set (or not 64 hex characters), so OpenAI OAuth " +
          "tokens can't be saved securely. Set ENCRYPTION_KEY and try again."
      );
    }
    if (!warnedPlaintextOAuth) {
      warnedPlaintextOAuth = true;
      console.warn(
        "[openai-oauth] ENCRYPTION_KEY is not set — OAuth tokens are being stored UNENCRYPTED in development."
      );
    }
    return value;
  }
}

function decryptSecret(value: string | null | undefined): string {
  if (!value) return "";
  try {
    return decrypt(value);
  } catch {
    if (looksEncrypted(value)) {
      throw new Error(
        "Failed to decrypt stored OpenAI OAuth token — verify ENCRYPTION_KEY matches the key used to save it."
      );
    }
    // Legacy / dev unencrypted fallback
    return value;
  }
}

// ─── Validation helpers ──────────────────────────────────────────────

/**
 * Validate a loopback redirect URI per OpenAI SIWC rules:
 * scheme must be http, host must be 127.0.0.1 (never localhost),
 * and path must be /auth/callback.
 */
export function validateLoopbackRedirectUri(raw?: string): string {
  const candidate = (raw || DEFAULT_LOOPBACK_REDIRECT_URI).trim();
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error("Invalid redirect URI");
  }
  if (parsed.protocol !== "http:") {
    throw new Error("OpenAI OAuth loopback redirect URI must use http://127.0.0.1");
  }
  if (parsed.hostname !== "127.0.0.1") {
    throw new Error("OpenAI OAuth loopback redirect URI must use 127.0.0.1 (not localhost)");
  }
  if (parsed.pathname !== "/auth/callback") {
    throw new Error("OpenAI OAuth redirect URI path must be /auth/callback");
  }
  if (!parsed.port || !/^\d+$/.test(parsed.port)) {
    throw new Error("OpenAI OAuth loopback redirect URI must include a port");
  }
  return `http://127.0.0.1:${parsed.port}/auth/callback`;
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function hasScope(scopeStr: string | null | undefined, target: string): boolean {
  if (!scopeStr) return false;
  return scopeStr.split(/\s+/).includes(target);
}

// ─── JWKS + ID Token verification ────────────────────────────────────

interface JWKEntry extends CryptoJsonWebKey {
  kid?: string;
  use?: string;
  alg?: string;
}

let jwksCache: { keys: JWKEntry[]; fetchedAt: number } | null = null;

async function getJwks(forceRefresh = false): Promise<JWKEntry[]> {
  if (!forceRefresh && jwksCache && Date.now() - jwksCache.fetchedAt < JWKS_TTL_MS) {
    return jwksCache.keys;
  }
  const res = await fetch(OPENAI_JWKS_URL, {
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch OpenAI JWKS (HTTP ${res.status})`);
  }
  const json = (await res.json()) as { keys?: JWKEntry[] };
  const keys = Array.isArray(json.keys) ? json.keys : [];
  if (keys.length === 0) {
    throw new Error("OpenAI JWKS returned no signing keys");
  }
  jwksCache = { keys, fetchedAt: Date.now() };
  return keys;
}

/** Clear in-memory JWKS cache (for tests). */
export function _resetJwksCache(): void {
  jwksCache = null;
}

interface VerifiedIdTokenClaims {
  sub: string;
  email: string | null;
  iss: string;
  aud: string | string[];
  exp: number;
  nonce?: string;
}

function decodeJwtPart<T>(segment: string): T {
  const json = Buffer.from(segment, "base64url").toString("utf8");
  return JSON.parse(json) as T;
}

export async function verifyOpenAIIdToken(
  idToken: string,
  expectedClientId: string,
  expectedNonce: string
): Promise<VerifiedIdTokenClaims> {
  const parts = idToken.split(".");
  if (parts.length !== 3) {
    throw new Error("Invalid ID token format");
  }
  const [headerB64, payloadB64, sigB64] = parts;
  const header = decodeJwtPart<{ alg?: string; kid?: string }>(headerB64);
  if (header.alg !== "RS256") {
    throw new Error(`Unsupported ID token algorithm: ${header.alg ?? "none"}`);
  }

  let keys = await getJwks(false);
  let jwk = header.kid ? keys.find((k) => k.kid === header.kid) : keys[0];
  if (!jwk && header.kid) {
    keys = await getJwks(true);
    jwk = keys.find((k) => k.kid === header.kid);
  }
  if (!jwk) {
    throw new Error("No matching OpenAI JWKS key found for ID token");
  }

  const publicKey = createPublicKey({ key: jwk, format: "jwk" });
  const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, "utf8");
  const signature = Buffer.from(sigB64, "base64url");
  const validSig = cryptoVerify("RSA-SHA256", signingInput, publicKey, signature);
  if (!validSig) {
    throw new Error("ID token signature verification failed");
  }

  const claims = decodeJwtPart<VerifiedIdTokenClaims>(payloadB64);
  if (claims.iss !== OPENAI_ISSUER) {
    throw new Error(`Invalid ID token issuer: ${claims.iss}`);
  }
  const audList = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audList.includes(expectedClientId)) {
    throw new Error("ID token audience does not match issued client_id");
  }
  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof claims.exp !== "number" || claims.exp < nowSec - 60) {
    throw new Error("ID token is expired");
  }
  if (!claims.nonce || !safeEqual(claims.nonce, expectedNonce)) {
    throw new Error("ID token nonce mismatch");
  }
  if (!claims.sub || typeof claims.sub !== "string") {
    throw new Error("ID token missing subject (sub)");
  }

  return {
    ...claims,
    email: typeof claims.email === "string" && claims.email ? claims.email : null,
  };
}

/** Decode JWT payload claims without verifying signature (for reading access-token expiry on import). */
function decodeUnverifiedJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    return decodeJwtPart<Record<string, unknown>>(parts[1]);
  } catch {
    return null;
  }
}

// ─── DB Singleton helpers ────────────────────────────────────────────

async function ensureOAuthRow() {
  const existing = await prisma.openAIOAuth.findUnique({ where: { id: "default" } });
  if (existing) return existing;
  return prisma.openAIOAuth.upsert({
    where: { id: "default" },
    create: {
      id: "default",
      hostId: `urn:uuid:${randomUUID()}`,
    },
    update: {},
  });
}

// ─── Public API ──────────────────────────────────────────────────────

/** True if an active OpenAI OAuth session with ChatGPT plan usage is stored. */
export async function hasActiveOpenAIOAuth(): Promise<boolean> {
  try {
    const row = await prisma.openAIOAuth.findUnique({
      where: { id: "default" },
      select: { accessToken: true, refreshToken: true, clientId: true, planUsageEnabled: true },
    });
    return !!(row && row.clientId && row.planUsageEnabled && (row.accessToken || row.refreshToken));
  } catch {
    return false;
  }
}

/** Non-secret status for the /admin UI. */
export async function getOpenAIOAuthStatus(): Promise<OpenAIOAuthStatus> {
  try {
    const row = await prisma.openAIOAuth.findUnique({ where: { id: "default" } });
    if (!row) {
      return {
        connected: false,
        hasClientId: false,
        email: null,
        planUsageEnabled: false,
        expiresAt: null,
        lastRefreshedAt: null,
        lastError: null,
        hostId: null,
        pendingActive: false,
      };
    }
    const connected = !!(row.clientId && (row.accessToken || row.refreshToken));
    const pendingActive = !!(
      row.pendingState &&
      row.pendingCreatedAt &&
      Date.now() - row.pendingCreatedAt.getTime() < PENDING_TTL_MS
    );
    return {
      connected,
      hasClientId: !!row.clientId,
      email: row.email ?? null,
      planUsageEnabled: row.planUsageEnabled,
      expiresAt: row.expiresAt?.toISOString() ?? null,
      lastRefreshedAt: row.lastRefreshedAt?.toISOString() ?? null,
      lastError: row.lastError ?? null,
      hostId: row.hostId,
      pendingActive,
    };
  } catch {
    return {
      connected: false,
      hasClientId: false,
      email: null,
      planUsageEnabled: false,
      expiresAt: null,
      lastRefreshedAt: null,
      lastError: null,
      hostId: null,
      pendingActive: false,
    };
  }
}

/**
 * Start a PKCE OAuth authorization flow with OpenAI ("Sign in with ChatGPT").
 * Uses `dynamic_agent_client` on first registration, or reuses the saved
 * issued `client_id` on returning sign-ins.
 */
export async function startOpenAIOAuth(options?: {
  redirectUri?: string;
  forceReconsent?: boolean;
  startFreshRegistration?: boolean;
}): Promise<StartOpenAIOAuthResult> {
  const row = await ensureOAuthRow();
  const redirectUri = validateLoopbackRedirectUri(options?.redirectUri);

  const state = randomBytes(32).toString("base64url");
  const nonce = randomBytes(32).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");

  const useExistingClient = !options?.startFreshRegistration && !!row.clientId;
  const params = new URLSearchParams({
    client_id: useExistingClient ? row.clientId! : DYNAMIC_CLIENT_ID,
    ext_agent_host_id: row.hostId,
    response_type: "code",
    redirect_uri: redirectUri,
    scope: OPENAI_OAUTH_SCOPES,
    resource: OPENAI_RESOURCE,
    state,
    nonce,
    code_challenge_method: "S256",
    code_challenge: challenge,
  });

  if (!useExistingClient) {
    params.set("agent_name_hint", AGENT_NAME_HINT);
  } else {
    const retainedIdToken = decryptSecret(row.idToken);
    if (retainedIdToken) params.set("id_token_hint", retainedIdToken);
    if (row.email) params.set("login_hint", row.email);
  }

  if (options?.forceReconsent) {
    params.set("prompt", "consent");
  }

  await prisma.openAIOAuth.update({
    where: { id: "default" },
    data: {
      pendingState: state,
      pendingNonce: nonce,
      pendingVerifier: encryptSecret(verifier),
      pendingRedirectUri: redirectUri,
      pendingCreatedAt: new Date(),
      ...(options?.startFreshRegistration
        ? { clientId: null, subject: null, email: null, idToken: null }
        : {}),
    },
  });

  return {
    authorizeUrl: `${OPENAI_AUTHORIZE_URL}?${params.toString()}`,
    redirectUri,
    isReauth: useExistingClient,
  };
}

/** Parse query parameters from either a full callback URL or a bare query string. */
function parseCallbackParams(input: string): URLSearchParams {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error("Paste the full callback URL from your browser address bar.");
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return new URL(trimmed).searchParams;
  }
  const qIdx = trimmed.indexOf("?");
  if (qIdx >= 0) {
    return new URLSearchParams(trimmed.slice(qIdx + 1));
  }
  return new URLSearchParams(trimmed);
}

interface OAuthTokenResponse {
  access_token?: string;
  refresh_token?: string;
  id_token?: string;
  token_type?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
  error_description?: string;
}

/**
 * Complete the PKCE flow from the callback URL (either via /auth/callback on
 * localhost or pasted into /admin on a remote/Docker install).
 */
export async function completeOpenAIOAuth(callbackInput: string): Promise<OpenAIOAuthStatus> {
  const params = parseCallbackParams(callbackInput);
  const row = await prisma.openAIOAuth.findUnique({ where: { id: "default" } });

  if (!row || !row.pendingState || !row.pendingVerifier || !row.pendingNonce || !row.pendingRedirectUri) {
    throw new Error("No active OpenAI sign-in attempt found. Click 'Continue with ChatGPT' to start again.");
  }

  if (!row.pendingCreatedAt || Date.now() - row.pendingCreatedAt.getTime() > PENDING_TTL_MS) {
    await clearPendingState();
    throw new Error("Sign-in attempt expired. Click 'Continue with ChatGPT' to try again.");
  }

  const returnedState = params.get("state") || "";
  if (!returnedState || !safeEqual(returnedState, row.pendingState)) {
    throw new Error("State mismatch — make sure you pasted the callback URL from the latest sign-in attempt.");
  }

  const oauthError = params.get("error");
  if (oauthError) {
    const desc = params.get("error_description");
    await clearPendingState();
    const message =
      oauthError === "access_denied"
        ? "ChatGPT sign-in was cancelled or consent was declined."
        : `OpenAI sign-in failed (${oauthError}${desc ? `: ${desc}` : ""}).`;
    throw new Error(message);
  }

  const code = params.get("code");
  if (!code) {
    throw new Error("Callback URL is missing the authorization code.");
  }

  const callbackClientId = params.get("client_id")?.trim() || null;
  let effectiveClientId: string;

  if (!row.clientId) {
    // New registration — OpenAI MUST return an issued client_id (oaiapp_...)
    if (!callbackClientId || callbackClientId === DYNAMIC_CLIENT_ID) {
      await clearPendingState();
      throw new Error(
        "Registration incomplete: callback did not include an issued client_id. Start sign-in again."
      );
    }
    effectiveClientId = callbackClientId;
  } else {
    // Returning registration — reject mismatched client_id
    if (callbackClientId && callbackClientId !== row.clientId) {
      await clearPendingState();
      throw new Error("Callback client_id does not match the registered ChatGPT client.");
    }
    effectiveClientId = row.clientId;
  }

  const verifier = decryptSecret(row.pendingVerifier);
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: effectiveClientId,
    code,
    code_verifier: verifier,
    redirect_uri: row.pendingRedirectUri,
    resource: OPENAI_RESOURCE,
  });

  const res = await fetch(OPENAI_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
    signal: AbortSignal.timeout(15_000),
  });

  const json = (await res.json().catch(() => ({}))) as OAuthTokenResponse;
  if (!res.ok || json.error || !json.access_token) {
    await clearPendingState();
    const codeLabel = json.error || `HTTP ${res.status}`;
    const detail = json.error_description ? `: ${json.error_description}` : "";
    throw new Error(`OpenAI token exchange failed (${codeLabel}${detail}). Start sign-in again.`);
  }

  if (!json.id_token) {
    await clearPendingState();
    throw new Error("OpenAI token response did not include an id_token.");
  }

  const verified = await verifyOpenAIIdToken(json.id_token, effectiveClientId, row.pendingNonce);

  // Returning account: verify subject matches before overwriting credentials
  if (row.subject && row.subject !== verified.sub) {
    await clearPendingState();
    throw new Error(
      "Signed-in ChatGPT account does not match the previously registered account. Disconnect and clear registration to switch accounts."
    );
  }

  const grantedScopes = json.scope || "";
  const planUsageEnabled = hasScope(grantedScopes, OPENAI_PLAN_SCOPE);
  const expiresInSec = typeof json.expires_in === "number" && json.expires_in > 0 ? json.expires_in : 3600;
  const expiresAt = new Date(Date.now() + expiresInSec * 1000);

  await prisma.openAIOAuth.update({
    where: { id: "default" },
    data: {
      clientId: effectiveClientId,
      subject: verified.sub,
      email: verified.email,
      accessToken: encryptSecret(json.access_token),
      refreshToken: encryptSecret(json.refresh_token ?? null),
      idToken: encryptSecret(json.id_token),
      expiresAt,
      scopes: grantedScopes,
      planUsageEnabled,
      pendingState: null,
      pendingNonce: null,
      pendingVerifier: null,
      pendingRedirectUri: null,
      pendingCreatedAt: null,
      lastRefreshedAt: new Date(),
      lastError: planUsageEnabled
        ? null
        : "Signed in, but ChatGPT plan usage permission was not granted. Click 'Enable plan usage' to authorize.",
    },
  });

  await invalidateProviderRouter();
  return getOpenAIOAuthStatus();
}

async function clearPendingState(): Promise<void> {
  await prisma.openAIOAuth
    .update({
      where: { id: "default" },
      data: {
        pendingState: null,
        pendingNonce: null,
        pendingVerifier: null,
        pendingRedirectUri: null,
        pendingCreatedAt: null,
      },
    })
    .catch(() => {});
}

/**
 * Import an OpenAI SIWC credential JSON record (OpenAI's documented self-hosted
 * VM transfer flow). Preserves this host's persistent `ext_agent_host_id`.
 */
export async function importOpenAIOAuthSession(rawJson: string): Promise<OpenAIOAuthStatus> {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(rawJson.trim()) as Record<string, unknown>;
  } catch {
    throw new Error("Invalid JSON. Paste a valid OpenAI OAuth credential JSON object.");
  }

  const clientId = typeof parsed.client_id === "string" ? parsed.client_id.trim() : "";
  const accessToken = typeof parsed.access_token === "string" ? parsed.access_token.trim() : "";
  const refreshToken = typeof parsed.refresh_token === "string" ? parsed.refresh_token.trim() : "";
  const idToken = typeof parsed.id_token === "string" ? parsed.id_token.trim() : "";

  if (!clientId || clientId === DYNAMIC_CLIENT_ID) {
    throw new Error("Credential JSON must include an issued client_id (e.g. oaiapp_...).");
  }
  if (!accessToken && !refreshToken) {
    throw new Error("Credential JSON must include an access_token or refresh_token.");
  }

  const accessClaims = accessToken ? decodeUnverifiedJwtPayload(accessToken) : null;
  const idClaims = idToken ? decodeUnverifiedJwtPayload(idToken) : null;

  let scopes = "";
  if (Array.isArray(parsed.scopes)) {
    scopes = parsed.scopes.filter((s): s is string => typeof s === "string").join(" ");
  } else if (typeof parsed.scope === "string") {
    scopes = parsed.scope;
  } else if (typeof accessClaims?.scope === "string") {
    scopes = accessClaims.scope;
  }

  const planUsageEnabled = scopes ? hasScope(scopes, OPENAI_PLAN_SCOPE) : true;

  let expiresAt: Date | null = null;
  if (typeof accessClaims?.exp === "number") {
    expiresAt = new Date(accessClaims.exp * 1000);
  } else if (typeof parsed.expires_at === "string") {
    const d = new Date(parsed.expires_at);
    if (!Number.isNaN(d.getTime())) expiresAt = d;
  } else if (typeof parsed.expires_in === "number") {
    const baseMs =
      typeof parsed.saved_at === "string" && !Number.isNaN(Date.parse(parsed.saved_at))
        ? Date.parse(parsed.saved_at)
        : Date.now();
    expiresAt = new Date(baseMs + parsed.expires_in * 1000);
  }

  const email =
    (typeof parsed.email === "string" && parsed.email) ||
    (typeof idClaims?.email === "string" && idClaims.email) ||
    null;
  const subject =
    (typeof parsed.subject === "string" && parsed.subject) ||
    (typeof idClaims?.sub === "string" && idClaims.sub) ||
    (typeof accessClaims?.sub === "string" && accessClaims.sub) ||
    null;

  // Ensure row exists with THIS host's ext_agent_host_id — never overwrite hostId
  await ensureOAuthRow();

  await prisma.openAIOAuth.update({
    where: { id: "default" },
    data: {
      clientId,
      subject,
      email,
      accessToken: encryptSecret(accessToken || null),
      refreshToken: encryptSecret(refreshToken || null),
      idToken: encryptSecret(idToken || null),
      expiresAt,
      scopes: scopes || OPENAI_OAUTH_SCOPES,
      planUsageEnabled,
      pendingState: null,
      pendingNonce: null,
      pendingVerifier: null,
      pendingRedirectUri: null,
      pendingCreatedAt: null,
      lastRefreshedAt: new Date(),
      lastError: null,
    },
  });

  await invalidateProviderRouter();
  return getOpenAIOAuthStatus();
}

// ─── Serialized Auto-Refresh ─────────────────────────────────────────

let inFlightRefresh: Promise<string> | null = null;

/**
 * Return a valid OpenAI OAuth access token, automatically refreshing near
 * expiry (or when `forceRefresh` is set). Concurrent callers share a single
 * refresh request so rotating refresh tokens cannot race.
 */
export async function getValidOpenAIAccessToken(options?: {
  forceRefresh?: boolean;
}): Promise<string> {
  const row = await prisma.openAIOAuth.findUnique({ where: { id: "default" } });
  if (!row || !row.clientId) {
    throw new Error(
      "OpenAI OAuth is not connected. Sign in with ChatGPT in /admin to connect your account."
    );
  }
  if (!row.planUsageEnabled) {
    throw new Error(
      "ChatGPT plan usage is not enabled on your OAuth connection. Re-authorize with plan usage in /admin."
    );
  }

  const accessToken = decryptSecret(row.accessToken);
  const now = Date.now();
  const isFresh =
    !options?.forceRefresh &&
    !!accessToken &&
    !!row.expiresAt &&
    row.expiresAt.getTime() - now > REFRESH_WINDOW_MS;

  if (isFresh) {
    return accessToken;
  }

  // Serialize refreshes in-process so concurrent bulk-enrichment workers
  // never consume the same rotating refresh token simultaneously.
  if (inFlightRefresh) {
    return inFlightRefresh;
  }

  inFlightRefresh = performTokenRefresh(!!options?.forceRefresh).finally(() => {
    inFlightRefresh = null;
  });
  return inFlightRefresh;
}

async function performTokenRefresh(forceRefresh: boolean): Promise<string> {
  // Re-read inside the serialized lock in case another process just refreshed.
  const row = await prisma.openAIOAuth.findUnique({ where: { id: "default" } });
  if (!row || !row.clientId) {
    throw new Error("OpenAI OAuth is not connected. Sign in with ChatGPT in /admin.");
  }

  const currentAccess = decryptSecret(row.accessToken);
  if (
    !forceRefresh &&
    currentAccess &&
    row.expiresAt &&
    row.expiresAt.getTime() - Date.now() > REFRESH_WINDOW_MS
  ) {
    return currentAccess;
  }

  const refreshToken = decryptSecret(row.refreshToken);
  if (!refreshToken) {
    throw new Error(
      "OpenAI OAuth access token expired and no refresh token is available. Reconnect in /admin."
    );
  }

  const body = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: row.clientId,
    refresh_token: refreshToken,
    resource: OPENAI_RESOURCE,
  });

  const res = await fetch(OPENAI_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
    signal: AbortSignal.timeout(15_000),
  });

  const json = (await res.json().catch(() => ({}))) as OAuthTokenResponse;

  if (!res.ok || json.error || !json.access_token) {
    const errCode = json.error || `http_${res.status}`;
    const errDesc = json.error_description || `HTTP ${res.status}`;

    if (TERMINAL_REFRESH_ERRORS.has(errCode)) {
      const msg =
        errCode === "invalid_client"
          ? "OpenAI OAuth client registration is invalid. Disconnect and sign in again in /admin."
          : `OpenAI OAuth session expired (${errCode}). Reconnect with ChatGPT in /admin.`;
      await prisma.openAIOAuth.update({
        where: { id: "default" },
        data: {
          accessToken: null,
          refreshToken: null,
          expiresAt: null,
          planUsageEnabled: false,
          lastError: msg,
          ...(errCode === "invalid_client" ? { clientId: null } : {}),
        },
      });
      await invalidateProviderRouter();
      throw new Error(msg);
    }

    // Transient / 5xx error: preserve credentials per OpenAI recovery docs.
    const transientMsg = `Temporary OpenAI token refresh error (${errCode}: ${errDesc}).`;
    await prisma.openAIOAuth
      .update({
        where: { id: "default" },
        data: { lastError: transientMsg },
      })
      .catch(() => {});
    throw new Error(transientMsg);
  }

  const expiresInSec = typeof json.expires_in === "number" && json.expires_in > 0 ? json.expires_in : 3600;
  const nextScopes = json.scope || row.scopes || "";
  const nextPlanEnabled = hasScope(nextScopes, OPENAI_PLAN_SCOPE);

  await prisma.openAIOAuth.update({
    where: { id: "default" },
    data: {
      accessToken: encryptSecret(json.access_token),
      refreshToken: encryptSecret(json.refresh_token || refreshToken),
      ...(json.id_token ? { idToken: encryptSecret(json.id_token) } : {}),
      expiresAt: new Date(Date.now() + expiresInSec * 1000),
      scopes: nextScopes,
      planUsageEnabled: nextPlanEnabled,
      lastRefreshedAt: new Date(),
      lastError: null,
    },
  });

  return json.access_token;
}

/**
 * Revoke the renewable OAuth session remotely (best-effort) and clear local tokens.
 * Retains `hostId` (and `clientId` unless `clearClientRegistration` is true).
 */
export async function disconnectOpenAIOAuth(options?: {
  clearClientRegistration?: boolean;
}): Promise<{ status: OpenAIOAuthStatus; remoteRevoked: boolean }> {
  const row = await prisma.openAIOAuth.findUnique({ where: { id: "default" } });
  let remoteRevoked = false;

  if (row?.clientId && row.refreshToken) {
    const refreshToken = decryptSecret(row.refreshToken);
    if (refreshToken) {
      try {
        const body = new URLSearchParams({
          token: refreshToken,
          token_type_hint: "refresh_token",
          client_id: row.clientId,
        });
        const res = await fetch(OPENAI_REVOKE_URL, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: body.toString(),
          signal: AbortSignal.timeout(10_000),
        });
        remoteRevoked = res.ok;
      } catch {
        remoteRevoked = false;
      }
    }
  } else {
    remoteRevoked = true;
  }

  if (row) {
    await prisma.openAIOAuth.update({
      where: { id: "default" },
      data: {
        accessToken: null,
        refreshToken: null,
        idToken: null,
        expiresAt: null,
        scopes: null,
        planUsageEnabled: false,
        pendingState: null,
        pendingNonce: null,
        pendingVerifier: null,
        pendingRedirectUri: null,
        pendingCreatedAt: null,
        lastError: null,
        ...(options?.clearClientRegistration
          ? { clientId: null, subject: null, email: null }
          : {}),
      },
    });
  }

  await invalidateProviderRouter();
  return { status: await getOpenAIOAuthStatus(), remoteRevoked };
}
