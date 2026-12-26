import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import {
  authenticateApiKey,
  apiSuccess,
  apiError,
  corsHeaders,
} from "@/lib/api-auth";
import { wineHistoryData } from "@/server/wine-history-store";
import {
  findIdempotentResponse,
  saveIdempotentResponse,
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

  const idemKey = request.headers.get("Idempotency-Key");
  const idemPath = `/api/v1/wines/${id}/consume`;
  if (idemKey) {
    const replay = await findIdempotentResponse(user.id, idemKey, "POST", idemPath);
    if (replay) return apiSuccess(replay.body, replay.statusCode);
  }

  let body: Record<string, unknown> = {};
  try {
    const text = await request.text();
    if (text.trim()) body = JSON.parse(text);
  } catch {
    return apiError("Invalid JSON body.", 400);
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

  let historyRow: { id: string };
  try {
    const [created] = await prisma.$transaction([
      prisma.wineHistory.create({
        data: wineHistoryData(user.id, wine, {
          reason,
          consumeRating: rating,
          consumeNotes: notes,
        }),
      }),
      prisma.wine.delete({ where: { id } }),
    ]);
    historyRow = created;
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === "P2025") {
      return apiError("Wine was already consumed or removed.", 409, {
        code: "ALREADY_CONSUMED",
      });
    }
    return apiError("Failed to record bottle consumption.", 500);
  }

  const payload = {
    consumed: true,
    wineId: id,
    historyId: historyRow.id,
    reason,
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
    await saveIdempotentResponse(user.id, idemKey, "POST", idemPath, 200, payload);
  }

  return apiSuccess(payload);
}
