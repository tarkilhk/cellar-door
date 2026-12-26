import { NextRequest } from "next/server";
import {
  authenticateApiKey,
  apiSuccess,
  apiError,
  corsHeaders,
} from "@/lib/api-auth";
import { createWallLayout, type WallCreatePayload } from "@/server/layout-api";
import {
  findIdempotentResponse,
  saveIdempotentResponse,
} from "@/server/idempotency";

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: corsHeaders });
}

/**
 * POST /api/v1/layout/walls
 * Create a new Wall (with optional layoutMode, zones, and initial sections).
 * Supports `dryRun: true` (body or ?dryRun=true) and `Idempotency-Key` header.
 */
export async function POST(request: NextRequest) {
  const authResult = await authenticateApiKey(request, {
    requiredScope: "layout:write",
  });
  if (!authResult.ok) return authResult.response;
  const user = authResult.user;

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return apiError("Invalid JSON body.", 400);
  }

  const { searchParams } = new URL(request.url);
  const dryRun = body.dryRun === true || searchParams.get("dryRun") === "true";
  const idemKey = request.headers.get("Idempotency-Key");

  if (!dryRun && idemKey) {
    const replay = await findIdempotentResponse(
      user.id,
      idemKey,
      "POST",
      "/api/v1/layout/walls"
    );
    if (replay) {
      return apiSuccess(replay.body, replay.statusCode);
    }
  }

  const result = await createWallLayout(
    user.id,
    body as unknown as WallCreatePayload,
    { dryRun }
  );

  if (!result.ok) {
    return apiError(result.error, result.status, {
      ...(result.code && { code: result.code }),
      ...(result.affectedBottles && { affectedBottles: result.affectedBottles }),
    });
  }

  if (!dryRun && idemKey) {
    await saveIdempotentResponse(
      user.id,
      idemKey,
      "POST",
      "/api/v1/layout/walls",
      result.status,
      result.data
    );
  }

  return apiSuccess(result.data, result.status);
}
