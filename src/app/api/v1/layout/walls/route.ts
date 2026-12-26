import { NextRequest } from "next/server";
import {
  authenticateApiKey,
  apiSuccess,
  apiError,
  corsHeaders,
} from "@/lib/api-auth";
import {
  createWallLayout,
  parseDryRunInput,
  type WallCreatePayload,
} from "@/server/layout-api";
import { hashIdempotentPayload } from "@/server/idempotency";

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
  const parsedDryRun = parseDryRunInput(body.dryRun, searchParams.get("dryRun"));
  if (!parsedDryRun.ok) return apiError(parsedDryRun.error, 400);
  const dryRun = parsedDryRun.dryRun;
  const idemKey = request.headers.get("Idempotency-Key")?.trim();

  const result = await createWallLayout(
    user.id,
    body as unknown as WallCreatePayload,
    {
      dryRun,
      ...(idemKey && !dryRun
        ? {
            idempotency: {
              key: idemKey,
              method: "POST",
              path: "/api/v1/layout/walls",
              requestHash: hashIdempotentPayload(body),
            },
          }
        : {}),
    }
  );

  if (!result.ok) {
    return apiError(result.error, result.status, {
      ...(result.code && { code: result.code }),
      ...(result.affectedBottles && { affectedBottles: result.affectedBottles }),
    });
  }

  return apiSuccess(result.data, result.status);
}
