/**
 * Lightweight idempotency store for API v1 & MCP mutations.
 *
 * When a caller retries a request with the same Idempotency-Key after a lost
 * response or timeout, we return the recorded outcome instead of duplicating
 * a fridge, section, bottle, or consumption event.
 */

import { prisma } from "@/lib/db";
import type { Prisma } from "@/generated/prisma/client";

export interface IdempotentResult {
  replayed: boolean;
  statusCode: number;
  body: unknown;
}

export async function findIdempotentResponse(
  userId: string,
  key: string | null | undefined,
  method: string,
  path: string
): Promise<IdempotentResult | null> {
  const clean = key?.trim();
  if (!clean) return null;
  const hit = await prisma.apiIdempotencyKey.findUnique({
    where: {
      userId_key_method_path: {
        userId,
        key: clean,
        method: method.toUpperCase(),
        path,
      },
    },
  });
  if (!hit) return null;
  return {
    replayed: true,
    statusCode: hit.statusCode,
    body: hit.response,
  };
}

export async function saveIdempotentResponse(
  userId: string,
  key: string | null | undefined,
  method: string,
  path: string,
  statusCode: number,
  body: unknown
): Promise<void> {
  const clean = key?.trim();
  if (!clean) return;
  try {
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
        statusCode,
        response: body as Prisma.InputJsonValue,
      },
    });
  } catch {
    // Best-effort — never fail a succeeded mutation because of idempotency logging
  }
}
