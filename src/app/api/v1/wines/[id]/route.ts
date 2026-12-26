import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import {
  authenticateApiKey,
  apiSuccess,
  apiError,
  corsHeaders,
} from "@/lib/api-auth";
import { serializeWine } from "@/lib/api-serialize";
import {
  checkSlotPlacementAvailable,
  lockCabinetForUpdate,
  lockWineForUpdate,
  propagateSharedFields,
  runInInteractiveTx,
  sharedFieldPatch,
  slotBoundsError,
} from "@/server/wine-shared";
import {
  imageErrorHttpStatus,
  resolveWineImageInput,
} from "@/server/wine-image-store";
import { wineHistoryData } from "@/server/wine-history-store";

/** Handle CORS preflight */
export async function OPTIONS() {
  return new Response(null, { status: 204, headers: corsHeaders });
}

/**
 * GET /api/v1/wines/:id
 * Get a single wine by ID (must belong to user).
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const authResult = await authenticateApiKey(request, { requiredScope: "read" });
  if (!authResult.ok) return authResult.response;
  const user = authResult.user;
  const { id } = await params;

  const wine = await prisma.wine.findFirst({
    where: { id, userId: user.id },
  });

  if (!wine) {
    return apiError("Wine not found.", 404);
  }

  const includeImageData =
    new URL(request.url).searchParams.get("includeImageData") === "true";
  return apiSuccess(serializeWine(wine, { includeImageData }));
}

/**
 * PUT /api/v1/wines/:id
 * Update a wine (must belong to user).
 */
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const authResult = await authenticateApiKey(request, {
    requiredScope: "inventory:write",
  });
  if (!authResult.ok) return authResult.response;
  const user = authResult.user;
  const { id } = await params;

  // Verify ownership
  const existing = await prisma.wine.findFirst({
    where: { id, userId: user.id },
  });

  if (!existing) {
    return apiError("Wine not found.", 404);
  }

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return apiError("Invalid JSON body.", 400);
  }

  try {
    const resolvedImage = await resolveWineImageInput(
      user.id,
      {
        imageUrl: body.imageUrl,
        imageDataUrl: body.imageDataUrl,
        imageBase64: body.imageBase64,
        imageMimeType: body.imageMimeType,
      },
      { currentWineId: id }
    );
    if (!resolvedImage.ok) {
      return apiError(
        resolvedImage.error,
        imageErrorHttpStatus(resolvedImage.code),
        { code: resolvedImage.code }
      );
    }
    const imageUpdate =
      resolvedImage.action === "set"
        ? { imageUrl: resolvedImage.dataUrl }
        : resolvedImage.action === "clear"
          ? { imageUrl: "" }
          : {};

    const changingCabinet = body.cabinetId !== undefined && body.cabinetId !== null;
    const effectiveCabinetId =
      body.cabinetId !== undefined
        ? (body.cabinetId as string | null)
        : existing.cabinetId;
    const locationChanged =
      body.cabinetId !== undefined ||
      body.row !== undefined ||
      body.col !== undefined ||
      body.depth !== undefined;
    const mergedRow =
      body.row !== undefined ? (body.row != null ? Number(body.row) : null) : existing.row;
    const mergedCol =
      body.col !== undefined ? (body.col != null ? Number(body.col) : null) : existing.col;
    const mergedDepth =
      body.depth !== undefined ? (body.depth != null ? Number(body.depth) : null) : existing.depth;

    if (effectiveCabinetId) {
      const cabinet = await prisma.cabinet.findFirst({
        where: { id: effectiveCabinetId, userId: user.id },
      });
      if (changingCabinet && !cabinet) {
        return apiError("Cabinet not found or not owned by you.", 403);
      }
      if (cabinet) {
        const boundsError = slotBoundsError(cabinet, mergedRow, mergedCol, mergedDepth);
        if (boundsError) return apiError(boundsError, 400);
      }
    }

    // AI enrichment fields: coerced once here so the addressed bottle and its
    // duplicates always receive the same values.
    const aiUpdates: Record<string, unknown> = {};
    if (body.aiRatings !== undefined) aiUpdates.aiRatings = body.aiRatings ?? null;
    if (body.tastingNotes !== undefined) aiUpdates.tastingNotes = body.tastingNotes || null;
    if (body.aiEnrichedAt !== undefined) {
      const v = body.aiEnrichedAt;
      if (v === null) aiUpdates.aiEnrichedAt = null;
      else if (typeof v === "string") aiUpdates.aiEnrichedAt = new Date(v);
      else if (v instanceof Date) aiUpdates.aiEnrichedAt = v;
    }

    const updatePayload = {
      ...(body.name !== undefined && { name: body.name as string }),
      ...(body.cabinetId !== undefined && { cabinetId: body.cabinetId as string | null }),
      ...(body.barcode !== undefined && { barcode: body.barcode as string }),
      ...(body.winery !== undefined && { winery: body.winery as string }),
      ...(body.region !== undefined && { region: body.region as string }),
      ...(body.country !== undefined && { country: body.country as string }),
      ...(body.vintage !== undefined && {
        vintage: body.vintage != null ? Number(body.vintage) : null,
      }),
      ...(body.type !== undefined && body.type !== null && typeof body.type === "string" && {
        type: body.type.toLowerCase(),
      }),
      ...(body.sparkling !== undefined && { sparkling: !!body.sparkling }),
      ...(typeof body.bottleSize === "string" &&
        ["half", "standard", "magnum", "large"].includes(body.bottleSize) && {
          bottleSize: body.bottleSize,
        }),
      ...(body.grapeVariety !== undefined && { grapeVariety: body.grapeVariety as string }),
      ...(body.userRating !== undefined && {
        userRating: body.userRating != null ? Number(body.userRating) : null,
      }),
      ...imageUpdate,
      ...(body.price !== undefined && {
        price: body.price != null ? Number(body.price) : null,
      }),
      ...(body.retailPrice !== undefined && {
        retailPrice: body.retailPrice != null ? Number(body.retailPrice) : null,
        retailPriceUpdatedAt: body.retailPrice != null ? new Date() : null,
      }),
      ...(body.purchaseDate !== undefined && { purchaseDate: body.purchaseDate as string }),
      ...(body.drinkBy !== undefined && { drinkBy: body.drinkBy as string }),
      ...(body.notes !== undefined && { notes: body.notes as string }),
      ...(body.description !== undefined && { description: body.description as string }),
      ...(body.foodPairings !== undefined && { foodPairings: body.foodPairings as string }),
      ...(body.alcohol !== undefined && { alcohol: body.alcohol as string }),
      ...(body.row !== undefined && { row: body.row != null ? Number(body.row) : null }),
      ...(body.col !== undefined && { col: body.col != null ? Number(body.col) : null }),
      ...(body.depth !== undefined && { depth: Number(body.depth) }),
      ...(body.zone !== undefined && { zone: body.zone as string }),
      ...(body.orientation !== undefined && {
        orientation:
          body.orientation === "base" || body.orientation === "neck"
            ? body.orientation
            : null,
      }),
      ...(body.disposition !== undefined && { disposition: body.disposition as string }),
      ...(body.drinkWindow !== undefined && { drinkWindow: body.drinkWindow as string }),
      ...(body.tags !== undefined && { tags: body.tags as string[] }),
      ...aiUpdates,
    } as import("@/generated/prisma/client").Prisma.WineUpdateInput;

    const placementOrSizeChanged =
      locationChanged || body.bottleSize !== undefined;

    const updateResult = placementOrSizeChanged
      ? await runInInteractiveTx(async (tx) => {
          // Lock the wine row FIRST so concurrent partial PUTs (e.g. row=1 and
          // col=1) merge against live coordinates and cannot double-book (#8).
          await lockWineForUpdate(tx, id);
          const liveExisting =
            (await tx.wine.findFirst({ where: { id, userId: user.id } })) ??
            existing;

          const liveCabId =
            body.cabinetId !== undefined
              ? (body.cabinetId as string | null)
              : liveExisting.cabinetId;
          const liveRow =
            body.row !== undefined
              ? body.row != null
                ? Number(body.row)
                : null
              : liveExisting.row;
          const liveCol =
            body.col !== undefined
              ? body.col != null
                ? Number(body.col)
                : null
              : liveExisting.col;
          const liveDepth =
            body.depth !== undefined
              ? body.depth != null
                ? Number(body.depth)
                : null
              : liveExisting.depth;
          const liveBottleSize =
            typeof body.bottleSize === "string" &&
            ["half", "standard", "magnum", "large"].includes(body.bottleSize)
              ? body.bottleSize
              : liveExisting.bottleSize || "standard";

          if (liveCabId) {
            await lockCabinetForUpdate(tx, liveCabId);
            const liveCabinet = await tx.cabinet.findFirst({
              where: { id: liveCabId, userId: user.id },
            });
            if (changingCabinet && !liveCabinet) {
              return {
                ok: false as const,
                status: 403,
                error: "Cabinet not found or not owned by you.",
              };
            }
            if (liveCabinet) {
              const check = await checkSlotPlacementAvailable(tx, user.id, liveCabinet, {
                row: liveRow,
                col: liveCol,
                depth: liveDepth,
                bottleSize: liveBottleSize,
                excludeWineId: id,
                checkFit: true,
              });
              if (!check.ok) {
                return {
                  ok: false as const,
                  status:
                    check.code === "OUT_OF_BOUNDS" ||
                    check.code === "INCOMPATIBLE_BOTTLE_SIZE"
                      ? 400
                      : 409,
                  code: check.code,
                  error: check.error,
                };
              }
            }
          }

          const updated = await tx.wine.update({
            where: { id },
            data: updatePayload,
          });
          return { ok: true as const, wine: updated };
        })
      : {
          ok: true as const,
          wine: await prisma.wine.update({ where: { id }, data: updatePayload }),
        };

    if (!updateResult.ok) {
      return apiError(updateResult.error, updateResult.status, {
        ...(updateResult.code && { code: updateResult.code }),
      });
    }

    const wine = updateResult.wine;

    // Copy shared wine-level metadata onto the user's other bottles of the
    // same wine, exactly as the updateWine server action does (unless the
    // caller explicitly opted out with propagateToSiblings: false).
    if (body.propagateToSiblings !== false) {
      const {
        imageUrl: _rawImageUrl,
        imageDataUrl: _rawImageDataUrl,
        imageBase64: _rawImageBase64,
        imageMimeType: _rawImageMimeType,
        ...restBody
      } = body;
      void _rawImageUrl;
      void _rawImageDataUrl;
      void _rawImageBase64;
      void _rawImageMimeType;
      propagateSharedFields(
        user.id,
        existing,
        sharedFieldPatch({
          ...restBody,
          ...imageUpdate,
          ...(body.retailPrice !== undefined
            ? { retailPriceUpdatedAt: body.retailPrice != null ? new Date() : null }
            : {}),
        })
      );
    }

    return apiSuccess(serializeWine(wine));
  } catch (err) {
    console.error("[API v1/wines PUT]", err);
    return apiError("Failed to update wine.", 500);
  }
}

/**
 * DELETE /api/v1/wines/:id
 * Delete a wine (must belong to user).
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const authResult = await authenticateApiKey(request, {
    requiredScope: "inventory:write",
  });
  if (!authResult.ok) return authResult.response;
  const user = authResult.user;
  const { id } = await params;

  const wine = await prisma.wine.findFirst({
    where: { id, userId: user.id },
  });

  if (!wine) {
    return apiError("Wine not found.", 404);
  }

  // Archive to history, then delete — single transaction. The snapshot shape
  // comes from the shared wine-history store so every removal path (server
  // action, bulk remove, REST API) archives identical rows.
  await prisma.$transaction([
    prisma.wineHistory.create({
      data: wineHistoryData(user.id, wine, { reason: "api_delete" }),
    }),
    prisma.wine.delete({ where: { id } }),
  ]);

  return apiSuccess({ deleted: true });
}
