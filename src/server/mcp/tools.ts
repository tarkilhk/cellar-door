/**
 * Native MCP tools for Cellar Door (Issue #2).
 *
 * Every tool receives the authenticated `ApiUser` (scoped Bearer token) and
 * strictly enforces:
 *  - Read-only default (`read` scope)
 *  - Independent `inventory:write` and `layout:write` permission gates
 *  - Exact bottle-level resolution (never mutating siblings or inventing data)
 *  - Occupancy, bottle-size fit, orientation-change, stale-state, and
 *    idempotency guards
 */

import { prisma } from "@/lib/db";
import { Prisma } from "@/generated/prisma/client";
import type { ApiUser } from "@/lib/api-auth";
import type {
  BottleOrientation,
  BottleSize,
  Cabinet,
  RowConfig,
  RowSize,
  StorageRow,
  Wall,
  WallZone,
} from "@/types/wine";
import { BOTTLE_SIZE_ORDER, isSparklingType } from "@/types/wine";
import {
  buildWallShelfMap,
  describeWineLocation,
  evaluateBottleFit,
  getEffectiveOrientation,
  getExpectedOrientation,
  getRowCols,
  getRowDepth,
  normalizeRowConfigs,
  normalizeRowSizes,
  normalizeWallZones,
  orientationPhrase,
} from "@/lib/cellar/layout";
import { slotBoundsError } from "@/server/wine-shared";
import { wineHistoryData } from "@/server/wine-history-store";
import {
  createSectionLayout,
  createWallLayout,
  deleteSectionLayout,
  deleteWallLayout,
  inspectLayout,
  LAYOUT_CAPABILITIES,
  updateSectionLayout,
  updateWallLayout,
  type SectionCreatePayload,
  type SectionUpdatePayload,
  type WallCreatePayload,
  type WallUpdatePayload,
} from "@/server/layout-api";
import {
  findIdempotentResponse,
  saveIdempotentResponse,
} from "@/server/idempotency";

export interface McpToolDefinition {
  name: string;
  title: string;
  description: string;
  requiredScope: "read" | "inventory:write" | "layout:write";
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
  inputSchema: Record<string, unknown>;
}

export interface McpToolResult {
  isError?: boolean;
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
}

function okResult(
  summary: string,
  data: Record<string, unknown>
): McpToolResult {
  return {
    content: [{ type: "text", text: summary }],
    structuredContent: data,
  };
}

function errResult(
  message: string,
  details?: Record<string, unknown>
): McpToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: message }],
    ...(details ? { structuredContent: { error: message, ...details } } : {}),
  };
}

// ── Shared loader for user cellar context ───────────────────

async function loadCellarContext(userId: string) {
  const [rawWalls, rawCabinets] = await Promise.all([
    prisma.wall.findMany({
      where: { userId },
      orderBy: { sortOrder: "asc" },
    }),
    prisma.cabinet.findMany({
      where: { userId },
      orderBy: { sortOrder: "asc" },
    }),
  ]);

  const walls: Wall[] = rawWalls.map((w) => ({
    id: w.id,
    userId: w.userId,
    name: w.name,
    location: w.location,
    sortOrder: w.sortOrder,
    layoutMode: w.layoutMode === "vertical" ? "vertical" : "grid",
    zones: normalizeWallZones(w.zones as unknown as WallZone[] | undefined),
    revision: w.revision ?? 1,
  }));

  const cabinets: Cabinet[] = rawCabinets.map((c) => ({
    id: c.id,
    userId: c.userId,
    wallId: c.wallId,
    zoneId: c.zoneId ?? null,
    name: c.name,
    rows: c.rows,
    cols: c.cols,
    depth: c.depth,
    storageRows: Array.isArray(c.storageRows) ? (c.storageRows as unknown as StorageRow[]) : [],
    rowSizes: normalizeRowSizes(c.rowSizes as unknown as RowSize[] | undefined, c.rows),
    rowConfigs: normalizeRowConfigs(c.rowConfigs as unknown as RowConfig[] | undefined, c.rows),
    sortOrder: c.sortOrder,
    revision: c.revision ?? 1,
  }));

  return { walls, cabinets };
}

async function findFreeAlternatives(
  userId: string,
  cabinets: Cabinet[],
  walls: Wall[],
  bottleSize: BottleSize,
  preferCabinetId?: string | null,
  limit: number = 5
) {
  const placed = await prisma.wine.findMany({
    where: { userId, cabinetId: { not: null } },
    select: { cabinetId: true, row: true, col: true, depth: true },
  });
  const occupiedSlots = new Set<string>();
  const bulkCounts = new Map<string, number>();
  for (const p of placed) {
    if (!p.cabinetId || p.row == null) continue;
    if (p.col != null) occupiedSlots.add(`${p.cabinetId}:${p.row}:${p.col}:${p.depth}`);
    const bk = `${p.cabinetId}:${p.row}`;
    bulkCounts.set(bk, (bulkCounts.get(bk) ?? 0) + 1);
  }

  const orderedCabs = cabinets.slice().sort((a, b) => {
    if (preferCabinetId) {
      if (a.id === preferCabinetId && b.id !== preferCabinetId) return -1;
      if (b.id === preferCabinetId && a.id !== preferCabinetId) return 1;
    }
    return a.sortOrder - b.sortOrder;
  });

  const alternatives: Array<Record<string, unknown>> = [];

  for (const cab of orderedCabs) {
    const wall = walls.find((w) => w.id === cab.wallId);
    const wallCabs = cabinets.filter((c) => c.wallId === cab.wallId);
    const shelfMap = buildWallShelfMap(wallCabs, wall);
    const storageMap = new Map<number, StorageRow>();
    for (const sr of cab.storageRows) storageMap.set(sr.row, sr);

    for (let r = 0; r < cab.rows; r++) {
      if (alternatives.length >= limit) return alternatives;
      const desc = shelfMap.get(`${cab.id}:${r}`);
      if (!desc) continue;
      const sr = storageMap.get(r);
      const fit = evaluateBottleFit(bottleSize, {
        isBulk: !!sr,
        maxSize: desc.maxSize,
        maxSizeExplicit: desc.maxSizeExplicit,
      });
      if (fit === "incompatible") continue;

      if (sr) {
        const used = bulkCounts.get(`${cab.id}:${r}`) ?? 0;
        if (used < sr.capacity) {
          alternatives.push({
            type: "bulk",
            cabinetId: cab.id,
            cabinetName: cab.name,
            wallName: wall?.name ?? null,
            zoneName: desc.zoneName,
            row: r,
            bulkName: sr.name,
            availableCapacity: sr.capacity - used,
            fit,
          });
        }
        continue;
      }

      const rowCols = getRowCols(cab, r);
      const rowDepth = getRowDepth(cab, r);
      for (let c = 0; c < rowCols; c++) {
        for (let d = 0; d < rowDepth; d++) {
          if (alternatives.length >= limit) return alternatives;
          if (!occupiedSlots.has(`${cab.id}:${r}:${c}:${d}`)) {
            const loc = describeWineLocation(
              { cabinetId: cab.id, row: r, col: c, depth: d, orientation: null },
              cabinets,
              walls
            );
            alternatives.push({
              type: "slot",
              cabinetId: cab.id,
              row: r,
              col: c,
              depth: d,
              position: c + 1,
              expectedOrientation: getExpectedOrientation(cab, r, c),
              fit,
              locationText: loc.fullText,
            });
            break; // at most one depth per col in quick alternatives
          }
        }
      }
    }
  }

  return alternatives;
}

// ── Tool Catalog ────────────────────────────────────────────

export const MCP_TOOLS: McpToolDefinition[] = [
  {
    name: "cellar_capabilities",
    title: "Inspect Cellar Door MCP Capabilities",
    description:
      "Inspect granted permissions (read, inventory:write, layout:write) and which layout features are configured in this cellar.",
    requiredScope: "read",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "cellar_find_bottles",
    title: "Find Bottles in Cellar",
    description:
      "Search individual bottles by wine name, winery, vintage, type, bottle size, wine origin (originCountry/originRegion), or physical location (wallName, zoneName, sectionName, shelfLabel, shelfNumber, placed). Explicitly distinguishes wine origin from shelf labels and returns exact bottle-level locations.",
    requiredScope: "read",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Free-text search across wine metadata." },
        name: { type: "string" },
        winery: { type: "string" },
        vintage: { type: "integer" },
        type: { type: "string" },
        bottleSize: { type: "string", enum: ["half", "standard", "magnum", "large"] },
        originCountry: { type: "string", description: "Match the wine's country of origin (NOT shelf label)." },
        originRegion: { type: "string", description: "Match the wine's region of origin (NOT shelf label)." },
        wallName: { type: "string" },
        zoneName: { type: "string" },
        sectionName: { type: "string" },
        shelfLabel: { type: "string", description: "Match the physical shelf's label (NOT wine origin)." },
        shelfNumber: { type: "integer" },
        placed: { type: "boolean", description: "Filter by placed (true) or unplaced (false)." },
        limit: { type: "integer", minimum: 1, maximum: 200 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "cellar_get_layout",
    title: "Inspect Cellar Layout",
    description:
      "Inspect walls/fridges, temperature zones, sections, shelves, dimensions, bottle-size fit, bulk bins, interleaving, and occupied/free slots.",
    requiredScope: "read",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        wallId: { type: "string" },
        includeSlots: { type: "boolean", default: true },
      },
      additionalProperties: false,
    },
  },
  {
    name: "cellar_find_space",
    title: "Find Compatible Free Space",
    description:
      "Find free slots or bulk bins compatible with a bottle size (e.g. magnum). Distinguishes confirmed fit from unknown fit and never offers standard-only shelves for magnums.",
    requiredScope: "read",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        bottleSize: {
          type: "string",
          enum: ["half", "standard", "magnum", "large"],
          default: "standard",
        },
        wallName: { type: "string" },
        zoneName: { type: "string" },
        shelfLabel: { type: "string" },
        includeUnknownFit: { type: "boolean", default: true },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 20 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "cellar_store_bottle",
    title: "Store a Bottle",
    description:
      "Add one bottle to the cellar (placed in a specific slot/bin or unplaced). Checks existing wines to avoid accidental duplicates, validates occupancy and bottle-size fit, and returns real free alternatives if the target slot is occupied. Requires inventory:write permission.",
    requiredScope: "inventory:write",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string" },
        winery: { type: "string" },
        vintage: { type: ["integer", "null"] },
        type: { type: "string", default: "red" },
        sparkling: { type: "boolean" },
        bottleSize: { type: "string", enum: ["half", "standard", "magnum", "large"], default: "standard" },
        region: { type: "string" },
        country: { type: "string" },
        grapeVariety: { type: "string" },
        price: { type: ["number", "null"] },
        notes: { type: "string" },
        cabinetId: { type: ["string", "null"] },
        row: { type: ["integer", "null"], description: "0-indexed row in the section." },
        col: { type: ["integer", "null"], description: "0-indexed column from left (position - 1)." },
        depth: { type: "integer", default: 0 },
        orientation: { type: ["string", "null"], enum: ["base", "neck", null] },
        allowDuplicateWine: {
          type: "boolean",
          default: false,
          description: "Set true when intentionally adding another bottle of an already-owned wine.",
        },
        idempotencyKey: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "cellar_move_bottle",
    title: "Move a Bottle",
    description:
      "Move one specific bottle (by bottleId) to a free slot/bin or unplace it. Verifies occupancy, size fit, orientation pattern changes, and optional expectedCurrentLocation to prevent stale overwrites. Requires inventory:write permission.",
    requiredScope: "inventory:write",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      required: ["bottleId"],
      properties: {
        bottleId: { type: "string" },
        unplace: { type: "boolean", default: false },
        cabinetId: { type: "string" },
        row: { type: "integer" },
        col: { type: "integer" },
        depth: { type: "integer", default: 0 },
        orientation: { type: ["string", "null"], enum: ["base", "neck", null] },
        confirmOrientationChange: { type: "boolean", default: false },
        expectedCurrentLocation: {
          type: "object",
          properties: {
            cabinetId: { type: ["string", "null"] },
            row: { type: ["integer", "null"] },
            col: { type: ["integer", "null"] },
            depth: { type: "integer" },
          },
        },
        idempotencyKey: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "cellar_consume_bottle",
    title: "Consume a Bottle",
    description:
      "Record one specific bottle (by bottleId) as consumed/removed once in WineHistory, freeing its slot while leaving all other copies untouched. Requires inventory:write permission.",
    requiredScope: "inventory:write",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      required: ["bottleId"],
      properties: {
        bottleId: { type: "string" },
        reason: { type: "string", default: "drank" },
        rating: { type: ["number", "null"] },
        notes: { type: "string" },
        expectedCurrentLocation: {
          type: "object",
          properties: {
            cabinetId: { type: ["string", "null"] },
            row: { type: ["integer", "null"] },
            col: { type: ["integer", "null"] },
          },
        },
        idempotencyKey: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "cellar_create_wall",
    title: "Create Wall or Fridge Layout",
    description:
      "Create a wall/fridge with optional layoutMode ('grid'|'vertical'), temperature zones, and sections. Supports dryRun and idempotencyKey. Requires layout:write permission.",
    requiredScope: "layout:write",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string" },
        location: { type: "string" },
        layoutMode: { type: "string", enum: ["grid", "vertical"] },
        zones: { type: "array", items: { type: "object" } },
        sections: { type: "array", items: { type: "object" } },
        dryRun: { type: "boolean", default: false },
        idempotencyKey: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "cellar_update_wall",
    title: "Update Wall Layout, Zones, or Section Order",
    description:
      "Update a wall's name, layoutMode, temperature zones, or sectionOrder. Supports expectedRevision and dryRun. Requires layout:write permission.",
    requiredScope: "layout:write",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      required: ["wallId"],
      properties: {
        wallId: { type: "string" },
        name: { type: "string" },
        location: { type: "string" },
        layoutMode: { type: "string", enum: ["grid", "vertical"] },
        zones: { type: "array", items: { type: "object" } },
        sectionOrder: { type: "array", items: { type: "string" } },
        expectedRevision: { type: "integer" },
        dryRun: { type: "boolean", default: false },
      },
      additionalProperties: false,
    },
  },
  {
    name: "cellar_update_section",
    title: "Update Section or Individual Shelf",
    description:
      "Rename, resize, assign zone, or patch individual shelves (label, layer, cols, depth, maxSize, interleaved, leftOrientation) by stable rowIndex. Rejects any shrink or bulk conversion that would displace occupied bottles. Supports expectedRevision and dryRun. Requires layout:write permission.",
    requiredScope: "layout:write",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      required: ["sectionId"],
      properties: {
        sectionId: { type: "string" },
        name: { type: "string" },
        zoneId: { type: ["string", "null"] },
        rows: { type: "integer" },
        cols: { type: "integer" },
        depth: { type: "integer" },
        storageRows: { type: "array", items: { type: "object" } },
        shelves: { type: "array", items: { type: "object" } },
        expectedRevision: { type: "integer" },
        dryRun: { type: "boolean", default: false },
      },
      additionalProperties: false,
    },
  },
  {
    name: "cellar_create_section",
    title: "Create Rack Section on Wall",
    description:
      "Add a new section to an existing wall. Supports dryRun and idempotencyKey. Requires layout:write permission.",
    requiredScope: "layout:write",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      required: ["wallId"],
      properties: {
        wallId: { type: "string" },
        name: { type: "string" },
        zoneId: { type: ["string", "null"] },
        rows: { type: "integer" },
        cols: { type: "integer" },
        depth: { type: "integer" },
        storageRows: { type: "array", items: { type: "object" } },
        rowSizes: { type: "array", items: { type: "object" } },
        rowConfigs: { type: "array", items: { type: "object" } },
        dryRun: { type: "boolean", default: false },
        idempotencyKey: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "cellar_delete_storage",
    title: "Delete Empty Wall or Section",
    description:
      "Delete an empty wall or section. Refuses with affected bottle positions if any bottle is still stored inside. Supports dryRun and expectedRevision. Requires layout:write permission.",
    requiredScope: "layout:write",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      required: ["targetType", "targetId"],
      properties: {
        targetType: { type: "string", enum: ["wall", "section"] },
        targetId: { type: "string" },
        expectedRevision: { type: "integer" },
        dryRun: { type: "boolean", default: false },
      },
      additionalProperties: false,
    },
  },
];

// ── Tool Execution ──────────────────────────────────────────

export async function executeMcpTool(
  user: ApiUser,
  toolName: string,
  args: Record<string, unknown>
): Promise<McpToolResult> {
  const def = MCP_TOOLS.find((t) => t.name === toolName);
  if (!def) {
    return errResult(`Unknown tool '${toolName}'.`);
  }

  if (!user.scopes.includes(def.requiredScope)) {
    return errResult(
      `Permission denied: '${toolName}' requires the '${def.requiredScope}' scope. Granted scopes: ${user.scopes.join(", ")}.`,
      { code: "PERMISSION_DENIED", requiredScope: def.requiredScope, grantedScopes: user.scopes }
    );
  }

  switch (toolName) {
    case "cellar_capabilities":
      return handleCapabilities(user);
    case "cellar_find_bottles":
      return handleFindBottles(user.id, args);
    case "cellar_get_layout":
      return handleGetLayout(user.id, args);
    case "cellar_find_space":
      return handleFindSpace(user.id, args);
    case "cellar_store_bottle":
      return handleStoreBottle(user.id, args);
    case "cellar_move_bottle":
      return handleMoveBottle(user.id, args);
    case "cellar_consume_bottle":
      return handleConsumeBottle(user.id, args);
    case "cellar_create_wall":
      return handleCreateWall(user.id, args);
    case "cellar_update_wall":
      return handleUpdateWall(user.id, args);
    case "cellar_create_section":
      return handleCreateSection(user.id, args);
    case "cellar_update_section":
      return handleUpdateSection(user.id, args);
    case "cellar_delete_storage":
      return handleDeleteStorage(user.id, args);
    default:
      return errResult(`Unknown tool '${toolName}'.`);
  }
}

async function handleCapabilities(user: ApiUser): Promise<McpToolResult> {
  const { walls, cabinets } = await loadCellarContext(user.id);
  const configured = {
    wallsCount: walls.length,
    sectionsCount: cabinets.length,
    hasZones: walls.some((w) => (w.zones?.length ?? 0) > 0),
    hasVerticalWalls: walls.some((w) => w.layoutMode === "vertical"),
    hasNamedShelves: cabinets.some((c) =>
      (c.rowConfigs ?? []).some((rc) => !!rc.label)
    ),
    hasInterleavedShelves: cabinets.some((c) =>
      (c.rowConfigs ?? []).some((rc) => rc.interleaved === true)
    ),
  };

  return okResult(
    `Granted scopes: ${user.scopes.join(", ")}. Cellar has ${walls.length} wall(s) and ${cabinets.length} section(s).`,
    {
      permissions: {
        read: user.scopes.includes("read"),
        inventoryWrite: user.scopes.includes("inventory:write"),
        layoutWrite: user.scopes.includes("layout:write"),
      },
      features: LAYOUT_CAPABILITIES,
      configured,
    }
  );
}

async function handleFindBottles(
  userId: string,
  args: Record<string, unknown>
): Promise<McpToolResult> {
  const [{ walls, cabinets }, rawWines] = await Promise.all([
    loadCellarContext(userId),
    prisma.wine.findMany({
      where: { userId },
      orderBy: { addedAt: "desc" },
      select: {
        id: true,
        name: true,
        winery: true,
        vintage: true,
        type: true,
        sparkling: true,
        bottleSize: true,
        region: true,
        country: true,
        grapeVariety: true,
        userRating: true,
        disposition: true,
        drinkWindow: true,
        notes: true,
        tags: true,
        cabinetId: true,
        row: true,
        col: true,
        depth: true,
        orientation: true,
      },
    }),
  ]);

  const str = (k: string) =>
    typeof args[k] === "string" ? (args[k] as string).trim().toLowerCase() : "";
  const query = str("query");
  const nameFilter = str("name");
  const wineryFilter = str("winery");
  const typeFilter = str("type");
  const sizeFilter = str("bottleSize");
  const originCountry = str("originCountry");
  const originRegion = str("originRegion");
  const wallName = str("wallName");
  const zoneName = str("zoneName");
  const sectionName = str("sectionName");
  const shelfLabel = str("shelfLabel");
  const vintageFilter =
    typeof args.vintage === "number" ? args.vintage : undefined;
  const shelfNumberFilter =
    typeof args.shelfNumber === "number" ? args.shelfNumber : undefined;
  const placedFilter =
    typeof args.placed === "boolean" ? args.placed : undefined;
  const limit = Math.min(
    Math.max(typeof args.limit === "number" ? args.limit : 50, 1),
    200
  );

  const matches = rawWines
    .map((w) => {
      const orientation =
        w.orientation === "base" || w.orientation === "neck"
          ? (w.orientation as BottleOrientation)
          : null;
      const loc = describeWineLocation(
        {
          cabinetId: w.cabinetId,
          row: w.row,
          col: w.col,
          depth: w.depth,
          orientation,
        },
        cabinets,
        walls
      );
      return { w, loc };
    })
    .filter(({ w, loc }) => {
      if (placedFilter !== undefined && loc.placed !== placedFilter) return false;
      if (vintageFilter !== undefined && w.vintage !== vintageFilter) return false;
      if (sizeFilter && (w.bottleSize || "standard").toLowerCase() !== sizeFilter) return false;
      if (typeFilter) {
        if (typeFilter === "sparkling") {
          if (!w.sparkling && !isSparklingType(w.type)) return false;
        } else if (w.type.toLowerCase() !== typeFilter) {
          return false;
        }
      }
      if (nameFilter && !w.name.toLowerCase().includes(nameFilter)) return false;
      if (wineryFilter && !w.winery.toLowerCase().includes(wineryFilter)) return false;
      // Wine origin filters ONLY check wine metadata (never shelfLabel)
      if (originCountry && !w.country.toLowerCase().includes(originCountry)) return false;
      if (originRegion && !w.region.toLowerCase().includes(originRegion)) return false;
      // Physical location filters ONLY check physical storage
      if (wallName && !(loc.wallName ?? "").toLowerCase().includes(wallName)) return false;
      if (zoneName && !(loc.zoneName ?? "").toLowerCase().includes(zoneName)) return false;
      if (sectionName && !(loc.cabinetName ?? "").toLowerCase().includes(sectionName)) return false;
      if (shelfLabel && !(loc.shelfLabel ?? "").toLowerCase().includes(shelfLabel)) return false;
      if (shelfNumberFilter !== undefined && loc.shelfNumber !== shelfNumberFilter) return false;

      if (query) {
        const hay = [
          w.name,
          w.winery,
          w.vintage?.toString() ?? "",
          w.region,
          w.country,
          w.grapeVariety,
          w.type,
          w.notes,
          ...(w.tags ?? []),
        ]
          .join(" ")
          .toLowerCase();
        const tokens = query.split(/\s+/).filter(Boolean);
        if (!tokens.every((t) => hay.includes(t))) return false;
      }
      return true;
    });

  const sliced = matches.slice(0, limit).map(({ w, loc }) => ({
    bottleId: w.id,
    name: w.name,
    winery: w.winery,
    vintage: w.vintage,
    type: w.type,
    sparkling: w.sparkling,
    bottleSize: w.bottleSize || "standard",
    region: w.region,
    country: w.country,
    grapeVariety: w.grapeVariety,
    userRating: w.userRating,
    disposition: w.disposition,
    drinkWindow: w.drinkWindow,
    location: loc,
  }));

  const lines = sliced.map(
    (b) =>
      `- ${b.vintage ? `${b.vintage} ` : ""}${b.name}${b.winery ? ` (${b.winery})` : ""} [${b.bottleSize}] → ${b.location.fullText} (id: ${b.bottleId})`
  );

  return okResult(
    sliced.length > 0
      ? `Found ${matches.length} bottle(s):\n${lines.join("\n")}`
      : "No matching bottles found.",
    {
      totalMatches: matches.length,
      returned: sliced.length,
      bottles: sliced,
    }
  );
}

async function handleGetLayout(
  userId: string,
  args: Record<string, unknown>
): Promise<McpToolResult> {
  const wallId = typeof args.wallId === "string" ? args.wallId : undefined;
  const includeSlots = args.includeSlots !== false;
  const layout = await inspectLayout(userId, { wallId, includeSlots });
  return okResult(
    `Layout has ${layout.totals.walls} wall(s), ${layout.totals.occupied}/${layout.totals.capacity} places occupied (${layout.totals.available} free).`,
    layout as unknown as Record<string, unknown>
  );
}

async function handleFindSpace(
  userId: string,
  args: Record<string, unknown>
): Promise<McpToolResult> {
  const bottleSize = (
    typeof args.bottleSize === "string" &&
    BOTTLE_SIZE_ORDER.includes(args.bottleSize as BottleSize)
      ? args.bottleSize
      : "standard"
  ) as BottleSize;
  const includeUnknown = args.includeUnknownFit !== false;
  const wallFilter = typeof args.wallName === "string" ? args.wallName.trim().toLowerCase() : "";
  const zoneFilter = typeof args.zoneName === "string" ? args.zoneName.trim().toLowerCase() : "";
  const shelfFilter = typeof args.shelfLabel === "string" ? args.shelfLabel.trim().toLowerCase() : "";
  const limit = Math.min(Math.max(typeof args.limit === "number" ? args.limit : 20, 1), 50);

  const layout = await inspectLayout(userId, { includeSlots: true });
  const spaces: Array<Record<string, unknown>> = [];

  for (const wall of layout.walls) {
    if (wallFilter && !wall.name.toLowerCase().includes(wallFilter)) continue;
    for (const section of wall.sections) {
      if (zoneFilter && !(section.zoneName ?? "").toLowerCase().includes(zoneFilter)) continue;
      for (const shelf of section.shelves) {
        if (shelf.available <= 0) continue;
        const fit = shelf.fitByBottleSize[bottleSize] as "confirmed" | "unknown" | "incompatible";
        if (fit === "incompatible") continue;
        if (fit === "unknown" && !includeUnknown) continue;

        if (shelf.storageType === "bulk") {
          if (shelfFilter && !shelf.name.toLowerCase().includes(shelfFilter)) continue;
          spaces.push({
            storageType: "bulk",
            fit,
            wallId: wall.id,
            wallName: wall.name,
            zoneName: section.zoneName,
            sectionId: section.id,
            sectionName: section.name,
            rowIndex: shelf.rowIndex,
            bulkName: shelf.name,
            availableCapacity: shelf.available,
          });
          if (spaces.length >= limit) break;
        } else {
          if (shelfFilter && !(shelf.label ?? "").toLowerCase().includes(shelfFilter)) continue;
          const freeSlots = (shelf.slots ?? []).filter((s) => !s.occupied);
          spaces.push({
            storageType: "slots",
            fit,
            wallId: wall.id,
            wallName: wall.name,
            zoneName: section.zoneName,
            sectionId: section.id,
            sectionName: section.name,
            rowIndex: shelf.rowIndex,
            shelfNumber: shelf.shelfNumber,
            shelfLabel: shelf.label,
            layer: shelf.layer,
            maxSize: shelf.maxSize,
            availableSlots: freeSlots.length,
            sampleFreeSlots: freeSlots.slice(0, 5).map((s) => ({
              row: shelf.rowIndex,
              col: s.col,
              position: s.position,
              depth: s.depth,
              expectedOrientation: s.expectedOrientation,
            })),
          });
          if (spaces.length >= limit) break;
        }
      }
      if (spaces.length >= limit) break;
    }
    if (spaces.length >= limit) break;
  }

  return okResult(
    spaces.length > 0
      ? `Found ${spaces.length} compatible space(s) for ${bottleSize} bottles.`
      : `No compatible space found for ${bottleSize} bottles.`,
    { bottleSize, spaces }
  );
}

async function handleStoreBottle(
  userId: string,
  args: Record<string, unknown>
): Promise<McpToolResult> {
  const idemKey = typeof args.idempotencyKey === "string" ? args.idempotencyKey : undefined;
  if (idemKey) {
    const replay = await findIdempotentResponse(userId, idemKey, "MCP", "cellar_store_bottle");
    if (replay) {
      return okResult(
        "Replayed previously completed bottle store (idempotency hit).",
        { replayed: true, ...(replay.body as Record<string, unknown>) }
      );
    }
  }

  const name = typeof args.name === "string" ? args.name.trim() : "";
  if (!name) return errResult("Field 'name' is required.");

  const winery = typeof args.winery === "string" ? args.winery.trim() : "";
  const vintage = typeof args.vintage === "number" ? args.vintage : null;
  const bottleSize = (
    typeof args.bottleSize === "string" &&
    BOTTLE_SIZE_ORDER.includes(args.bottleSize as BottleSize)
      ? args.bottleSize
      : "standard"
  ) as BottleSize;
  const allowDuplicate = args.allowDuplicateWine === true;

  // Check for existing copies of this wine unless caller explicitly requested a distinct copy
  if (!allowDuplicate) {
    const existingCopies = await prisma.wine.findMany({
      where: {
        userId,
        name: { equals: name, mode: "insensitive" },
        ...(winery ? { winery: { equals: winery, mode: "insensitive" } } : {}),
        ...(vintage !== null ? { vintage } : {}),
      },
      select: { id: true, name: true, winery: true, vintage: true, bottleSize: true, cabinetId: true, row: true, col: true, depth: true, orientation: true },
    });
    if (existingCopies.length > 0) {
      const { walls, cabinets } = await loadCellarContext(userId);
      return errResult(
        `Matching wine already exists (${existingCopies.length} bottle(s)). Confirm with the owner and pass allowDuplicateWine: true to add a distinct bottle.`,
        {
          code: "DUPLICATE_WINE_CONFIRMATION_REQUIRED",
          existingBottles: existingCopies.map((b) => ({
            bottleId: b.id,
            bottleSize: b.bottleSize,
            location: describeWineLocation(
              {
                cabinetId: b.cabinetId,
                row: b.row,
                col: b.col,
                depth: b.depth,
                orientation: (b.orientation as BottleOrientation | null) ?? null,
              },
              cabinets,
              walls
            ),
          })),
        }
      );
    }
  }

  const { walls, cabinets } = await loadCellarContext(userId);
  const cabinetId = typeof args.cabinetId === "string" && args.cabinetId.trim() ? args.cabinetId.trim() : null;
  const row = typeof args.row === "number" ? args.row : null;
  const col = typeof args.col === "number" ? args.col : null;
  const depth = typeof args.depth === "number" ? args.depth : 0;
  const orientation: BottleOrientation | null =
    args.orientation === "base" || args.orientation === "neck" ? args.orientation : null;

  let resolvedRow = row;
  let resolvedCol = col;
  let resolvedDepth = depth;
  let resolvedOrientation = orientation;

  if (cabinetId) {
    const cab = cabinets.find((c) => c.id === cabinetId);
    if (!cab) return errResult(`Section '${cabinetId}' not found.`);

    if (row == null) {
      return errResult(
        "Placement in a section requires 'row' (0-indexed). Omit 'cabinetId' to store as unplaced."
      );
    }

    const boundsErr = slotBoundsError(cab, row, col, depth);
    if (boundsErr) return errResult(boundsErr, { code: "OUT_OF_BOUNDS" });

    const sr = cab.storageRows.find((s) => s.row === row);
    const wall = walls.find((w) => w.id === cab.wallId);
    const shelfDesc = buildWallShelfMap(
      cabinets.filter((c) => c.wallId === cab.wallId),
      wall
    ).get(`${cab.id}:${row}`);

    if (shelfDesc) {
      const fit = evaluateBottleFit(bottleSize, {
        isBulk: !!sr,
        maxSize: shelfDesc.maxSize,
        maxSizeExplicit: shelfDesc.maxSizeExplicit,
      });
      if (fit === "incompatible") {
        const alternatives = await findFreeAlternatives(userId, cabinets, walls, bottleSize, cab.id);
        return errResult(
          `A ${bottleSize} bottle does not fit shelf ${shelfDesc.shelfNumber} (max size: ${shelfDesc.maxSize}).`,
          { code: "INCOMPATIBLE_BOTTLE_SIZE", alternatives }
        );
      }
    }

    if (sr) {
      const used = await prisma.wine.count({ where: { userId, cabinetId: cab.id, row } });
      if (used >= sr.capacity) {
        const alternatives = await findFreeAlternatives(userId, cabinets, walls, bottleSize, cab.id);
        return errResult(`Bulk bin '${sr.name}' is full (${used}/${sr.capacity}).`, {
          code: "BIN_FULL",
          alternatives,
        });
      }
      resolvedCol = 0;
      resolvedDepth = 0;
      resolvedOrientation = null;
    } else {
      if (col == null) {
        return errResult(
          "Placing onto a slotted shelf requires 'col' (0-indexed position from left)."
        );
      }
      const occupant = await prisma.wine.findFirst({
        where: { userId, cabinetId: cab.id, row, col, depth },
        select: { id: true, name: true, winery: true, vintage: true },
      });
      if (occupant) {
        const alternatives = await findFreeAlternatives(userId, cabinets, walls, bottleSize, cab.id);
        return errResult(
          `That slot is already occupied by ${occupant.vintage ? `${occupant.vintage} ` : ""}${occupant.name}. Ask the owner to choose another slot.`,
          { code: "SLOT_OCCUPIED", occupant, alternatives }
        );
      }
      if (!shelfDesc?.interleaved) {
        resolvedOrientation = null;
      }
    }
  } else {
    resolvedRow = null;
    resolvedCol = null;
    resolvedDepth = 0;
    resolvedOrientation = null;
  }

  const rawType = typeof args.type === "string" ? args.type.toLowerCase() : "red";
  const created = await prisma.wine.create({
    data: {
      userId,
      cabinetId,
      name,
      winery,
      vintage,
      type: rawType,
      sparkling: args.sparkling !== undefined ? !!args.sparkling : isSparklingType(rawType),
      bottleSize,
      region: typeof args.region === "string" ? args.region.trim() : "",
      country: typeof args.country === "string" ? args.country.trim() : "",
      grapeVariety: typeof args.grapeVariety === "string" ? args.grapeVariety.trim() : "",
      price: typeof args.price === "number" ? args.price : null,
      notes: typeof args.notes === "string" ? args.notes.trim() : "",
      row: resolvedRow,
      col: resolvedCol,
      depth: resolvedDepth,
      orientation: resolvedOrientation,
      tastingNotes: Prisma.JsonNull,
      aiRatings: Prisma.JsonNull,
    },
  });

  const loc = describeWineLocation(
    {
      cabinetId: created.cabinetId,
      row: created.row,
      col: created.col,
      depth: created.depth,
      orientation: (created.orientation as BottleOrientation | null) ?? null,
    },
    cabinets,
    walls
  );

  const payload = {
    bottleId: created.id,
    name: created.name,
    winery: created.winery,
    vintage: created.vintage,
    bottleSize: created.bottleSize,
    location: loc,
  };

  if (idemKey) {
    await saveIdempotentResponse(userId, idemKey, "MCP", "cellar_store_bottle", 201, payload);
  }

  return okResult(`Stored ${created.name} [${created.bottleSize}] at ${loc.fullText}.`, payload);
}

async function handleMoveBottle(
  userId: string,
  args: Record<string, unknown>
): Promise<McpToolResult> {
  const idemKey = typeof args.idempotencyKey === "string" ? args.idempotencyKey : undefined;
  if (idemKey) {
    const replay = await findIdempotentResponse(userId, idemKey, "MCP", "cellar_move_bottle");
    if (replay) {
      return okResult("Replayed previously completed move (idempotency hit).", {
        replayed: true,
        ...(replay.body as Record<string, unknown>),
      });
    }
  }

  const bottleId = typeof args.bottleId === "string" ? args.bottleId.trim() : "";
  if (!bottleId) return errResult("Field 'bottleId' is required.");

  const existing = await prisma.wine.findFirst({
    where: { id: bottleId, userId },
  });
  if (!existing) return errResult(`Bottle '${bottleId}' not found.`, { code: "NOT_FOUND" });

  // Stale-state check if caller passed expectedCurrentLocation
  const exp = args.expectedCurrentLocation as Record<string, unknown> | undefined;
  if (exp && typeof exp === "object") {
    if (
      (exp.cabinetId !== undefined && existing.cabinetId !== exp.cabinetId) ||
      (exp.row !== undefined && existing.row !== exp.row) ||
      (exp.col !== undefined && existing.col !== exp.col) ||
      (exp.depth !== undefined && existing.depth !== exp.depth)
    ) {
      return errResult(
        "Bottle location has changed since it was last read. Inspect the current state before retrying.",
        {
          code: "STALE_STATE",
          actualLocation: {
            cabinetId: existing.cabinetId,
            row: existing.row,
            col: existing.col,
            depth: existing.depth,
          },
        }
      );
    }
  }

  const { walls, cabinets } = await loadCellarContext(userId);
  const previousLocation = describeWineLocation(
    {
      cabinetId: existing.cabinetId,
      row: existing.row,
      col: existing.col,
      depth: existing.depth,
      orientation: (existing.orientation as BottleOrientation | null) ?? null,
    },
    cabinets,
    walls
  );

  if (args.unplace === true) {
    const updated = await prisma.wine.update({
      where: { id: bottleId },
      data: { cabinetId: null, row: null, col: null, depth: 0, orientation: null },
    });
    const payload = {
      bottleId: updated.id,
      previousLocation,
      newLocation: describeWineLocation(
        { cabinetId: null, row: null, col: null, depth: 0, orientation: null },
        cabinets,
        walls
      ),
    };
    if (idemKey) {
      await saveIdempotentResponse(userId, idemKey, "MCP", "cellar_move_bottle", 200, payload);
    }
    return okResult(`Unplaced ${existing.name} (was at ${previousLocation.fullText}).`, payload);
  }

  const targetCabinetId =
    typeof args.cabinetId === "string" ? args.cabinetId.trim() : "";
  const targetRow = typeof args.row === "number" ? args.row : null;
  const targetCol = typeof args.col === "number" ? args.col : null;
  const targetDepth = typeof args.depth === "number" ? args.depth : 0;

  if (!targetCabinetId || targetRow == null) {
    return errResult("Destination requires 'cabinetId' and 'row' (or unplace: true).");
  }

  const targetCab = cabinets.find((c) => c.id === targetCabinetId);
  if (!targetCab) return errResult(`Destination section '${targetCabinetId}' not found.`);

  const boundsErr = slotBoundsError(targetCab, targetRow, targetCol, targetDepth);
  if (boundsErr) return errResult(boundsErr, { code: "OUT_OF_BOUNDS" });

  const bottleSize = (existing.bottleSize || "standard") as BottleSize;
  const sr = targetCab.storageRows.find((s) => s.row === targetRow);
  const targetWall = walls.find((w) => w.id === targetCab.wallId);
  const shelfDesc = buildWallShelfMap(
    cabinets.filter((c) => c.wallId === targetCab.wallId),
    targetWall
  ).get(`${targetCab.id}:${targetRow}`);

  if (shelfDesc) {
    const fit = evaluateBottleFit(bottleSize, {
      isBulk: !!sr,
      maxSize: shelfDesc.maxSize,
      maxSizeExplicit: shelfDesc.maxSizeExplicit,
    });
    if (fit === "incompatible") {
      const alternatives = await findFreeAlternatives(userId, cabinets, walls, bottleSize, targetCab.id);
      return errResult(
        `A ${bottleSize} bottle does not fit shelf ${shelfDesc.shelfNumber} (max size: ${shelfDesc.maxSize}).`,
        { code: "INCOMPATIBLE_BOTTLE_SIZE", alternatives }
      );
    }
  }

  if (sr) {
    const used = await prisma.wine.count({
      where: { userId, cabinetId: targetCab.id, row: targetRow, id: { not: bottleId } },
    });
    if (used >= sr.capacity) {
      const alternatives = await findFreeAlternatives(userId, cabinets, walls, bottleSize, targetCab.id);
      return errResult(`Bulk bin '${sr.name}' is full (${used}/${sr.capacity}).`, {
        code: "BIN_FULL",
        alternatives,
      });
    }
  } else {
    if (targetCol == null) {
      return errResult("Slotted shelves require 'col' (0-indexed position from left).");
    }
    const occupant = await prisma.wine.findFirst({
      where: {
        userId,
        cabinetId: targetCab.id,
        row: targetRow,
        col: targetCol,
        depth: targetDepth,
        id: { not: bottleId },
      },
      select: { id: true, name: true, winery: true, vintage: true },
    });
    if (occupant) {
      const alternatives = await findFreeAlternatives(userId, cabinets, walls, bottleSize, targetCab.id);
      return errResult(
        `Destination slot is already occupied by ${occupant.name}.`,
        { code: "SLOT_OCCUPIED", occupant, alternatives }
      );
    }
  }

  // Orientation check on interleaved destination
  const sourceCab = existing.cabinetId
    ? cabinets.find((c) => c.id === existing.cabinetId)
    : undefined;
  const currentOrient = getEffectiveOrientation(
    {
      row: existing.row,
      col: existing.col,
      orientation: (existing.orientation as BottleOrientation | null) ?? null,
    },
    sourceCab
  ).orientation;
  const expectedDestOrient = !sr
    ? getExpectedOrientation(targetCab, targetRow, targetCol)
    : null;
  const requestedOrient: BottleOrientation | null | undefined =
    args.orientation === "base" || args.orientation === "neck"
      ? args.orientation
      : args.orientation === null
        ? null
        : undefined;

  if (
    expectedDestOrient &&
    currentOrient &&
    currentOrient !== expectedDestOrient &&
    requestedOrient === undefined &&
    args.confirmOrientationChange !== true
  ) {
    return errResult(
      `Destination expects ${orientationPhrase(expectedDestOrient)}, while the bottle currently has ${orientationPhrase(currentOrient)}. Confirm with the owner and pass orientation ('base'|'neck') or confirmOrientationChange: true.`,
      {
        code: "ORIENTATION_CONFIRMATION_REQUIRED",
        currentOrientation: currentOrient,
        expectedOrientation: expectedDestOrient,
      }
    );
  }

  const finalOrientation =
    requestedOrient !== undefined ? requestedOrient : null;

  const updated = await prisma.wine.update({
    where: { id: bottleId },
    data: {
      cabinetId: targetCab.id,
      row: targetRow,
      col: sr ? 0 : targetCol,
      depth: sr ? 0 : targetDepth,
      orientation: finalOrientation,
    },
  });

  // Verify saved state
  const verified = await prisma.wine.findFirst({ where: { id: updated.id, userId } });
  const newLocation = describeWineLocation(
    {
      cabinetId: verified?.cabinetId ?? null,
      row: verified?.row ?? null,
      col: verified?.col ?? null,
      depth: verified?.depth ?? 0,
      orientation: (verified?.orientation as BottleOrientation | null) ?? null,
    },
    cabinets,
    walls
  );

  const payload = {
    bottleId: updated.id,
    name: existing.name,
    previousLocation,
    newLocation,
  };

  if (idemKey) {
    await saveIdempotentResponse(userId, idemKey, "MCP", "cellar_move_bottle", 200, payload);
  }

  return okResult(`Moved ${existing.name} to ${newLocation.fullText}.`, payload);
}

async function handleConsumeBottle(
  userId: string,
  args: Record<string, unknown>
): Promise<McpToolResult> {
  const idemKey = typeof args.idempotencyKey === "string" ? args.idempotencyKey : undefined;
  if (idemKey) {
    const replay = await findIdempotentResponse(userId, idemKey, "MCP", "cellar_consume_bottle");
    if (replay) {
      return okResult("Replayed previously recorded consumption (idempotency hit).", {
        replayed: true,
        ...(replay.body as Record<string, unknown>),
      });
    }
  }

  const bottleId = typeof args.bottleId === "string" ? args.bottleId.trim() : "";
  if (!bottleId) return errResult("Field 'bottleId' is required.");

  const wine = await prisma.wine.findFirst({ where: { id: bottleId, userId } });
  if (!wine) return errResult(`Bottle '${bottleId}' not found.`, { code: "NOT_FOUND" });

  const exp = args.expectedCurrentLocation as Record<string, unknown> | undefined;
  if (exp && typeof exp === "object") {
    if (
      (exp.cabinetId !== undefined && wine.cabinetId !== exp.cabinetId) ||
      (exp.row !== undefined && wine.row !== exp.row) ||
      (exp.col !== undefined && wine.col !== exp.col)
    ) {
      return errResult(
        "Bottle location has changed since it was last read. Verify the bottle before consuming.",
        { code: "STALE_STATE" }
      );
    }
  }

  const { walls, cabinets } = await loadCellarContext(userId);
  const freedLocation = describeWineLocation(
    {
      cabinetId: wine.cabinetId,
      row: wine.row,
      col: wine.col,
      depth: wine.depth,
      orientation: (wine.orientation as BottleOrientation | null) ?? null,
    },
    cabinets,
    walls
  );

  const reason =
    typeof args.reason === "string" && args.reason.trim()
      ? args.reason.trim()
      : "drank";
  const rating =
    typeof args.rating === "number" && Number.isFinite(args.rating)
      ? args.rating
      : null;
  const notes = typeof args.notes === "string" ? args.notes : "";

  let historyRow: { id: string };
  try {
    const [createdHistory] = await prisma.$transaction([
      prisma.wineHistory.create({
        data: wineHistoryData(userId, wine, {
          reason,
          consumeRating: rating,
          consumeNotes: notes,
        }),
      }),
      prisma.wine.delete({ where: { id: bottleId } }),
    ]);
    historyRow = createdHistory;
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === "P2025") {
      return errResult(`Bottle '${bottleId}' was already consumed or removed.`, {
        code: "ALREADY_CONSUMED",
      });
    }
    throw err;
  }

  const payload = {
    consumed: true,
    bottleId,
    historyId: historyRow.id,
    name: wine.name,
    vintage: wine.vintage,
    bottleSize: wine.bottleSize,
    reason,
    freedLocation,
  };

  if (idemKey) {
    await saveIdempotentResponse(userId, idemKey, "MCP", "cellar_consume_bottle", 200, payload);
  }

  return okResult(
    `Recorded ${wine.vintage ? `${wine.vintage} ` : ""}${wine.name} [${wine.bottleSize}] as '${reason}' in history and freed ${freedLocation.fullText}.`,
    payload
  );
}

async function handleCreateWall(
  userId: string,
  args: Record<string, unknown>
): Promise<McpToolResult> {
  const dryRun = args.dryRun === true;
  const idemKey = typeof args.idempotencyKey === "string" ? args.idempotencyKey : undefined;
  if (!dryRun && idemKey) {
    const replay = await findIdempotentResponse(userId, idemKey, "MCP", "cellar_create_wall");
    if (replay) {
      return okResult("Replayed wall creation (idempotency hit).", {
        replayed: true,
        ...(replay.body as Record<string, unknown>),
      });
    }
  }
  const res = await createWallLayout(userId, args as unknown as WallCreatePayload, { dryRun });
  if (!res.ok) return errResult(res.error, { code: res.code, affectedBottles: res.affectedBottles });
  if (!dryRun && idemKey) {
    await saveIdempotentResponse(userId, idemKey, "MCP", "cellar_create_wall", res.status, res.data);
  }
  return okResult(
    dryRun ? "Dry-run preview ready." : "Wall created.",
    res.data as Record<string, unknown>
  );
}

async function handleUpdateWall(
  userId: string,
  args: Record<string, unknown>
): Promise<McpToolResult> {
  const wallId = typeof args.wallId === "string" ? args.wallId : "";
  const res = await updateWallLayout(userId, wallId, args as unknown as WallUpdatePayload, {
    dryRun: args.dryRun === true,
    expectedRevision: typeof args.expectedRevision === "number" ? args.expectedRevision : undefined,
  });
  if (!res.ok) {
    return errResult(res.error, {
      code: res.code,
      currentRevision: res.currentRevision,
    });
  }
  return okResult(
    args.dryRun === true ? "Dry-run preview ready." : "Wall updated.",
    res.data as Record<string, unknown>
  );
}

async function handleCreateSection(
  userId: string,
  args: Record<string, unknown>
): Promise<McpToolResult> {
  const wallId = typeof args.wallId === "string" ? args.wallId : "";
  const dryRun = args.dryRun === true;
  const idemKey = typeof args.idempotencyKey === "string" ? args.idempotencyKey : undefined;
  if (!dryRun && idemKey) {
    const replay = await findIdempotentResponse(userId, idemKey, "MCP", `cellar_create_section:${wallId}`);
    if (replay) {
      return okResult("Replayed section creation (idempotency hit).", {
        replayed: true,
        ...(replay.body as Record<string, unknown>),
      });
    }
  }
  const res = await createSectionLayout(userId, wallId, args as unknown as SectionCreatePayload, { dryRun });
  if (!res.ok) return errResult(res.error, { code: res.code });
  if (!dryRun && idemKey) {
    await saveIdempotentResponse(userId, idemKey, "MCP", `cellar_create_section:${wallId}`, res.status, res.data);
  }
  return okResult(
    dryRun ? "Dry-run preview ready." : "Section created.",
    res.data as Record<string, unknown>
  );
}

async function handleUpdateSection(
  userId: string,
  args: Record<string, unknown>
): Promise<McpToolResult> {
  const sectionId = typeof args.sectionId === "string" ? args.sectionId : "";
  const res = await updateSectionLayout(userId, sectionId, args as unknown as SectionUpdatePayload, {
    dryRun: args.dryRun === true,
    expectedRevision: typeof args.expectedRevision === "number" ? args.expectedRevision : undefined,
  });
  if (!res.ok) {
    return errResult(res.error, {
      code: res.code,
      affectedBottles: res.affectedBottles,
      currentRevision: res.currentRevision,
    });
  }
  return okResult(
    args.dryRun === true ? "Dry-run preview ready." : "Section updated.",
    res.data as Record<string, unknown>
  );
}

async function handleDeleteStorage(
  userId: string,
  args: Record<string, unknown>
): Promise<McpToolResult> {
  const targetType = args.targetType;
  const targetId = typeof args.targetId === "string" ? args.targetId : "";
  const opts = {
    dryRun: args.dryRun === true,
    expectedRevision: typeof args.expectedRevision === "number" ? args.expectedRevision : undefined,
  };
  const res =
    targetType === "wall"
      ? await deleteWallLayout(userId, targetId, opts)
      : targetType === "section"
        ? await deleteSectionLayout(userId, targetId, opts)
        : { ok: false as const, status: 400, error: "targetType must be 'wall' or 'section'." };
  if (!res.ok) {
    return errResult(res.error, {
      code: res.code,
      affectedBottles: res.affectedBottles,
      currentRevision: res.currentRevision,
    });
  }
  return okResult(
    opts.dryRun ? "Dry-run preview ready." : "Storage deleted.",
    res.data as Record<string, unknown>
  );
}
