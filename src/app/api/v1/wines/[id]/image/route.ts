import { createHash } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import {
  authenticateApiKey,
  apiSuccess,
  apiError,
  corsHeaders,
} from "@/lib/api-auth";
import { apiListImageUrl, decodeImageDataUrl } from "@/lib/wine-image-ref";
import {
  lockWineForUpdate,
  propagateSharedFields,
  runInInteractiveTx,
} from "@/server/wine-shared";
import {
  imageErrorHttpStatus,
  MAX_WINE_IMAGE_BYTES,
  normalizeImageBytes,
  readBodyBytesWithLimit,
  resolveWineImageInput,
  type ResolvedWineImageResult,
} from "@/server/wine-image-store";
import {
  checkIdempotencyReplay,
  checkIdempotencyReplayInTx,
  hashIdempotentPayload,
  isUniqueConstraintError,
  recordIdempotencyInTx,
} from "@/server/idempotency";

/** Handle CORS preflight */
export async function OPTIONS() {
  return new Response(null, { status: 204, headers: corsHeaders });
}

class ImageTxAbort extends Error {
  constructor(
    public readonly status: number,
    public readonly messageText: string,
    public readonly code?: string,
    public readonly extra?: Record<string, unknown>
  ) {
    super(messageText);
  }
}

function parseExpectedUpdatedAt(
  raw: unknown
): { ok: true; ms: number | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === "") {
    return { ok: true, ms: null };
  }
  if (typeof raw !== "string") {
    return { ok: false, error: "Field 'expectedUpdatedAt' must be an ISO-8601 string." };
  }
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) {
    return { ok: false, error: `Invalid 'expectedUpdatedAt' timestamp '${raw}'.` };
  }
  return { ok: true, ms };
}

function toIsoString(v: unknown): string {
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "string") return v;
  return new Date().toISOString();
}

/**
 * GET /api/v1/wines/:id/image
 * Fetch a wine's stored label image using a Bearer API key (`read` scope).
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
    select: { id: true, imageUrl: true },
  });

  if (!wine) {
    return apiError("Wine not found.", 404);
  }
  if (!wine.imageUrl) {
    return apiError("Wine has no stored image.", 404);
  }

  const image = decodeImageDataUrl(wine.imageUrl);
  if (image) {
    const hasVersion = new URL(request.url).searchParams.has("v");
    return new NextResponse(image.bytes as BodyInit, {
      status: 200,
      headers: {
        ...corsHeaders,
        "Content-Type": image.contentType,
        "Cache-Control": hasVersion
          ? "private, max-age=31536000, immutable"
          : "private, no-cache",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'",
      },
    });
  }

  if (/^https?:\/\//i.test(wine.imageUrl)) {
    return NextResponse.redirect(wine.imageUrl, {
      status: 302,
      headers: corsHeaders,
    });
  }

  return apiError("Wine has no stored image.", 404);
}

/**
 * PUT /api/v1/wines/:id/image
 * Store, replace, or clear a wine's label image (`inventory:write` scope).
 *
 * Accepts:
 *  - Raw raster image bytes (`Content-Type: image/jpeg|image/png|image/webp|image/gif|image/avif`)
 *  - `multipart/form-data` with a `file` or `image` file field
 *  - `application/json` with `{ imageUrl?, imageDataUrl?, imageBase64?, imageMimeType?, propagateToSiblings?, expectedUpdatedAt? }`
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

  const url = new URL(request.url);
  const queryPropagate = url.searchParams.get("propagateToSiblings");
  const queryExpectedUpdatedAt = url.searchParams.get("expectedUpdatedAt");

  const contentType = (request.headers.get("content-type") || "").toLowerCase();
  let propagateToSiblings = queryPropagate !== "false";
  let rawExpectedUpdatedAt: unknown = queryExpectedUpdatedAt ?? undefined;
  let resolved: ResolvedWineImageResult;
  let payloadDigest: string;
  let requestHash = "";
  const idemKey = request.headers.get("Idempotency-Key")?.trim();
  const idemPath = `/api/v1/wines/${id}/image`;

  const checkEarlyIdempotency = async (
    digest: string,
    prop: boolean,
    expectedMs: number | null
  ): Promise<NextResponse | null> => {
    if (!idemKey) return null;
    requestHash = hashIdempotentPayload({
      method: "PUT",
      payloadDigest: digest,
      propagateToSiblings: prop,
      expectedUpdatedAt: expectedMs,
    });
    const replay = await checkIdempotencyReplay(
      user.id,
      idemKey,
      "PUT",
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
    return null;
  };

  try {
    if (contentType.startsWith("image/")) {
      const readRes = await readBodyBytesWithLimit(
        request,
        MAX_WINE_IMAGE_BYTES,
        "Uploaded image"
      );
      if (!readRes.ok) {
        return apiError(readRes.error, imageErrorHttpStatus(readRes.code), {
          code: readRes.code,
        });
      }
      const parsedEarlyExpected = parseExpectedUpdatedAt(rawExpectedUpdatedAt);
      if (!parsedEarlyExpected.ok) {
        return apiError(parsedEarlyExpected.error, 400, { code: "INVALID_ARGUMENTS" });
      }
      payloadDigest = createHash("sha256").update(readRes.bytes).digest("hex");
      const earlyResp = await checkEarlyIdempotency(
        payloadDigest,
        propagateToSiblings,
        parsedEarlyExpected.ms
      );
      if (earlyResp) return earlyResp;
      const normalized = await normalizeImageBytes(readRes.bytes, contentType);
      if (!normalized.ok) {
        return apiError(normalized.error, imageErrorHttpStatus(normalized.code), {
          code: normalized.code,
        });
      }
      resolved = { ...normalized, action: "set", source: "binary" };
    } else if (contentType.includes("multipart/form-data")) {
      let form: FormData;
      try {
        form = await request.formData();
      } catch {
        return apiError("Invalid multipart/form-data body.", 400, {
          code: "INVALID_ARGUMENTS",
        });
      }
      const entry = form.get("file") ?? form.get("image");
      if (!entry || typeof entry === "string") {
        return apiError(
          "Multipart upload must include a 'file' or 'image' binary field.",
          400,
          { code: "INVALID_ARGUMENTS" }
        );
      }
      if (entry.size > MAX_WINE_IMAGE_BYTES) {
        return apiError(
          `Uploaded image exceeds the maximum allowed size of ${Math.round(MAX_WINE_IMAGE_BYTES / (1024 * 1024))} MB.`,
          413,
          { code: "IMAGE_TOO_LARGE" }
        );
      }
      const formProp = form.get("propagateToSiblings");
      if (typeof formProp === "string") {
        propagateToSiblings = formProp !== "false";
      }
      const formExpected = form.get("expectedUpdatedAt");
      if (typeof formExpected === "string" && formExpected.trim()) {
        rawExpectedUpdatedAt = formExpected.trim();
      }
      const parsedEarlyExpected = parseExpectedUpdatedAt(rawExpectedUpdatedAt);
      if (!parsedEarlyExpected.ok) {
        return apiError(parsedEarlyExpected.error, 400, { code: "INVALID_ARGUMENTS" });
      }
      const bytes = new Uint8Array(await entry.arrayBuffer());
      payloadDigest = createHash("sha256").update(bytes).digest("hex");
      const earlyResp = await checkEarlyIdempotency(
        payloadDigest,
        propagateToSiblings,
        parsedEarlyExpected.ms
      );
      if (earlyResp) return earlyResp;
      const normalized = await normalizeImageBytes(
        bytes,
        entry.type ? entry.type : undefined
      );
      if (!normalized.ok) {
        return apiError(normalized.error, imageErrorHttpStatus(normalized.code), {
          code: normalized.code,
        });
      }
      resolved = { ...normalized, action: "set", source: "binary" };
    } else {
      let body: Record<string, unknown>;
      try {
        body = await request.json();
      } catch {
        return apiError(
          "Invalid request body. Send JSON, multipart/form-data, or raw image/* bytes.",
          400,
          { code: "INVALID_ARGUMENTS" }
        );
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return apiError("JSON body must be an object.", 400, {
          code: "INVALID_ARGUMENTS",
        });
      }
      if (body.propagateToSiblings !== undefined) {
        propagateToSiblings = body.propagateToSiblings !== false;
      }
      if (body.expectedUpdatedAt !== undefined) {
        rawExpectedUpdatedAt = body.expectedUpdatedAt;
      }
      const parsedEarlyExpected = parseExpectedUpdatedAt(rawExpectedUpdatedAt);
      if (!parsedEarlyExpected.ok) {
        return apiError(parsedEarlyExpected.error, 400, { code: "INVALID_ARGUMENTS" });
      }
      payloadDigest = hashIdempotentPayload({
        imageUrl: body.imageUrl,
        imageDataUrl: body.imageDataUrl,
        imageBase64: body.imageBase64,
        imageMimeType: body.imageMimeType,
        propagateToSiblings,
        expectedUpdatedAt: rawExpectedUpdatedAt ?? null,
      });
      const earlyResp = await checkEarlyIdempotency(
        payloadDigest,
        propagateToSiblings,
        parsedEarlyExpected.ms
      );
      if (earlyResp) return earlyResp;
      resolved = await resolveWineImageInput(
        user.id,
        {
          imageUrl: body.imageUrl,
          imageDataUrl: body.imageDataUrl,
          imageBase64: body.imageBase64,
          imageMimeType: body.imageMimeType,
        },
        { currentWineId: id }
      );
      if (!resolved.ok) {
        return apiError(resolved.error, imageErrorHttpStatus(resolved.code), {
          code: resolved.code,
        });
      }
      if (resolved.action === "none") {
        return apiError(
          "Provide an image via 'imageUrl', 'imageDataUrl', or 'imageBase64' (or pass null/'' to clear).",
          400,
          { code: "INVALID_ARGUMENTS" }
        );
      }
    }
  } catch (err) {
    console.error("[API v1/wines/:id/image PUT parse]", err);
    return apiError("Failed to process image payload.", 500);
  }

  const parsedExpected = parseExpectedUpdatedAt(rawExpectedUpdatedAt);
  if (!parsedExpected.ok) {
    return apiError(parsedExpected.error, 400, { code: "INVALID_ARGUMENTS" });
  }

  try {
    const txResult = await runInInteractiveTx(async (tx) => {
      await lockWineForUpdate(tx, id);

      if (idemKey) {
        const txReplay = await checkIdempotencyReplayInTx(
          tx,
          user.id,
          idemKey,
          "PUT",
          idemPath,
          requestHash
        );
        if (txReplay.status === "hit") {
          return {
            replayed: true as const,
            statusCode: txReplay.statusCode,
            body: txReplay.body,
            propagateWine: null,
          };
        }
        if (txReplay.status === "mismatch") {
          throw new ImageTxAbort(
            409,
            "Idempotency key was already used with a different request payload.",
            "IDEMPOTENCY_CONFLICT"
          );
        }
      }

      const existing = await tx.wine.findFirst({
        where: { id, userId: user.id },
      });
      if (!existing) {
        throw new ImageTxAbort(404, "Wine not found.");
      }

      if (parsedExpected.ms !== null) {
        const actualMs =
          existing.updatedAt instanceof Date ? existing.updatedAt.getTime() : NaN;
        if (actualMs !== parsedExpected.ms) {
          throw new ImageTxAbort(
            409,
            "Wine has been modified since it was last read.",
            "STALE_STATE",
            { actualUpdatedAt: toIsoString(existing.updatedAt) }
          );
        }
      }

      const targetDataUrl =
        resolved.action === "set"
          ? resolved.dataUrl
          : resolved.action === "clear"
            ? ""
            : existing.imageUrl;

      const updated =
        resolved.action === "unchanged"
          ? existing
          : await tx.wine.update({
              where: { id },
              data: { imageUrl: targetDataUrl },
            });

      const responseBody = {
        wineId: updated.id,
        hasImage: Boolean(updated.imageUrl),
        imageUrl: apiListImageUrl(updated.id, updated.imageUrl),
        ...(resolved.action === "set"
          ? {
              contentType: resolved.contentType,
              bytes: resolved.bytes,
              width: resolved.width,
              height: resolved.height,
            }
          : {}),
        updatedAt: toIsoString(updated.updatedAt),
      };

      if (idemKey) {
        await recordIdempotencyInTx(tx, {
          userId: user.id,
          key: idemKey,
          method: "PUT",
          path: idemPath,
          requestHash,
          statusCode: 200,
          body: responseBody,
        });
      }

      return {
        replayed: false as const,
        statusCode: 200,
        body: responseBody,
        propagateWine:
          propagateToSiblings && resolved.action !== "unchanged"
            ? { existing, imageUrl: targetDataUrl }
            : null,
      };
    });

    if (txResult.propagateWine) {
      propagateSharedFields(user.id, txResult.propagateWine.existing, {
        imageUrl: txResult.propagateWine.imageUrl,
      });
    }

    return apiSuccess(txResult.body, txResult.statusCode);
  } catch (err) {
    if (idemKey && (err instanceof ImageTxAbort || isUniqueConstraintError(err))) {
      const replay = await checkIdempotencyReplay(
        user.id,
        idemKey,
        "PUT",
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
    if (err instanceof ImageTxAbort) {
      return apiError(err.messageText, err.status, {
        ...(err.code ? { code: err.code } : {}),
        ...(err.extra ?? {}),
      });
    }
    console.error("[API v1/wines/:id/image PUT]", err);
    return apiError("Failed to store wine image.", 500);
  }
}

/**
 * DELETE /api/v1/wines/:id/image
 * Clear a wine's stored label image (`inventory:write` scope).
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

  const url = new URL(request.url);
  const propagateToSiblings = url.searchParams.get("propagateToSiblings") !== "false";
  const parsedExpected = parseExpectedUpdatedAt(
    url.searchParams.get("expectedUpdatedAt") ?? undefined
  );
  if (!parsedExpected.ok) {
    return apiError(parsedExpected.error, 400, { code: "INVALID_ARGUMENTS" });
  }

  const idemKey = request.headers.get("Idempotency-Key")?.trim();
  const idemPath = `/api/v1/wines/${id}/image`;
  const requestHash = idemKey
    ? hashIdempotentPayload({
        method: "DELETE",
        propagateToSiblings,
        expectedUpdatedAt: parsedExpected.ms,
      })
    : "";

  if (idemKey) {
    const replay = await checkIdempotencyReplay(
      user.id,
      idemKey,
      "DELETE",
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

  try {
    const txResult = await runInInteractiveTx(async (tx) => {
      await lockWineForUpdate(tx, id);

      if (idemKey) {
        const txReplay = await checkIdempotencyReplayInTx(
          tx,
          user.id,
          idemKey,
          "DELETE",
          idemPath,
          requestHash
        );
        if (txReplay.status === "hit") {
          return {
            statusCode: txReplay.statusCode,
            body: txReplay.body,
            propagateWine: null,
          };
        }
        if (txReplay.status === "mismatch") {
          throw new ImageTxAbort(
            409,
            "Idempotency key was already used with a different request payload.",
            "IDEMPOTENCY_CONFLICT"
          );
        }
      }

      const existing = await tx.wine.findFirst({
        where: { id, userId: user.id },
      });
      if (!existing) {
        throw new ImageTxAbort(404, "Wine not found.");
      }

      if (parsedExpected.ms !== null) {
        const actualMs =
          existing.updatedAt instanceof Date ? existing.updatedAt.getTime() : NaN;
        if (actualMs !== parsedExpected.ms) {
          throw new ImageTxAbort(
            409,
            "Wine has been modified since it was last read.",
            "STALE_STATE",
            { actualUpdatedAt: toIsoString(existing.updatedAt) }
          );
        }
      }

      const updated = await tx.wine.update({
        where: { id },
        data: { imageUrl: "" },
      });

      const responseBody = {
        wineId: updated.id,
        hasImage: false,
        imageUrl: "",
        updatedAt: toIsoString(updated.updatedAt),
      };

      if (idemKey) {
        await recordIdempotencyInTx(tx, {
          userId: user.id,
          key: idemKey,
          method: "DELETE",
          path: idemPath,
          requestHash,
          statusCode: 200,
          body: responseBody,
        });
      }

      return {
        statusCode: 200,
        body: responseBody,
        propagateWine: propagateToSiblings ? existing : null,
      };
    });

    if (txResult.propagateWine) {
      propagateSharedFields(user.id, txResult.propagateWine, { imageUrl: "" });
    }

    return apiSuccess(txResult.body, txResult.statusCode);
  } catch (err) {
    if (idemKey && (err instanceof ImageTxAbort || isUniqueConstraintError(err))) {
      const replay = await checkIdempotencyReplay(
        user.id,
        idemKey,
        "DELETE",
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
    if (err instanceof ImageTxAbort) {
      return apiError(err.messageText, err.status, {
        ...(err.code ? { code: err.code } : {}),
        ...(err.extra ?? {}),
      });
    }
    console.error("[API v1/wines/:id/image DELETE]", err);
    return apiError("Failed to clear wine image.", 500);
  }
}
