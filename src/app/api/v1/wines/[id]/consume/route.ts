import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import {
  authenticateApiKey,
  apiSuccess,
  apiError,
  corsHeaders,
} from "@/lib/api-auth";
import { parseRemovedAtInput, wineHistoryData } from "@/server/wine-history-store";
import {
  checkIdempotencyReplay,
  hashIdempotentPayload,
  isUniqueConstraintError,
  recordIdempotencyInTx,
} from "@/server/idempotency";

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: corsHeaders });
}

/**
 * POST /api/v1/wines/:id/consume
 * Record a single bottle as consumed (or gifted/sold/etc.) once in WineHistory
 * and free its slot, leaving all sibling bottles untouched.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const authResult = await authenticateApiKey(request, {
    requiredScope: "inventory:write",
  });
  if (!authResult.ok) return authResult.response;
  const user = authResult.user;
  const { id } = await params;

  let body: Record<string, unknown> = {};
  try {
    const text = await request.text();
    if (text.trim()) body = JSON.parse(text);
  } catch {
    return apiError("Invalid JSON body.", 400);
  }

  const idemKey = request.headers.get("Idempotency-Key")?.trim();
  const idemPath = `/api/v1/wines/${id}/consume`;
  const requestHash = idemKey ? hashIdempotentPayload(body) : "";
  if (idemKey) {
    const replay = await checkIdempotencyReplay(
      user.id,
      idemKey,
      "POST",
      idemPath,
      requestHash
    );
    if (replay.status === "hit") return apiSuccess(replay.body, replay.statusCode);
    if (replay.status === "mismatch") {
      return apiError(
        "Idempotency key was already used with a different request payload.",
        409,
        { code: "IDEMPOTENCY_CONFLICT" }
      );
    }
  }

  const wine = await prisma.wine.findFirst({
    where: { id, userId: user.id },
  });
  if (!wine) {
    return apiError("Wine not found.", 404);
  }

  const reason =
    typeof body.reason === "string" && body.reason.trim()
      ? body.reason.trim()
      : "drank";
  const rating =
    typeof body.rating === "number" && Number.isFinite(body.rating)
      ? body.rating
      : null;
  const notes = typeof body.notes === "string" ? body.notes : "";

  // Support optional backdated consumption timestamp via `consumedAt` (canonical)
  // or `removedAt` alias. Reject conflicting values or invalid/future dates.
  const hasConsumedAt = body.consumedAt !== undefined;
  const hasRemovedAt = body.removedAt !== undefined;
  if (hasConsumedAt && hasRemovedAt && body.consumedAt !== body.removedAt) {
    return apiError(
      "Conflicting 'consumedAt' and 'removedAt' values; provide only 'consumedAt'.",
      400,
      { code: "INVALID_ARGUMENTS" }
    );
  }
  const rawDate = hasConsumedAt ? body.consumedAt : body.removedAt;
  const parsedDate = parseRemovedAtInput(rawDate as string | null | undefined);
  if (!parsedDate.ok) {
    return apiError(parsedDate.error, 400, { code: "INVALID_ARGUMENTS" });
  }

  try {
    const payload = await prisma.$transaction(async (tx) => {
      if (typeof tx.wine.deleteMany === "function") {
        const del = await tx.wine.deleteMany({ where: { id, userId: user.id } });
        if (del.count === 0) {
          throw Object.assign(new Error("ALREADY_CONSUMED"), { code: "P2025" });
        }
      } else {
        await tx.wine.delete({ where: { id } });
      }

      const historyRow = await tx.wineHistory.create({
        data: wineHistoryData(user.id, wine, {
          reason,
          consumeRating: rating,
          consumeNotes: notes,
          removedAt: parsedDate.date,
        }),
      });

      const result = {
        consumed: true,
        wineId: id,
        historyId: historyRow.id,
        reason,
        removedAt:
          historyRow.removedAt instanceof Date
            ? historyRow.removedAt.toISOString()
            : (parsedDate.date?.toISOString() ?? new Date().toISOString()),
        freedLocation: wine.cabinetId
          ? {
              cabinetId: wine.cabinetId,
              row: wine.row,
              col: wine.col,
              depth: wine.depth,
            }
          : null,
      };

      if (idemKey) {
        await recordIdempotencyInTx(tx, {
          userId: user.id,
          key: idemKey,
          method: "POST",
          path: idemPath,
          requestHash,
          statusCode: 200,
          body: result,
        });
      }

      return result;
    });

    return apiSuccess(payload);
  } catch (err) {
    if (idemKey && isUniqueConstraintError(err)) {
      const replay = await checkIdempotencyReplay(
        user.id,
        idemKey,
        "POST",
        idemPath,
        requestHash
      );
      if (replay.status === "hit") return apiSuccess(replay.body, replay.statusCode);
      if (replay.status === "mismatch") {
        return apiError(
          "Idempotency key was already used with a different request payload.",
          409,
          { code: "IDEMPOTENCY_CONFLICT" }
        );
      }
    }
    const code = (err as { code?: string })?.code;
    if (code === "P2025") {
      return apiError("Wine was already consumed or removed.", 409, {
        code: "ALREADY_CONSUMED",
      });
    }
    return apiError("Failed to record bottle consumption.", 500);
  }
}
