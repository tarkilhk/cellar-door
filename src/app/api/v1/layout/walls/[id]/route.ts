import { NextRequest } from "next/server";
import {
  authenticateApiKey,
  apiSuccess,
  apiError,
  corsHeaders,
} from "@/lib/api-auth";
import {
  deleteWallLayout,
  inspectLayout,
  updateWallLayout,
  type WallUpdatePayload,
} from "@/server/layout-api";

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: corsHeaders });
}

function parseExpectedRevision(
  request: NextRequest,
  body?: Record<string, unknown>
): number | undefined {
  if (typeof body?.expectedRevision === "number") return body.expectedRevision;
  const ifMatch = request.headers.get("If-Match");
  if (!ifMatch) return undefined;
  const parsed = parseInt(ifMatch.replace(/[^0-9]/g, ""), 10);
  return Number.isNaN(parsed) ? undefined : parsed;
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const authResult = await authenticateApiKey(request, { requiredScope: "read" });
  if (!authResult.ok) return authResult.response;
  const { id } = await params;

  const layout = await inspectLayout(authResult.user.id, { wallId: id });
  if (layout.walls.length === 0) {
    return apiError("Wall not found.", 404);
  }
  return apiSuccess({ wall: layout.walls[0] });
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const authResult = await authenticateApiKey(request, {
    requiredScope: "layout:write",
  });
  if (!authResult.ok) return authResult.response;
  const { id } = await params;

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return apiError("Invalid JSON body.", 400);
  }

  const { searchParams } = new URL(request.url);
  const dryRun = body.dryRun === true || searchParams.get("dryRun") === "true";
  const expectedRevision = parseExpectedRevision(request, body);

  const result = await updateWallLayout(
    authResult.user.id,
    id,
    body as unknown as WallUpdatePayload,
    { dryRun, expectedRevision }
  );

  if (!result.ok) {
    return apiError(result.error, result.status, {
      ...(result.code && { code: result.code }),
      ...(result.currentRevision !== undefined && {
        currentRevision: result.currentRevision,
      }),
    });
  }
  return apiSuccess(result.data, result.status);
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const authResult = await authenticateApiKey(request, {
    requiredScope: "layout:write",
  });
  if (!authResult.ok) return authResult.response;
  const { id } = await params;

  const { searchParams } = new URL(request.url);
  const dryRun = searchParams.get("dryRun") === "true";
  const expectedRevision = parseExpectedRevision(request);

  const result = await deleteWallLayout(authResult.user.id, id, {
    dryRun,
    expectedRevision,
  });

  if (!result.ok) {
    return apiError(result.error, result.status, {
      ...(result.code && { code: result.code }),
      ...(result.affectedBottles && { affectedBottles: result.affectedBottles }),
      ...(result.currentRevision !== undefined && {
        currentRevision: result.currentRevision,
      }),
    });
  }
  return apiSuccess(result.data, result.status);
}
