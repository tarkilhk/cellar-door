import { createHash } from "crypto";
import { prisma } from "@/lib/db";
import { getAdminAuth } from "@/lib/firebase-admin";
import { NextResponse } from "next/server";
import { getUserTier } from "@/server/tier-check";
import { hasFeature } from "@/lib/tier";
import { isSingleUserMode } from "@/lib/single-user";
import type { ApiKeyScope } from "@/types/wine";

export interface ApiUser {
  id: string;
  email: string;
  tier: string;
  keyId: string;
  scopes: ApiKeyScope[];
  mcpEnabled: boolean;
}

const VALID_SCOPES: ApiKeyScope[] = ["read", "inventory:write", "layout:write"];

export function normalizeScopes(raw: unknown, fallback: ApiKeyScope[] = ["read", "inventory:write"]): ApiKeyScope[] {
  if (raw == null) return fallback;
  if (!Array.isArray(raw)) return ["read"];
  const set = new Set<ApiKeyScope>(["read"]);
  for (const s of raw) {
    if (typeof s === "string" && VALID_SCOPES.includes(s as ApiKeyScope)) {
      set.add(s as ApiKeyScope);
    }
  }
  return Array.from(set);
}

/** CORS headers for all API v1 responses */
export const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Authorization, Idempotency-Key, If-Match, MCP-Protocol-Version, Mcp-Session-Id",
};

/** Return a JSON error response with CORS headers */
export function apiError(message: string, status: number, extra?: Record<string, unknown>) {
  return NextResponse.json(
    { error: message, ...(extra ?? {}) },
    { status, headers: corsHeaders }
  );
}

/** Return a JSON success response with CORS headers */
export function apiSuccess(data: unknown, status: number = 200) {
  return NextResponse.json(
    { data },
    { status, headers: corsHeaders }
  );
}

/**
 * Result of {@link authenticateApiKey} as a true discriminated union, so
 * callers can narrow safely on `.ok` (audit fix #22).
 */
export type AuthResult =
  | { ok: true; user: ApiUser }
  | { ok: false; response: NextResponse };

export interface AuthOptions {
  requiredScope?: ApiKeyScope;
  requireMcp?: boolean;
}

/**
 * Authenticate an API/MCP request using a Bearer token (`Authorization: Bearer cd_xxx`).
 *
 * - Always requires a valid, non-revoked, non-expired API key (even in single-user mode:
 *   anonymous access is never granted to the API or MCP endpoints).
 * - In hosted multi-user mode, requires an active tier with `apiAccess`.
 * - In self-hosted single-user mode, tier gating is skipped so the local owner can
 *   use API & MCP without a cloud subscription.
 * - Enforces fine-grained scopes (`read`, `inventory:write`, `layout:write`) and
 *   explicit `mcpEnabled` opt-in when requested.
 */
export async function authenticateApiKey(
  request: Request,
  options?: AuthOptions
): Promise<AuthResult> {
  const authHeader = request.headers.get("Authorization");

  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return {
      ok: false,
      response: apiError(
        "Missing or invalid Authorization header. Use: Bearer cd_xxx",
        401
      ),
    };
  }

  const token = authHeader.slice(7).trim();

  if (!token.startsWith("cd_")) {
    return { ok: false, response: apiError("Invalid API key format.", 401) };
  }

  const keyHash = createHash("sha256").update(token).digest("hex");

  const apiKey = await prisma.apiKey.findUnique({
    where: { keyHash },
    include: {
      user: {
        select: { id: true, email: true, tier: true },
      },
    },
  });

  if (!apiKey) {
    return { ok: false, response: apiError("Invalid API key.", 401) };
  }

  if (apiKey.expiresAt && apiKey.expiresAt < new Date()) {
    return { ok: false, response: apiError("API key has expired.", 401) };
  }

  const singleUser = isSingleUserMode();
  const effectiveTier = singleUser
    ? "PREMIUM"
    : await getUserTier(apiKey.user.id);

  if (!singleUser && !hasFeature(effectiveTier, "apiAccess")) {
    return {
      ok: false,
      response: apiError(
        "API access requires an active Cellar Pro (PREMIUM) subscription.",
        403
      ),
    };
  }

  const extKey = apiKey as typeof apiKey & {
    scopes?: string[];
    mcpEnabled?: boolean;
  };
  const scopes = normalizeScopes(extKey.scopes);
  const mcpEnabled = extKey.mcpEnabled === true;

  if (options?.requireMcp && !mcpEnabled) {
    return {
      ok: false,
      response: apiError(
        "This API key does not have MCP access enabled. Enable MCP on a key in Settings → API & MCP Access.",
        403
      ),
    };
  }

  if (options?.requiredScope && !scopes.includes(options.requiredScope)) {
    return {
      ok: false,
      response: apiError(
        `Insufficient permission: this operation requires the '${options.requiredScope}' scope.`,
        403
      ),
    };
  }

  void prisma.apiKey
    .update({
      where: { id: apiKey.id },
      data: { lastUsed: new Date() },
    })
    .catch(() => {
      // Non-critical — don't block the request
    });

  return {
    ok: true,
    user: {
      id: apiKey.user.id,
      email: apiKey.user.email,
      tier: effectiveTier,
      keyId: apiKey.id,
      scopes,
      mcpEnabled,
    },
  };
}

/**
 * Result of {@link authenticateIdToken}, shaped like {@link AuthResult} so
 * route handlers narrow on `.ok` the same way.
 */
export type IdTokenResult =
  | { ok: true; uid: string; email: string | null }
  | { ok: false; response: NextResponse };

/**
 * Authenticate a request whose caller is the signed-in browser user rather
 * than an API client: `Authorization: Bearer <Firebase ID token>`.
 */
export async function authenticateIdToken(
  request: Request
): Promise<IdTokenResult> {
  const authHeader = request.headers.get("Authorization");

  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return { ok: false, response: apiError("Unauthorized", 401) };
  }

  const auth = getAdminAuth();
  if (!auth) {
    return { ok: false, response: apiError("Auth not configured", 500) };
  }

  try {
    const decoded = await auth.verifyIdToken(authHeader.slice(7).trim());
    return { ok: true, uid: decoded.uid, email: decoded.email ?? null };
  } catch {
    return { ok: false, response: apiError("Unauthorized", 401) };
  }
}
