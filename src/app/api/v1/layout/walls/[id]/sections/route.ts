import { NextRequest } from "next/server";
import {
  authenticateApiKey,
  apiSuccess,
  apiError,
  corsHeaders,
} from "@/lib/api-auth";
import {
  createSectionLayout,
  parseDryRunInput,
  type SectionCreatePayload,
} from "@/server/layout-api";
import { hashIdempotentPayload } from "@/server/idempotency";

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
  const parsedDryRun = parseDryRunInput(body.dryRun, searchParams.get("dryRun"));
  if (!parsedDryRun.ok) return apiError(parsedDryRun.error, 400);
  const dryRun = parsedDryRun.dryRun;
  const idemKey = request.headers.get("Idempotency-Key")?.trim();
  const idemPath = `/api/v1/layout/walls/${wallId}/sections`;

  const result = await createSectionLayout(
    user.id,
    wallId,
    body as unknown as SectionCreatePayload,
    {
      dryRun,
      ...(idemKey && !dryRun
        ? {
            idempotency: {
              key: idemKey,
              method: "POST",
              path: idemPath,
              requestHash: hashIdempotentPayload(body),
            },
          }
        : {}),
    }
  );

  if (!result.ok) {
    return apiError(result.error, result.status, {
      ...(result.code && { code: result.code }),
    });
  }

  return apiSuccess(result.data, result.status);
}
