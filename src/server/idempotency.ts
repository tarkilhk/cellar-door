/**
 * Atomic idempotency helpers for API v1 & MCP mutations (Issue #10).
 *
 * - Stores a canonical SHA-256 `requestHash` so reusing a key with a different
 *   payload is rejected (409) instead of silently replaying the wrong result.
 * - Supports recording the idempotency row INSIDE the same Prisma `$transaction`
 *   as the mutation so concurrent retries hit `@@unique` (`P2002`) and replay
 *   the single committed outcome without creating duplicates.
 */

import { createHash } from "crypto";
import { prisma } from "@/lib/db";
import type { Prisma } from "@/generated/prisma/client";

export type IdempotencyLookup =
  | { status: "miss" }
  | { status: "hit"; statusCode: number; body: unknown }
  | { status: "mismatch" };

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[k];
      if (v !== undefined) sorted[k] = canonicalize(v);
    }
    return sorted;
  }
  return value;
}

export function hashIdempotentPayload(payload: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalize(payload ?? {})))
    .digest("hex");
}

export async function checkIdempotencyReplayInTx(
  tx: {
    apiIdempotencyKey?: {
      findUnique?: typeof prisma.apiIdempotencyKey.findUnique;
    };
  },
  userId: string,
  key: string | null | undefined,
  method: string,
  path: string,
  requestHash?: string
): Promise<IdempotencyLookup> {
  const clean = key?.trim();
  if (!clean) return { status: "miss" };
  const findUnique = tx.apiIdempotencyKey?.findUnique;
  if (typeof findUnique !== "function") return { status: "miss" };
  const hit = await findUnique({
    where: {
      userId_key_method_path: {
        userId,
        key: clean,
        method: method.toUpperCase(),
        path,
      },
    },
  });
  if (!hit) return { status: "miss" };
  const storedHash = (hit as { requestHash?: string }).requestHash ?? "";
  if (requestHash && storedHash && storedHash !== requestHash) {
    return { status: "mismatch" };
  }
  return {
    status: "hit",
    statusCode: hit.statusCode,
    body: hit.response,
  };
}

export async function checkIdempotencyReplay(
  userId: string,
  key: string | null | undefined,
  method: string,
  path: string,
  requestHash?: string
): Promise<IdempotencyLookup> {
  return checkIdempotencyReplayInTx(prisma, userId, key, method, path, requestHash);
}

/**
 * Record an idempotency entry inside a Prisma interactive transaction.
 * Throws P2002 if a concurrent request with the same key already committed.
 */
export async function recordIdempotencyInTx(
  tx: {
    apiIdempotencyKey?: {
      create?: typeof prisma.apiIdempotencyKey.create;
      upsert?: typeof prisma.apiIdempotencyKey.upsert;
    };
  },
  params: {
    userId: string;
    key: string;
    method: string;
    path: string;
    requestHash: string;
    statusCode: number;
    body: unknown;
  }
): Promise<void> {
  const clean = params.key.trim();
  if (!clean) return;
  const store = tx.apiIdempotencyKey;
  if (!store) return;
  if (typeof store.create === "function") {
    await store.create({
      data: {
        userId: params.userId,
        key: clean,
        method: params.method.toUpperCase(),
        path: params.path,
        requestHash: params.requestHash,
        statusCode: params.statusCode,
        response: params.body as Prisma.InputJsonValue,
      },
    });
  } else if (typeof store.upsert === "function") {
    await store.upsert({
      where: {
        userId_key_method_path: {
          userId: params.userId,
          key: clean,
          method: params.method.toUpperCase(),
          path: params.path,
        },
      },
      update: {},
      create: {
        userId: params.userId,
        key: clean,
        method: params.method.toUpperCase(),
        path: params.path,
        requestHash: params.requestHash,
        statusCode: params.statusCode,
        response: params.body as Prisma.InputJsonValue,
      },
    });
  }
}

export function isUniqueConstraintError(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === "P2002";
}

// Backwards-compatible wrappers
export async function findIdempotentResponse(
  userId: string,
  key: string | null | undefined,
  method: string,
  path: string
): Promise<{ replayed: boolean; statusCode: number; body: unknown } | null> {
  const res = await checkIdempotencyReplay(userId, key, method, path);
  if (res.status !== "hit") return null;
  return { replayed: true, statusCode: res.statusCode, body: res.body };
}

export async function saveIdempotentResponse(
  userId: string,
  key: string | null | undefined,
  method: string,
  path: string,
  statusCode: number,
  body: unknown,
  requestHash: string = ""
): Promise<void> {
  const clean = key?.trim();
  if (!clean) return;
  await prisma.apiIdempotencyKey.upsert({
    where: {
      userId_key_method_path: {
        userId,
        key: clean,
        method: method.toUpperCase(),
        path,
      },
    },
    update: {},
    create: {
      userId,
      key: clean,
      method: method.toUpperCase(),
      path,
      requestHash,
      statusCode,
      response: body as Prisma.InputJsonValue,
    },
  });
}
