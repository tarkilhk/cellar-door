import { NextRequest } from "next/server";
import {
  authenticateApiKey,
  apiSuccess,
  apiError,
  corsHeaders,
} from "@/lib/api-auth";
import {
  createSectionLayout,
  type SectionCreatePayload,
} from "@/server/layout-api";
import {
  findIdempotentResponse,
  saveIdempotentResponse,
} from "@/server/idempotency";

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: corsHeaders });
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const authResult = await authenticateApiKey(request, {
    requiredScope: "layout:write",
  });
  if (!authResult.ok) return authResult.response;
  const user = authResult.user;
  const { id: wallId } = await params;

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return apiError("Invalid JSON body.", 400);
  }

  const { searchParams } = new URL(request.url);
  const dryRun = body.dryRun === true || searchParams.get("dryRun") === "true";
  const idemKey = request.headers.get("Idempotency-Key");
  const idemPath = `/api/v1/layout/walls/${wallId}/sections`;

  if (!dryRun && idemKey) {
    const replay = await findIdempotentResponse(user.id, idemKey, "POST", idemPath);
    if (replay) return apiSuccess(replay.body, replay.statusCode);
  }

  const result = await createSectionLayout(
    user.id,
    wallId,
    body as unknown as SectionCreatePayload,
    { dryRun }
  );

  if (!result.ok) {
    return apiError(result.error, result.status, {
      ...(result.code && { code: result.code }),
    });
  }

  if (!dryRun && idemKey) {
    await saveIdempotentResponse(
      user.id,
      idemKey,
      "POST",
      idemPath,
      result.status,
      result.data
    );
  }

  return apiSuccess(result.data, result.status);
}
