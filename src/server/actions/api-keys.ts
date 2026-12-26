"use server";

import { randomBytes, createHash } from "crypto";
import { prisma } from "@/lib/db";
import { getAdminAuth } from "@/lib/firebase-admin";
import { getUserTier } from "@/server/tier-check";
import { hasFeature } from "@/lib/tier";
import { logAudit } from "@/server/audit-log";
import { isSingleUserMode } from "@/lib/single-user";
import { ensureSingleUser, getAuthenticatedUserId } from "@/server/auth-guard";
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

/**
 * Resolve the owning Prisma User ID for API key management.
 * Supports both:
 *  - Self-hosted single-user mode (no Firebase login required)
 *  - Multi-user Firebase mode (verifies ID token, or falls back to verified session cookie)
 */
async function resolveKeyOwner(idToken?: string | null): Promise<{ id: string } | { error: string }> {
  if (isSingleUserMode()) {
    const id = await ensureSingleUser();
    return { id };
  }

  if (idToken) {
    const auth = getAdminAuth();
    if (!auth) return { error: "Authentication not configured." };
    const decoded = await auth.verifyIdToken(idToken);
    const user = await prisma.user.findUnique({
      where: { firebaseUid: decoded.uid },
      select: { id: true },
    });
    if (!user) return { error: "User not found." };
    return { id: user.id };
  }

  const sessionUserId = await getAuthenticatedUserId();
  if (!sessionUserId) return { error: "Unauthorized." };
  return { id: sessionUserId };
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
 * Generate a new scoped API key.
 * Default permissions are read-only (`["read"]`) with MCP disabled unless opted in.
 * Returns the plaintext key (shown only once).
 */
export async function generateApiKey(
  idToken?: string | null,
  nameOrOptions?: string | GenerateApiKeyOptions
): Promise<
  | { key: string; id: string; prefix: string; scopes: ApiKeyScope[]; mcpEnabled: boolean }
  | { error: string }
> {
  try {
    const owner = await resolveKeyOwner(idToken);
    if ("error" in owner) return owner;

    if (!isSingleUserMode()) {
      const tier = await getUserTier(owner.id);
      if (!hasFeature(tier, "apiAccess")) {
        return { error: "API access requires Cellar Pro (PREMIUM) subscription." };
      }
    }

    const existingCount = await prisma.apiKey.count({
      where: { userId: owner.id },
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
        userId: owner.id,
        name,
        keyHash,
        prefix,
        scopes,
        mcpEnabled,
      },
    });

    void logAudit(owner.id, "apikey.create", prefix, { name, scopes, mcpEnabled });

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
export async function listApiKeys(
  idToken?: string | null
): Promise<{ keys: ApiKeySummary[] } | { error: string }> {
  try {
    const owner = await resolveKeyOwner(idToken);
    if ("error" in owner) return owner;

    const keys = await prisma.apiKey.findMany({
      where: { userId: owner.id },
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
 * Revoke (delete) an API key.
 */
export async function revokeApiKey(
  idToken: string | null | undefined,
  keyId: string
): Promise<{ success: boolean; error?: string }> {
  try {
    const owner = await resolveKeyOwner(idToken);
    if ("error" in owner) return { success: false, error: owner.error };

    const apiKey = await prisma.apiKey.findFirst({
      where: { id: keyId, userId: owner.id },
    });

    if (!apiKey) {
      return { success: false, error: "API key not found." };
    }

    await prisma.apiKey.delete({
      where: { id: keyId },
    });

    void logAudit(owner.id, "apikey.delete", apiKey.prefix, { name: apiKey.name });

    return { success: true };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : "Failed to revoke API key.",
    };
  }
}
