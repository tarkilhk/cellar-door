"use server";

import { prisma } from "@/lib/db";
import { Prisma } from "@/generated/prisma/client";
import type { Cabinet, StorageRow, RowSize, RowConfig, WallLayoutMode, WallZone } from "@/types/wine";
import { normalizeRowConfigs, normalizeRowSizes, normalizeWallZones, getRowCols, getRowDepth } from "@/lib/cellar/layout";
import { resolveServerUserId } from "@/server/auth-guard";
import { assertNotDemo } from "@/lib/demo";
import { lockCabinetForUpdate } from "@/server/wine-shared";

// ============================================================
// Cabinet CRUD Server Actions
// ============================================================

export interface AddCabinetInput {
  userId: string;
  wallId: string;
  zoneId?: string | null;
  name?: string;
  rows?: number;
  cols?: number;
  depth?: number;
  storageRows?: StorageRow[];
  rowSizes?: RowSize[];
  rowConfigs?: RowConfig[];
  sortOrder?: number;
}

export async function addCabinet(input: AddCabinetInput): Promise<Cabinet> {
  try {
    await assertNotDemo("add sections");
    const uid = await resolveServerUserId(input.userId);

    // Verify wall ownership
    const wall = await prisma.wall.findFirst({
      where: { id: input.wallId, userId: uid },
    });
    if (!wall) throw new Error("Wall not found or not owned by you");

    const rows = input.rows ?? 8;
    const cabinet = await prisma.cabinet.create({
      data: {
        userId: uid,
        wallId: input.wallId,
        ...(input.zoneId !== undefined && { zoneId: input.zoneId }),
        name: input.name ?? "New Section",
        rows,
        cols: input.cols ?? 8,
        depth: input.depth ?? 1,
        storageRows: (input.storageRows ?? []) as unknown as Prisma.InputJsonValue,
        rowSizes: normalizeRowSizes(input.rowSizes, rows) as unknown as Prisma.InputJsonValue,
        rowConfigs: normalizeRowConfigs(input.rowConfigs, rows) as unknown as Prisma.InputJsonValue,
        sortOrder: input.sortOrder ?? 0,
      },
    });

    return mapPrismaCabinet(cabinet);
  } catch (err) {
    throw new Error(err instanceof Error ? err.message : "Failed to add cabinet");
  }
}

export async function getCabinets(userId?: string): Promise<Cabinet[]> {
  const uid = await resolveServerUserId(userId);
  const cabinets = await prisma.cabinet.findMany({
    where: { userId: uid },
    orderBy: { sortOrder: "asc" },
  });

  return cabinets.map(mapPrismaCabinet);
}

export async function getCabinet(
  userId: string,
  cabinetId: string
): Promise<Cabinet | null> {
  const uid = await resolveServerUserId(userId);
  const cabinet = await prisma.cabinet.findFirst({
    where: { id: cabinetId, userId: uid },
  });

  return cabinet ? mapPrismaCabinet(cabinet) : null;
}

/**
 * Reject converting any occupied bulk row to numbered slots inside a locked
 * transaction so multiple bulk bottles (often sharing col=0, depth=0) can never
 * become double-booked in a single numbered slot or hidden on a slot row.
 */
async function assertNoOccupiedBulkToSlotConversion(
  tx: { wine: { findMany?: typeof prisma.wine.findMany } },
  userId: string,
  cabinetId: string,
  existingStorageRows: StorageRow[],
  nextStorageRows: StorageRow[],
  newRows: number
): Promise<void> {
  const nextBulkRows = new Set(nextStorageRows.map((sr) => sr.row));
  const convertedRows = existingStorageRows
    .map((sr) => sr.row)
    .filter((r) => r >= 0 && r < newRows && !nextBulkRows.has(r));
  if (convertedRows.length === 0 || typeof tx.wine.findMany !== "function") {
    return;
  }
  const occupants = await tx.wine.findMany({
    where: { cabinetId, userId, row: { in: convertedRows } },
    select: { id: true },
  });
  if (occupants.length > 0) {
    throw new Error(
      `Cannot convert occupied bulk row to numbered slots: move or unfile the ${occupants.length} bottle${occupants.length === 1 ? "" : "s"} in bulk storage first.`
    );
  }
}

export interface UpdateCabinetInput extends Partial<Omit<AddCabinetInput, "userId">> {
  expectedRevision?: number;
  /** Exact wine IDs the owner confirmed would be unassigned by a shrink/edit.
   *  If newly placed stock would also be displaced under lock, the save aborts (#9/#15). */
  expectedDisplacedWineIds?: string[];
}

export interface DeleteCabinetGuard {
  expectedRevision?: number;
  expectedOccupantIds?: string[];
}

export async function updateCabinet(
  userId: string,
  cabinetId: string,
  data: UpdateCabinetInput
): Promise<Cabinet> {
  try {
    await assertNotDemo("edit sections");
    const uid = await resolveServerUserId(userId);
    // Verify ownership first
    const existing = await prisma.cabinet.findFirst({
      where: { id: cabinetId, userId: uid },
    });
    if (!existing) {
      throw new Error("Cabinet not found or unauthorized");
    }

    // Optimistic concurrency guard for stale Edit Layout drafts (Issue #15)
    const currentRev = (existing as PrismaCabinet & { revision?: number }).revision;
    if (
      data.expectedRevision !== undefined &&
      currentRev !== undefined &&
      currentRev !== data.expectedRevision
    ) {
      throw new Error(
        "This section was modified on another device or session. Reload Edit Layout and try again."
      );
    }

    const cabinet = await prisma.$transaction(async (tx) => {
      // Lock cabinet row FIRST so revision check and shrink/bounds calculations
      // use the live locked row rather than a stale pre-lock snapshot.
      await lockCabinetForUpdate(tx, cabinetId);
      const liveExisting =
        typeof tx.cabinet.findFirst === "function"
          ? await tx.cabinet.findFirst({ where: { id: cabinetId, userId: uid } })
          : existing;
      if (!liveExisting) {
        throw new Error("Cabinet not found or unauthorized");
      }
      const liveRev = (liveExisting as PrismaCabinet & { revision?: number }).revision;
      if (
        data.expectedRevision !== undefined &&
        liveRev !== undefined &&
        liveRev !== data.expectedRevision
      ) {
        throw new Error(
          "This section was modified on another device or session. Reload Edit Layout and try again."
        );
      }

      const newRows = data.rows ?? liveExisting.rows;
      const newCols = data.cols ?? liveExisting.cols;
      const newDepth = data.depth ?? liveExisting.depth;
      const existingRowConfigs = normalizeRowConfigs(
        liveExisting.rowConfigs as unknown as RowConfig[] | undefined,
        liveExisting.rows
      );
      const nextRowConfigs =
        data.rowConfigs !== undefined
          ? normalizeRowConfigs(data.rowConfigs, newRows)
          : normalizeRowConfigs(existingRowConfigs, newRows);
      const nextRowSizes =
        data.rowSizes !== undefined
          ? normalizeRowSizes(data.rowSizes, newRows)
          : data.rows !== undefined && newRows < liveExisting.rows
            ? normalizeRowSizes(
                liveExisting.rowSizes as unknown as RowSize[] | undefined,
                newRows
              )
            : undefined;
      const existingStorageRows = Array.isArray(liveExisting.storageRows)
        ? (liveExisting.storageRows as unknown as StorageRow[])
        : [];
      const nextStorageRows =
        data.storageRows !== undefined ? data.storageRows : existingStorageRows;
      const nextBulkRowSet = new Set(nextStorageRows.map((sr) => sr.row));

      const orConditions: Array<Record<string, unknown>> = [];
      if (newRows < liveExisting.rows) {
        orConditions.push({ row: { gte: newRows } });
      }
      const anyRowColsOrDepthChanged =
        newCols < liveExisting.cols ||
        newDepth < liveExisting.depth ||
        data.rowConfigs !== undefined;
      if (anyRowColsOrDepthChanged) {
        for (let r = 0; r < newRows; r++) {
          if (nextBulkRowSet.has(r)) continue;
          const prevC = getRowCols({ cols: liveExisting.cols, rowConfigs: existingRowConfigs }, r);
          const nextC = getRowCols({ cols: newCols, rowConfigs: nextRowConfigs }, r);
          if (nextC < prevC) {
            orConditions.push({ row: r, col: { gte: nextC } });
          }
          const prevD = getRowDepth({ depth: liveExisting.depth, rowConfigs: existingRowConfigs }, r);
          const nextD = getRowDepth({ depth: newDepth, rowConfigs: nextRowConfigs }, r);
          if (nextD < prevD) {
            orConditions.push({ row: r, depth: { gte: nextD } });
          }
        }
      }

      // Reject converting any occupied bulk row to numbered slots (Issue 1A)
      await assertNoOccupiedBulkToSlotConversion(
        tx,
        uid,
        cabinetId,
        existingStorageRows,
        nextStorageRows,
        newRows
      );

      if (orConditions.length > 0) {
        // Under the cabinet lock, verify whether any NEWLY placed bottle would
        // be displaced beyond what the owner explicitly confirmed (#9/#15).
        if (
          data.expectedDisplacedWineIds !== undefined &&
          typeof tx.wine.findMany === "function"
        ) {
          const allowed = new Set(data.expectedDisplacedWineIds);
          const actualDisplaced = await tx.wine.findMany({
            where: {
              cabinetId,
              userId: uid,
              OR: orConditions,
            },
            select: { id: true },
          });
          const unexpected = actualDisplaced.filter((w) => !allowed.has(w.id));
          if (unexpected.length > 0) {
            throw new Error(
              `Cannot save layout: ${unexpected.length} newly placed bottle${unexpected.length === 1 ? "" : "s"} would be unassigned. Reload Edit Layout to review the updated impact.`
            );
          }
        }

        await tx.wine.updateMany({
          where: {
            cabinetId,
            userId: uid,
            OR: orConditions,
          },
          data: { cabinetId: null, row: null, col: null, depth: 0 },
        });
      }

      return tx.cabinet.update({
        where: { id: cabinetId },
        data: {
          ...(data.name !== undefined && { name: data.name }),
          ...(data.zoneId !== undefined && { zoneId: data.zoneId }),
          ...(data.rows !== undefined && { rows: data.rows }),
          ...(data.cols !== undefined && { cols: data.cols }),
          ...(data.depth !== undefined && { depth: data.depth }),
          ...(data.storageRows !== undefined && { storageRows: data.storageRows as unknown as Prisma.InputJsonValue }),
          ...(nextRowSizes !== undefined && { rowSizes: nextRowSizes as unknown as Prisma.InputJsonValue }),
          ...((data.rowConfigs !== undefined || (data.rows !== undefined && newRows < liveExisting.rows)) && {
            rowConfigs: nextRowConfigs as unknown as Prisma.InputJsonValue,
          }),
          ...(data.sortOrder !== undefined && { sortOrder: data.sortOrder }),
          revision: { increment: 1 },
        },
      });
    });

    return mapPrismaCabinet(cabinet);
  } catch (err) {
    throw new Error(err instanceof Error ? err.message : "Failed to update cabinet");
  }
}

export async function deleteCabinet(
  userId: string,
  cabinetId: string,
  guard?: DeleteCabinetGuard
): Promise<void> {
  try {
    await assertNotDemo("delete sections");
    const uid = await resolveServerUserId(userId);
    const cabinet = await prisma.cabinet.findFirst({
      where: { id: cabinetId, userId: uid },
    });

    if (!cabinet) {
      throw new Error("Cabinet not found");
    }

    if (guard && (guard.expectedRevision !== undefined || guard.expectedOccupantIds !== undefined)) {
      await prisma.$transaction(async (tx) => {
        await lockCabinetForUpdate(tx, cabinetId);
        const live = await tx.cabinet.findFirst({
          where: { id: cabinetId, userId: uid },
          select: { revision: true },
        });
        if (!live) throw new Error("Cabinet not found");
        if (guard.expectedRevision !== undefined && live.revision !== guard.expectedRevision) {
          throw new Error(
            "This section was modified on another device or session. Reload Edit Layout and try again."
          );
        }
        if (guard.expectedOccupantIds !== undefined && typeof tx.wine.findMany === "function") {
          const allowed = new Set(guard.expectedOccupantIds);
          const occupants = await tx.wine.findMany({
            where: { cabinetId, userId: uid },
            select: { id: true },
          });
          const unexpected = occupants.filter((w) => !allowed.has(w.id));
          if (unexpected.length > 0) {
            throw new Error(
              `Cannot delete section: ${unexpected.length} newly placed bottle${unexpected.length === 1 ? "" : "s"} are now stored in it. Reload Edit Layout and try again.`
            );
          }
        }
        await tx.wine.updateMany({
          where: { cabinetId, userId: uid },
          data: { cabinetId: null, row: null, col: null, depth: 0 },
        });
        await tx.cabinet.delete({ where: { id: cabinetId } });
      });
      return;
    }

    await prisma.$transaction([
      prisma.wine.updateMany({
        where: { cabinetId, userId: uid },
        data: { cabinetId: null, row: null, col: null, depth: 0 },
      }),
      prisma.cabinet.delete({
        where: { id: cabinetId },
      }),
    ]);
  } catch (err) {
    throw new Error(err instanceof Error ? err.message : "Failed to delete cabinet");
  }
}

export interface SaveWallLayoutPayload {
  wall?: {
    layoutMode?: WallLayoutMode;
    zones?: WallZone[];
    expectedRevision?: number;
  };
  deleted?: Array<{
    id: string;
    expectedRevision?: number;
    expectedOccupantIds?: string[];
  }>;
  updated?: Array<{ id: string } & UpdateCabinetInput>;
  created?: Array<Omit<AddCabinetInput, "userId">>;
}

/**
 * Commit a multi-part Edit Layout save (wall zones/arrangement + section
 * deletes, updates, and creates) inside ONE Prisma interactive transaction so
 * a section revision conflict or newly placed bottle never leaves partial wall
 * or zone changes behind (#9, #15, #20).
 */
export async function saveWallLayoutEdits(
  userId: string,
  wallId: string,
  payload: SaveWallLayoutPayload
): Promise<void> {
  await assertNotDemo("edit sections");
  const uid = await resolveServerUserId(userId);

  await prisma.$transaction(async (tx) => {
    if (typeof (tx as { $queryRaw?: unknown }).$queryRaw === "function") {
      await (tx as { $queryRaw: (s: TemplateStringsArray, ...v: unknown[]) => Promise<unknown> }).$queryRaw`
        SELECT id FROM "Wall" WHERE id = ${wallId} FOR UPDATE
      `;
    }
    const wall = await tx.wall.findFirst({
      where: { id: wallId, userId: uid },
    });
    if (!wall) throw new Error("Wall not found or not owned by you");

    if (payload.wall) {
      if (
        payload.wall.expectedRevision !== undefined &&
        wall.revision !== payload.wall.expectedRevision
      ) {
        throw new Error(
          "This wall was modified on another device or session. Reload Edit Layout and try again."
        );
      }
      const normalizedZones =
        payload.wall.zones !== undefined
          ? normalizeWallZones(payload.wall.zones)
          : undefined;
      await tx.wall.update({
        where: { id: wallId },
        data: {
          ...(payload.wall.layoutMode !== undefined && {
            layoutMode: payload.wall.layoutMode === "vertical" ? "vertical" : "grid",
          }),
          ...(normalizedZones !== undefined && {
            zones: normalizedZones as unknown as Prisma.InputJsonValue,
          }),
          revision: { increment: 1 },
        },
      });
      if (normalizedZones !== undefined) {
        const validIds = normalizedZones.map((z) => z.id);
        await tx.cabinet.updateMany({
          where: {
            wallId,
            userId: uid,
            zoneId: validIds.length > 0 ? { notIn: validIds } : { not: null },
          },
          data: { zoneId: null },
        });
      }
    }

    // 1. Delete removed sections (with revision & occupant confirmation under lock)
    for (const del of payload.deleted ?? []) {
      await lockCabinetForUpdate(tx, del.id);
      const liveCab = await tx.cabinet.findFirst({
        where: { id: del.id, userId: uid, wallId },
        select: { id: true, revision: true },
      });
      if (!liveCab) continue;
      if (del.expectedRevision !== undefined && liveCab.revision !== del.expectedRevision) {
        throw new Error(
          "This section was modified on another device or session. Reload Edit Layout and try again."
        );
      }
      if (del.expectedOccupantIds !== undefined) {
        const allowed = new Set(del.expectedOccupantIds);
        const occupants = await tx.wine.findMany({
          where: { cabinetId: del.id, userId: uid },
          select: { id: true },
        });
        const unexpected = occupants.filter((w) => !allowed.has(w.id));
        if (unexpected.length > 0) {
          throw new Error(
            `Cannot delete section: ${unexpected.length} newly placed bottle${unexpected.length === 1 ? "" : "s"} are now stored in it. Reload Edit Layout and try again.`
          );
        }
      }
      await tx.wine.updateMany({
        where: { cabinetId: del.id, userId: uid },
        data: { cabinetId: null, row: null, col: null, depth: 0 },
      });
      await tx.cabinet.delete({ where: { id: del.id } });
    }

    // 2. Update existing sections (with revision & displaced-bottle confirmation under lock)
    for (const upd of payload.updated ?? []) {
      const { id: cabId, ...data } = upd;
      await lockCabinetForUpdate(tx, cabId);
      const existing = await tx.cabinet.findFirst({
        where: { id: cabId, userId: uid, wallId },
      });
      if (!existing) {
        throw new Error("Cabinet not found or unauthorized");
      }
      if (data.expectedRevision !== undefined && existing.revision !== data.expectedRevision) {
        throw new Error(
          "This section was modified on another device or session. Reload Edit Layout and try again."
        );
      }

      const newRows = data.rows ?? existing.rows;
      const newCols = data.cols ?? existing.cols;
      const newDepth = data.depth ?? existing.depth;
      const existingRowConfigs = normalizeRowConfigs(
        existing.rowConfigs as unknown as RowConfig[] | undefined,
        existing.rows
      );
      const nextRowConfigs =
        data.rowConfigs !== undefined
          ? normalizeRowConfigs(data.rowConfigs, newRows)
          : normalizeRowConfigs(existingRowConfigs, newRows);
      const nextRowSizes =
        data.rowSizes !== undefined
          ? normalizeRowSizes(data.rowSizes, newRows)
          : data.rows !== undefined && newRows < existing.rows
            ? normalizeRowSizes(existing.rowSizes as unknown as RowSize[] | undefined, newRows)
            : undefined;
      const existingStorageRows = Array.isArray(existing.storageRows)
        ? (existing.storageRows as unknown as StorageRow[])
        : [];
      const nextStorageRows =
        data.storageRows !== undefined ? data.storageRows : existingStorageRows;
      const nextBulkRowSet = new Set(nextStorageRows.map((sr) => sr.row));

      // Reject converting any occupied bulk row to numbered slots (Issue 1A)
      await assertNoOccupiedBulkToSlotConversion(
        tx,
        uid,
        cabId,
        existingStorageRows,
        nextStorageRows,
        newRows
      );

      const orConditions: Array<Record<string, unknown>> = [];
      if (newRows < existing.rows) {
        orConditions.push({ row: { gte: newRows } });
      }
      const anyRowColsOrDepthChanged =
        newCols < existing.cols ||
        newDepth < existing.depth ||
        data.rowConfigs !== undefined;
      if (anyRowColsOrDepthChanged) {
        for (let r = 0; r < newRows; r++) {
          if (nextBulkRowSet.has(r)) continue;
          const prevC = getRowCols({ cols: existing.cols, rowConfigs: existingRowConfigs }, r);
          const nextC = getRowCols({ cols: newCols, rowConfigs: nextRowConfigs }, r);
          if (nextC < prevC) orConditions.push({ row: r, col: { gte: nextC } });
          const prevD = getRowDepth({ depth: existing.depth, rowConfigs: existingRowConfigs }, r);
          const nextD = getRowDepth({ depth: newDepth, rowConfigs: nextRowConfigs }, r);
          if (nextD < prevD) orConditions.push({ row: r, depth: { gte: nextD } });
        }
      }

      if (orConditions.length > 0) {
        if (data.expectedDisplacedWineIds !== undefined) {
          const allowed = new Set(data.expectedDisplacedWineIds);
          const actualDisplaced = await tx.wine.findMany({
            where: { cabinetId: cabId, userId: uid, OR: orConditions },
            select: { id: true },
          });
          const unexpected = actualDisplaced.filter((w) => !allowed.has(w.id));
          if (unexpected.length > 0) {
            throw new Error(
              `Cannot save layout: ${unexpected.length} newly placed bottle${unexpected.length === 1 ? "" : "s"} would be unassigned. Reload Edit Layout to review the updated impact.`
            );
          }
        }
        await tx.wine.updateMany({
          where: { cabinetId: cabId, userId: uid, OR: orConditions },
          data: { cabinetId: null, row: null, col: null, depth: 0 },
        });
      }

      await tx.cabinet.update({
        where: { id: cabId },
        data: {
          ...(data.name !== undefined && { name: data.name }),
          ...(data.zoneId !== undefined && { zoneId: data.zoneId }),
          ...(data.rows !== undefined && { rows: data.rows }),
          ...(data.cols !== undefined && { cols: data.cols }),
          ...(data.depth !== undefined && { depth: data.depth }),
          ...(data.storageRows !== undefined && { storageRows: data.storageRows as unknown as Prisma.InputJsonValue }),
          ...(nextRowSizes !== undefined && { rowSizes: nextRowSizes as unknown as Prisma.InputJsonValue }),
          ...((data.rowConfigs !== undefined || (data.rows !== undefined && newRows < existing.rows)) && {
            rowConfigs: nextRowConfigs as unknown as Prisma.InputJsonValue,
          }),
          ...(data.sortOrder !== undefined && { sortOrder: data.sortOrder }),
          revision: { increment: 1 },
        },
      });
    }

    // 3. Create newly added sections
    for (const create of payload.created ?? []) {
      const rows = create.rows ?? 8;
      await tx.cabinet.create({
        data: {
          userId: uid,
          wallId,
          ...(create.zoneId !== undefined && { zoneId: create.zoneId }),
          name: create.name ?? "New Section",
          rows,
          cols: create.cols ?? 8,
          depth: create.depth ?? 1,
          storageRows: (create.storageRows ?? []) as unknown as Prisma.InputJsonValue,
          rowSizes: normalizeRowSizes(create.rowSizes, rows) as unknown as Prisma.InputJsonValue,
          rowConfigs: normalizeRowConfigs(create.rowConfigs, rows) as unknown as Prisma.InputJsonValue,
          sortOrder: create.sortOrder ?? 0,
        },
      });
    }
  });
}

export async function reorderCabinets(
  userId: string,
  cabinetIds: string[]
): Promise<void> {
  try {
    const uid = await resolveServerUserId(userId);
    // Verify ALL cabinets belong to this user before reordering
    const owned = await prisma.cabinet.findMany({
      where: { id: { in: cabinetIds }, userId: uid },
      select: { id: true },
    });
    if (owned.length !== cabinetIds.length) {
      throw new Error("Unauthorized");
    }

    // Update sort order for each cabinet inside a transaction so
    // a partial failure doesn't leave sort orders in an inconsistent state.
    await prisma.$transaction(
      cabinetIds.map((id, index) =>
        prisma.cabinet.update({
          where: { id },
          data: { sortOrder: index },
        })
      )
    );
  } catch (err) {
    throw new Error(err instanceof Error ? err.message : "Failed to reorder cabinets");
  }
}

// ============================================================
// Helpers
// ============================================================

type PrismaCabinet = Awaited<ReturnType<typeof prisma.cabinet.findFirst>> &
  object;

function mapPrismaCabinet(cabinet: PrismaCabinet): Cabinet {
  const ext = cabinet as PrismaCabinet & {
    zoneId?: string | null;
    rowSizes?: unknown;
    rowConfigs?: unknown;
    revision?: number;
  };
  return {
    id: cabinet.id,
    userId: cabinet.userId,
    wallId: cabinet.wallId,
    zoneId: ext.zoneId ?? null,
    name: cabinet.name,
    rows: cabinet.rows,
    cols: cabinet.cols,
    depth: cabinet.depth,
    storageRows: (cabinet.storageRows as unknown as StorageRow[]) ?? [],
    rowSizes: (ext.rowSizes as unknown as RowSize[] | undefined) ?? [],
    rowConfigs: normalizeRowConfigs(ext.rowConfigs as unknown as RowConfig[] | undefined, cabinet.rows),
    sortOrder: cabinet.sortOrder,
    revision: ext.revision ?? 1,
  };
}
