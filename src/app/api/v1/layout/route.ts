import { NextRequest } from "next/server";
import { authenticateApiKey, apiSuccess, corsHeaders } from "@/lib/api-auth";
import { inspectLayout } from "@/server/layout-api";

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: corsHeaders });
}

/**
 * GET /api/v1/layout
 * Inspect walls, zones, sections, shelves, capacities, bottle fit, and occupied/free positions.
 * Query params:
 *  - wallId: optional filter to one wall
 *  - includeSlots: "false" to omit per-slot expansion for a lighter payload (default "true")
 */
export async function GET(request: NextRequest) {
  const authResult = await authenticateApiKey(request, { requiredScope: "read" });
  if (!authResult.ok) return authResult.response;

  const { searchParams } = new URL(request.url);
  const wallId = searchParams.get("wallId") || undefined;
  const includeSlots = searchParams.get("includeSlots") !== "false";

  const layout = await inspectLayout(authResult.user.id, { wallId, includeSlots });
  return apiSuccess({
    ...layout,
    grant: {
      scopes: authResult.user.scopes,
      mcpEnabled: authResult.user.mcpEnabled,
    },
  });
}
