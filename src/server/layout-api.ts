/**
 * Shared layout inspection and safe layout mutation engine for REST API v1
 * and native MCP tools.
 *
 * Design guarantees (Issues #1 & #2):
 *  - Inspect agrees 1:1 with the Cellar Door UI (empty sections, shelf names,
 *    zones + manual targets, vertical order, layers, depth, bulk bins without
 *    invented slot positions, orientation, and confirmed vs unknown bottle fit).
 *  - Layout edits stay strictly separate from moving stock: shrinking, deleting,
 *    or converting occupied storage to/from bulk is REJECTED (409) with the exact
 *    affected bottle positions and leaves the prior layout completely untouched.
 *  - Optimistic concurrency (`expectedRevision`) prevents stale writes.
 *  - Dry-run preview (`dryRun: true`) returns the exact planned effect or conflict
 *    without modifying the database.
 */

import { prisma } from "@/lib/db";
import type { Prisma } from "@/generated/prisma/client";
import { lockCabinetForUpdate } from "@/server/wine-shared";
import {
  checkIdempotencyReplay,
  isUniqueConstraintError,
  recordIdempotencyInTx,
} from "@/server/idempotency";
import type {
  BottleOrientation,
  BottleSize,
  Cabinet,
  RowConfig,
  RowSize,
  StorageRow,
  Wall,
  WallLayoutMode,
  WallZone,
  Wine,
} from "@/types/wine";
import { BOTTLE_SIZE_ORDER } from "@/types/wine";
import {
  buildWallShelfMap,
  calcCabinetCapacity,
  calcWallTotals,
  evaluateBottleFit,
  findDisplacedBottlesForCabinetEdit,
  getEffectiveOrientation,
  getExpectedOrientation,
  getRowCols,
  getRowDepth,
  normalizeRowConfigs,
  normalizeRowLabel,
  normalizeRowSizes,
  normalizeWallZones,
  pruneRowMetadataForRows,
  type DisplacedBottle,
} from "@/lib/cellar/layout";

export const LAYOUT_CAPABILITIES = {
  shelfNames: true,
  stackedLayers: true,
  temperatureZones: true,
  verticalStacking: true,
  interleavedOrientation: true,
  perRowDimensions: true,
  bulkBins: true,
  bottleSizeFit: true,
  dryRun: true,
  optimisticConcurrency: true,
  idempotency: true,
} as const;

export interface IdempotencySpec {
  key: string;
  method: string;
  path: string;
  requestHash: string;
}

/**
 * Strictly parse `If-Match` header and/or `expectedRevision` body field (Issue #18).
 * Accepts matched-quote strong/weak ETags (`"3"`, `W/"3"`) or bare integers (`3`),
 * rejects malformed values (`"1`, `1"`, `W/1`, `abc`), and rejects header/body disagreement.
 */
export function parseExpectedRevisionInput(
  ifMatchHeader: string | null,
  bodyExpectedRevision?: unknown
): { ok: true; revision: number | undefined } | { ok: false; error: string } {
  let headerRev: number | undefined;
  if (ifMatchHeader !== null) {
    const trimmed = ifMatchHeader.trim();
    const m = /^(?:(?:W\/)?"(\d+)"|(\d+))$/.exec(trimmed);
    if (!m) {
      return {
        ok: false,
        error: `Invalid If-Match header '${ifMatchHeader}'. Expected an integer revision (e.g. "3", W/"3", or 3).`,
      };
    }
    headerRev = Number(m[1] ?? m[2]);
    if (!Number.isSafeInteger(headerRev)) {
      return { ok: false, error: `Invalid If-Match revision '${ifMatchHeader}'.` };
    }
  }

  let bodyRev: number | undefined;
  if (bodyExpectedRevision !== undefined) {
    if (
      typeof bodyExpectedRevision !== "number" ||
      !Number.isInteger(bodyExpectedRevision) ||
      bodyExpectedRevision < 0
    ) {
      return {
        ok: false,
        error: "Field 'expectedRevision' must be a non-negative integer.",
      };
    }
    bodyRev = bodyExpectedRevision;
  }

  if (headerRev !== undefined && bodyRev !== undefined && headerRev !== bodyRev) {
    return {
      ok: false,
      error: `Conflicting revisions: If-Match header (${headerRev}) does not match body expectedRevision (${bodyRev}).`,
    };
  }

  return { ok: true, revision: bodyRev ?? headerRev };
}

/**
 * Strictly parse `dryRun` from JSON body and/or query string before any layout
 * mutation (Issue #7): rejects non-boolean body values like `dryRun: "true"`.
 */
export function parseDryRunInput(
  bodyDryRun: unknown,
  queryDryRun: string | null
): { ok: true; dryRun: boolean } | { ok: false; error: string } {
  let bodyVal: boolean | undefined;
  if (bodyDryRun !== undefined) {
    if (typeof bodyDryRun !== "boolean") {
      return { ok: false, error: "Field 'dryRun' must be a boolean (true or false)." };
    }
    bodyVal = bodyDryRun;
  }
  let queryVal: boolean | undefined;
  if (queryDryRun !== null) {
    if (queryDryRun === "true") queryVal = true;
    else if (queryDryRun === "false") queryVal = false;
    else {
      return {
        ok: false,
        error: "Query parameter 'dryRun' must be 'true' or 'false'.",
      };
    }
  }
  if (bodyVal !== undefined && queryVal !== undefined && bodyVal !== queryVal) {
    return {
      ok: false,
      error: "Conflicting 'dryRun' values between query parameter and request body.",
    };
  }
  return { ok: true, dryRun: bodyVal ?? queryVal ?? false };
}

class LayoutTxAbort extends Error {
  constructor(public readonly result: LayoutOpResult<never>) {
    super(result.ok ? "" : result.error);
  }
}

async function lockWallForUpdate(
  tx: { $queryRaw?: unknown },
  wallId: string
): Promise<void> {
  if (typeof tx.$queryRaw === "function") {
    await (tx.$queryRaw as (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>)`
      SELECT id FROM "Wall" WHERE id = ${wallId} FOR UPDATE
    `;
  }
}

export type LayoutOpResult<T> =
  | { ok: true; status: number; data: T }
  | {
      ok: false;
      status: number;
      error: string;
      code?: string;
      affectedBottles?: DisplacedBottle[];
      currentRevision?: number;
    };

// ── Prisma → Domain mappers ─────────────────────────────────

export function toDomainWall(w: {
  id: string;
  userId: string;
  name: string;
  location: string;
  sortOrder: number;
  layoutMode: string;
  zones: unknown;
  revision: number;
}): Wall {
  return {
    id: w.id,
    userId: w.userId,
    name: w.name,
    location: w.location,
    sortOrder: w.sortOrder,
    layoutMode: w.layoutMode === "vertical" ? "vertical" : "grid",
    zones: normalizeWallZones(w.zones as WallZone[] | undefined),
    revision: w.revision ?? 1,
  };
}

export function toDomainCabinet(c: {
  id: string;
  userId: string;
  wallId: string;
  zoneId: string | null;
  name: string;
  rows: number;
  cols: number;
  depth: number;
  storageRows: unknown;
  rowSizes: unknown;
  rowConfigs: unknown;
  sortOrder: number;
  revision: number;
}): Cabinet {
  return {
    id: c.id,
    userId: c.userId,
    wallId: c.wallId,
    zoneId: c.zoneId ?? null,
    name: c.name,
    rows: c.rows,
    cols: c.cols,
    depth: c.depth,
    storageRows: Array.isArray(c.storageRows) ? (c.storageRows as StorageRow[]) : [],
    rowSizes: normalizeRowSizes(c.rowSizes as RowSize[] | undefined, c.rows),
    rowConfigs: normalizeRowConfigs(c.rowConfigs as RowConfig[] | undefined, c.rows),
    sortOrder: c.sortOrder,
    revision: c.revision ?? 1,
  };
}

function toLightWine(w: {
  id: string;
  name: string;
  winery: string;
  vintage: number | null;
  type: string;
  bottleSize: string;
  cabinetId: string | null;
  row: number | null;
  col: number | null;
  depth: number;
  orientation: string | null;
}) {
  return {
    id: w.id,
    name: w.name,
    winery: w.winery,
    vintage: w.vintage,
    type: w.type,
    bottleSize: (w.bottleSize || "standard") as BottleSize,
    cabinetId: w.cabinetId,
    row: w.row,
    col: w.col,
    depth: w.depth,
    orientation:
      w.orientation === "base" || w.orientation === "neck"
        ? (w.orientation as BottleOrientation)
        : null,
  };
}

// ── Inspect Layout ──────────────────────────────────────────

export interface InspectLayoutOptions {
  wallId?: string;
  includeSlots?: boolean;
}

function serializeWallView(
  wall: Wall,
  wallCabsInput: Cabinet[],
  wallWines: ReturnType<typeof toLightWine>[],
  includeSlots: boolean
) {
  const wallCabs = wallCabsInput
    .slice()
    .sort((a, b) => a.sortOrder - b.sortOrder);
  const winesByCabinet = new Map<string, ReturnType<typeof toLightWine>[]>();
  for (const w of wallWines) {
    if (!w.cabinetId) continue;
    const arr = winesByCabinet.get(w.cabinetId) ?? [];
    arr.push(w);
    winesByCabinet.set(w.cabinetId, arr);
  }
  const totals = calcWallTotals(wall, wallCabs, wallWines as unknown as Wine[]);
  const shelfMap = buildWallShelfMap(wallCabs, wall);

  const sections = wallCabs.map((cab) => {
    const cabWines = winesByCabinet.get(cab.id) ?? [];
    const capacity = calcCabinetCapacity(cab);
    const storageRowMap = new Map<number, StorageRow>();
    for (const sr of cab.storageRows) storageRowMap.set(sr.row, sr);

    const shelves = Array.from({ length: cab.rows }, (_, r) => {
      const desc = shelfMap.get(`${cab.id}:${r}`)!;
      const sr = storageRowMap.get(r);
      const rowWines = cabWines.filter((w) => w.row === r);
      const fitByBottleSize = Object.fromEntries(
        BOTTLE_SIZE_ORDER.map((sz) => [
          sz,
          evaluateBottleFit(sz, {
            isBulk: !!sr,
            maxSize: desc.maxSize,
            maxSizeExplicit: desc.maxSizeExplicit,
          }),
        ])
      );

      if (sr) {
        return {
          rowIndex: r,
          shelfNumber: desc.shelfNumber,
          storageType: "bulk" as const,
          name: sr.name,
          boxes: sr.boxes ?? [],
          capacity: sr.capacity,
          occupied: rowWines.length,
          available: Math.max(0, sr.capacity - rowWines.length),
          fitByBottleSize,
          bottles: rowWines.map((w) => ({
            id: w.id,
            name: w.name,
            winery: w.winery,
            vintage: w.vintage,
            bottleSize: w.bottleSize,
          })),
        };
      }

      const rowCols = getRowCols(cab, r);
      const rowDepth = getRowDepth(cab, r);
      const rowCap = rowCols * rowDepth;
      const slotIndex = new Map<string, ReturnType<typeof toLightWine>>();
      for (const w of rowWines) {
        if (w.col != null) slotIndex.set(`${w.col}:${w.depth}`, w);
      }

      const slots = includeSlots
        ? Array.from({ length: rowCols }, (_, c) =>
            Array.from({ length: rowDepth }, (_, d) => {
              const bottle = slotIndex.get(`${c}:${d}`) ?? null;
              const expectedOrientation = getExpectedOrientation(cab, r, c);
              const eff = bottle
                ? getEffectiveOrientation(bottle, cab)
                : { orientation: null, isOverride: false };
              return {
                position: c + 1,
                col: c,
                depth: d,
                depthLabel:
                  rowDepth >= 2
                    ? d === 0
                      ? "front"
                      : d === rowDepth - 1
                        ? "back"
                        : `depth-${d + 1}`
                    : "front",
                occupied: !!bottle,
                expectedOrientation,
                bottle: bottle
                  ? {
                      id: bottle.id,
                      name: bottle.name,
                      winery: bottle.winery,
                      vintage: bottle.vintage,
                      bottleSize: bottle.bottleSize,
                      orientation: eff.orientation,
                      orientationOverride: eff.isOverride,
                    }
                  : null,
              };
            })
          ).flat()
        : undefined;

      return {
        rowIndex: r,
        shelfNumber: desc.shelfNumber,
        storageType: "slots" as const,
        label: desc.label ?? null,
        layer: desc.layer ?? null,
        stackedWithPrev:
          cab.rowConfigs?.find((rc) => rc.row === r)?.stackedWithPrev === true,
        cols: rowCols,
        depth: rowDepth,
        maxSize: desc.maxSize,
        maxSizeExplicit: desc.maxSizeExplicit,
        interleaved: desc.interleaved,
        leftOrientation: desc.leftOrientation,
        capacity: rowCap,
        occupied: rowWines.length,
        available: Math.max(0, rowCap - rowWines.length),
        fitByBottleSize,
        ...(includeSlots ? { slots } : {}),
      };
    });

    return {
      id: cab.id,
      wallId: cab.wallId,
      zoneId: cab.zoneId ?? null,
      zoneName: wall.zones?.find((z) => z.id === cab.zoneId)?.name ?? null,
      name: cab.name,
      sortOrder: cab.sortOrder,
      rows: cab.rows,
      cols: cab.cols,
      depth: cab.depth,
      revision: cab.revision ?? 1,
      capacity,
      occupied: cabWines.length,
      available: Math.max(0, capacity - cabWines.length),
      shelves,
    };
  });

  return {
    id: wall.id,
    name: wall.name,
    location: wall.location,
    sortOrder: wall.sortOrder,
    layoutMode: wall.layoutMode ?? "grid",
    revision: wall.revision ?? 1,
    totals: {
      occupied: totals.occupied,
      capacity: totals.capacity,
      available: totals.available,
    },
    zones: totals.zones.map((z) => ({
      id: z.zone.id,
      name: z.zone.name,
      targetTemp: z.zone.targetTemp ?? null,
      tempUnit: z.zone.tempUnit ?? "C",
      targetSource: "manual" as const,
      sortOrder: z.zone.sortOrder,
      occupied: z.occupied,
      capacity: z.capacity,
      available: z.available,
      sectionIds: z.cabinets.map((c) => c.id),
    })),
    unassignedSectionIds: totals.unassigned.cabinets.map((c) => c.id),
    sections,
  };
}

export async function inspectLayout(
  userId: string,
  options: InspectLayoutOptions = {}
) {
  const includeSlots = options.includeSlots !== false;
  const [rawWalls, rawCabinets, rawWines] = await Promise.all([
    prisma.wall.findMany({
      where: { userId, ...(options.wallId ? { id: options.wallId } : {}) },
      orderBy: { sortOrder: "asc" },
    }),
    prisma.cabinet.findMany({
      where: { userId, ...(options.wallId ? { wallId: options.wallId } : {}) },
      orderBy: { sortOrder: "asc" },
    }),
    prisma.wine.findMany({
      where: { userId, cabinetId: { not: null } },
      select: {
        id: true,
        name: true,
        winery: true,
        vintage: true,
        type: true,
        bottleSize: true,
        cabinetId: true,
        row: true,
        col: true,
        depth: true,
        orientation: true,
      },
    }),
  ]);

  const walls = rawWalls.map(toDomainWall);
  const cabinets = rawCabinets.map(toDomainCabinet);
  const wines = rawWines.map(toLightWine);

  const serializedWalls = walls.map((wall) => {
    const wallCabs = cabinets.filter((c) => c.wallId === wall.id);
    const cabIds = new Set(wallCabs.map((c) => c.id));
    const wallWines = wines.filter((w) => w.cabinetId && cabIds.has(w.cabinetId));
    return serializeWallView(wall, wallCabs, wallWines, includeSlots);
  });

  const totalCapacity = serializedWalls.reduce((s, w) => s + w.totals.capacity, 0);
  const totalOccupied = serializedWalls.reduce((s, w) => s + w.totals.occupied, 0);

  return {
    capabilities: LAYOUT_CAPABILITIES,
    totals: {
      walls: serializedWalls.length,
      occupied: totalOccupied,
      capacity: totalCapacity,
      available: Math.max(0, totalCapacity - totalOccupied),
    },
    walls: serializedWalls,
  };
}

// ── Safe Layout Mutations ───────────────────────────────────

export interface SectionCreatePayload {
  name?: string;
  rows?: number;
  cols?: number;
  depth?: number;
  zoneId?: string | null;
  sortOrder?: number;
  storageRows?: StorageRow[];
  rowSizes?: RowSize[];
  rowConfigs?: RowConfig[];
}

export interface WallCreatePayload {
  name: string;
  location?: string;
  sortOrder?: number;
  layoutMode?: WallLayoutMode;
  zones?: WallZone[];
  sections?: SectionCreatePayload[];
}

function validateDimensions(rows: number, cols: number, depth: number): string | null {
  if (!Number.isInteger(rows) || rows < 1 || rows > 20) {
    return "Field 'rows' must be an integer between 1 and 20.";
  }
  if (!Number.isInteger(cols) || cols < 1 || cols > 20) {
    return "Field 'cols' must be an integer between 1 and 20.";
  }
  if (!Number.isInteger(depth) || depth < 1 || depth > 6) {
    return "Field 'depth' must be an integer between 1 and 6.";
  }
  return null;
}

function validateStorageRows(
  raw: StorageRow[] | undefined,
  maxRows: number
): { ok: true; value: StorageRow[] } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: [] };
  if (!Array.isArray(raw)) {
    return { ok: false, error: "Field 'storageRows' must be an array." };
  }
  const seen = new Set<number>();
  const clean: StorageRow[] = [];
  for (let i = 0; i < raw.length; i++) {
    const sr = raw[i];
    if (!sr || typeof sr !== "object") {
      return { ok: false, error: `storageRows[${i}] must be an object.` };
    }
    if (!Number.isInteger(sr.row) || sr.row < 0 || sr.row >= maxRows) {
      return { ok: false, error: `storageRows[${i}].row must be an integer between 0 and ${maxRows - 1}.` };
    }
    if (seen.has(sr.row)) {
      return { ok: false, error: `Duplicate storageRow for row ${sr.row}.` };
    }
    seen.add(sr.row);
    if (sr.type !== "bulk" && sr.type !== "box") {
      return { ok: false, error: `storageRows[${i}].type must be 'bulk' or 'box'.` };
    }
    if (!Number.isInteger(sr.capacity) || sr.capacity < 1 || sr.capacity > 500) {
      return { ok: false, error: `storageRows[${i}].capacity must be an integer between 1 and 500.` };
    }
    clean.push({
      row: sr.row,
      name: typeof sr.name === "string" && sr.name.trim() ? sr.name.trim() : "Bulk Storage",
      type: sr.type,
      capacity: sr.capacity,
      ...(Array.isArray(sr.boxes)
        ? { boxes: sr.boxes.filter((b) => Number.isInteger(b) && b > 0) }
        : {}),
    });
  }
  return { ok: true, value: clean.sort((a, b) => a.row - b.row) };
}

async function replayLayoutIdempotency(
  userId: string,
  idem: IdempotencySpec | undefined
): Promise<LayoutOpResult<unknown> | null> {
  if (!idem) return null;
  const replay = await checkIdempotencyReplay(
    userId,
    idem.key,
    idem.method,
    idem.path,
    idem.requestHash
  );
  if (replay.status === "hit") {
    return { ok: true, status: replay.statusCode, data: replay.body };
  }
  if (replay.status === "mismatch") {
    return {
      ok: false,
      status: 409,
      code: "IDEMPOTENCY_CONFLICT",
      error: "Idempotency key was already used with a different request payload.",
    };
  }
  return null;
}

export async function createWallLayout(
  userId: string,
  input: WallCreatePayload,
  options: { dryRun?: boolean; idempotency?: IdempotencySpec } = {}
): Promise<LayoutOpResult<unknown>> {
  if (!options.dryRun) {
    const replayed = await replayLayoutIdempotency(userId, options.idempotency);
    if (replayed) return replayed;
  }

  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name) {
    return { ok: false, status: 400, error: "Field 'name' is required." };
  }

  const layoutMode: WallLayoutMode = input.layoutMode === "vertical" ? "vertical" : "grid";
  const zones = normalizeWallZones(input.zones);
  const zoneIdSet = new Set(zones.map((z) => z.id));
  const rawSections = Array.isArray(input.sections) ? input.sections : [];

  const preparedSections: Array<{
    name: string;
    rows: number;
    cols: number;
    depth: number;
    zoneId: string | null;
    sortOrder: number;
    storageRows: StorageRow[];
    rowSizes: RowSize[];
    rowConfigs: RowConfig[];
  }> = [];
  if (input.sortOrder !== undefined && (!Number.isInteger(input.sortOrder))) {
    return { ok: false, status: 400, error: "Wall sortOrder must be an integer." };
  }

  for (let i = 0; i < rawSections.length; i++) {
    const s = rawSections[i];
    if (!s || typeof s !== "object" || Array.isArray(s)) {
      return { ok: false, status: 400, error: `sections[${i}] must be an object.` };
    }
    if (s.name !== undefined && typeof s.name !== "string") {
      return { ok: false, status: 400, error: `sections[${i}].name must be a string.` };
    }
    if (s.sortOrder !== undefined && !Number.isInteger(s.sortOrder)) {
      return { ok: false, status: 400, error: `sections[${i}].sortOrder must be an integer.` };
    }
    const rows = s.rows ?? 8;
    const cols = s.cols ?? 8;
    const depth = s.depth ?? 1;
    const dimErr = validateDimensions(rows, cols, depth);
    if (dimErr) return { ok: false, status: 400, error: `sections[${i}]: ${dimErr}` };
    if (s.zoneId && !zoneIdSet.has(s.zoneId)) {
      return {
        ok: false,
        status: 400,
        error: `sections[${i}]: unknown zoneId '${s.zoneId}'.`,
      };
    }
    const srCheck = validateStorageRows(s.storageRows, rows);
    if (!srCheck.ok) {
      return { ok: false, status: 400, error: `sections[${i}]: ${srCheck.error}` };
    }
    preparedSections.push({
      name: s.name?.trim() || `Section ${i + 1}`,
      rows,
      cols,
      depth,
      zoneId: s.zoneId ?? null,
      sortOrder: s.sortOrder ?? i,
      storageRows: srCheck.value,
      rowSizes: normalizeRowSizes(s.rowSizes, rows),
      rowConfigs: normalizeRowConfigs(s.rowConfigs, rows),
    });
  }

  const plannedCapacity = preparedSections.reduce(
    (sum, s) => sum + calcCabinetCapacity(s),
    0
  );

  if (options.dryRun) {
    return {
      ok: true,
      status: 200,
      data: {
        dryRun: true,
        action: "create_wall",
        summary: `Would create wall '${name}' with ${preparedSections.length} section(s) (${plannedCapacity} places).`,
        planned: { name, layoutMode, zones, sections: preparedSections, capacity: plannedCapacity },
      },
    };
  }

  try {
    const responseData = await prisma.$transaction(async (tx) => {
      const existingCount = await tx.wall.count({ where: { userId } });
      const createdWall = await tx.wall.create({
        data: {
          userId,
          name,
          location: input.location?.trim() || "Home",
          sortOrder: input.sortOrder ?? existingCount,
          layoutMode,
          zones: zones as unknown as Prisma.InputJsonValue,
        },
      });

      const createdCabs = [];
      for (const s of preparedSections) {
        const cab = await tx.cabinet.create({
          data: {
            userId,
            wallId: createdWall.id,
            zoneId: s.zoneId,
            name: s.name,
            rows: s.rows,
            cols: s.cols,
            depth: s.depth,
            storageRows: s.storageRows as unknown as Prisma.InputJsonValue,
            rowSizes: s.rowSizes as unknown as Prisma.InputJsonValue,
            rowConfigs: s.rowConfigs as unknown as Prisma.InputJsonValue,
            sortOrder: s.sortOrder,
          },
        });
        createdCabs.push(cab);
      }

      const wallView = serializeWallView(
        toDomainWall(createdWall),
        createdCabs.map(toDomainCabinet),
        [],
        true
      );
      const data = { wall: wallView };

      if (options.idempotency) {
        await recordIdempotencyInTx(tx, {
          userId,
          key: options.idempotency.key,
          method: options.idempotency.method,
          path: options.idempotency.path,
          requestHash: options.idempotency.requestHash,
          statusCode: 201,
          body: data,
        });
      }

      return data;
    });

    return {
      ok: true,
      status: 201,
      data: responseData,
    };
  } catch (err) {
    if (options.idempotency && isUniqueConstraintError(err)) {
      const replayed = await replayLayoutIdempotency(userId, options.idempotency);
      if (replayed) return replayed;
    }
    throw err;
  }
}

export interface WallUpdatePayload {
  name?: string;
  location?: string;
  sortOrder?: number;
  layoutMode?: WallLayoutMode;
  zones?: WallZone[];
  sectionOrder?: string[];
}

export async function updateWallLayout(
  userId: string,
  wallId: string,
  input: WallUpdatePayload,
  options: { dryRun?: boolean; expectedRevision?: number } = {}
): Promise<LayoutOpResult<unknown>> {
  const existing = await prisma.wall.findFirst({
    where: { id: wallId, userId },
  });
  if (!existing) {
    return { ok: false, status: 404, error: "Wall not found." };
  }
  if (
    options.expectedRevision !== undefined &&
    existing.revision !== options.expectedRevision
  ) {
    return {
      ok: false,
      status: 409,
      code: "REVISION_CONFLICT",
      error: `Wall revision mismatch: expected ${options.expectedRevision}, current is ${existing.revision}. Reload layout before retrying.`,
      currentRevision: existing.revision,
    };
  }

  const wallCabinets = await prisma.cabinet.findMany({
    where: { wallId, userId },
    orderBy: { sortOrder: "asc" },
    select: { id: true },
  });
  const ownedCabIds = new Set(wallCabinets.map((c) => c.id));

  let resolvedSectionOrder: string[] | undefined;
  if (input.sectionOrder !== undefined) {
    if (
      !Array.isArray(input.sectionOrder) ||
      input.sectionOrder.some((id) => !ownedCabIds.has(id))
    ) {
      return {
        ok: false,
        status: 400,
        error: "sectionOrder contains unknown section IDs for this wall.",
      };
    }
    const uniqueOrder = new Set(input.sectionOrder);
    if (uniqueOrder.size !== input.sectionOrder.length) {
      return {
        ok: false,
        status: 400,
        error: "sectionOrder contains duplicate section IDs.",
      };
    }
    // Append any omitted sections in their existing sortOrder so sortOrder values never collide.
    resolvedSectionOrder = [
      ...input.sectionOrder,
      ...wallCabinets.map((c) => c.id).filter((id) => !uniqueOrder.has(id)),
    ];
  }

  if (input.name !== undefined && typeof input.name !== "string") {
    return { ok: false, status: 400, error: "Wall name must be a string." };
  }
  if (input.sortOrder !== undefined && !Number.isInteger(input.sortOrder)) {
    return { ok: false, status: 400, error: "Wall sortOrder must be an integer." };
  }

  const nextName = input.name !== undefined ? input.name.trim() : existing.name;
  if (!nextName) {
    return { ok: false, status: 400, error: "Wall name cannot be empty." };
  }
  const nextLayoutMode: WallLayoutMode =
    input.layoutMode !== undefined
      ? input.layoutMode === "vertical"
        ? "vertical"
        : "grid"
      : existing.layoutMode === "vertical"
        ? "vertical"
        : "grid";
  const nextZones =
    input.zones !== undefined
      ? normalizeWallZones(input.zones)
      : normalizeWallZones(existing.zones as unknown as WallZone[] | undefined);

  if (options.dryRun) {
    return {
      ok: true,
      status: 200,
      data: {
        dryRun: true,
        action: "update_wall",
        wallId,
        currentRevision: existing.revision,
        planned: {
          name: nextName,
          location: input.location ?? existing.location,
          layoutMode: nextLayoutMode,
          zones: nextZones,
          sectionOrder: input.sectionOrder ?? null,
        },
      },
    };
  }

  try {
    await prisma.$transaction(async (tx) => {
      await lockWallForUpdate(tx, wallId);
      const wallData = {
        ...(input.name !== undefined && { name: nextName }),
        ...(input.location !== undefined && { location: input.location }),
        ...(input.sortOrder !== undefined && { sortOrder: input.sortOrder }),
        ...(input.layoutMode !== undefined && { layoutMode: nextLayoutMode }),
        ...(input.zones !== undefined && {
          zones: nextZones as unknown as Prisma.InputJsonValue,
        }),
        revision: { increment: 1 },
      };

      if (typeof tx.wall.updateMany === "function") {
        const updated = await tx.wall.updateMany({
          where: {
            id: wallId,
            userId,
            ...(options.expectedRevision !== undefined
              ? { revision: options.expectedRevision }
              : {}),
          },
          data: wallData,
        });
        if (updated.count === 0) {
          const live = await tx.wall.findFirst({
            where: { id: wallId, userId },
            select: { revision: true },
          });
          if (!live) {
            throw new LayoutTxAbort({ ok: false, status: 404, error: "Wall not found." });
          }
          throw new LayoutTxAbort({
            ok: false,
            status: 409,
            code: "REVISION_CONFLICT",
            error: `Wall revision mismatch: expected ${options.expectedRevision}, current is ${live.revision}. Reload layout before retrying.`,
            currentRevision: live.revision,
          });
        }
      } else {
        const live = await tx.wall.findFirst({
          where: { id: wallId, userId },
          select: { revision: true },
        });
        if (!live) {
          throw new LayoutTxAbort({ ok: false, status: 404, error: "Wall not found." });
        }
        if (
          options.expectedRevision !== undefined &&
          live.revision !== options.expectedRevision
        ) {
          throw new LayoutTxAbort({
            ok: false,
            status: 409,
            code: "REVISION_CONFLICT",
            error: `Wall revision mismatch: expected ${options.expectedRevision}, current is ${live.revision}. Reload layout before retrying.`,
            currentRevision: live.revision,
          });
        }
        await tx.wall.update({ where: { id: wallId }, data: wallData });
      }

      if (input.zones !== undefined) {
        const validIds = nextZones.map((z) => z.id);
        await tx.cabinet.updateMany({
          where: {
            wallId,
            userId,
            zoneId: validIds.length > 0 ? { notIn: validIds } : { not: null },
          },
          data: { zoneId: null },
        });
      }

      if (resolvedSectionOrder) {
        for (let i = 0; i < resolvedSectionOrder.length; i++) {
          await tx.cabinet.update({
            where: { id: resolvedSectionOrder[i] },
            data: { sortOrder: i, revision: { increment: 1 } },
          });
        }
      }
    });
  } catch (err) {
    if (err instanceof LayoutTxAbort) return err.result;
    throw err;
  }

  const inspected = await inspectLayout(userId, { wallId });
  return { ok: true, status: 200, data: { wall: inspected.walls[0] } };
}

export async function deleteWallLayout(
  userId: string,
  wallId: string,
  options: { dryRun?: boolean; expectedRevision?: number } = {}
): Promise<LayoutOpResult<unknown>> {
  const existing = await prisma.wall.findFirst({
    where: { id: wallId, userId },
  });
  if (!existing) {
    return { ok: false, status: 404, error: "Wall not found." };
  }
  if (
    options.expectedRevision !== undefined &&
    existing.revision !== options.expectedRevision
  ) {
    return {
      ok: false,
      status: 409,
      code: "REVISION_CONFLICT",
      error: `Wall revision mismatch: expected ${options.expectedRevision}, current is ${existing.revision}.`,
      currentRevision: existing.revision,
    };
  }

  const cabs = await prisma.cabinet.findMany({
    where: { wallId, userId },
    select: { id: true, name: true },
  });
  const cabIds = cabs.map((c) => c.id);
  const occupied = cabIds.length
    ? await prisma.wine.findMany({
        where: { userId, cabinetId: { in: cabIds } },
        select: { id: true, name: true, vintage: true, cabinetId: true, row: true, col: true, depth: true },
      })
    : [];

  if (occupied.length > 0) {
    const affectedBottles: DisplacedBottle[] = occupied.map((w) => ({
      wineId: w.id,
      name: w.name,
      vintage: w.vintage,
      cabinetId: w.cabinetId!,
      row: w.row,
      col: w.col,
      depth: w.depth,
      reason: `Bottle is stored in wall '${existing.name}'. Move or consume all bottles before deleting storage.`,
    }));
    return {
      ok: false,
      status: 409,
      code: "OCCUPIED_STORAGE",
      error: `Cannot delete wall '${existing.name}': ${occupied.length} bottle(s) are still stored in it.`,
      affectedBottles,
      currentRevision: existing.revision,
    };
  }

  if (options.dryRun) {
    return {
      ok: true,
      status: 200,
      data: {
        dryRun: true,
        action: "delete_wall",
        wallId,
        wallName: existing.name,
        sectionsToDelete: cabs.length,
        affectedBottles: [],
      },
    };
  }

  try {
    const sectionsDeleted = await prisma.$transaction(async (tx) => {
      await lockWallForUpdate(tx, wallId);
      const liveWall = await tx.wall.findFirst({
        where: { id: wallId, userId },
      });
      if (!liveWall) {
        throw new LayoutTxAbort({ ok: false, status: 404, error: "Wall not found." });
      }
      if (
        options.expectedRevision !== undefined &&
        liveWall.revision !== options.expectedRevision
      ) {
        throw new LayoutTxAbort({
          ok: false,
          status: 409,
          code: "REVISION_CONFLICT",
          error: `Wall revision mismatch: expected ${options.expectedRevision}, current is ${liveWall.revision}.`,
          currentRevision: liveWall.revision,
        });
      }

      const liveCabs = await tx.cabinet.findMany({
        where: { wallId, userId },
        select: { id: true, name: true },
        orderBy: { id: "asc" },
      });
      for (const cab of liveCabs) {
        await lockCabinetForUpdate(tx, cab.id);
      }
      const liveCabIds = liveCabs.map((c) => c.id);
      const liveOccupied = liveCabIds.length
        ? await tx.wine.findMany({
            where: { userId, cabinetId: { in: liveCabIds } },
            select: {
              id: true,
              name: true,
              vintage: true,
              cabinetId: true,
              row: true,
              col: true,
              depth: true,
            },
          })
        : [];

      if (liveOccupied.length > 0) {
        const affectedBottles: DisplacedBottle[] = liveOccupied.map((w) => ({
          wineId: w.id,
          name: w.name,
          vintage: w.vintage,
          cabinetId: w.cabinetId!,
          row: w.row,
          col: w.col,
          depth: w.depth,
          reason: `Bottle is stored in wall '${liveWall.name}'. Move or consume all bottles before deleting storage.`,
        }));
        throw new LayoutTxAbort({
          ok: false,
          status: 409,
          code: "OCCUPIED_STORAGE",
          error: `Cannot delete wall '${liveWall.name}': ${liveOccupied.length} bottle(s) are still stored in it.`,
          affectedBottles,
          currentRevision: liveWall.revision,
        });
      }

      await tx.cabinet.deleteMany({ where: { wallId, userId } });
      if (typeof tx.wall.deleteMany === "function") {
        const del = await tx.wall.deleteMany({
          where: {
            id: wallId,
            userId,
            ...(options.expectedRevision !== undefined
              ? { revision: options.expectedRevision }
              : {}),
          },
        });
        if (del.count === 0) {
          throw new LayoutTxAbort({
            ok: false,
            status: 409,
            code: "REVISION_CONFLICT",
            error: "Wall was modified concurrently. Reload layout before retrying.",
          });
        }
      } else {
        await tx.wall.delete({ where: { id: wallId } });
      }
      return liveCabs.length;
    });

    return {
      ok: true,
      status: 200,
      data: { deleted: true, wallId, sectionsDeleted },
    };
  } catch (err) {
    if (err instanceof LayoutTxAbort) return err.result;
    throw err;
  }
}

export async function createSectionLayout(
  userId: string,
  wallId: string,
  input: SectionCreatePayload,
  options: { dryRun?: boolean; idempotency?: IdempotencySpec } = {}
): Promise<LayoutOpResult<unknown>> {
  if (!options.dryRun) {
    const replayed = await replayLayoutIdempotency(userId, options.idempotency);
    if (replayed) return replayed;
  }

  const wall = await prisma.wall.findFirst({ where: { id: wallId, userId } });
  if (!wall) return { ok: false, status: 404, error: "Wall not found." };

  const rows = input.rows ?? 8;
  const cols = input.cols ?? 8;
  const depth = input.depth ?? 1;
  const dimErr = validateDimensions(rows, cols, depth);
  if (dimErr) return { ok: false, status: 400, error: dimErr };

  const zones = normalizeWallZones(wall.zones as unknown as WallZone[] | undefined);
  if (input.zoneId && !zones.some((z) => z.id === input.zoneId)) {
    return { ok: false, status: 400, error: `Unknown zoneId '${input.zoneId}' on this wall.` };
  }

  const srCheck = validateStorageRows(input.storageRows, rows);
  if (!srCheck.ok) return { ok: false, status: 400, error: srCheck.error };

  const name = input.name?.trim() || "New Section";
  const storageRows = srCheck.value;
  const rowSizes = normalizeRowSizes(input.rowSizes, rows);
  const rowConfigs = normalizeRowConfigs(input.rowConfigs, rows);
  const capacity = calcCabinetCapacity({ rows, cols, depth, storageRows, rowConfigs });

  if (options.dryRun) {
    return {
      ok: true,
      status: 200,
      data: {
        dryRun: true,
        action: "create_section",
        wallId,
        planned: { name, rows, cols, depth, zoneId: input.zoneId ?? null, capacity },
      },
    };
  }

  try {
    const responseData = await prisma.$transaction(async (tx) => {
      await lockWallForUpdate(tx, wallId);
      const existingCabs = await tx.cabinet.findMany({
        where: { wallId, userId },
        orderBy: { sortOrder: "asc" },
      });
      const cab = await tx.cabinet.create({
        data: {
          userId,
          wallId,
          zoneId: input.zoneId ?? null,
          name,
          rows,
          cols,
          depth,
          storageRows: storageRows as unknown as Prisma.InputJsonValue,
          rowSizes: rowSizes as unknown as Prisma.InputJsonValue,
          rowConfigs: rowConfigs as unknown as Prisma.InputJsonValue,
          sortOrder: input.sortOrder ?? existingCabs.length,
        },
      });
      const updatedWall = await tx.wall.update({
        where: { id: wallId },
        data: { revision: { increment: 1 } },
      });

      const allWallCabs = [...existingCabs.map(toDomainCabinet), toDomainCabinet(cab)];
      const wallView = serializeWallView(
        toDomainWall(updatedWall ?? wall),
        allWallCabs,
        [],
        true
      );
      const section = wallView.sections.find((s) => s.id === cab.id);
      const data = { section };

      if (options.idempotency) {
        await recordIdempotencyInTx(tx, {
          userId,
          key: options.idempotency.key,
          method: options.idempotency.method,
          path: options.idempotency.path,
          requestHash: options.idempotency.requestHash,
          statusCode: 201,
          body: data,
        });
      }

      return data;
    });

    return { ok: true, status: 201, data: responseData };
  } catch (err) {
    if (options.idempotency && isUniqueConstraintError(err)) {
      const replayed = await replayLayoutIdempotency(userId, options.idempotency);
      if (replayed) return replayed;
    }
    throw err;
  }
}

export interface ShelfPatch {
  rowIndex: number;
  label?: string | null;
  layer?: string | null;
  stackedWithPrev?: boolean;
  cols?: number | null;
  depth?: number | null;
  maxSize?: BottleSize;
  interleaved?: boolean;
  leftOrientation?: BottleOrientation;
}

export interface SectionUpdatePayload {
  name?: string;
  zoneId?: string | null;
  rows?: number;
  cols?: number;
  depth?: number;
  sortOrder?: number;
  storageRows?: StorageRow[];
  rowSizes?: RowSize[];
  rowConfigs?: RowConfig[];
  /** Address individual shelves by stable 0-based `rowIndex` even when labels repeat. */
  shelves?: ShelfPatch[];
}

export async function updateSectionLayout(
  userId: string,
  sectionId: string,
  input: SectionUpdatePayload,
  options: { dryRun?: boolean; expectedRevision?: number } = {}
): Promise<LayoutOpResult<unknown>> {
  const existingRaw = await prisma.cabinet.findFirst({
    where: { id: sectionId, userId },
  });
  if (!existingRaw) {
    return { ok: false, status: 404, error: "Section not found." };
  }
  const existing = toDomainCabinet(existingRaw);

  if (
    options.expectedRevision !== undefined &&
    existing.revision !== options.expectedRevision
  ) {
    return {
      ok: false,
      status: 409,
      code: "REVISION_CONFLICT",
      error: `Section revision mismatch: expected ${options.expectedRevision}, current is ${existing.revision}. Reload layout before retrying.`,
      currentRevision: existing.revision,
    };
  }

  if (input.zoneId !== undefined && input.zoneId !== null) {
    const wall = await prisma.wall.findFirst({ where: { id: existing.wallId, userId } });
    const zones = normalizeWallZones(wall?.zones as WallZone[] | undefined);
    if (!zones.some((z) => z.id === input.zoneId)) {
      return { ok: false, status: 400, error: `Unknown zoneId '${input.zoneId}' on this wall.` };
    }
  }

  const nextRows = input.rows ?? existing.rows;
  const nextCols = input.cols ?? existing.cols;
  const nextDepth = input.depth ?? existing.depth;
  const dimErr = validateDimensions(nextRows, nextCols, nextDepth);
  if (dimErr) return { ok: false, status: 400, error: dimErr };

  if (input.name !== undefined && typeof input.name !== "string") {
    return { ok: false, status: 400, error: "Section name must be a string." };
  }
  if (input.sortOrder !== undefined && !Number.isInteger(input.sortOrder)) {
    return { ok: false, status: 400, error: "Section sortOrder must be an integer." };
  }

  const nextName = input.name !== undefined ? input.name.trim() : existing.name;
  if (!nextName) return { ok: false, status: 400, error: "Section name cannot be empty." };

  let nextStorageRows: StorageRow[];
  if (input.storageRows !== undefined) {
    const srCheck = validateStorageRows(input.storageRows, nextRows);
    if (!srCheck.ok) return { ok: false, status: 400, error: srCheck.error };
    nextStorageRows = srCheck.value;
  } else {
    nextStorageRows = pruneRowMetadataForRows(existing.storageRows, nextRows);
  }

  let nextRowSizes =
    input.rowSizes !== undefined
      ? normalizeRowSizes(input.rowSizes, nextRows)
      : normalizeRowSizes(existing.rowSizes, nextRows);

  let nextRowConfigs =
    input.rowConfigs !== undefined
      ? normalizeRowConfigs(input.rowConfigs, nextRows)
      : normalizeRowConfigs(existing.rowConfigs, nextRows);

  // Apply targeted per-shelf patches cleanly by stable rowIndex
  if (Array.isArray(input.shelves) && input.shelves.length > 0) {
    const ALLOWED_SHELF_PATCH_KEYS = new Set([
      "rowIndex",
      "label",
      "layer",
      "stackedWithPrev",
      "cols",
      "depth",
      "maxSize",
      "interleaved",
      "leftOrientation",
    ]);
    const cfgMap = new Map<number, RowConfig>(nextRowConfigs.map((rc) => [rc.row, { ...rc }]));
    const sizeMap = new Map<number, BottleSize>(nextRowSizes.map((rs) => [rs.row, rs.maxSize]));

    for (let i = 0; i < input.shelves.length; i++) {
      const patch = input.shelves[i];
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
        return { ok: false, status: 400, error: `shelves[${i}] must be an object.` };
      }
      for (const k of Object.keys(patch as unknown as Record<string, unknown>)) {
        if (!ALLOWED_SHELF_PATCH_KEYS.has(k)) {
          return {
            ok: false,
            status: 400,
            error: `Unknown shelf patch field 'shelves[${i}].${k}'.`,
          };
        }
      }
      if (
        !Number.isInteger(patch.rowIndex) ||
        patch.rowIndex < 0 ||
        patch.rowIndex >= nextRows
      ) {
        return {
          ok: false,
          status: 400,
          error: `Shelf rowIndex ${patch.rowIndex} is out of bounds (0–${nextRows - 1}).`,
        };
      }
      const cur: RowConfig = cfgMap.get(patch.rowIndex) ?? { row: patch.rowIndex };
      if (patch.label !== undefined) cur.label = normalizeRowLabel(patch.label);
      if (patch.layer !== undefined) cur.layer = normalizeRowLabel(patch.layer);
      if (patch.stackedWithPrev !== undefined) cur.stackedWithPrev = patch.stackedWithPrev;
      if (patch.cols !== undefined) {
        if (patch.cols !== null && (!Number.isInteger(patch.cols) || patch.cols < 1 || patch.cols > 20)) {
          return { ok: false, status: 400, error: `Invalid shelf cols for rowIndex ${patch.rowIndex}.` };
        }
        cur.cols = patch.cols ?? undefined;
      }
      if (patch.depth !== undefined) {
        if (patch.depth !== null && (!Number.isInteger(patch.depth) || patch.depth < 1 || patch.depth > 6)) {
          return { ok: false, status: 400, error: `Invalid shelf depth for rowIndex ${patch.rowIndex}.` };
        }
        cur.depth = patch.depth ?? undefined;
      }
      if (patch.interleaved !== undefined) {
        cur.interleaved = patch.interleaved;
        if (!patch.interleaved) cur.leftOrientation = undefined;
      }
      if (patch.leftOrientation !== undefined) {
        cur.leftOrientation = patch.leftOrientation;
      }
      cfgMap.set(patch.rowIndex, cur);

      if (patch.maxSize !== undefined) {
        if (!BOTTLE_SIZE_ORDER.includes(patch.maxSize)) {
          return { ok: false, status: 400, error: `Invalid maxSize '${patch.maxSize}'.` };
        }
        if (patch.maxSize === "standard") sizeMap.delete(patch.rowIndex);
        else sizeMap.set(patch.rowIndex, patch.maxSize);
      }
    }

    nextRowConfigs = normalizeRowConfigs(Array.from(cfgMap.values()), nextRows);
    nextRowSizes = normalizeRowSizes(
      Array.from(sizeMap.entries()).map(([row, maxSize]) => ({ row, maxSize })),
      nextRows
    );
  }

  // Strictly check live bottle occupancy right before committing (catches bottles placed after a preview!)
  const cabinetWines = await prisma.wine.findMany({
    where: { userId, cabinetId: sectionId },
    select: { id: true, name: true, vintage: true, cabinetId: true, row: true, col: true, depth: true },
  });

  const displaced = findDisplacedBottlesForCabinetEdit(
    existing,
    {
      rows: nextRows,
      cols: nextCols,
      depth: nextDepth,
      storageRows: nextStorageRows,
      rowConfigs: nextRowConfigs,
    },
    cabinetWines
  );

  if (displaced.length > 0) {
    return {
      ok: false,
      status: 409,
      code: "OCCUPIED_STORAGE",
      error: `Cannot apply layout edit: ${displaced.length} occupied position(s) would be displaced. Move or remove those bottles first.`,
      affectedBottles: displaced,
      currentRevision: existing.revision,
    };
  }

  const nextCapacity = calcCabinetCapacity({
    rows: nextRows,
    cols: nextCols,
    depth: nextDepth,
    storageRows: nextStorageRows,
    rowConfigs: nextRowConfigs,
  });

  if (options.dryRun) {
    return {
      ok: true,
      status: 200,
      data: {
        dryRun: true,
        action: "update_section",
        sectionId,
        currentRevision: existing.revision,
        affectedBottles: [],
        planned: {
          name: nextName,
          zoneId: input.zoneId !== undefined ? input.zoneId : existing.zoneId,
          rows: nextRows,
          cols: nextCols,
          depth: nextDepth,
          capacity: nextCapacity,
          storageRows: nextStorageRows,
          rowSizes: nextRowSizes,
          rowConfigs: nextRowConfigs,
        },
      },
    };
  }

  // Transactional lock + atomic revision check + live occupancy guard against concurrent writes
  const txResult = await prisma.$transaction(async (tx) => {
    await lockCabinetForUpdate(tx, sectionId);
    const liveCab = await tx.cabinet.findFirst({
      where: { id: sectionId, userId },
      select: { revision: true },
    });
    if (!liveCab) {
      return { conflict: "not_found" as const };
    }
    if (
      options.expectedRevision !== undefined &&
      liveCab.revision !== options.expectedRevision
    ) {
      return { conflict: "revision" as const, currentRevision: liveCab.revision };
    }
    const liveWines = await tx.wine.findMany({
      where: { userId, cabinetId: sectionId },
      select: { id: true, name: true, vintage: true, cabinetId: true, row: true, col: true, depth: true },
    });
    const liveDisplaced = findDisplacedBottlesForCabinetEdit(
      existing,
      {
        rows: nextRows,
        cols: nextCols,
        depth: nextDepth,
        storageRows: nextStorageRows,
        rowConfigs: nextRowConfigs,
      },
      liveWines
    );
    if (liveDisplaced.length > 0) {
      return { conflict: "occupied" as const, displaced: liveDisplaced };
    }

    const updateData = {
      name: nextName,
      ...(input.zoneId !== undefined && { zoneId: input.zoneId }),
      rows: nextRows,
      cols: nextCols,
      depth: nextDepth,
      ...(input.sortOrder !== undefined && { sortOrder: input.sortOrder }),
      storageRows: nextStorageRows as unknown as Prisma.InputJsonValue,
      rowSizes: nextRowSizes as unknown as Prisma.InputJsonValue,
      rowConfigs: nextRowConfigs as unknown as Prisma.InputJsonValue,
      revision: { increment: 1 },
    };

    if (typeof tx.cabinet.updateMany === "function") {
      const updated = await tx.cabinet.updateMany({
        where: {
          id: sectionId,
          userId,
          ...(options.expectedRevision !== undefined
            ? { revision: options.expectedRevision }
            : {}),
        },
        data: updateData,
      });
      if (updated.count === 0) {
        const afterCab = await tx.cabinet.findFirst({
          where: { id: sectionId, userId },
          select: { revision: true },
        });
        return {
          conflict: "revision" as const,
          currentRevision: afterCab?.revision ?? liveCab.revision,
        };
      }
    } else {
      await tx.cabinet.update({
        where: { id: sectionId },
        data: updateData,
      });
    }

    await tx.wall.update({
      where: { id: existing.wallId },
      data: { revision: { increment: 1 } },
    });
    return { conflict: null };
  });

  if (txResult.conflict === "not_found") {
    return { ok: false, status: 404, error: "Section not found." };
  }
  if (txResult.conflict === "revision") {
    return {
      ok: false,
      status: 409,
      code: "REVISION_CONFLICT",
      error: `Section revision mismatch: expected ${options.expectedRevision}, current is ${txResult.currentRevision}.`,
      currentRevision: txResult.currentRevision,
    };
  }
  if (txResult.conflict === "occupied") {
    return {
      ok: false,
      status: 409,
      code: "OCCUPIED_STORAGE",
      error: `Cannot apply layout edit: ${txResult.displaced.length} bottle(s) were placed in affected positions.`,
      affectedBottles: txResult.displaced,
      currentRevision: existing.revision,
    };
  }

  const inspected = await inspectLayout(userId, { wallId: existing.wallId });
  const section = inspected.walls[0]?.sections.find((s) => s.id === sectionId);
  return { ok: true, status: 200, data: { section } };
}

export async function deleteSectionLayout(
  userId: string,
  sectionId: string,
  options: { dryRun?: boolean; expectedRevision?: number } = {}
): Promise<LayoutOpResult<unknown>> {
  const existing = await prisma.cabinet.findFirst({
    where: { id: sectionId, userId },
  });
  if (!existing) {
    return { ok: false, status: 404, error: "Section not found." };
  }
  if (
    options.expectedRevision !== undefined &&
    existing.revision !== options.expectedRevision
  ) {
    return {
      ok: false,
      status: 409,
      code: "REVISION_CONFLICT",
      error: `Section revision mismatch: expected ${options.expectedRevision}, current is ${existing.revision}.`,
      currentRevision: existing.revision,
    };
  }

  const occupied = await prisma.wine.findMany({
    where: { userId, cabinetId: sectionId },
    select: { id: true, name: true, vintage: true, cabinetId: true, row: true, col: true, depth: true },
  });
  if (occupied.length > 0) {
    const affectedBottles: DisplacedBottle[] = occupied.map((w) => ({
      wineId: w.id,
      name: w.name,
      vintage: w.vintage,
      cabinetId: sectionId,
      row: w.row,
      col: w.col,
      depth: w.depth,
      reason: `Bottle is stored in section '${existing.name}'. Move or consume all bottles before deleting it.`,
    }));
    return {
      ok: false,
      status: 409,
      code: "OCCUPIED_STORAGE",
      error: `Cannot delete section '${existing.name}': ${occupied.length} bottle(s) are still stored in it.`,
      affectedBottles,
      currentRevision: existing.revision,
    };
  }

  if (options.dryRun) {
    return {
      ok: true,
      status: 200,
      data: {
        dryRun: true,
        action: "delete_section",
        sectionId,
        sectionName: existing.name,
        affectedBottles: [],
      },
    };
  }

  try {
    await prisma.$transaction(async (tx) => {
      await lockCabinetForUpdate(tx, sectionId);
      const liveCab = await tx.cabinet.findFirst({
        where: { id: sectionId, userId },
      });
      if (!liveCab) {
        throw new LayoutTxAbort({ ok: false, status: 404, error: "Section not found." });
      }
      if (
        options.expectedRevision !== undefined &&
        liveCab.revision !== options.expectedRevision
      ) {
        throw new LayoutTxAbort({
          ok: false,
          status: 409,
          code: "REVISION_CONFLICT",
          error: `Section revision mismatch: expected ${options.expectedRevision}, current is ${liveCab.revision}.`,
          currentRevision: liveCab.revision,
        });
      }

      const liveOccupied = await tx.wine.findMany({
        where: { userId, cabinetId: sectionId },
        select: {
          id: true,
          name: true,
          vintage: true,
          cabinetId: true,
          row: true,
          col: true,
          depth: true,
        },
      });
      if (liveOccupied.length > 0) {
        const affectedBottles: DisplacedBottle[] = liveOccupied.map((w) => ({
          wineId: w.id,
          name: w.name,
          vintage: w.vintage,
          cabinetId: sectionId,
          row: w.row,
          col: w.col,
          depth: w.depth,
          reason: `Bottle is stored in section '${liveCab.name}'. Move or consume all bottles before deleting it.`,
        }));
        throw new LayoutTxAbort({
          ok: false,
          status: 409,
          code: "OCCUPIED_STORAGE",
          error: `Cannot delete section '${liveCab.name}': ${liveOccupied.length} bottle(s) are still stored in it.`,
          affectedBottles,
          currentRevision: liveCab.revision,
        });
      }

      if (typeof tx.cabinet.deleteMany === "function") {
        const del = await tx.cabinet.deleteMany({
          where: {
            id: sectionId,
            userId,
            ...(options.expectedRevision !== undefined
              ? { revision: options.expectedRevision }
              : {}),
          },
        });
        if (del.count === 0) {
          throw new LayoutTxAbort({
            ok: false,
            status: 409,
            code: "REVISION_CONFLICT",
            error: "Section was modified concurrently. Reload layout before retrying.",
          });
        }
      } else {
        await tx.cabinet.delete({ where: { id: sectionId } });
      }

      await tx.wall.update({
        where: { id: liveCab.wallId },
        data: { revision: { increment: 1 } },
      });
    });

    return { ok: true, status: 200, data: { deleted: true, sectionId } };
  } catch (err) {
    if (err instanceof LayoutTxAbort) return err.result;
    throw err;
  }
}
