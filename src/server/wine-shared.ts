/**
 * Wine-level metadata shared by every bottle of the same wine.
 *
 * A wine is identified by user + name + winery + vintage. Fields that describe
 * the wine (rating, region, type…) belong to all of its bottles; fields that
 * describe a bottle (location, notes, purchase date) do not. Editing one bottle
 * copies the shared fields onto its siblings, so the identity filter and the
 * patch have to agree — both live here.
 */

import { prisma } from "@/lib/db";
import type { Prisma } from "@/generated/prisma/client";
import { allocateBulkColumn } from "@/lib/cellar-utils";

/** Fields that describe the wine itself (not bottle-specific like location or notes). */
export const SHARED_WINE_FIELDS = [
  "userRating", "imageUrl", "description", "foodPairings", "alcohol",
  "disposition", "drinkWindow", "drinkBy", "retailPrice", "grapeVariety",
  "region", "country", "type", "barcode", "sparkling",
] as const;

export interface WineIdentity {
  name: string;
  winery?: string | null;
  vintage?: number | null;
}

/**
 * One user's bottles of the same wine. Name and winery match case-insensitively,
 * and winery is matched as an empty string when absent — requiring it truthy
 * silently skipped winery-less wines (two "Pinot Noir" with no producer).
 * `excludeWineId` leaves the bottle being edited out of its own propagation.
 */
export function sameWineWhere(
  userId: string,
  wine: WineIdentity,
  excludeWineId?: string
): Prisma.WineWhereInput {
  return {
    userId,
    ...(excludeWineId && { id: { not: excludeWineId } }),
    name: { equals: wine.name, mode: "insensitive" },
    winery: { equals: wine.winery ?? "", mode: "insensitive" },
    vintage: wine.vintage ?? null,
  };
}

/**
 * The shared fields present in a partial update, normalized for storage
 * (type lowercased; the JSON columns nulled exactly as the row update does).
 * Empty when the update only touched bottle-specific fields.
 */
export function sharedFieldPatch(source: Record<string, unknown>): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const field of SHARED_WINE_FIELDS) {
    const value = source[field];
    if (value === undefined) continue;
    patch[field] = field === "type" && value ? (value as string).toLowerCase() : value;
  }
  if (source.retailPriceUpdatedAt !== undefined) {
    const v = source.retailPriceUpdatedAt;
    if (v === null) patch.retailPriceUpdatedAt = null;
    else if (v instanceof Date) patch.retailPriceUpdatedAt = v;
    else if (typeof v === "string") patch.retailPriceUpdatedAt = new Date(v);
  }
  if (source.aiRatings !== undefined) patch.aiRatings = source.aiRatings ?? null;
  if (source.tastingNotes !== undefined) patch.tastingNotes = source.tastingNotes || null;
  if (source.aiEnrichedAt !== undefined) {
    const v = source.aiEnrichedAt;
    if (v === null) patch.aiEnrichedAt = null;
    else if (v instanceof Date) patch.aiEnrichedAt = v;
    else if (typeof v === "string") patch.aiEnrichedAt = new Date(v);
  }
  return patch;
}

import { evaluateBottleFit, getRowCols, getRowDepth, getRowMaxSize } from "@/lib/cellar/layout";
import type { BottleSize, RowConfig, RowSize, StorageRow } from "@/types/wine";

/**
 * Reject a (row, col, depth) placement that falls outside a cabinet's grid.
 * Without this, a write can persist a wine at, say, row=100 in an 8×8
 * cabinet — orphaned data that never renders in the grid. Coordinates are
 * 0-indexed; `null`/`undefined` means "not being set" → skip. Returns the
 * rejection message, or null when the placement is valid.
 */
export function slotBoundsError(
  cabinet: { rows: number; cols: number; depth: number; rowConfigs?: unknown; storageRows?: unknown },
  row?: number | null,
  col?: number | null,
  depth?: number | null
): string | null {
  if (row != null && (row < 0 || row >= cabinet.rows)) {
    return `Row ${row} is outside this section (0–${cabinet.rows - 1})`;
  }
  const storageRows = Array.isArray(cabinet.storageRows) ? (cabinet.storageRows as StorageRow[]) : [];
  if (row != null && storageRows.some((sr) => sr.row === row)) {
    return null;
  }
  const rowConfigs = Array.isArray(cabinet.rowConfigs) ? (cabinet.rowConfigs as RowConfig[]) : undefined;
  const effectiveCols = row != null ? getRowCols({ cols: cabinet.cols, rowConfigs }, row) : cabinet.cols;
  const effectiveDepth = row != null ? getRowDepth({ depth: cabinet.depth, rowConfigs }, row) : cabinet.depth;
  if (col != null && (col < 0 || col >= effectiveCols)) {
    return `Column ${col} is outside this section (0–${effectiveCols - 1})`;
  }
  if (depth != null && (depth < 0 || depth >= effectiveDepth)) {
    return `Depth ${depth} is outside this section (0–${effectiveDepth - 1})`;
  }
  return null;
}

/**
 * Serialize concurrent operations on one cabinet using a row-level lock inside
 * a Prisma interactive transaction. Only skipped in unit-test mocks that do not
 * implement `$queryRaw`.
 */
export async function lockCabinetForUpdate(
  tx: { $queryRaw?: unknown },
  cabinetId: string
): Promise<void> {
  if (typeof tx.$queryRaw === "function") {
    await (tx.$queryRaw as (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>)`
      SELECT id FROM "Cabinet" WHERE id = ${cabinetId} FOR UPDATE
    `;
  }
}

/**
 * Serialize concurrent partial edits / moves on one bottle using a row-level
 * lock inside a Prisma interactive transaction.
 */
export async function lockWineForUpdate(
  tx: { $queryRaw?: unknown },
  wineId: string
): Promise<void> {
  if (typeof tx.$queryRaw === "function") {
    await (tx.$queryRaw as (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>)`
      SELECT id FROM "Wine" WHERE id = ${wineId} FOR UPDATE
    `;
  }
}

/**
 * Serialize concurrent restore attempts on one WineHistory row using a
 * row-level lock inside a Prisma interactive transaction.
 */
export async function lockHistoryForUpdate(
  tx: { $queryRaw?: unknown },
  historyId: string
): Promise<void> {
  if (typeof tx.$queryRaw === "function") {
    await (tx.$queryRaw as (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>)`
      SELECT id FROM "WineHistory" WHERE id = ${historyId} FOR UPDATE
    `;
  }
}

/**
 * Run a mutation inside a Prisma interactive transaction.
 * Falls back to direct execution only when unit-test mocks stub `$transaction`
 * as a non-interactive array passthrough.
 */
export async function runInInteractiveTx<T>(
  fn: (tx: typeof prisma) => Promise<T>
): Promise<T> {
  if (typeof prisma.$transaction !== "function") {
    return fn(prisma);
  }
  let ran = false;
  const result = await prisma.$transaction(async (tx) => {
    ran = true;
    const txClient =
      tx && typeof (tx as unknown as typeof prisma).wine?.findFirst === "function"
        ? (tx as unknown as typeof prisma)
        : prisma;
    return fn(txClient);
  });
  if (!ran) {
    return fn(prisma);
  }
  return result;
}

/**
 * Run a cabinet-scoped mutation inside an interactive transaction with a
 * row-level FOR UPDATE lock on the target cabinet so concurrent placements,
 * resizes, and deletes cannot race (Issues #8 & #9).
 */
export async function runInCabinetTx<T>(
  cabinetId: string | null | undefined,
  fn: (tx: typeof prisma) => Promise<T>
): Promise<T> {
  if (!cabinetId) {
    return fn(prisma);
  }
  return runInInteractiveTx(async (tx) => {
    await lockCabinetForUpdate(tx, cabinetId);
    return fn(tx);
  });
}

export type SlotPlacementCheck =
  | { ok: true; isBulk: boolean }
  | {
      ok: false;
      code: "OUT_OF_BOUNDS" | "INCOMPATIBLE_BOTTLE_SIZE" | "BIN_FULL" | "SLOT_OCCUPIED";
      error: string;
      occupant?: { id: string; name: string; winery: string; vintage: number | null };
    };

/**
 * Shared placement validation used by Web actions, REST API v1, and MCP:
 * checks bounds, bottle-size compatibility, bulk bin capacity, and slotted
 * occupancy (preventing two bottles from silently colliding in one slot).
 */
export async function checkSlotPlacementAvailable(
  tx: {
    wine: {
      findFirst?: typeof prisma.wine.findFirst;
      findMany?: typeof prisma.wine.findMany;
      count?: typeof prisma.wine.count;
    };
  },
  userId: string,
  cabinet: {
    id: string;
    rows: number;
    cols: number;
    depth: number;
    storageRows?: unknown;
    rowSizes?: unknown;
    rowConfigs?: unknown;
  },
  placement: {
    row?: number | null;
    col?: number | null;
    depth?: number | null;
    bottleSize?: string | null;
    excludeWineId?: string;
    checkFit?: boolean;
  }
): Promise<SlotPlacementCheck> {
  const { row, col, depth = 0, excludeWineId } = placement;
  const boundsErr = slotBoundsError(cabinet, row, col, depth);
  if (boundsErr) {
    return { ok: false, code: "OUT_OF_BOUNDS", error: boundsErr };
  }
  if (row == null) {
    return { ok: true, isBulk: false };
  }

  const storageRows = Array.isArray(cabinet.storageRows)
    ? (cabinet.storageRows as StorageRow[])
    : [];
  const sr = storageRows.find((s) => s.row === row);

  if (placement.checkFit !== false && placement.bottleSize) {
    const rowSizes = Array.isArray(cabinet.rowSizes)
      ? (cabinet.rowSizes as RowSize[])
      : [];
    const { maxSize, explicit } = getRowMaxSize({ rowSizes }, row);
    const fit = evaluateBottleFit(placement.bottleSize as BottleSize, {
      isBulk: !!sr,
      maxSize,
      maxSizeExplicit: explicit,
    });
    if (fit === "incompatible") {
      return {
        ok: false,
        code: "INCOMPATIBLE_BOTTLE_SIZE",
        error: `A ${placement.bottleSize} bottle does not fit row ${row + 1} (max size: ${maxSize}).`,
      };
    }
  }

  if (sr) {
    const boxes = Array.isArray(sr.boxes) ? sr.boxes : [];
    const totalBoxCap = boxes.reduce((sum, b) => sum + b, 0);
    const looseCap = Math.max(0, sr.capacity - totalBoxCap);
    if (col != null && col < 0) {
      return {
        ok: false,
        code: "OUT_OF_BOUNDS",
        error: `Column ${col} is outside bulk bin '${sr.name}'.`,
      };
    }
    // Reject out-of-range columns on case-only bulk bins so bottles can never
    // be placed outside the visible case capacity.
    if (totalBoxCap > 0 && looseCap <= 0 && col != null) {
      if (col < 0 || col >= totalBoxCap) {
        return {
          ok: false,
          code: "OUT_OF_BOUNDS",
          error: `Bulk bin '${sr.name}' only has case slots (0–${totalBoxCap - 1}); column ${col} is outside case capacity.`,
        };
      }
    }

    if (boxes.length > 0 && typeof tx.wine.findMany === "function") {
      const existingInRow = await tx.wine.findMany({
        where: {
          userId,
          cabinetId: cabinet.id,
          row,
          ...(excludeWineId ? { id: { not: excludeWineId } } : {}),
        },
        select: { col: true },
      });
      if (existingInRow.length >= sr.capacity) {
        return {
          ok: false,
          code: "BIN_FULL",
          error: `Bulk bin '${sr.name}' is full (${existingInRow.length}/${sr.capacity}).`,
        };
      }
      if (col != null) {
        if (col < totalBoxCap) {
          let start = 0;
          for (let i = 0; i < boxes.length; i++) {
            const boxSize = boxes[i];
            const end = start + boxSize;
            if (col >= start && col < end) {
              const caseUsed = existingInRow.filter((w) => {
                const c = w.col ?? 0;
                return c >= start && c < end;
              }).length;
              if (caseUsed >= boxSize) {
                return {
                  ok: false,
                  code: "BIN_FULL",
                  error: `Case ${i + 1} in bulk bin '${sr.name}' is full (${caseUsed}/${boxSize}). Choose another case or omit col to use an available case.`,
                };
              }
              break;
            }
            start = end;
          }
        } else if (looseCap > 0) {
          const looseUsed = existingInRow.filter((w) => (w.col ?? 0) >= totalBoxCap).length;
          if (looseUsed >= looseCap) {
            return {
              ok: false,
              code: "BIN_FULL",
              error: `Loose space in bulk bin '${sr.name}' is full (${looseUsed}/${looseCap}).`,
            };
          }
        }
      }
      return { ok: true, isBulk: true };
    }

    if (typeof tx.wine.count === "function") {
      const used = await tx.wine.count({
        where: {
          userId,
          cabinetId: cabinet.id,
          row,
          ...(excludeWineId ? { id: { not: excludeWineId } } : {}),
        },
      });
      if (used >= sr.capacity) {
        return {
          ok: false,
          code: "BIN_FULL",
          error: `Bulk bin '${sr.name}' is full (${used}/${sr.capacity}).`,
        };
      }
    }
    return { ok: true, isBulk: true };
  }

  if (col != null && typeof tx.wine.findFirst === "function") {
    const occupant = await tx.wine.findFirst({
      where: {
        userId,
        cabinetId: cabinet.id,
        row,
        col,
        depth: depth ?? 0,
        ...(excludeWineId ? { id: { not: excludeWineId } } : {}),
      },
      select: { id: true, name: true, winery: true, vintage: true },
    });
    if (occupant && occupant.id !== excludeWineId) {
      return {
        ok: false,
        code: "SLOT_OCCUPIED",
        error: `That slot is already occupied by ${occupant.vintage ? `${occupant.vintage} ` : ""}${occupant.name}.`,
        occupant,
      };
    }
  }

  return { ok: true, isBulk: false };
}

/**
 * Resolve the persisted `col` for a bulk-bin placement inside a locked transaction.
 * - Loose-only bulk bins (no `boxes`) stay unnumbered (`col = 0`) when `col` is omitted.
 * - Case/mixed bulk bins (`boxes` defined) allocate an open column in an available
 *   case (or loose area) under lock when `col` is omitted; returns `null` if full.
 * - Explicit `requestedCol` is preserved so `checkSlotPlacementAvailable` validates it.
 */
export async function resolveBulkPlacementColInTx(
  tx: {
    wine: {
      findMany?: typeof prisma.wine.findMany;
    };
  },
  userId: string,
  cabinetId: string,
  row: number,
  sr: StorageRow,
  requestedCol: number | null | undefined,
  excludeWineId?: string
): Promise<number | null> {
  if (requestedCol != null) return requestedCol;
  const boxes = Array.isArray(sr.boxes) ? sr.boxes : [];
  if (boxes.length === 0) return 0;
  if (typeof tx.wine.findMany !== "function") return 0;
  const existingInRow = await tx.wine.findMany({
    where: {
      userId,
      cabinetId,
      row,
      ...(excludeWineId ? { id: { not: excludeWineId } } : {}),
    },
    select: { col: true },
  });
  return allocateBulkColumn(sr, existingInRow);
}

/**
 * Fire-and-forget copy of `patch` onto the user's other bottles of the same
 * wine. A wine with no name or winery has no identity to match on, so there is
 * nothing to propagate. Failures are swallowed by design: propagation is
 * best-effort and must never fail the edit that triggered it.
 */
export function propagateSharedFields(
  userId: string,
  wine: WineIdentity & { id: string },
  patch: Record<string, unknown>
): void {
  if (!wine.name || !wine.winery) return;
  if (Object.keys(patch).length === 0) return;
  void prisma.wine.updateMany({
    where: sameWineWhere(userId, wine, wine.id),
    data: patch,
  }).catch(() => { /* best-effort propagation */ });
}
