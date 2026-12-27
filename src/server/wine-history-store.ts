/**
 * WineHistory rows. Removing a bottle archives a snapshot of it; restoring
 * reads the row back. The snapshot and atomic restore logic live here so all
 * removal and restore paths (web app, bulk, REST API, MCP) stay in sync.
 */

import { Prisma } from "@/generated/prisma/client";
import type { prisma } from "@/lib/db";
import {
  BOTTLE_SIZE_ORDER,
  isSparklingType,
  type BottleOrientation,
  type BottleSize,
  type RowConfig,
  type StorageRow,
} from "@/types/wine";
import {
  checkSlotPlacementAvailable,
  lockCabinetForUpdate,
  lockHistoryForUpdate,
  resolveBulkPlacementColInTx,
} from "@/server/wine-shared";

interface RemovedWine {
  id: string;
  name: string;
  winery: string;
  vintage: number | null;
  type: string;
  sparkling?: boolean;
  bottleSize?: string;
  region: string;
  country: string;
  grapeVariety: string;
  userRating: number | null;
  price: number | null;
  retailPrice: number | null;
  imageUrl: string;
  notes?: string;
  description: string;
  foodPairings: string;
  alcohol: string;
  disposition: string;
  drinkWindow: string;
  aiRatings: unknown;
  cabinetId?: string | null;
  row?: number | null;
  col?: number | null;
  depth?: number | null;
  orientation?: string | null;
  addedAt: Date;
}

export interface RemovalContext {
  reason: string;
  /** Rating the user gave as they drank it, when removal was a tasting. */
  consumeRating?: number | null;
  consumeNotes?: string;
  /** Optional explicit removal/consumption timestamp (for backdated removals). */
  removedAt?: Date;
}

const MIN_REMOVED_YEAR = 1900;
const CLOCK_SKEW_MS = 60_000;
const MAX_TZ_OFFSET_MS = 14 * 60 * 60 * 1000;

/**
 * Parse and validate an optional backdated consumption/removal date.
 * - Omitted / null / "" → `{ ok: true, date: undefined }` (caller uses DB default now())
 * - `YYYY-MM-DD` → validated real calendar date, stored at 12:00:00.000Z (noon UTC)
 *   so the calendar day renders identically across timezones (UTC-11..UTC+11) and
 *   matches UTC day-boundary searches; clamped to `now` if noon UTC is ahead of `now`
 *   for today's date.
 * - Full ISO-8601 timestamp with timezone (`Z` or `±HH:MM`) → exact instant.
 * - Rejects malformed dates, invalid calendar days (e.g. 2026-02-30), pre-1900 dates,
 *   and future dates.
 */
export function parseRemovedAtInput(
  raw: Date | string | null | undefined,
  now: Date = new Date()
): { ok: true; date: Date | undefined } | { ok: false; error: string } {
  if (raw === null || raw === undefined) {
    return { ok: true, date: undefined };
  }

  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime())) {
      return { ok: false, error: "Invalid consumption date." };
    }
    if (raw.getUTCFullYear() < MIN_REMOVED_YEAR) {
      return { ok: false, error: `Consumption date cannot be before ${MIN_REMOVED_YEAR}.` };
    }
    if (raw.getTime() > now.getTime() + CLOCK_SKEW_MS) {
      return { ok: false, error: "Consumption date cannot be in the future." };
    }
    return { ok: true, date: raw };
  }

  if (typeof raw !== "string") {
    return { ok: false, error: "Consumption date must be a date string (YYYY-MM-DD or ISO-8601)." };
  }

  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, date: undefined };
  }

  const dateOnly = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    if (year < MIN_REMOVED_YEAR) {
      return { ok: false, error: `Consumption date cannot be before ${MIN_REMOVED_YEAR}.` };
    }
    const noonUtc = new Date(Date.UTC(year, month - 1, day, 12, 0, 0, 0));
    if (
      noonUtc.getUTCFullYear() !== year ||
      noonUtc.getUTCMonth() !== month - 1 ||
      noonUtc.getUTCDate() !== day
    ) {
      return { ok: false, error: `Invalid calendar date '${raw}'.` };
    }
    // Compare against the furthest-ahead local calendar date (UTC+14) so a user
    // in a positive timezone logging "today" is never falsely rejected, while any
    // date strictly in the future is rejected.
    const maxLocal = new Date(now.getTime() + MAX_TZ_OFFSET_MS);
    const maxDateStr = `${maxLocal.getUTCFullYear()}-${String(maxLocal.getUTCMonth() + 1).padStart(2, "0")}-${String(maxLocal.getUTCDate()).padStart(2, "0")}`;
    if (trimmed > maxDateStr) {
      return { ok: false, error: "Consumption date cannot be in the future." };
    }
    // If today's UTC date was passed before noon UTC, clamp to `now` so the
    // stored instant is never in the future.
    const effective = noonUtc.getTime() > now.getTime() ? now : noonUtc;
    return { ok: true, date: effective };
  }

  const isoMatch = trimmed.match(
    /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/
  );
  if (!isoMatch) {
    return {
      ok: false,
      error: `Invalid consumption date '${raw}'. Expected YYYY-MM-DD or full ISO-8601 timestamp with timezone (e.g. '2026-12-19' or '2026-12-19T20:00:00Z').`,
    };
  }
  const isoYear = Number(isoMatch[1]);
  const isoMonth = Number(isoMatch[2]);
  const isoDay = Number(isoMatch[3]);
  if (isoYear < MIN_REMOVED_YEAR) {
    return { ok: false, error: `Consumption date cannot be before ${MIN_REMOVED_YEAR}.` };
  }
  const calCheck = new Date(Date.UTC(isoYear, isoMonth - 1, isoDay));
  if (
    calCheck.getUTCFullYear() !== isoYear ||
    calCheck.getUTCMonth() !== isoMonth - 1 ||
    calCheck.getUTCDate() !== isoDay
  ) {
    return { ok: false, error: `Invalid calendar date '${raw}'.` };
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    return { ok: false, error: `Invalid consumption date '${raw}'.` };
  }
  if (parsed.getTime() > now.getTime() + CLOCK_SKEW_MS) {
    return { ok: false, error: "Consumption date cannot be in the future." };
  }
  return { ok: true, date: parsed };
}

/** Snapshot one bottle for the history table. */
export function wineHistoryData(
  userId: string,
  wine: RemovedWine,
  removal: RemovalContext
): Prisma.WineHistoryCreateManyInput {
  const hasPlacementFields = wine.cabinetId !== undefined;
  const wasPlaced = hasPlacementFields
    ? Boolean(wine.cabinetId && wine.row != null)
    : undefined;

  return {
    userId,
    originalId: wine.id,
    name: wine.name,
    winery: wine.winery,
    vintage: wine.vintage,
    type: wine.type,
    ...(wine.sparkling !== undefined ? { sparkling: wine.sparkling } : {}),
    ...(wine.bottleSize !== undefined ? { bottleSize: wine.bottleSize } : {}),
    region: wine.region,
    country: wine.country,
    grapeVariety: wine.grapeVariety,
    rating: wine.userRating,
    consumeRating: removal.consumeRating ?? null,
    consumeNotes: removal.consumeNotes ?? "",
    ...(wine.notes !== undefined ? { notes: wine.notes } : {}),
    price: wine.price,
    retailPrice: wine.retailPrice,
    imageUrl: wine.imageUrl,
    description: wine.description,
    foodPairings: wine.foodPairings,
    alcohol: wine.alcohol,
    disposition: wine.disposition,
    drinkWindow: wine.drinkWindow,
    aiRatings: (wine.aiRatings ?? undefined) as Prisma.InputJsonValue | undefined,
    ...(hasPlacementFields
      ? wasPlaced
        ? {
            wasPlaced: true,
            cabinetId: wine.cabinetId ?? null,
            row: wine.row ?? null,
            col: wine.col ?? null,
            depth: wine.depth ?? 0,
            orientation:
              wine.orientation === "base" || wine.orientation === "neck"
                ? wine.orientation
                : null,
          }
        : {
            wasPlaced: false,
            cabinetId: null,
            row: null,
            col: null,
            depth: null,
            orientation: null,
          }
      : {}),
    addedAt: wine.addedAt,
    ...(removal.removedAt ? { removedAt: removal.removedAt } : {}),
    reason: removal.reason,
  };
}

export type RestorePlacementStatus =
  | "restored_to_original_slot"
  | "unplaced_originally"
  | "unplaced_snapshot_missing"
  | "unplaced_original_slot_occupied"
  | "unplaced_original_slot_incompatible"
  | "unplaced_original_slot_out_of_bounds"
  | "unplaced_original_section_missing"
  | "unplaced_by_request";

export interface HistoryRowSnapshot {
  id: string;
  userId?: string;
  originalId?: string | null;
  name: string;
  winery?: string;
  vintage?: number | null;
  type?: string;
  sparkling?: boolean | null;
  bottleSize?: string | null;
  region?: string;
  country?: string;
  grapeVariety?: string;
  rating?: number | null;
  price?: number | null;
  retailPrice?: number | null;
  imageUrl?: string;
  notes?: string | null;
  description?: string;
  foodPairings?: string;
  alcohol?: string;
  disposition?: string;
  drinkWindow?: string;
  aiRatings?: unknown;
  wasPlaced?: boolean | null;
  cabinetId?: string | null;
  row?: number | null;
  col?: number | null;
  depth?: number | null;
  orientation?: string | null;
  addedAt?: Date | null;
  reason?: string;
}

export type RestoreTxClient = {
  $queryRaw?: unknown;
  wine: {
    create: typeof prisma.wine.create;
    findFirst?: typeof prisma.wine.findFirst;
    findMany?: typeof prisma.wine.findMany;
    count?: typeof prisma.wine.count;
  };
  wineHistory: {
    findFirst?: typeof prisma.wineHistory.findFirst;
    delete?: typeof prisma.wineHistory.delete;
    deleteMany?: typeof prisma.wineHistory.deleteMany;
  };
  cabinet?: {
    findFirst?: typeof prisma.cabinet.findFirst;
  };
};

export type RestoreFromHistoryResult =
  | {
      ok: true;
      wine: Awaited<ReturnType<typeof prisma.wine.create>>;
      historyItem: HistoryRowSnapshot;
      placementStatus: RestorePlacementStatus;
      recordedBottleSize: BottleSize | null;
      missingSnapshotFields: Array<"bottleSize" | "placement">;
      warnings: string[];
      formerPlacement: {
        cabinetId: string;
        row: number;
        col: number | null;
        depth: number;
        orientation: BottleOrientation | null;
      } | null;
      formerSlotOccupant: {
        id: string;
        name: string;
        winery: string;
        vintage: number | null;
      } | null;
    }
  | {
      ok: false;
      code: "NOT_FOUND" | "ALREADY_RESTORED";
      error: string;
    };

/**
 * Atomically restore one bottle from a `WineHistory` entry and resolve the
 * history row inside the caller's interactive transaction.
 *
 * Shared by `restoreWineFromHistory` (web app) and `cellar_restore_bottle` (MCP):
 *  - Serializes concurrent attempts on the same history entry (`FOR UPDATE` + atomic delete)
 *  - Preserves all recorded wine details (drinking window, prices, size, notes, etc.)
 *  - Reuses the former slot ONLY when recorded, confirmed free, and compatible;
 *    never displaces another bottle and defaults to unplaced otherwise
 *  - Reports missing snapshot fields on older rows rather than guessing
 */
export async function restoreBottleFromHistoryTx(
  tx: RestoreTxClient,
  userId: string,
  historyId: string,
  options?: {
    restoreToOriginalSlot?: boolean;
    fallbackHistoryItem?: HistoryRowSnapshot;
  }
): Promise<RestoreFromHistoryResult> {
  await lockHistoryForUpdate(tx, historyId);

  let live: HistoryRowSnapshot | null = null;
  if (typeof tx.wineHistory.findFirst === "function") {
    live = (await tx.wineHistory.findFirst({
      where: { id: historyId, userId },
    })) as HistoryRowSnapshot | null;
  } else if (options?.fallbackHistoryItem) {
    live = options.fallbackHistoryItem;
  }

  if (!live) {
    return {
      ok: false,
      code: "NOT_FOUND",
      error: `History entry '${historyId}' not found.`,
    };
  }

  const missingSnapshotFields: Array<"bottleSize" | "placement"> = [];
  const warnings: string[] = [];

  const recordedBottleSize: BottleSize | null =
    typeof live.bottleSize === "string" &&
    (BOTTLE_SIZE_ORDER as readonly string[]).includes(live.bottleSize)
      ? (live.bottleSize as BottleSize)
      : null;

  if (!recordedBottleSize) {
    missingSnapshotFields.push("bottleSize");
    warnings.push(
      "Original bottle size was not recorded in this history snapshot; restored bottle defaulted to 'standard' in inventory."
    );
  }
  const effectiveBottleSize: BottleSize = recordedBottleSize ?? "standard";

  const recordedWasPlaced =
    typeof live.wasPlaced === "boolean" ? live.wasPlaced : null;
  if (recordedWasPlaced === null) {
    missingSnapshotFields.push("placement");
    warnings.push(
      "Original physical placement was not recorded in this history snapshot; restored as unplaced."
    );
  }

  const formerPlacement =
    recordedWasPlaced === true && live.cabinetId && live.row != null
      ? {
          cabinetId: live.cabinetId,
          row: live.row,
          col: live.col ?? null,
          depth: live.depth ?? 0,
          orientation:
            live.orientation === "base" || live.orientation === "neck"
              ? (live.orientation as BottleOrientation)
              : null,
        }
      : null;

  let targetCabinetId: string | null = null;
  let targetRow: number | null = null;
  let targetCol: number | null = null;
  let targetDepth = 0;
  let targetOrientation: BottleOrientation | null = null;
  let placementStatus: RestorePlacementStatus = "unplaced_snapshot_missing";
  let formerSlotOccupant: {
    id: string;
    name: string;
    winery: string;
    vintage: number | null;
  } | null = null;

  if (options?.restoreToOriginalSlot === false) {
    placementStatus = "unplaced_by_request";
  } else if (recordedWasPlaced === null) {
    placementStatus = "unplaced_snapshot_missing";
  } else if (recordedWasPlaced === false) {
    placementStatus = "unplaced_originally";
  } else if (!formerPlacement) {
    if (!missingSnapshotFields.includes("placement")) {
      missingSnapshotFields.push("placement");
    }
    warnings.push(
      "Original physical placement coordinates were incomplete; restored as unplaced."
    );
    placementStatus = "unplaced_snapshot_missing";
  } else if (!recordedBottleSize) {
    warnings.push(
      "Original bottle size was missing, so slot size compatibility could not be confirmed; restored as unplaced."
    );
    placementStatus = "unplaced_snapshot_missing";
  } else if (typeof tx.cabinet?.findFirst === "function") {
    await lockCabinetForUpdate(tx, formerPlacement.cabinetId);
    const liveCab = await tx.cabinet.findFirst({
      where: { id: formerPlacement.cabinetId, userId },
    });
    if (!liveCab) {
      placementStatus = "unplaced_original_section_missing";
      warnings.push(
        "The bottle's former storage section no longer exists; restored as unplaced."
      );
    } else {
      const storageRows = Array.isArray(liveCab.storageRows)
        ? (liveCab.storageRows as unknown as StorageRow[])
        : [];
      const bulkSr = storageRows.find((sr) => sr.row === formerPlacement.row);
      const isBulkRow = Boolean(bulkSr);
      if (!isBulkRow && formerPlacement.col == null) {
        placementStatus = "unplaced_snapshot_missing";
        warnings.push(
          "Original column position was missing for this slotted shelf; restored as unplaced."
        );
      } else {
        let resolvedCol: number | null = formerPlacement.col;
        let bulkFull = false;
        if (isBulkRow && bulkSr) {
          const allocated = await resolveBulkPlacementColInTx(
            tx,
            userId,
            liveCab.id,
            formerPlacement.row,
            bulkSr,
            formerPlacement.col
          );
          if (allocated === null) {
            bulkFull = true;
          } else {
            resolvedCol = allocated;
          }
        }
        if (bulkFull) {
          placementStatus = "unplaced_original_slot_occupied";
          warnings.push(
            `Former bulk bin '${bulkSr?.name ?? "bin"}' is full; restored as unplaced without displacing any bottle.`
          );
        } else {
          const check = await checkSlotPlacementAvailable(tx, userId, liveCab, {
            row: formerPlacement.row,
            col: resolvedCol,
            depth: isBulkRow ? 0 : formerPlacement.depth,
            bottleSize: effectiveBottleSize,
            checkFit: true,
          });
          if (!check.ok) {
            if (check.code === "SLOT_OCCUPIED" || check.code === "BIN_FULL") {
              placementStatus = "unplaced_original_slot_occupied";
              formerSlotOccupant = check.occupant ?? null;
              warnings.push(
                `Former slot is no longer free (${check.error}); restored as unplaced without displacing any bottle.`
              );
            } else if (check.code === "INCOMPATIBLE_BOTTLE_SIZE") {
              placementStatus = "unplaced_original_slot_incompatible";
              warnings.push(
                `Former slot is no longer compatible with a ${effectiveBottleSize} bottle (${check.error}); restored as unplaced.`
              );
            } else {
              placementStatus = "unplaced_original_slot_out_of_bounds";
              warnings.push(
                `Former slot is outside the section's current layout (${check.error}); restored as unplaced.`
              );
            }
          } else {
            const rowConfigs = Array.isArray(liveCab.rowConfigs)
              ? (liveCab.rowConfigs as unknown as RowConfig[])
              : [];
            const rowCfg = rowConfigs.find((rc) => rc.row === formerPlacement.row);
            targetCabinetId = liveCab.id;
            targetRow = formerPlacement.row;
            targetCol = resolvedCol ?? 0;
            targetDepth = isBulkRow ? 0 : formerPlacement.depth;
            targetOrientation =
              !isBulkRow && rowCfg?.interleaved ? formerPlacement.orientation : null;
            placementStatus = "restored_to_original_slot";
          }
        }
      }
    }
  } else {
    placementStatus = "unplaced_snapshot_missing";
  }

  const wineData: Prisma.WineUncheckedCreateInput = {
    userId,
    cabinetId: targetCabinetId,
    row: targetRow,
    col: targetCol,
    depth: targetDepth,
    orientation: targetOrientation,
    name: live.name,
    winery: live.winery || "",
    vintage: live.vintage ?? null,
    type: (live.type || "red").toLowerCase(),
    sparkling:
      typeof live.sparkling === "boolean"
        ? live.sparkling
        : isSparklingType(live.type || ""),
    bottleSize: effectiveBottleSize,
    region: live.region || "",
    country: live.country || "",
    grapeVariety: live.grapeVariety || "",
    userRating: live.rating ?? null,
    imageUrl: live.imageUrl || "",
    price: live.price ?? null,
    retailPrice: live.retailPrice ?? null,
    notes: live.notes ?? "",
    description: live.description || "",
    foodPairings: live.foodPairings || "",
    alcohol: live.alcohol || "",
    disposition: live.disposition || "",
    drinkWindow: live.drinkWindow || "",
    aiRatings: (live.aiRatings ?? Prisma.JsonNull) as Prisma.InputJsonValue,
    ...(live.addedAt ? { addedAt: live.addedAt } : {}),
  };

  let created: Awaited<ReturnType<typeof prisma.wine.create>>;
  if (typeof tx.wineHistory.deleteMany === "function") {
    // Claim and remove the history entry FIRST so concurrent restore attempts
    // cannot both pass and create two bottles; if wine.create fails, the
    // transaction rolls back so the history entry is never lost.
    const deleted = await tx.wineHistory.deleteMany({
      where: { id: historyId, userId },
    });
    if (deleted.count === 0) {
      return {
        ok: false,
        code: "ALREADY_RESTORED",
        error: `History entry '${historyId}' was already restored or deleted.`,
      };
    }
    created = await tx.wine.create({ data: wineData });
  } else {
    created = await tx.wine.create({ data: wineData });
    if (typeof tx.wineHistory.delete === "function") {
      await tx.wineHistory.delete({ where: { id: historyId } });
    }
  }

  return {
    ok: true,
    wine: created,
    historyItem: live,
    placementStatus,
    recordedBottleSize,
    missingSnapshotFields,
    warnings,
    formerPlacement,
    formerSlotOccupant,
  };
}
