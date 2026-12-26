import { NextRequest } from "next/server";
import {
  authenticateApiKey,
  apiSuccess,
  apiError,
  corsHeaders,
} from "@/lib/api-auth";
import { prisma } from "@/lib/db";
import {
  deleteSectionLayout,
  inspectLayout,
  parseDryRunInput,
  parseExpectedRevisionInput,
  updateSectionLayout,
  type SectionUpdatePayload,
} from "@/server/layout-api";

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: corsHeaders });
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const authResult = await authenticateApiKey(request, { requiredScope: "read" });
  if (!authResult.ok) return authResult.response;
  const { id } = await params;

  const cab = await prisma.cabinet.findFirst({
    where: { id, userId: authResult.user.id },
    select: { wallId: true },
  });
  if (!cab) return apiError("Section not found.", 404);

  const layout = await inspectLayout(authResult.user.id, { wallId: cab.wallId });
  const section = layout.walls[0]?.sections.find((s) => s.id === id);
  if (!section) return apiError("Section not found.", 404);
  return apiSuccess({ section });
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
  const parsedDryRun = parseDryRunInput(body.dryRun, searchParams.get("dryRun"));
  if (!parsedDryRun.ok) return apiError(parsedDryRun.error, 400);
  const dryRun = parsedDryRun.dryRun;
  const parsedRev = parseExpectedRevisionInput(
    request.headers.get("If-Match"),
    body.expectedRevision
  );
  if (!parsedRev.ok) return apiError(parsedRev.error, 400);
  const expectedRevision = parsedRev.revision;

  const result = await updateSectionLayout(
    authResult.user.id,
    id,
    body as unknown as SectionUpdatePayload,
    { dryRun, expectedRevision }
  );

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
  const parsedDryRun = parseDryRunInput(undefined, searchParams.get("dryRun"));
  if (!parsedDryRun.ok) return apiError(parsedDryRun.error, 400);
  const dryRun = parsedDryRun.dryRun;
  const parsedRev = parseExpectedRevisionInput(request.headers.get("If-Match"));
  if (!parsedRev.ok) return apiError(parsedRev.error, 400);
  const expectedRevision = parsedRev.revision;

  const result = await deleteSectionLayout(authResult.user.id, id, {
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
