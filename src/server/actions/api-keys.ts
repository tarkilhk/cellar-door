"use server";

import { randomBytes, createHash } from "crypto";
import { prisma } from "@/lib/db";
import { getUserTier } from "@/server/tier-check";
import { hasFeature } from "@/lib/tier";
import { logAudit } from "@/server/audit-log";
import { getAuthenticatedUserId } from "@/server/auth-guard";
import type { ApiKeyScope } from "@/types/wine";

const MAX_KEYS_PER_USER = 5;
const ALLOWED_SCOPES: ApiKeyScope[] = ["read", "inventory:write", "layout:write"];

function sanitizeScopes(scopes?: ApiKeyScope[]): ApiKeyScope[] {
  // Read-only is always the default for newly created keys.
  const set = new Set<ApiKeyScope>(["read"]);
  if (Array.isArray(scopes)) {
    for (const s of scopes) {
      if (ALLOWED_SCOPES.includes(s)) set.add(s);
    }
  }
  return Array.from(set);
}

export interface GenerateApiKeyOptions {
  name?: string;
  scopes?: ApiKeyScope[];
  mcpEnabled?: boolean;
}

export interface ApiKeySummary {
  id: string;
  name: string;
  prefix: string;
  scopes: ApiKeyScope[];
  mcpEnabled: boolean;
  lastUsed: string | null;
  createdAt: string;
}

/**
 * Generate a new scoped API key for the authenticated user.
 * Identity is resolved exclusively through `getAuthenticatedUserId()` in
 * `src/server/auth-guard.ts`, and API entitlement follows the effective tier
 * (`PREMIUM`, or self-hosted `NEXT_PUBLIC_DEFAULT_TIER=PREMIUM`).
 * Default permissions are read-only (`["read"]`) with MCP disabled unless opted in.
 * Returns the plaintext key (shown only once).
 */
export async function generateApiKey(
  nameOrOptions?: string | GenerateApiKeyOptions
): Promise<
  | { key: string; id: string; prefix: string; scopes: ApiKeyScope[]; mcpEnabled: boolean }
  | { error: string }
> {
  try {
    const userId = await getAuthenticatedUserId();
    if (!userId) return { error: "Unauthorized." };

    const tier = await getUserTier(userId);
    if (!hasFeature(tier, "apiAccess")) {
      return { error: "API access requires Cellar Pro (PREMIUM) subscription." };
    }

    const existingCount = await prisma.apiKey.count({
      where: { userId },
    });

    if (existingCount >= MAX_KEYS_PER_USER) {
      return { error: `Maximum of ${MAX_KEYS_PER_USER} API keys allowed.` };
    }

    const opts: GenerateApiKeyOptions =
      typeof nameOrOptions === "string"
        ? { name: nameOrOptions }
        : (nameOrOptions ?? {});
    const name = opts.name?.trim() || "Default";
    const scopes = sanitizeScopes(opts.scopes);
    const mcpEnabled = opts.mcpEnabled === true;

    const randomHex = randomBytes(20).toString("hex");
    const plaintext = `cd_${randomHex}`;
    const prefix = `cd_${randomHex.slice(0, 8)}...`;
    const keyHash = createHash("sha256").update(plaintext).digest("hex");

    const apiKey = await prisma.apiKey.create({
      data: {
        userId,
        name,
        keyHash,
        prefix,
        scopes,
        mcpEnabled,
      },
    });

    void logAudit(userId, "apikey.create", prefix, { name, scopes, mcpEnabled });

    return { key: plaintext, id: apiKey.id, prefix, scopes, mcpEnabled };
  } catch (err) {
    return {
      error: err instanceof Error ? err.message : "Failed to generate API key.",
    };
  }
}

/**
 * List all API keys for the authenticated user.
 * Never returns the full key or hash.
 */
export async function listApiKeys(): Promise<{ keys: ApiKeySummary[] } | { error: string }> {
  try {
    const userId = await getAuthenticatedUserId();
    if (!userId) return { error: "Unauthorized." };

    const keys = await prisma.apiKey.findMany({
      where: { userId },
      select: {
        id: true,
        name: true,
        prefix: true,
        scopes: true,
        mcpEnabled: true,
        lastUsed: true,
        createdAt: true,
      },
      orderBy: { createdAt: "desc" },
    });

    return {
      keys: keys.map((k) => ({
        id: k.id,
        name: k.name,
        prefix: k.prefix,
        scopes: sanitizeScopes(k.scopes as ApiKeyScope[]),
        mcpEnabled: k.mcpEnabled === true,
        lastUsed: k.lastUsed?.toISOString() ?? null,
        createdAt: k.createdAt.toISOString(),
      })),
    };
  } catch (err) {
    return {
      error: err instanceof Error ? err.message : "Failed to list API keys.",
    };
  }
}

/**
 * Revoke (delete) an API key owned by the authenticated user.
 */
export async function revokeApiKey(
  keyId: string
): Promise<{ success: boolean; error?: string }> {
  try {
    const userId = await getAuthenticatedUserId();
    if (!userId) return { success: false, error: "Unauthorized." };

    const apiKey = await prisma.apiKey.findFirst({
      where: { id: keyId, userId },
    });

    if (!apiKey) {
      return { success: false, error: "API key not found." };
    }

    await prisma.apiKey.delete({
      where: { id: keyId },
    });

    void logAudit(userId, "apikey.delete", apiKey.prefix, { name: apiKey.name });

    return { success: true };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : "Failed to revoke API key.",
    };
  }
}
