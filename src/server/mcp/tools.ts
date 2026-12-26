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
import { WINE_TYPES } from "@/types/constants";
import { WINE_TEXT_LIMITS } from "@/lib/wine-text-limits";
import {
  AI_RATING_MAX,
  AI_RATING_MIN,
  aiRatingsEqual,
  mergeAiRatings,
  normalizeAiRatingsForRead,
  normalizeTastingNotesForRead,
  tagsEqual,
  validateAiRatingsInput,
  validateDrinkByInput,
  validatePurchaseDateInput,
  validateTagsInput,
  validateTastingNotesInput,
  type AiRatingsValidationResult,
} from "@/lib/wine-details";
import {
  assessDrinkWindow,
  validateDrinkWindowInput,
  type DrinkReadiness,
} from "@/lib/drink-window";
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
import {
  checkSlotPlacementAvailable,
  lockCabinetForUpdate,
  lockHistoryForUpdate,
  lockWineForUpdate,
  resolveBulkPlacementColInTx,
  sameWineWhere,
  slotBoundsError,
} from "@/server/wine-shared";
import { apiListImageUrl } from "@/lib/wine-image-ref";
import { resolveWineImageInput } from "@/server/wine-image-store";
import {
  parseRemovedAtInput,
  restoreBottleFromHistoryTx,
  wineHistoryData,
  type RestoreTxClient,
} from "@/server/wine-history-store";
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
  checkIdempotencyReplay,
  checkIdempotencyReplayInTx,
  hashIdempotentPayload,
  isUniqueConstraintError,
  recordIdempotencyInTx,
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

class McpTxAbort extends Error {
  constructor(
    public readonly messageText: string,
    public readonly code: string,
    public readonly details?: Record<string, unknown>
  ) {
    super(messageText);
  }
}

function stripIdempotencyKey(args: Record<string, unknown>): Record<string, unknown> {
  const rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (k !== "idempotencyKey") rest[k] = v;
  }
  return rest;
}

function matchesJsonType(value: unknown, expected: string): boolean {
  switch (expected) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "array":
      return Array.isArray(value);
    case "object":
      return value !== null && typeof value === "object" && !Array.isArray(value);
    default:
      return true;
  }
}

/**
 * Validate tool arguments against the tool's JSON Schema before dispatching
 * (Issue #7): rejects unknown fields (`additionalProperties: false`), wrong
 * primitive/union types (e.g. `dryRun: "true"`), invalid enums, and bounds.
 */
function validateAgainstSchema(
  schema: Record<string, unknown>,
  value: unknown,
  path: string = ""
): string | null {
  const label = path || "arguments";
  const schemaType = schema.type;
  if (schemaType !== undefined) {
    const allowed = Array.isArray(schemaType) ? (schemaType as string[]) : [schemaType as string];
    if (!allowed.some((t) => matchesJsonType(value, t))) {
      return `Invalid type for '${label}': expected ${allowed.join(" | ")}.`;
    }
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    return `Invalid value for '${label}': expected one of ${schema.enum.map((v) => JSON.stringify(v)).join(", ")}.`;
  }

  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      return `Value for '${label}' must be >= ${schema.minimum}.`;
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      return `Value for '${label}' must be <= ${schema.maximum}.`;
    }
  }

  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
    for (const reqKey of required) {
      if (obj[reqKey] === undefined) {
        return `Missing required parameter '${path ? `${path}.${reqKey}` : reqKey}'.`;
      }
    }
    const props = (schema.properties as Record<string, Record<string, unknown>> | undefined) ?? {};
    for (const [k, v] of Object.entries(obj)) {
      if (v === undefined) continue;
      const propSchema = props[k];
      if (!propSchema) {
        if (schema.additionalProperties === false) {
          return `Unknown parameter '${path ? `${path}.${k}` : k}'.`;
        }
        continue;
      }
      const err = validateAgainstSchema(propSchema, v, path ? `${path}.${k}` : k);
      if (err) return err;
    }
  }

  if (Array.isArray(value) && schema.items && typeof schema.items === "object") {
    for (let i = 0; i < value.length; i++) {
      const err = validateAgainstSchema(
        schema.items as Record<string, unknown>,
        value[i],
        `${label}[${i}]`
      );
      if (err) return err;
    }
  }

  return null;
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

// ── Shared MCP Schema Fragments ─────────────────────────────

const AI_RATINGS_INPUT_SCHEMA = {
  type: ["object", "null"],
  description:
    "Critic scores on the 100-point scale (50–100) keyed by rating_ws (Wine Spectator), rating_rp (Robert Parker / Wine Advocate), rating_jd (Jeb Dunnuck), and rating_ag (Antonio Galloni / Vinous). Never substitute 0–5 userRating. On cellar_update_bottle, omitted keys remain unchanged, setting a key to null clears only that score, and setting aiRatings to null clears all critic scores. Missing scores stay unknown.",
  properties: {
    rating_ws: {
      type: ["number", "null"],
      minimum: AI_RATING_MIN,
      maximum: AI_RATING_MAX,
      description: "Wine Spectator critic score (50–100), or null to clear only this score.",
    },
    rating_rp: {
      type: ["number", "null"],
      minimum: AI_RATING_MIN,
      maximum: AI_RATING_MAX,
      description: "Robert Parker / Wine Advocate critic score (50–100), or null to clear only this score.",
    },
    rating_jd: {
      type: ["number", "null"],
      minimum: AI_RATING_MIN,
      maximum: AI_RATING_MAX,
      description: "Jeb Dunnuck critic score (50–100), or null to clear only this score.",
    },
    rating_ag: {
      type: ["number", "null"],
      minimum: AI_RATING_MIN,
      maximum: AI_RATING_MAX,
      description: "Antonio Galloni / Vinous critic score (50–100), or null to clear only this score.",
    },
  },
  additionalProperties: false,
};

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
      "Search individual bottles by bottleId, wine metadata (name, winery, vintage, type, bottleSize, originCountry, originRegion), drinking readiness (readiness, maxEndYear, assessmentYear, sortBy), or physical location (wallName, zoneName, sectionName, shelfLabel, shelfNumber, placed). Returns complete structured bottle details matching the wine detail view — including exact physical location, purchase price, recorded retail estimate (distinct from purchase price and not a live quote), drinking-window readiness, description, foodPairings, alcohol, aiRatings, tastingNotes, purchaseDate, drinkBy, barcode, tags, personal notes, userRating, short imageUrl reference (without inline base64 payloads), updatedAt, and read-only aiEnrichedAt status — sorted before limiting. When bottleId is passed, also returns the matched record under 'bottle'.",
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
        bottleId: { type: "string", description: "Fetch one specific bottle by ID." },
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
        assessmentYear: {
          type: "integer",
          minimum: 1900,
          maximum: 2200,
          description: "Year to assess drinking windows against (defaults to current year).",
        },
        readiness: {
          type: "string",
          enum: ["drink-now", "approaching", "hold", "past-peak", "unknown"],
          description:
            "Filter by drinking readiness for assessmentYear. 'past-peak' is separately selectable from 'drink-now'; 'unknown' selects bottles with missing/invalid windows and no stored disposition.",
        },
        includeDispositionFallback: {
          type: "boolean",
          default: true,
          description:
            "When filtering by readiness, include bottles whose readiness comes from stored disposition fallback (default true). Set false to require a valid parsed drinking window.",
        },
        maxEndYear: {
          type: "integer",
          minimum: 1900,
          maximum: 2200,
          description:
            "End-year cutoff: match only bottles with a valid parsed drinking window whose end year is <= maxEndYear.",
        },
        sortBy: {
          type: "string",
          enum: ["added", "window_end"],
          description:
            "Order results before limiting. 'window_end' ranks earliest drinking window end year first (nulls last). Defaults to 'window_end' when readiness or maxEndYear is set, otherwise 'added'.",
        },
        limit: { type: "integer", minimum: 1, maximum: 200 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "cellar_find_history",
    title: "Search Consumption History and Tasting Notes",
    description:
      "Read-only search and lookup of the caller's WineHistory records, including tasting notes and ratings after stock reaches zero. Supports exact lookup by historyId (returned by cellar_consume_bottle) or filtering by wine, winery, vintage, reason, and UTC removal date range. Date boundaries are inclusive UTC: date-only YYYY-MM-DD expands to 00:00:00.000Z for removedAfter and 23:59:59.999Z for removedBefore; full ISO-8601 timestamps are applied inclusively as given. Ordered newest first with stable cursor pagination.",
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
        historyId: { type: "string", description: "Exact history entry ID (e.g. returned by cellar_consume_bottle)." },
        query: { type: "string", description: "Free-text search across wine identity and tasting notes." },
        name: { type: "string" },
        winery: { type: "string" },
        vintage: { type: "integer" },
        reason: {
          type: "string",
          description: "Filter by removal reason (e.g. 'drank', 'gifted', 'sold', 'broken', 'spoiled', 'other').",
        },
        removedAfter: {
          type: "string",
          description:
            "Inclusive UTC lower bound. YYYY-MM-DD means YYYY-MM-DDT00:00:00.000Z; full ISO-8601 timestamps (with Z or offset) are inclusive.",
        },
        removedBefore: {
          type: "string",
          description:
            "Inclusive UTC upper bound. YYYY-MM-DD means YYYY-MM-DDT23:59:59.999Z; full ISO-8601 timestamps (with Z or offset) are inclusive.",
        },
        limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
        cursor: {
          type: "string",
          description: "Opaque pagination cursor returned as nextCursor from a previous cellar_find_history call.",
        },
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
      "Add one bottle to the cellar (placed in a specific slot/bin or unplaced) with optional structured wine details and bottle photo. Checks existing wines to avoid accidental duplicates, validates occupancy, bottle-size fit, dates, critic scores, tags, text limits, and images before writing, and returns real free alternatives if the target slot is occupied. Put published flavour profiles in description (not notes), critic scores (50–100) in aiRatings (never userRating), and personal tasting impressions in tastingNotes. Supply a bottle photo via imageUrl (validated public HTTPS/HTTP image URL fetched & compressed server-side, raster data URL, or existing bottle image ref), imageDataUrl, or imageBase64 (+ optional imageMimeType) for local photos (JPEG, PNG, WebP, GIF, AVIF; max 5 MiB raw; SVG rejected). Never sets aiEnrichedAt. Requires inventory:write permission.",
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
        name: { type: "string", description: "Non-empty wine name (max 500 chars)." },
        winery: { type: ["string", "null"], description: "Winery/producer name (max 500 chars)." },
        vintage: { type: ["integer", "null"], minimum: 1900, maximum: 2099 },
        type: { type: "string", default: "red" },
        sparkling: { type: "boolean" },
        bottleSize: { type: "string", enum: ["half", "standard", "magnum", "large"], default: "standard" },
        region: { type: ["string", "null"], description: "Region of origin (max 500 chars)." },
        country: { type: ["string", "null"], description: "Country of origin (max 500 chars)." },
        grapeVariety: { type: ["string", "null"], description: "Grape variety (max 500 chars)." },
        price: { type: ["number", "null"], minimum: 0, description: "Purchase price paid (>= 0)." },
        retailPrice: { type: ["number", "null"], minimum: 0, description: "Recorded market/retail estimate (>= 0)." },
        drinkWindow: {
          type: ["string", "null"],
          description: "Drinking window ('YYYY' or 'YYYY-YYYY', start <= end; e.g. '2026-2034'). Distinct from drinkBy.",
        },
        disposition: {
          type: ["string", "null"],
          description: "Stored disposition ('D', 'H', or 'P'). Distinct from drinkBy.",
        },
        purchaseDate: {
          type: ["string", "null"],
          description: "Date-only purchase date in 'YYYY-MM-DD' format (e.g. '2026-03-15'), preserved verbatim across time zones.",
        },
        drinkBy: {
          type: ["string", "null"],
          description: "Recommended drink-by date in 'YYYY' (e.g. '2032') or date-only 'YYYY-MM-DD' (e.g. '2032-12-31') format. Kept distinct from drinkWindow and disposition.",
        },
        description: {
          type: ["string", "null"],
          description: "Published wine/flavour description (max 20,000 chars). Do not put personal bottle comments here.",
        },
        foodPairings: {
          type: ["string", "null"],
          description: "Recommended food pairings text (max 20,000 chars, e.g. 'Roast lamb, aged Manchego').",
        },
        alcohol: {
          type: ["string", "null"],
          description: "Alcohol by volume (ABV) text (max 500 chars, e.g. '13.5%').",
        },
        aiRatings: AI_RATINGS_INPUT_SCHEMA,
        tastingNotes: {
          type: ["string", "null"],
          description: "Explicitly supplied personal tasting notes in free-text format (max 20,000 chars). Separate from notes, description, and consumption history.",
        },
        barcode: {
          type: ["string", "null"],
          description: "Bottle barcode as text, preserving leading zeroes (max 500 chars, e.g. '0012345678905').",
        },
        tags: {
          type: ["array", "null"],
          items: { type: "string" },
          description: "Custom tag list (max 50 non-empty tags, max 60 chars each, e.g. ['Cellar Favorite', 'Gift']).",
        },
        notes: {
          type: ["string", "null"],
          description: "Personal bottle comments (max 20,000 chars). Keep published research out of notes.",
        },
        imageUrl: {
          type: ["string", "null"],
          description:
            "Optional bottle photo: validated public HTTPS/HTTP image URL (fetched & compressed server-side), raster data URL ('data:image/<jpeg|png|webp|gif|avif>;base64,...') for a local photo, or an existing bottle image ref. Max 5 MiB raw; SVG rejected.",
        },
        imageDataUrl: {
          type: ["string", "null"],
          description:
            "Optional local photo as raster data URL ('data:image/<jpeg|png|webp|gif|avif>;base64,...', max 5 MiB raw). Mutually exclusive with imageUrl and imageBase64.",
        },
        imageBase64: {
          type: ["string", "null"],
          description:
            "Optional local photo as raw base64-encoded raster bytes (JPEG, PNG, WebP, GIF, or AVIF; max 5 MiB raw) without a data-URL prefix. Mutually exclusive with imageUrl and imageDataUrl.",
        },
        imageMimeType: {
          type: ["string", "null"],
          description:
            "Optional MIME type hint when passing imageBase64 (e.g. 'image/jpeg', 'image/png', 'image/webp').",
        },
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
    name: "cellar_update_bottle",
    title: "Correct Details on One Existing Bottle",
    description:
      "Patch descriptive details, drinking window, recorded retail estimate, critic scores, tasting notes, dates, barcode, tags, or bottle photo on ONE specific bottle by bottleId without replacing, moving, altering orientation, propagating to matching sibling copies, creating history, or setting aiEnrichedAt. Omitted fields stay unchanged (including personal notes, userRating, purchase price, retail estimate, and tastingNotes). Never automatically parses or deletes existing notes; pass notes explicitly only to update or restore known comment text. To clear optional text/date/image fields (winery, country, region, grapeVariety, description, foodPairings, alcohol, notes, tastingNotes, purchaseDate, drinkBy, barcode, drinkWindow, disposition, imageUrl/imageDataUrl/imageBase64), pass null or empty string \"\". To clear optional numeric fields (vintage, price, retailPrice), pass null. For tags, passing an array replaces the list; passing [] or null clears all tags. For aiRatings, pass an object with any subset of rating_ws/rating_rp/rating_jd/rating_ag (50–100) to update or null individual keys without losing other scores, or pass aiRatings: null to clear all critic scores (never substitute userRating). For local photos, supply imageDataUrl or imageBase64 (+ optional imageMimeType), or use REST PUT /api/v1/wines/:id/image. Pass expectedUpdatedAt or expectedCurrentLocation to reject stale edits atomically without partial writes. Requires inventory:write permission.",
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
        bottleId: { type: "string", description: "Exact bottle ID to patch." },
        name: { type: "string", description: "Non-empty wine name (max 500 chars; cannot be cleared)." },
        winery: { type: ["string", "null"], description: "Winery/producer name (max 500 chars). Pass null or \"\" to clear." },
        vintage: {
          type: ["integer", "null"],
          minimum: 1900,
          maximum: 2099,
          description: "4-digit vintage year (1900-2099). Pass null to clear (NV).",
        },
        type: {
          type: "string",
          description:
            "Wine colour/type (red, white, rosé, orange, green, dessert, fortified, sparkling).",
        },
        sparkling: { type: "boolean", description: "Whether the wine is sparkling (orthogonal to colour)." },
        country: { type: ["string", "null"], description: "Country of origin (max 500 chars). Pass null or \"\" to clear." },
        region: { type: ["string", "null"], description: "Region of origin (max 500 chars). Pass null or \"\" to clear." },
        grapeVariety: { type: ["string", "null"], description: "Grape variety (max 500 chars). Pass null or \"\" to clear." },
        price: {
          type: ["number", "null"],
          minimum: 0,
          description: "Purchase price paid for this bottle (>= 0). Pass null to clear; 0 is distinct from unknown. Does not alter retailPrice.",
        },
        retailPrice: {
          type: ["number", "null"],
          minimum: 0,
          description: "Recorded market/retail estimate (>= 0, not a live quote). Pass null to clear; 0 is distinct from unknown. Does not alter purchase price.",
        },
        description: {
          type: ["string", "null"],
          description: "Published wine/flavour description (max 20,000 chars). Keep personal comments in notes. Pass null or \"\" to clear.",
        },
        foodPairings: {
          type: ["string", "null"],
          description: "Recommended food pairings text (max 20,000 chars, e.g. 'Roast lamb, aged Manchego'). Pass null or \"\" to clear.",
        },
        alcohol: {
          type: ["string", "null"],
          description: "ABV text (max 500 chars, e.g. '13.5%'). Pass null or \"\" to clear.",
        },
        aiRatings: AI_RATINGS_INPUT_SCHEMA,
        tastingNotes: {
          type: ["string", "null"],
          description: "Explicitly supplied personal tasting notes in free-text format (max 20,000 chars). Separate from notes, description, and consumption history. Pass null or \"\" to clear.",
        },
        purchaseDate: {
          type: ["string", "null"],
          description: "Date-only purchase date in 'YYYY-MM-DD' format (e.g. '2026-03-15'), preserved verbatim across time zones. Pass null or \"\" to clear.",
        },
        drinkBy: {
          type: ["string", "null"],
          description: "Recommended drink-by date in 'YYYY' (e.g. '2032') or date-only 'YYYY-MM-DD' (e.g. '2032-12-31') format. Distinct from drinkWindow and disposition. Pass null or \"\" to clear.",
        },
        barcode: {
          type: ["string", "null"],
          description: "Bottle barcode as text, preserving leading zeroes (max 500 chars, e.g. '0012345678905'). Pass null or \"\" to clear.",
        },
        tags: {
          type: ["array", "null"],
          items: { type: "string" },
          description: "Replaces the bottle's tag list (max 50 non-empty tags, max 60 chars each). Pass [] or null to clear all tags; omit to leave unchanged.",
        },
        notes: {
          type: ["string", "null"],
          description: "Personal bottle comments (max 20,000 chars). Omit to preserve unchanged; pass null or \"\" to clear, or pass exact comment text to restore.",
        },
        drinkWindow: {
          type: ["string", "null"],
          description: "Drinking window ('YYYY' or 'YYYY-YYYY', start <= end). Distinct from drinkBy. Pass null or \"\" to clear.",
        },
        disposition: {
          type: ["string", "null"],
          description: "Stored disposition ('D', 'H', or 'P'). Distinct from drinkBy. Pass null or \"\" to clear.",
        },
        imageUrl: {
          type: ["string", "null"],
          description:
            "Bottle photo to store: validated public HTTPS/HTTP image URL (fetched & compressed server-side), raster data URL ('data:image/<jpeg|png|webp|gif|avif>;base64,...') for a local photo, or existing bottle image ref. Max 5 MiB raw; SVG rejected. Pass null or \"\" to clear.",
        },
        imageDataUrl: {
          type: ["string", "null"],
          description:
            "Local photo as raster data URL ('data:image/<jpeg|png|webp|gif|avif>;base64,...', max 5 MiB raw). Pass null or \"\" to clear. Mutually exclusive with imageUrl and imageBase64.",
        },
        imageBase64: {
          type: ["string", "null"],
          description:
            "Local photo as raw base64-encoded raster bytes (JPEG, PNG, WebP, GIF, or AVIF; max 5 MiB raw) without a data-URL prefix. Pass null or \"\" to clear. Mutually exclusive with imageUrl and imageDataUrl.",
        },
        imageMimeType: {
          type: ["string", "null"],
          description:
            "Optional MIME type hint when passing imageBase64 (e.g. 'image/jpeg', 'image/png', 'image/webp').",
        },
        expectedUpdatedAt: {
          type: "string",
          description: "ISO-8601 updatedAt timestamp from a prior read to reject stale edits without partial changes.",
        },
        expectedCurrentLocation: {
          type: "object",
          properties: {
            cabinetId: { type: ["string", "null"] },
            row: { type: ["integer", "null"] },
            col: { type: ["integer", "null"] },
            depth: { type: "integer" },
          },
          additionalProperties: false,
        },
        idempotencyKey: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "cellar_set_bottle_image",
    title: "Store or Clear a Wine Label Image",
    description:
      "Store, replace, or clear a label image on a specific bottle by bottleId (and optionally all matching sibling copies of the same wine when applyToMatchingBottles is true). Accepts a public http(s) image URL (downloaded, validated, and compressed server-side), a raster data URL, raw base64 bytes, or clear: true. Requires inventory:write permission.",
    requiredScope: "inventory:write",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      required: ["bottleId"],
      properties: {
        bottleId: { type: "string", description: "Exact bottle ID to update." },
        imageUrl: {
          type: ["string", "null"],
          description:
            "Public http(s) image URL (downloaded & stored server-side), raster data URL, or existing bottle image ref. Pass null or \"\" to clear.",
        },
        imageDataUrl: {
          type: ["string", "null"],
          description:
            "Raster data URL ('data:image/<jpeg|png|webp|gif|avif>;base64,...'). Pass null or \"\" to clear. Mutually exclusive with imageUrl and imageBase64.",
        },
        imageBase64: {
          type: ["string", "null"],
          description:
            "Raw base64-encoded raster image without a data-URL prefix. Pass null or \"\" to clear. Mutually exclusive with imageUrl and imageDataUrl.",
        },
        imageMimeType: {
          type: ["string", "null"],
          description:
            "Optional MIME type hint when passing imageBase64 (e.g. 'image/jpeg', 'image/png', 'image/webp').",
        },
        clear: {
          type: "boolean",
          default: false,
          description: "Set true to clear the stored image (cannot be combined with a non-empty image source).",
        },
        applyToMatchingBottles: {
          type: "boolean",
          default: false,
          description:
            "When true, also applies the stored/cleared image to all other bottles of the same wine (matching name, winery, and vintage). Defaults to false (single bottle only).",
        },
        expectedUpdatedAt: {
          type: "string",
          description: "ISO-8601 updatedAt timestamp from a prior read to reject stale edits.",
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
          additionalProperties: false,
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
      "Record one specific bottle (by bottleId) as consumed/removed once in WineHistory, freeing its slot while leaving all other copies untouched. Optionally accepts consumedAt (YYYY-MM-DD or full ISO-8601 timestamp with timezone) to backdate a past drinking/removal; future dates are rejected. Requires inventory:write permission.",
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
        consumedAt: {
          type: ["string", "null"],
          description:
            "Optional past date/time for backdating (YYYY-MM-DD or full ISO-8601 timestamp with timezone, e.g. '2026-12-19' or '2026-12-19T20:00:00Z'). Defaults to now; future dates are rejected.",
        },
        expectedCurrentLocation: {
          type: "object",
          properties: {
            cabinetId: { type: ["string", "null"] },
            row: { type: ["integer", "null"] },
            col: { type: ["integer", "null"] },
            depth: { type: "integer" },
          },
          additionalProperties: false,
        },
        idempotencyKey: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "cellar_restore_bottle",
    title: "Restore a Consumed Bottle from History",
    description:
      "Undo an accidental removal by atomically restoring one exact WineHistory entry (by historyId) back into inventory and removing that history entry. Preserves recorded details (drinking window, prices, bottle size when recorded) and leaves sibling bottles and unrelated history entries untouched. Only reuses the former slot when it was recorded and is still free and compatible; otherwise restores as unplaced and never displaces another bottle. Reports missing snapshot fields on older entries rather than guessing. Requires inventory:write permission.",
    requiredScope: "inventory:write",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      required: ["historyId"],
      properties: {
        historyId: {
          type: "string",
          description: "Exact history entry ID to restore (e.g. returned by cellar_consume_bottle or cellar_find_history).",
        },
        restoreToOriginalSlot: {
          type: "boolean",
          default: true,
          description:
            "When true (default), place back into the recorded former slot only if confirmed free and compatible; otherwise default to unplaced. Set false to always restore as unplaced.",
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
        storageRows: {
          type: "array",
          items: {
            type: "object",
            required: ["row", "type", "capacity"],
            properties: {
              row: { type: "integer", minimum: 0 },
              name: { type: "string" },
              type: { type: "string", enum: ["bulk", "box"] },
              capacity: { type: "integer", minimum: 1, maximum: 500 },
              boxes: { type: "array", items: { type: "integer", minimum: 1 } },
            },
            additionalProperties: false,
          },
        },
        shelves: {
          type: "array",
          items: {
            type: "object",
            required: ["rowIndex"],
            properties: {
              rowIndex: { type: "integer", minimum: 0 },
              label: { type: ["string", "null"] },
              layer: { type: ["string", "null"] },
              stackedWithPrev: { type: "boolean" },
              cols: { type: ["integer", "null"], minimum: 1, maximum: 20 },
              depth: { type: ["integer", "null"], minimum: 1, maximum: 6 },
              maxSize: { type: "string", enum: ["half", "standard", "magnum", "large"] },
              interleaved: { type: "boolean" },
              leftOrientation: { type: "string", enum: ["base", "neck"] },
            },
            additionalProperties: false,
          },
        },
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

  const schemaErr = validateAgainstSchema(def.inputSchema, args);
  if (schemaErr) {
    return errResult(schemaErr, { code: "INVALID_ARGUMENTS" });
  }

  switch (toolName) {
    case "cellar_capabilities":
      return handleCapabilities(user);
    case "cellar_find_bottles":
      return handleFindBottles(user.id, args);
    case "cellar_find_history":
      return handleFindHistory(user.id, args);
    case "cellar_get_layout":
      return handleGetLayout(user.id, args);
    case "cellar_find_space":
      return handleFindSpace(user.id, args);
    case "cellar_store_bottle":
      return handleStoreBottle(user.id, args);
    case "cellar_update_bottle":
      return handleUpdateBottle(user.id, args);
    case "cellar_set_bottle_image":
      return handleSetBottleImage(user.id, args);
    case "cellar_move_bottle":
      return handleMoveBottle(user.id, args);
    case "cellar_consume_bottle":
      return handleConsumeBottle(user.id, args);
    case "cellar_restore_bottle":
      return handleRestoreBottle(user.id, args);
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

interface McpBottleSource {
  id: string;
  name: string;
  winery: string;
  vintage: number | null;
  type: string;
  sparkling: boolean;
  bottleSize?: string | null;
  region: string;
  country: string;
  grapeVariety: string;
  barcode?: string | null;
  userRating: number | null;
  imageUrl?: string | null;
  price?: number | null;
  retailPrice?: number | null;
  retailPriceUpdatedAt?: Date | string | null;
  purchaseDate?: string | null;
  drinkBy?: string | null;
  notes?: string | null;
  description?: string | null;
  foodPairings?: string | null;
  alcohol?: string | null;
  tastingNotes?: unknown;
  aiRatings?: unknown;
  tags?: string[] | null;
  disposition: string;
  drinkWindow: string;
  aiEnrichedAt?: Date | string | null;
  updatedAt?: Date | string | null;
}

function toIsoOrNull(v: Date | string | null | undefined): string | null {
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "string" && v.trim()) return v;
  return null;
}

function formatMcpBottle(
  w: McpBottleSource,
  loc: ReturnType<typeof describeWineLocation>,
  assessmentYear: number
) {
  const assessment = assessDrinkWindow(
    { drinkWindow: w.drinkWindow, disposition: w.disposition },
    assessmentYear
  );
  const price = w.price ?? null;
  const retailPrice = w.retailPrice ?? null;
  const valuationDate =
    retailPrice !== null ? toIsoOrNull(w.retailPriceUpdatedAt) : null;

  return {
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
    barcode: w.barcode ?? "",
    userRating: w.userRating,
    hasImage: Boolean(w.imageUrl),
    imageUrl: apiListImageUrl(w.id, w.imageUrl),
    price,
    retailPrice,
    valuation: {
      retailPrice,
      currency: retailPrice !== null ? "USD" : null,
      valuationDate,
      isLiveQuote: false,
    },
    purchaseDate: w.purchaseDate ?? "",
    drinkBy: w.drinkBy ?? "",
    description: w.description ?? "",
    foodPairings: w.foodPairings ?? "",
    alcohol: w.alcohol ?? "",
    aiRatings: normalizeAiRatingsForRead(w.aiRatings),
    tastingNotes: normalizeTastingNotesForRead(w.tastingNotes),
    tags: Array.isArray(w.tags) ? w.tags : [],
    notes: w.notes ?? "",
    disposition: w.disposition ?? "",
    drinkWindow: w.drinkWindow ?? "",
    drinkWindowStart: assessment.startYear,
    drinkWindowEnd: assessment.endYear,
    windowStatus: assessment.windowStatus,
    assessmentYear: assessment.assessmentYear,
    readiness: assessment.readiness,
    readinessSource: assessment.readinessSource,
    effectiveDisposition: assessment.effectiveDisposition,
    location: loc,
    aiEnrichedAt: toIsoOrNull(w.aiEnrichedAt),
    updatedAt: toIsoOrNull(w.updatedAt),
  };
}

function validateWineType(raw: string): { ok: true; value: string } | { ok: false; error: string } {
  const normalized = raw.trim().toLowerCase();
  if (!(WINE_TYPES as readonly string[]).includes(normalized)) {
    return {
      ok: false,
      error: `Invalid wine type '${raw}'. Expected one of: ${WINE_TYPES.join(", ")}.`,
    };
  }
  return { ok: true, value: normalized };
}

function validateDisposition(
  raw: string | null | undefined
): { ok: true; value: string } | { ok: false; error: string } {
  if (raw === null || raw === undefined) return { ok: true, value: "" };
  const normalized = raw.trim().toUpperCase();
  if (normalized === "" || normalized === "D" || normalized === "H" || normalized === "P") {
    return { ok: true, value: normalized };
  }
  return {
    ok: false,
    error: `Invalid disposition '${raw}'. Expected 'D', 'H', 'P', or empty/null to clear.`,
  };
}

function parseHistoryDateBoundary(
  raw: string,
  mode: "start" | "end"
): { ok: true; date: Date; normalized: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  const dateOnly = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    const candidate = new Date(
      mode === "start"
        ? Date.UTC(year, month - 1, day, 0, 0, 0, 0)
        : Date.UTC(year, month - 1, day, 23, 59, 59, 999)
    );
    if (
      candidate.getUTCFullYear() !== year ||
      candidate.getUTCMonth() !== month - 1 ||
      candidate.getUTCDate() !== day
    ) {
      return { ok: false, error: `Invalid calendar date '${raw}'.` };
    }
    return { ok: true, date: candidate, normalized: candidate.toISOString() };
  }

  // Require an explicit timezone indicator (Z or ±HH:MM) for full ISO timestamps
  // so UTC date boundaries are unambiguous across servers and clients.
  const isoMatch = trimmed.match(
    /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/
  );
  if (!isoMatch) {
    return {
      ok: false,
      error: `Invalid date '${raw}'. Expected YYYY-MM-DD (UTC day) or full ISO-8601 timestamp with timezone (e.g. 2026-01-15T12:00:00Z).`,
    };
  }
  const isoYear = Number(isoMatch[1]);
  const isoMonth = Number(isoMatch[2]);
  const isoDay = Number(isoMatch[3]);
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
    return { ok: false, error: `Invalid date '${raw}'.` };
  }
  return { ok: true, date: parsed, normalized: parsed.toISOString() };
}

function encodeHistoryCursor(removedAt: Date, id: string): string {
  return Buffer.from(
    JSON.stringify({ r: removedAt.toISOString(), i: id }),
    "utf8"
  ).toString("base64url");
}

function decodeHistoryCursor(
  raw: string
): { ok: true; removedAt: Date; id: string } | { ok: false; error: string } {
  try {
    const decoded = JSON.parse(
      Buffer.from(raw, "base64url").toString("utf8")
    ) as { r?: unknown; i?: unknown };
    if (typeof decoded?.r !== "string" || typeof decoded?.i !== "string" || !decoded.i.trim()) {
      return { ok: false, error: "Invalid pagination cursor." };
    }
    const d = new Date(decoded.r);
    if (Number.isNaN(d.getTime())) {
      return { ok: false, error: "Invalid pagination cursor." };
    }
    return { ok: true, removedAt: d, id: decoded.i };
  } catch {
    return { ok: false, error: "Invalid pagination cursor." };
  }
}

async function handleFindBottles(
  userId: string,
  args: Record<string, unknown>
): Promise<McpToolResult> {
  const bottleIdFilter =
    typeof args.bottleId === "string" ? args.bottleId.trim() : "";

  const [{ walls, cabinets }, rawWines] = await Promise.all([
    loadCellarContext(userId),
    prisma.wine.findMany({
      where: {
        userId,
        ...(bottleIdFilter ? { id: bottleIdFilter } : {}),
      },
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
        barcode: true,
        userRating: true,
        imageUrl: true,
        price: true,
        retailPrice: true,
        retailPriceUpdatedAt: true,
        purchaseDate: true,
        drinkBy: true,
        description: true,
        foodPairings: true,
        alcohol: true,
        tastingNotes: true,
        aiRatings: true,
        disposition: true,
        drinkWindow: true,
        notes: true,
        tags: true,
        cabinetId: true,
        row: true,
        col: true,
        depth: true,
        orientation: true,
        aiEnrichedAt: true,
        updatedAt: true,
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
  const assessmentYear =
    typeof args.assessmentYear === "number"
      ? args.assessmentYear
      : new Date().getFullYear();
  const readinessFilter =
    typeof args.readiness === "string"
      ? (args.readiness as DrinkReadiness)
      : undefined;
  const includeDispositionFallback = args.includeDispositionFallback !== false;
  const maxEndYear =
    typeof args.maxEndYear === "number" ? args.maxEndYear : undefined;
  const sortBy: "added" | "window_end" =
    args.sortBy === "window_end" || args.sortBy === "added"
      ? args.sortBy
      : readinessFilter !== undefined || maxEndYear !== undefined
        ? "window_end"
        : "added";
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
      const formatted = formatMcpBottle(w, loc, assessmentYear);
      return { w, loc, formatted };
    })
    .filter(({ w, loc, formatted }) => {
      if (bottleIdFilter && w.id !== bottleIdFilter) return false;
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

      // Drinking-window filters (#26)
      if (readinessFilter !== undefined) {
        if (formatted.readiness !== readinessFilter) return false;
        if (!includeDispositionFallback && formatted.readinessSource === "disposition_fallback") {
          return false;
        }
      }
      if (maxEndYear !== undefined) {
        if (formatted.drinkWindowEnd === null || formatted.drinkWindowEnd > maxEndYear) {
          return false;
        }
      }

      if (query) {
        const hay = [
          w.name,
          w.winery,
          w.vintage?.toString() ?? "",
          w.region,
          w.country,
          w.grapeVariety,
          w.barcode ?? "",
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

  // Sort BEFORE limiting so urgent bottles nearing the end of their drinking
  // window are never dropped by a pre-sort subset cap (#26).
  if (sortBy === "window_end") {
    matches.sort((a, b) => {
      const aEnd = a.formatted.drinkWindowEnd;
      const bEnd = b.formatted.drinkWindowEnd;
      if (aEnd !== null && bEnd === null) return -1;
      if (aEnd === null && bEnd !== null) return 1;
      if (aEnd !== null && bEnd !== null && aEnd !== bEnd) return aEnd - bEnd;

      const aStart = a.formatted.drinkWindowStart;
      const bStart = b.formatted.drinkWindowStart;
      if (aStart !== null && bStart !== null && aStart !== bStart) return aStart - bStart;

      const aVintage = a.formatted.vintage;
      const bVintage = b.formatted.vintage;
      if (aVintage !== null && bVintage === null) return -1;
      if (aVintage === null && bVintage !== null) return 1;
      if (aVintage !== null && bVintage !== null && aVintage !== bVintage) {
        return aVintage - bVintage;
      }

      return a.formatted.bottleId.localeCompare(b.formatted.bottleId);
    });
  }

  const sliced = matches.slice(0, limit).map(({ formatted }) => formatted);

  const lines = sliced.map((b) => {
    const windowTag = b.drinkWindow
      ? ` {${b.drinkWindow}: ${b.readiness}}`
      : b.readinessSource === "disposition_fallback"
        ? ` {fallback: ${b.readiness}}`
        : "";
    return `- ${b.vintage ? `${b.vintage} ` : ""}${b.name}${b.winery ? ` (${b.winery})` : ""} [${b.bottleSize}]${windowTag} → ${b.location.fullText} (id: ${b.bottleId})`;
  });

  return okResult(
    sliced.length > 0
      ? `Found ${matches.length} bottle(s):\n${lines.join("\n")}`
      : "No matching bottles found.",
    {
      assessmentYear,
      sortBy,
      totalMatches: matches.length,
      returned: sliced.length,
      bottles: sliced,
      ...(bottleIdFilter ? { bottle: sliced[0] ?? null } : {}),
    }
  );
}

async function handleFindHistory(
  userId: string,
  args: Record<string, unknown>
): Promise<McpToolResult> {
  const historyIdFilter =
    typeof args.historyId === "string" ? args.historyId.trim() : "";
  const str = (k: string) =>
    typeof args[k] === "string" ? (args[k] as string).trim() : "";
  const query = str("query").toLowerCase();
  const nameFilter = str("name").toLowerCase();
  const wineryFilter = str("winery").toLowerCase();
  const reasonFilter = str("reason").toLowerCase();
  const vintageFilter =
    typeof args.vintage === "number" ? args.vintage : undefined;
  const limit = Math.min(
    Math.max(typeof args.limit === "number" ? args.limit : 50, 1),
    200
  );

  let removedAfterDate: Date | null = null;
  let removedAfterNorm: string | null = null;
  if (typeof args.removedAfter === "string" && args.removedAfter.trim()) {
    const parsed = parseHistoryDateBoundary(args.removedAfter, "start");
    if (!parsed.ok) {
      return errResult(parsed.error, { code: "INVALID_ARGUMENTS" });
    }
    removedAfterDate = parsed.date;
    removedAfterNorm = parsed.normalized;
  }

  let removedBeforeDate: Date | null = null;
  let removedBeforeNorm: string | null = null;
  if (typeof args.removedBefore === "string" && args.removedBefore.trim()) {
    const parsed = parseHistoryDateBoundary(args.removedBefore, "end");
    if (!parsed.ok) {
      return errResult(parsed.error, { code: "INVALID_ARGUMENTS" });
    }
    removedBeforeDate = parsed.date;
    removedBeforeNorm = parsed.normalized;
  }

  if (removedAfterDate && removedBeforeDate && removedAfterDate > removedBeforeDate) {
    return errResult(
      `'removedAfter' (${removedAfterNorm}) must be on or before 'removedBefore' (${removedBeforeNorm}).`,
      { code: "INVALID_ARGUMENTS" }
    );
  }

  let cursorParsed: { removedAt: Date; id: string } | null = null;
  if (typeof args.cursor === "string" && args.cursor.trim()) {
    const dec = decodeHistoryCursor(args.cursor.trim());
    if (!dec.ok) {
      return errResult(dec.error, { code: "INVALID_ARGUMENTS" });
    }
    cursorParsed = { removedAt: dec.removedAt, id: dec.id };
  }

  const whereAnd: Prisma.WineHistoryWhereInput[] = [];
  if (historyIdFilter) whereAnd.push({ id: historyIdFilter });
  if (vintageFilter !== undefined) whereAnd.push({ vintage: vintageFilter });
  if (reasonFilter) {
    whereAnd.push({ reason: { equals: reasonFilter, mode: "insensitive" } });
  }
  if (nameFilter) {
    whereAnd.push({ name: { contains: nameFilter, mode: "insensitive" } });
  }
  if (wineryFilter) {
    whereAnd.push({ winery: { contains: wineryFilter, mode: "insensitive" } });
  }
  if (removedAfterDate || removedBeforeDate) {
    whereAnd.push({
      removedAt: {
        ...(removedAfterDate ? { gte: removedAfterDate } : {}),
        ...(removedBeforeDate ? { lte: removedBeforeDate } : {}),
      },
    });
  }
  if (query) {
    const tokens = query.split(/\s+/).filter(Boolean);
    for (const token of tokens) {
      const asInt = /^\d{4}$/.test(token) ? Number(token) : null;
      whereAnd.push({
        OR: [
          { name: { contains: token, mode: "insensitive" } },
          { winery: { contains: token, mode: "insensitive" } },
          { region: { contains: token, mode: "insensitive" } },
          { country: { contains: token, mode: "insensitive" } },
          { grapeVariety: { contains: token, mode: "insensitive" } },
          { consumeNotes: { contains: token, mode: "insensitive" } },
          { description: { contains: token, mode: "insensitive" } },
          ...(asInt !== null ? [{ vintage: asInt }] : []),
        ],
      });
    }
  }

  const baseWhere: Prisma.WineHistoryWhereInput = {
    userId,
    ...(whereAnd.length > 0 ? { AND: whereAnd } : {}),
  };

  const pagedWhere: Prisma.WineHistoryWhereInput = cursorParsed
    ? {
        userId,
        AND: [
          ...whereAnd,
          {
            OR: [
              { removedAt: { lt: cursorParsed.removedAt } },
              {
                AND: [
                  { removedAt: cursorParsed.removedAt },
                  { id: { lt: cursorParsed.id } },
                ],
              },
            ],
          },
        ],
      }
    : baseWhere;

  const [rows, totalMatches] = await Promise.all([
    prisma.wineHistory.findMany({
      where: pagedWhere,
      orderBy: [{ removedAt: "desc" }, { id: "desc" }],
      take: limit + 1,
      select: {
        id: true,
        originalId: true,
        name: true,
        winery: true,
        vintage: true,
        type: true,
        sparkling: true,
        bottleSize: true,
        region: true,
        country: true,
        grapeVariety: true,
        rating: true,
        consumeRating: true,
        consumeNotes: true,
        notes: true,
        price: true,
        retailPrice: true,
        description: true,
        foodPairings: true,
        alcohol: true,
        disposition: true,
        drinkWindow: true,
        addedAt: true,
        removedAt: true,
        reason: true,
      },
    }),
    typeof prisma.wineHistory.count === "function"
      ? prisma.wineHistory.count({ where: baseWhere })
      : Promise.resolve(null),
  ]);

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const lastRow = pageRows[pageRows.length - 1];
  const nextCursor =
    hasMore && lastRow ? encodeHistoryCursor(lastRow.removedAt, lastRow.id) : null;

  const entries = pageRows.map((h) => ({
    historyId: h.id,
    originalBottleId: h.originalId ?? null,
    name: h.name,
    winery: h.winery,
    vintage: h.vintage ?? null,
    type: h.type,
    sparkling: h.sparkling ?? null,
    bottleSize: h.bottleSize ?? null,
    region: h.region,
    country: h.country,
    grapeVariety: h.grapeVariety,
    reason: h.reason,
    removedAt: h.removedAt.toISOString(),
    addedAt: h.addedAt ? h.addedAt.toISOString() : null,
    // Tasting rating & notes at removal — kept distinct from wine-level rating & description
    consumeRating: h.consumeRating ?? null,
    consumeNotes: h.consumeNotes ?? "",
    // Wine-level rating & general description prior to removal
    wineRating: h.rating ?? null,
    description: h.description ?? "",
    notes: h.notes ?? null,
    foodPairings: h.foodPairings ?? "",
    alcohol: h.alcohol ?? "",
    price: h.price ?? null,
    retailPrice: h.retailPrice ?? null,
    drinkWindow: h.drinkWindow ?? "",
    disposition: h.disposition ?? "",
  }));

  const lines = entries.map((e) => {
    const ratingStr =
      e.consumeRating !== null ? ` ★${e.consumeRating}` : "";
    const noteStr = e.consumeNotes ? ` — "${e.consumeNotes}"` : "";
    return `- [${e.reason}] ${e.vintage ? `${e.vintage} ` : ""}${e.name}${e.winery ? ` (${e.winery})` : ""}${ratingStr}${noteStr} @ ${e.removedAt} (historyId: ${e.historyId})`;
  });

  const payload: Record<string, unknown> = {
    totalMatches: totalMatches ?? entries.length,
    returned: entries.length,
    hasMore,
    nextCursor,
    dateBoundaries: {
      removedAfter: removedAfterNorm,
      removedBefore: removedBeforeNorm,
      semantics: "inclusive_utc",
    },
    entries,
    ...(historyIdFilter ? { entry: entries[0] ?? null } : {}),
  };

  return okResult(
    entries.length > 0
      ? `Found ${payload.totalMatches} history entr${payload.totalMatches === 1 ? "y" : "ies"}:\n${lines.join("\n")}`
      : "No matching history entries found.",
    payload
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
  const idemKey = typeof args.idempotencyKey === "string" ? args.idempotencyKey.trim() : undefined;
  const requestHash = idemKey ? hashIdempotentPayload(stripIdempotencyKey(args)) : "";
  if (idemKey) {
    const replay = await checkIdempotencyReplay(
      userId,
      idemKey,
      "MCP",
      "cellar_store_bottle",
      requestHash
    );
    if (replay.status === "hit") {
      return okResult(
        "Replayed previously completed bottle store (idempotency hit).",
        { replayed: true, ...(replay.body as Record<string, unknown>) }
      );
    }
    if (replay.status === "mismatch") {
      return errResult(
        "Idempotency key was already used with a different request payload.",
        { code: "IDEMPOTENCY_CONFLICT" }
      );
    }
  }

  const name = typeof args.name === "string" ? args.name.trim() : "";
  if (!name) return errResult("Field 'name' is required.", { code: "INVALID_ARGUMENTS" });
  if (name.length > WINE_TEXT_LIMITS.short) {
    return errResult(
      `Field 'name' exceeds maximum length of ${WINE_TEXT_LIMITS.short} characters.`,
      { code: "INVALID_ARGUMENTS" }
    );
  }

  const shortFields: Record<
    "winery" | "region" | "country" | "grapeVariety" | "alcohol" | "barcode",
    string
  > = {
    winery: "",
    region: "",
    country: "",
    grapeVariety: "",
    alcohol: "",
    barcode: "",
  };
  for (const field of [
    "winery",
    "region",
    "country",
    "grapeVariety",
    "alcohol",
    "barcode",
  ] as const) {
    if (args[field] !== undefined && args[field] !== null) {
      const val = (args[field] as string).trim();
      if (val.length > WINE_TEXT_LIMITS.short) {
        return errResult(
          `Field '${field}' exceeds maximum length of ${WINE_TEXT_LIMITS.short} characters.`,
          { code: "INVALID_ARGUMENTS" }
        );
      }
      shortFields[field] = val;
    }
  }

  const longFields: Record<"notes" | "description" | "foodPairings", string> = {
    notes: "",
    description: "",
    foodPairings: "",
  };
  for (const field of ["notes", "description", "foodPairings"] as const) {
    if (args[field] !== undefined && args[field] !== null) {
      const val = (args[field] as string).trim();
      if (val.length > WINE_TEXT_LIMITS.long) {
        return errResult(
          `Field '${field}' exceeds maximum length of ${WINE_TEXT_LIMITS.long} characters.`,
          { code: "INVALID_ARGUMENTS" }
        );
      }
      longFields[field] = val;
    }
  }

  const rawTypeInput = typeof args.type === "string" ? args.type : "red";
  const typeCheck = validateWineType(rawTypeInput);
  if (!typeCheck.ok) {
    return errResult(typeCheck.error, { code: "INVALID_ARGUMENTS" });
  }
  const rawType = typeCheck.value;

  const drinkWindowCheck = validateDrinkWindowInput(
    args.drinkWindow as string | null | undefined
  );
  if (!drinkWindowCheck.ok) {
    return errResult(drinkWindowCheck.error, { code: "INVALID_ARGUMENTS" });
  }
  const dispositionCheck = validateDisposition(
    args.disposition as string | null | undefined
  );
  if (!dispositionCheck.ok) {
    return errResult(dispositionCheck.error, { code: "INVALID_ARGUMENTS" });
  }
  const purchaseDateCheck = validatePurchaseDateInput(
    args.purchaseDate as string | null | undefined
  );
  if (!purchaseDateCheck.ok) {
    return errResult(purchaseDateCheck.error, { code: "INVALID_ARGUMENTS" });
  }
  const drinkByCheck = validateDrinkByInput(
    args.drinkBy as string | null | undefined
  );
  if (!drinkByCheck.ok) {
    return errResult(drinkByCheck.error, { code: "INVALID_ARGUMENTS" });
  }
  const tastingNotesCheck = validateTastingNotesInput(
    args.tastingNotes as string | null | undefined
  );
  if (!tastingNotesCheck.ok) {
    return errResult(tastingNotesCheck.error, { code: "INVALID_ARGUMENTS" });
  }
  const tagsCheck = validateTagsInput(args.tags);
  if (!tagsCheck.ok) {
    return errResult(tagsCheck.error, { code: "INVALID_ARGUMENTS" });
  }
  let storedAiRatings = null as ReturnType<typeof mergeAiRatings>;
  if (args.aiRatings !== undefined) {
    const ratingsCheck = validateAiRatingsInput(args.aiRatings, "create");
    if (!ratingsCheck.ok) {
      return errResult(ratingsCheck.error, { code: "INVALID_ARGUMENTS" });
    }
    storedAiRatings = mergeAiRatings(null, ratingsCheck);
  }

  const winery = shortFields.winery;
  const vintage = typeof args.vintage === "number" ? args.vintage : null;
  const bottleSize = (
    typeof args.bottleSize === "string" &&
    BOTTLE_SIZE_ORDER.includes(args.bottleSize as BottleSize)
      ? args.bottleSize
      : "standard"
  ) as BottleSize;
  const allowDuplicate = args.allowDuplicateWine === true;

  const cabinetId = typeof args.cabinetId === "string" && args.cabinetId.trim() ? args.cabinetId.trim() : null;
  const row = typeof args.row === "number" ? args.row : null;
  const col = typeof args.col === "number" ? args.col : null;
  const depth = typeof args.depth === "number" ? args.depth : 0;
  const orientation: BottleOrientation | null =
    args.orientation === "base" || args.orientation === "neck" ? args.orientation : null;

  // Reject incomplete location arguments instead of silently storing unplaced (Issue #7)
  if (!cabinetId && (row != null || col != null || args.depth !== undefined || orientation != null)) {
    return errResult(
      "Location fields ('row', 'col', 'depth', 'orientation') require 'cabinetId'. Omit them to store as unplaced.",
      { code: "INVALID_ARGUMENTS" }
    );
  }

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

  let resolvedRow = row;
  let resolvedCol = col;
  let resolvedDepth = depth;
  let resolvedOrientation = orientation;
  let targetCab: Cabinet | undefined;

  if (cabinetId) {
    targetCab = cabinets.find((c) => c.id === cabinetId);
    if (!targetCab) return errResult(`Section '${cabinetId}' not found.`, { code: "NOT_FOUND" });

    if (row == null) {
      return errResult(
        "Placement in a section requires 'row' (0-indexed). Omit 'cabinetId' to store as unplaced.",
        { code: "INVALID_ARGUMENTS" }
      );
    }

    const boundsErr = slotBoundsError(targetCab, row, col, depth);
    if (boundsErr) return errResult(boundsErr, { code: "OUT_OF_BOUNDS" });

    const sr = targetCab.storageRows.find((s) => s.row === row);
    const wall = walls.find((w) => w.id === targetCab!.wallId);
    const shelfDesc = buildWallShelfMap(
      cabinets.filter((c) => c.wallId === targetCab!.wallId),
      wall
    ).get(`${targetCab.id}:${row}`);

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
      // Keep explicit col (if provided) for per-case validation, or leave null
      // to allocate an open case/loose slot under the cabinet lock.
      resolvedCol = col;
      resolvedDepth = 0;
      resolvedOrientation = null;
    } else {
      if (col == null) {
        return errResult(
          "Placing onto a slotted shelf requires 'col' (0-indexed position from left).",
          { code: "INVALID_ARGUMENTS" }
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

  const resolvedImage = await resolveWineImageInput(userId, {
    imageUrl: args.imageUrl,
    imageDataUrl: args.imageDataUrl,
    imageBase64: args.imageBase64,
    imageMimeType: args.imageMimeType,
  });
  if (!resolvedImage.ok) {
    return errResult(resolvedImage.error, { code: resolvedImage.code });
  }
  const storedImageUrl =
    resolvedImage.action === "set" ? resolvedImage.dataUrl : "";
  const assessmentYear = new Date().getFullYear();

  try {
    const txOut = await prisma.$transaction(async (tx) => {
      if (cabinetId) {
        await lockCabinetForUpdate(tx, cabinetId);
      }

      // Recheck idempotency AFTER acquiring the lock so simultaneous identical
      // retries on a numbered slot replay the committed result instead of
      // failing with SLOT_OCCUPIED (#10).
      if (idemKey) {
        const txReplay = await checkIdempotencyReplayInTx(
          tx,
          userId,
          idemKey,
          "MCP",
          "cellar_store_bottle",
          requestHash
        );
        if (txReplay.status === "hit") {
          return {
            replayed: true as const,
            payload: txReplay.body as Record<string, unknown>,
          };
        }
        if (txReplay.status === "mismatch") {
          throw new McpTxAbort(
            "Idempotency key was already used with a different request payload.",
            "IDEMPOTENCY_CONFLICT"
          );
        }
      }

      let finalCol = resolvedCol;
      if (cabinetId) {
        const liveCab = await tx.cabinet.findFirst({
          where: { id: cabinetId, userId },
        });
        if (!liveCab) {
          throw new McpTxAbort(`Section '${cabinetId}' not found.`, "NOT_FOUND");
        }
        const liveStorageRows = Array.isArray(liveCab.storageRows)
          ? (liveCab.storageRows as unknown as StorageRow[])
          : [];
        const liveSr =
          resolvedRow != null
            ? liveStorageRows.find((s) => s.row === resolvedRow)
            : undefined;
        if (liveSr && resolvedRow != null) {
          const allocated = await resolveBulkPlacementColInTx(
            tx,
            userId,
            liveCab.id,
            resolvedRow,
            liveSr,
            resolvedCol
          );
          if (allocated === null) {
            throw new McpTxAbort(
              `Bulk bin '${liveSr.name}' is full.`,
              "BIN_FULL"
            );
          }
          finalCol = allocated;
        }
        const check = await checkSlotPlacementAvailable(tx, userId, liveCab, {
          row: resolvedRow,
          col: finalCol,
          depth: resolvedDepth,
          bottleSize,
          checkFit: true,
        });
        if (!check.ok) {
          throw new McpTxAbort(check.error, check.code, {
            ...(check.occupant ? { occupant: check.occupant } : {}),
          });
        }
      }

      const storeRetailPrice =
        typeof args.retailPrice === "number" ? args.retailPrice : null;

      const created = await tx.wine.create({
        data: {
          userId,
          cabinetId,
          name,
          winery,
          vintage,
          type: rawType,
          sparkling: args.sparkling !== undefined ? !!args.sparkling : isSparklingType(rawType),
          bottleSize,
          region: shortFields.region,
          country: shortFields.country,
          grapeVariety: shortFields.grapeVariety,
          barcode: shortFields.barcode,
          imageUrl: storedImageUrl,
          price: typeof args.price === "number" ? args.price : null,
          retailPrice: storeRetailPrice,
          ...(storeRetailPrice !== null ? { retailPriceUpdatedAt: new Date() } : {}),
          purchaseDate: purchaseDateCheck.normalized,
          drinkBy: drinkByCheck.normalized,
          description: longFields.description,
          foodPairings: longFields.foodPairings,
          alcohol: shortFields.alcohol,
          drinkWindow: drinkWindowCheck.normalized,
          disposition: dispositionCheck.value,
          notes: longFields.notes,
          tags: tagsCheck.tags,
          row: resolvedRow,
          col: finalCol,
          depth: resolvedDepth,
          orientation: resolvedOrientation,
          tastingNotes: (tastingNotesCheck.value ?? Prisma.JsonNull) as Prisma.InputJsonValue,
          aiRatings: (storedAiRatings ?? Prisma.JsonNull) as Prisma.InputJsonValue,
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

      const formattedBottle = formatMcpBottle(created, loc, assessmentYear);
      const resPayload = {
        bottleId: created.id,
        name: created.name,
        winery: created.winery,
        vintage: created.vintage,
        bottleSize: created.bottleSize,
        hasImage: formattedBottle.hasImage,
        imageUrl: formattedBottle.imageUrl,
        ...(resolvedImage.action === "set"
          ? {
              image: {
                stored: true,
                source: resolvedImage.source,
                contentType: resolvedImage.contentType,
                bytes: resolvedImage.bytes,
                width: resolvedImage.width,
                height: resolvedImage.height,
              },
            }
          : {}),
        price: formattedBottle.price,
        retailPrice: formattedBottle.retailPrice,
        drinkWindow: formattedBottle.drinkWindow,
        aiEnrichedAt: formattedBottle.aiEnrichedAt,
        updatedAt: formattedBottle.updatedAt,
        bottle: formattedBottle,
        location: loc,
      };

      if (idemKey) {
        await recordIdempotencyInTx(tx, {
          userId,
          key: idemKey,
          method: "MCP",
          path: "cellar_store_bottle",
          requestHash,
          statusCode: 201,
          body: resPayload,
        });
      }

      return { replayed: false as const, payload: resPayload };
    });

    if (txOut.replayed) {
      return okResult(
        "Replayed previously completed bottle store (idempotency hit).",
        { replayed: true, ...txOut.payload }
      );
    }

    return okResult(
      `Stored ${txOut.payload.name} [${txOut.payload.bottleSize}] at ${txOut.payload.location.fullText}.`,
      txOut.payload
    );
  } catch (err) {
    if (idemKey && (err instanceof McpTxAbort || isUniqueConstraintError(err))) {
      const replay = await checkIdempotencyReplay(
        userId,
        idemKey,
        "MCP",
        "cellar_store_bottle",
        requestHash
      );
      if (replay.status === "hit") {
        return okResult(
          "Replayed previously completed bottle store (idempotency hit).",
          { replayed: true, ...(replay.body as Record<string, unknown>) }
        );
      }
      if (replay.status === "mismatch") {
        return errResult(
          "Idempotency key was already used with a different request payload.",
          { code: "IDEMPOTENCY_CONFLICT" }
        );
      }
    }
    if (err instanceof McpTxAbort) {
      const needsAlts =
        err.code === "SLOT_OCCUPIED" ||
        err.code === "BIN_FULL" ||
        err.code === "INCOMPATIBLE_BOTTLE_SIZE";
      const alternatives = needsAlts
        ? await findFreeAlternatives(userId, cabinets, walls, bottleSize, cabinetId)
        : undefined;
      return errResult(err.messageText, {
        code: err.code,
        ...(err.details ?? {}),
        ...(alternatives ? { alternatives } : {}),
      });
    }
    throw err;
  }
}

const PATCHABLE_BOTTLE_FIELDS = [
  "name",
  "winery",
  "vintage",
  "type",
  "sparkling",
  "country",
  "region",
  "grapeVariety",
  "price",
  "retailPrice",
  "description",
  "foodPairings",
  "alcohol",
  "aiRatings",
  "tastingNotes",
  "purchaseDate",
  "drinkBy",
  "barcode",
  "tags",
  "notes",
  "drinkWindow",
  "disposition",
  "imageUrl",
] as const;

async function handleUpdateBottle(
  userId: string,
  args: Record<string, unknown>
): Promise<McpToolResult> {
  const idemKey =
    typeof args.idempotencyKey === "string" ? args.idempotencyKey.trim() : undefined;
  const requestHash = idemKey ? hashIdempotentPayload(stripIdempotencyKey(args)) : "";
  if (idemKey) {
    const replay = await checkIdempotencyReplay(
      userId,
      idemKey,
      "MCP",
      "cellar_update_bottle",
      requestHash
    );
    if (replay.status === "hit") {
      return okResult("Replayed previously completed bottle update (idempotency hit).", {
        replayed: true,
        ...(replay.body as Record<string, unknown>),
      });
    }
    if (replay.status === "mismatch") {
      return errResult(
        "Idempotency key was already used with a different request payload.",
        { code: "IDEMPOTENCY_CONFLICT" }
      );
    }
  }

  const bottleId = typeof args.bottleId === "string" ? args.bottleId.trim() : "";
  if (!bottleId) {
    return errResult("Field 'bottleId' is required.", { code: "INVALID_ARGUMENTS" });
  }

  // Validate ALL supplied fields upfront before touching the database so an
  // invalid value in any field never causes a partial update (#27, #26).
  const patch: Record<string, unknown> = {};
  let suppliedFieldCount = 0;

  if (args.name !== undefined) {
    suppliedFieldCount++;
    const trimmed = (args.name as string).trim();
    if (!trimmed) {
      return errResult("Field 'name' cannot be empty.", { code: "INVALID_ARGUMENTS" });
    }
    if (trimmed.length > WINE_TEXT_LIMITS.short) {
      return errResult(
        `Field 'name' exceeds maximum length of ${WINE_TEXT_LIMITS.short} characters.`,
        { code: "INVALID_ARGUMENTS" }
      );
    }
    patch.name = trimmed;
  }

  for (const shortField of [
    "winery",
    "country",
    "region",
    "grapeVariety",
    "alcohol",
    "barcode",
  ] as const) {
    if (args[shortField] !== undefined) {
      suppliedFieldCount++;
      const val = args[shortField] === null ? "" : (args[shortField] as string).trim();
      if (val.length > WINE_TEXT_LIMITS.short) {
        return errResult(
          `Field '${shortField}' exceeds maximum length of ${WINE_TEXT_LIMITS.short} characters.`,
          { code: "INVALID_ARGUMENTS" }
        );
      }
      patch[shortField] = val;
    }
  }

  for (const longField of ["notes", "description", "foodPairings"] as const) {
    if (args[longField] !== undefined) {
      suppliedFieldCount++;
      const val = args[longField] === null ? "" : (args[longField] as string).trim();
      if (val.length > WINE_TEXT_LIMITS.long) {
        return errResult(
          `Field '${longField}' exceeds maximum length of ${WINE_TEXT_LIMITS.long} characters.`,
          { code: "INVALID_ARGUMENTS" }
        );
      }
      patch[longField] = val;
    }
  }

  let validatedAiRatings: Extract<AiRatingsValidationResult, { ok: true }> | null = null;
  if (args.aiRatings !== undefined) {
    suppliedFieldCount++;
    const ratingsCheck = validateAiRatingsInput(args.aiRatings, "patch");
    if (!ratingsCheck.ok) {
      return errResult(ratingsCheck.error, { code: "INVALID_ARGUMENTS" });
    }
    validatedAiRatings = ratingsCheck;
  }

  let validatedTastingNotes: { value: string | null } | null = null;
  if (args.tastingNotes !== undefined) {
    suppliedFieldCount++;
    const tnCheck = validateTastingNotesInput(args.tastingNotes as string | null);
    if (!tnCheck.ok) {
      return errResult(tnCheck.error, { code: "INVALID_ARGUMENTS" });
    }
    validatedTastingNotes = { value: tnCheck.value };
    patch.tastingNotes = tnCheck.value ?? Prisma.JsonNull;
  }

  if (args.purchaseDate !== undefined) {
    suppliedFieldCount++;
    const pdCheck = validatePurchaseDateInput(args.purchaseDate as string | null);
    if (!pdCheck.ok) {
      return errResult(pdCheck.error, { code: "INVALID_ARGUMENTS" });
    }
    patch.purchaseDate = pdCheck.normalized;
  }

  if (args.drinkBy !== undefined) {
    suppliedFieldCount++;
    const dbCheck = validateDrinkByInput(args.drinkBy as string | null);
    if (!dbCheck.ok) {
      return errResult(dbCheck.error, { code: "INVALID_ARGUMENTS" });
    }
    patch.drinkBy = dbCheck.normalized;
  }

  if (args.tags !== undefined) {
    suppliedFieldCount++;
    const tagsCheck = validateTagsInput(args.tags);
    if (!tagsCheck.ok) {
      return errResult(tagsCheck.error, { code: "INVALID_ARGUMENTS" });
    }
    patch.tags = tagsCheck.tags;
  }

  if (args.vintage !== undefined) {
    suppliedFieldCount++;
    patch.vintage = args.vintage === null ? null : (args.vintage as number);
  }

  if (args.type !== undefined) {
    suppliedFieldCount++;
    const typeCheck = validateWineType(args.type as string);
    if (!typeCheck.ok) {
      return errResult(typeCheck.error, { code: "INVALID_ARGUMENTS" });
    }
    patch.type = typeCheck.value;
  }

  if (args.sparkling !== undefined) {
    suppliedFieldCount++;
    patch.sparkling = args.sparkling as boolean;
  }

  if (args.price !== undefined) {
    suppliedFieldCount++;
    patch.price = args.price === null ? null : (args.price as number);
  }

  if (args.retailPrice !== undefined) {
    suppliedFieldCount++;
    const rp = args.retailPrice === null ? null : (args.retailPrice as number);
    patch.retailPrice = rp;
    patch.retailPriceUpdatedAt = rp !== null ? new Date() : null;
  }

  if (args.drinkWindow !== undefined) {
    suppliedFieldCount++;
    const winCheck = validateDrinkWindowInput(args.drinkWindow as string | null);
    if (!winCheck.ok) {
      return errResult(winCheck.error, { code: "INVALID_ARGUMENTS" });
    }
    patch.drinkWindow = winCheck.normalized;
  }

  if (args.disposition !== undefined) {
    suppliedFieldCount++;
    const dispCheck = validateDisposition(args.disposition as string | null);
    if (!dispCheck.ok) {
      return errResult(dispCheck.error, { code: "INVALID_ARGUMENTS" });
    }
    patch.disposition = dispCheck.value;
  }

  let expectedUpdatedAtMs: number | null = null;
  if (typeof args.expectedUpdatedAt === "string") {
    const parsed = Date.parse(args.expectedUpdatedAt);
    if (Number.isNaN(parsed)) {
      return errResult(
        `Invalid 'expectedUpdatedAt' timestamp '${args.expectedUpdatedAt}'.`,
        { code: "INVALID_ARGUMENTS" }
      );
    }
    expectedUpdatedAtMs = parsed;
  }

  const hasImageArgs =
    args.imageUrl !== undefined ||
    args.imageDataUrl !== undefined ||
    args.imageBase64 !== undefined ||
    args.imageMimeType !== undefined;

  if (hasImageArgs) {
    suppliedFieldCount++;
  }

  if (suppliedFieldCount === 0) {
    return errResult(
      "Provide at least one editable field to update.",
      { code: "INVALID_ARGUMENTS" }
    );
  }

  const resolvedImage = hasImageArgs
    ? await resolveWineImageInput(
        userId,
        {
          imageUrl: args.imageUrl,
          imageDataUrl: args.imageDataUrl,
          imageBase64: args.imageBase64,
          imageMimeType: args.imageMimeType,
        },
        { currentWineId: bottleId }
      )
    : { ok: true as const, action: "none" as const };

  if (!resolvedImage.ok) {
    return errResult(resolvedImage.error, { code: resolvedImage.code });
  }
  if (resolvedImage.action === "set") {
    patch.imageUrl = resolvedImage.dataUrl;
  } else if (resolvedImage.action === "clear") {
    patch.imageUrl = "";
  }

  const expLoc = args.expectedCurrentLocation as Record<string, unknown> | undefined;
  const { walls, cabinets } = await loadCellarContext(userId);
  const assessmentYear = new Date().getFullYear();

  try {
    const txOut = await prisma.$transaction(async (tx) => {
      await lockWineForUpdate(tx, bottleId);

      if (idemKey) {
        const txReplay = await checkIdempotencyReplayInTx(
          tx,
          userId,
          idemKey,
          "MCP",
          "cellar_update_bottle",
          requestHash
        );
        if (txReplay.status === "hit") {
          return {
            replayed: true as const,
            payload: txReplay.body as Record<string, unknown>,
          };
        }
        if (txReplay.status === "mismatch") {
          throw new McpTxAbort(
            "Idempotency key was already used with a different request payload.",
            "IDEMPOTENCY_CONFLICT"
          );
        }
      }

      const live = await tx.wine.findFirst({ where: { id: bottleId, userId } });
      if (!live) {
        throw new McpTxAbort(`Bottle '${bottleId}' not found.`, "NOT_FOUND");
      }

      if (expectedUpdatedAtMs !== null) {
        const actualMs = live.updatedAt instanceof Date ? live.updatedAt.getTime() : NaN;
        if (actualMs !== expectedUpdatedAtMs) {
          throw new McpTxAbort(
            "Bottle has been modified since it was last read. Re-read the bottle before applying corrections.",
            "STALE_STATE",
            {
              actualUpdatedAt: toIsoOrNull(live.updatedAt),
            }
          );
        }
      }

      if (expLoc && typeof expLoc === "object") {
        if (
          (expLoc.cabinetId !== undefined && live.cabinetId !== expLoc.cabinetId) ||
          (expLoc.row !== undefined && live.row !== expLoc.row) ||
          (expLoc.col !== undefined && live.col !== expLoc.col) ||
          (expLoc.depth !== undefined && live.depth !== expLoc.depth)
        ) {
          throw new McpTxAbort(
            "Bottle location has changed since it was last read. Re-read the bottle before applying corrections.",
            "STALE_STATE",
            {
              actualLocation: {
                cabinetId: live.cabinetId,
                row: live.row,
                col: live.col,
                depth: live.depth,
              },
            }
          );
        }
      }

      // Compute exact field-level diff before mutating (single bottle only —
      // never propagates to sibling copies or merges records, and never sets
      // aiEnrichedAt). Merge aiRatings against the locked live row so a single
      // critic score can be updated or cleared without losing others.
      const txPatch: Record<string, unknown> = { ...patch };
      const beforeAiRatings = normalizeAiRatingsForRead(live.aiRatings);
      const afterAiRatings = validatedAiRatings
        ? mergeAiRatings(live.aiRatings, validatedAiRatings)
        : beforeAiRatings;
      if (validatedAiRatings) {
        txPatch.aiRatings = afterAiRatings ?? Prisma.JsonNull;
      }

      const changes: Record<string, { before: unknown; after: unknown }> = {};
      const changedFields: string[] = [];
      const liveRecord = live as unknown as Record<string, unknown>;
      for (const field of PATCHABLE_BOTTLE_FIELDS) {
        if (!(field in txPatch)) continue;
        if (field === "imageUrl") {
          const beforeRaw = (live.imageUrl ?? "") as string;
          const afterRaw = txPatch.imageUrl as string;
          if (beforeRaw !== afterRaw) {
            changedFields.push("imageUrl");
            changes.imageUrl = {
              before: apiListImageUrl(live.id, beforeRaw),
              after: apiListImageUrl(live.id, afterRaw),
            };
          }
          continue;
        }
        if (field === "aiRatings") {
          if (!aiRatingsEqual(beforeAiRatings, afterAiRatings)) {
            changedFields.push("aiRatings");
            changes.aiRatings = { before: beforeAiRatings, after: afterAiRatings };
          }
          continue;
        }
        if (field === "tastingNotes") {
          const beforeTn = normalizeTastingNotesForRead(live.tastingNotes);
          const afterTn = validatedTastingNotes ? validatedTastingNotes.value : beforeTn;
          if (beforeTn !== afterTn) {
            changedFields.push("tastingNotes");
            changes.tastingNotes = { before: beforeTn, after: afterTn };
          }
          continue;
        }
        if (field === "tags") {
          const beforeTags = Array.isArray(live.tags) ? live.tags : [];
          const afterTags = txPatch.tags as string[];
          if (!tagsEqual(beforeTags, afterTags)) {
            changedFields.push("tags");
            changes.tags = { before: beforeTags, after: afterTags };
          }
          continue;
        }
        const beforeVal = liveRecord[field] ?? (field === "vintage" || field === "price" || field === "retailPrice" ? null : "");
        const afterVal = txPatch[field];
        if (beforeVal !== afterVal) {
          changedFields.push(field);
          changes[field] = { before: beforeVal, after: afterVal };
        }
      }

      // Update ONLY this single bottle (never propagates to siblings, never
      // touches location/orientation/history/aiEnrichedAt). Skip the DB write
      // when nothing actually changed (e.g. unchanged image ref or no-op retry).
      const updated =
        changedFields.length > 0
          ? await tx.wine.update({
              where: { id: bottleId },
              data: txPatch as Prisma.WineUpdateInput,
            })
          : live;

      const loc = describeWineLocation(
        {
          cabinetId: updated.cabinetId,
          row: updated.row,
          col: updated.col,
          depth: updated.depth,
          orientation: (updated.orientation as BottleOrientation | null) ?? null,
        },
        cabinets,
        walls
      );

      const formattedBottle = formatMcpBottle(updated, loc, assessmentYear);
      const resPayload = {
        bottleId: updated.id,
        updatedAt: formattedBottle.updatedAt,
        changedFields,
        changes,
        ...(resolvedImage.action === "set"
          ? {
              image: {
                stored: true,
                source: resolvedImage.source,
                contentType: resolvedImage.contentType,
                bytes: resolvedImage.bytes,
                width: resolvedImage.width,
                height: resolvedImage.height,
              },
            }
          : resolvedImage.action === "clear"
            ? { image: { stored: false } }
            : {}),
        bottle: formattedBottle,
        location: loc,
      };

      if (idemKey) {
        await recordIdempotencyInTx(tx, {
          userId,
          key: idemKey,
          method: "MCP",
          path: "cellar_update_bottle",
          requestHash,
          statusCode: 200,
          body: resPayload,
        });
      }

      return { replayed: false as const, payload: resPayload };
    });

    if (txOut.replayed) {
      return okResult("Replayed previously completed bottle update (idempotency hit).", {
        replayed: true,
        ...txOut.payload,
      });
    }

    const changedList = (txOut.payload.changedFields as string[]).join(", ");
    const b = txOut.payload.bottle as { name: string; vintage: number | null };
    return okResult(
      changedList
        ? `Updated ${b.vintage ? `${b.vintage} ` : ""}${b.name} (${bottleId}): changed ${changedList}.`
        : `Verified ${b.vintage ? `${b.vintage} ` : ""}${b.name} (${bottleId}): already matched requested values (no fields changed).`,
      txOut.payload
    );
  } catch (err) {
    if (idemKey && (err instanceof McpTxAbort || isUniqueConstraintError(err))) {
      const replay = await checkIdempotencyReplay(
        userId,
        idemKey,
        "MCP",
        "cellar_update_bottle",
        requestHash
      );
      if (replay.status === "hit") {
        return okResult("Replayed previously completed bottle update (idempotency hit).", {
          replayed: true,
          ...(replay.body as Record<string, unknown>),
        });
      }
      if (replay.status === "mismatch") {
        return errResult(
          "Idempotency key was already used with a different request payload.",
          { code: "IDEMPOTENCY_CONFLICT" }
        );
      }
    }
    if (err instanceof McpTxAbort) {
      return errResult(err.messageText, { code: err.code, ...(err.details ?? {}) });
    }
    throw err;
  }
}

async function handleSetBottleImage(
  userId: string,
  args: Record<string, unknown>
): Promise<McpToolResult> {
  const idemKey =
    typeof args.idempotencyKey === "string" ? args.idempotencyKey.trim() : undefined;
  const requestHash = idemKey ? hashIdempotentPayload(stripIdempotencyKey(args)) : "";
  if (idemKey) {
    const replay = await checkIdempotencyReplay(
      userId,
      idemKey,
      "MCP",
      "cellar_set_bottle_image",
      requestHash
    );
    if (replay.status === "hit") {
      return okResult("Replayed previously completed bottle image update (idempotency hit).", {
        replayed: true,
        ...(replay.body as Record<string, unknown>),
      });
    }
    if (replay.status === "mismatch") {
      return errResult(
        "Idempotency key was already used with a different request payload.",
        { code: "IDEMPOTENCY_CONFLICT" }
      );
    }
  }

  const bottleId = typeof args.bottleId === "string" ? args.bottleId.trim() : "";
  if (!bottleId) {
    return errResult("Field 'bottleId' is required.", { code: "INVALID_ARGUMENTS" });
  }

  let expectedUpdatedAtMs: number | null = null;
  if (typeof args.expectedUpdatedAt === "string") {
    const parsed = Date.parse(args.expectedUpdatedAt);
    if (Number.isNaN(parsed)) {
      return errResult(
        `Invalid 'expectedUpdatedAt' timestamp '${args.expectedUpdatedAt}'.`,
        { code: "INVALID_ARGUMENTS" }
      );
    }
    expectedUpdatedAtMs = parsed;
  }

  const clearFlag = args.clear === true;
  const applyToMatchingBottles = args.applyToMatchingBottles === true;
  const hasAnyImageSource =
    args.imageUrl !== undefined ||
    args.imageDataUrl !== undefined ||
    args.imageBase64 !== undefined ||
    args.imageMimeType !== undefined;

  if (clearFlag && hasAnyImageSource) {
    const nonEmptySource =
      (typeof args.imageUrl === "string" && args.imageUrl.trim() !== "") ||
      (typeof args.imageDataUrl === "string" && args.imageDataUrl.trim() !== "") ||
      (typeof args.imageBase64 === "string" && args.imageBase64.trim() !== "");
    if (nonEmptySource) {
      return errResult(
        "Cannot combine 'clear: true' with a non-empty image source.",
        { code: "INVALID_ARGUMENTS" }
      );
    }
  }

  const resolvedImage = clearFlag
    ? ({ ok: true as const, action: "clear" as const, dataUrl: "" as const })
    : await resolveWineImageInput(
        userId,
        {
          imageUrl: args.imageUrl,
          imageDataUrl: args.imageDataUrl,
          imageBase64: args.imageBase64,
          imageMimeType: args.imageMimeType,
        },
        { currentWineId: bottleId }
      );

  if (!resolvedImage.ok) {
    return errResult(resolvedImage.error, { code: resolvedImage.code });
  }
  if (resolvedImage.action === "none") {
    return errResult(
      "Provide an image via 'imageUrl', 'imageDataUrl', or 'imageBase64', or pass 'clear: true'.",
      { code: "INVALID_ARGUMENTS" }
    );
  }

  const { walls, cabinets } = await loadCellarContext(userId);
  const assessmentYear = new Date().getFullYear();

  try {
    const txOut = await prisma.$transaction(async (tx) => {
      await lockWineForUpdate(tx, bottleId);

      if (idemKey) {
        const txReplay = await checkIdempotencyReplayInTx(
          tx,
          userId,
          idemKey,
          "MCP",
          "cellar_set_bottle_image",
          requestHash
        );
        if (txReplay.status === "hit") {
          return {
            replayed: true as const,
            payload: txReplay.body as Record<string, unknown>,
          };
        }
        if (txReplay.status === "mismatch") {
          throw new McpTxAbort(
            "Idempotency key was already used with a different request payload.",
            "IDEMPOTENCY_CONFLICT"
          );
        }
      }

      const live = await tx.wine.findFirst({ where: { id: bottleId, userId } });
      if (!live) {
        throw new McpTxAbort(`Bottle '${bottleId}' not found.`, "NOT_FOUND");
      }

      if (expectedUpdatedAtMs !== null) {
        const actualMs = live.updatedAt instanceof Date ? live.updatedAt.getTime() : NaN;
        if (actualMs !== expectedUpdatedAtMs) {
          throw new McpTxAbort(
            "Bottle has been modified since it was last read. Re-read the bottle before updating its image.",
            "STALE_STATE",
            { actualUpdatedAt: toIsoOrNull(live.updatedAt) }
          );
        }
      }

      const targetImageUrl =
        resolvedImage.action === "set"
          ? resolvedImage.dataUrl
          : resolvedImage.action === "clear"
            ? ""
            : live.imageUrl;

      const changed = resolvedImage.action !== "unchanged" && live.imageUrl !== targetImageUrl;

      const updated =
        resolvedImage.action === "unchanged"
          ? live
          : await tx.wine.update({
              where: { id: bottleId },
              data: { imageUrl: targetImageUrl },
            });

      let siblingBottlesUpdated = 0;
      if (
        applyToMatchingBottles &&
        resolvedImage.action !== "unchanged" &&
        live.name &&
        typeof tx.wine.updateMany === "function"
      ) {
        const res = await tx.wine.updateMany({
          where: sameWineWhere(userId, live, bottleId),
          data: { imageUrl: targetImageUrl },
        });
        siblingBottlesUpdated = res.count ?? 0;
      }

      const loc = describeWineLocation(
        {
          cabinetId: updated.cabinetId,
          row: updated.row,
          col: updated.col,
          depth: updated.depth,
          orientation: (updated.orientation as BottleOrientation | null) ?? null,
        },
        cabinets,
        walls
      );
      const formattedBottle = formatMcpBottle(updated, loc, assessmentYear);

      const resPayload = {
        bottleId: updated.id,
        hasImage: formattedBottle.hasImage,
        imageUrl: formattedBottle.imageUrl,
        changed,
        siblingBottlesUpdated,
        updatedAt: formattedBottle.updatedAt,
        ...(resolvedImage.action === "set"
          ? {
              image: {
                stored: true,
                source: resolvedImage.source,
                contentType: resolvedImage.contentType,
                bytes: resolvedImage.bytes,
                width: resolvedImage.width,
                height: resolvedImage.height,
              },
            }
          : resolvedImage.action === "clear"
            ? { image: { stored: false } }
            : {}),
        bottle: formattedBottle,
      };

      if (idemKey) {
        await recordIdempotencyInTx(tx, {
          userId,
          key: idemKey,
          method: "MCP",
          path: "cellar_set_bottle_image",
          requestHash,
          statusCode: 200,
          body: resPayload,
        });
      }

      return { replayed: false as const, payload: resPayload };
    });

    if (txOut.replayed) {
      return okResult("Replayed previously completed bottle image update (idempotency hit).", {
        replayed: true,
        ...txOut.payload,
      });
    }

    const b = txOut.payload.bottle as { name: string; vintage: number | null; hasImage: boolean };
    const sibCount = txOut.payload.siblingBottlesUpdated as number;
    const sibNote =
      sibCount > 0 ? ` (and ${sibCount} matching sibling bottle${sibCount === 1 ? "" : "s"})` : "";
    const label = `${b.vintage ? `${b.vintage} ` : ""}${b.name} (${bottleId})`;
    return okResult(
      b.hasImage
        ? `Stored label image for ${label}${sibNote}.`
        : `Cleared label image for ${label}${sibNote}.`,
      txOut.payload
    );
  } catch (err) {
    if (idemKey && (err instanceof McpTxAbort || isUniqueConstraintError(err))) {
      const replay = await checkIdempotencyReplay(
        userId,
        idemKey,
        "MCP",
        "cellar_set_bottle_image",
        requestHash
      );
      if (replay.status === "hit") {
        return okResult("Replayed previously completed bottle image update (idempotency hit).", {
          replayed: true,
          ...(replay.body as Record<string, unknown>),
        });
      }
      if (replay.status === "mismatch") {
        return errResult(
          "Idempotency key was already used with a different request payload.",
          { code: "IDEMPOTENCY_CONFLICT" }
        );
      }
    }
    if (err instanceof McpTxAbort) {
      return errResult(err.messageText, { code: err.code, ...(err.details ?? {}) });
    }
    throw err;
  }
}

async function handleMoveBottle(
  userId: string,
  args: Record<string, unknown>
): Promise<McpToolResult> {
  const idemKey = typeof args.idempotencyKey === "string" ? args.idempotencyKey.trim() : undefined;
  const requestHash = idemKey ? hashIdempotentPayload(stripIdempotencyKey(args)) : "";
  if (idemKey) {
    const replay = await checkIdempotencyReplay(
      userId,
      idemKey,
      "MCP",
      "cellar_move_bottle",
      requestHash
    );
    if (replay.status === "hit") {
      return okResult("Replayed previously completed move (idempotency hit).", {
        replayed: true,
        ...(replay.body as Record<string, unknown>),
      });
    }
    if (replay.status === "mismatch") {
      return errResult(
        "Idempotency key was already used with a different request payload.",
        { code: "IDEMPOTENCY_CONFLICT" }
      );
    }
  }

  const bottleId = typeof args.bottleId === "string" ? args.bottleId.trim() : "";
  if (!bottleId) return errResult("Field 'bottleId' is required.");

  if (
    args.unplace === true &&
    (args.cabinetId !== undefined || args.row !== undefined || args.col !== undefined)
  ) {
    return errResult(
      "Cannot specify destination coordinates ('cabinetId', 'row', 'col') when unplace is true.",
      { code: "INVALID_ARGUMENTS" }
    );
  }

  const existing = await prisma.wine.findFirst({
    where: { id: bottleId, userId },
  });
  if (!existing) return errResult(`Bottle '${bottleId}' not found.`, { code: "NOT_FOUND" });

  // Stale-state check if caller passed expectedCurrentLocation
  const exp = args.expectedCurrentLocation as Record<string, unknown> | undefined;
  const checkExpectedLocation = (
    w: { cabinetId: string | null; row: number | null; col: number | null; depth: number }
  ) => {
    if (!exp || typeof exp !== "object") return true;
    return !(
      (exp.cabinetId !== undefined && w.cabinetId !== exp.cabinetId) ||
      (exp.row !== undefined && w.row !== exp.row) ||
      (exp.col !== undefined && w.col !== exp.col) ||
      (exp.depth !== undefined && w.depth !== exp.depth)
    );
  };

  if (!checkExpectedLocation(existing)) {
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
    try {
      const txOut = await prisma.$transaction(async (tx) => {
        // Lock the bottle row FIRST so concurrent moves/unplaces serialize.
        await lockWineForUpdate(tx, bottleId);

        if (idemKey) {
          const txReplay = await checkIdempotencyReplayInTx(
            tx,
            userId,
            idemKey,
            "MCP",
            "cellar_move_bottle",
            requestHash
          );
          if (txReplay.status === "hit") {
            return { replayed: true as const, payload: txReplay.body as Record<string, unknown> };
          }
          if (txReplay.status === "mismatch") {
            throw new McpTxAbort(
              "Idempotency key was already used with a different request payload.",
              "IDEMPOTENCY_CONFLICT"
            );
          }
        }

        const liveWine = await tx.wine.findFirst({ where: { id: bottleId, userId } });
        if (!liveWine) {
          throw new McpTxAbort(`Bottle '${bottleId}' not found.`, "NOT_FOUND");
        }
        if (!checkExpectedLocation(liveWine)) {
          throw new McpTxAbort(
            "Bottle location has changed since it was last read. Inspect the current state before retrying.",
            "STALE_STATE",
            {
              actualLocation: {
                cabinetId: liveWine.cabinetId,
                row: liveWine.row,
                col: liveWine.col,
                depth: liveWine.depth,
              },
            }
          );
        }

        const unplaceData = { cabinetId: null, row: null, col: null, depth: 0, orientation: null };
        if (exp && typeof exp === "object" && typeof tx.wine.updateMany === "function") {
          const expectedWhere: Record<string, unknown> = { id: bottleId, userId };
          if (exp.cabinetId !== undefined) expectedWhere.cabinetId = exp.cabinetId;
          if (exp.row !== undefined) expectedWhere.row = exp.row;
          if (exp.col !== undefined) expectedWhere.col = exp.col;
          if (exp.depth !== undefined) expectedWhere.depth = exp.depth;
          const res = await tx.wine.updateMany({ where: expectedWhere, data: unplaceData });
          if (res.count === 0) {
            throw new McpTxAbort(
              "Bottle location has changed since it was last read. Inspect the current state before retrying.",
              "STALE_STATE"
            );
          }
        } else {
          await tx.wine.update({ where: { id: bottleId }, data: unplaceData });
        }

        const resPayload = {
          bottleId,
          previousLocation,
          newLocation: describeWineLocation(
            { cabinetId: null, row: null, col: null, depth: 0, orientation: null },
            cabinets,
            walls
          ),
        };
        if (idemKey) {
          await recordIdempotencyInTx(tx, {
            userId,
            key: idemKey,
            method: "MCP",
            path: "cellar_move_bottle",
            requestHash,
            statusCode: 200,
            body: resPayload,
          });
        }
        return { replayed: false as const, payload: resPayload };
      });
      if (txOut.replayed) {
        return okResult("Replayed previously completed move (idempotency hit).", {
          replayed: true,
          ...txOut.payload,
        });
      }
      return okResult(`Unplaced ${existing.name} (was at ${previousLocation.fullText}).`, txOut.payload);
    } catch (err) {
      if (idemKey && (err instanceof McpTxAbort || isUniqueConstraintError(err))) {
        const replay = await checkIdempotencyReplay(
          userId,
          idemKey,
          "MCP",
          "cellar_move_bottle",
          requestHash
        );
        if (replay.status === "hit") {
          return okResult("Replayed previously completed move (idempotency hit).", {
            replayed: true,
            ...(replay.body as Record<string, unknown>),
          });
        }
        if (replay.status === "mismatch") {
          return errResult(
            "Idempotency key was already used with a different request payload.",
            { code: "IDEMPOTENCY_CONFLICT" }
          );
        }
      }
      if (err instanceof McpTxAbort) {
        return errResult(err.messageText, { code: err.code, ...(err.details ?? {}) });
      }
      throw err;
    }
  }

  const targetCabinetId =
    typeof args.cabinetId === "string" ? args.cabinetId.trim() : "";
  const targetRow = typeof args.row === "number" ? args.row : null;
  const targetCol = typeof args.col === "number" ? args.col : null;
  const targetDepth = typeof args.depth === "number" ? args.depth : 0;

  if (!targetCabinetId || targetRow == null) {
    return errResult("Destination requires 'cabinetId' and 'row' (or unplace: true).", {
      code: "INVALID_ARGUMENTS",
    });
  }

  const targetCab = cabinets.find((c) => c.id === targetCabinetId);
  if (!targetCab) return errResult(`Destination section '${targetCabinetId}' not found.`, { code: "NOT_FOUND" });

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

  if (!sr && targetCol == null) {
    return errResult("Slotted shelves require 'col' (0-indexed position from left).", {
      code: "INVALID_ARGUMENTS",
    });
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

  try {
    const txOut = await prisma.$transaction(async (tx) => {
      // Lock the bottle row FIRST so two concurrent moves of the same bottle
      // targeting different destination cabinets serialize cleanly.
      await lockWineForUpdate(tx, bottleId);
      await lockCabinetForUpdate(tx, targetCab.id);

      if (idemKey) {
        const txReplay = await checkIdempotencyReplayInTx(
          tx,
          userId,
          idemKey,
          "MCP",
          "cellar_move_bottle",
          requestHash
        );
        if (txReplay.status === "hit") {
          return { replayed: true as const, payload: txReplay.body as Record<string, unknown> };
        }
        if (txReplay.status === "mismatch") {
          throw new McpTxAbort(
            "Idempotency key was already used with a different request payload.",
            "IDEMPOTENCY_CONFLICT"
          );
        }
      }

      const liveCab = await tx.cabinet.findFirst({
        where: { id: targetCab.id, userId },
      });
      if (!liveCab) {
        throw new McpTxAbort(
          `Destination section '${targetCabinetId}' not found.`,
          "NOT_FOUND"
        );
      }

      const liveWine = await tx.wine.findFirst({ where: { id: bottleId, userId } });
      if (!liveWine) {
        throw new McpTxAbort(`Bottle '${bottleId}' not found.`, "NOT_FOUND");
      }
      if (!checkExpectedLocation(liveWine)) {
        throw new McpTxAbort(
          "Bottle location has changed since it was last read. Inspect the current state before retrying.",
          "STALE_STATE",
          {
            actualLocation: {
              cabinetId: liveWine.cabinetId,
              row: liveWine.row,
              col: liveWine.col,
              depth: liveWine.depth,
            },
          }
        );
      }

      const liveStorageRows = Array.isArray(liveCab.storageRows)
        ? (liveCab.storageRows as unknown as StorageRow[])
        : [];
      const liveSr = liveStorageRows.find((s) => s.row === targetRow);
      let finalCol = targetCol;
      if (liveSr) {
        const allocated = await resolveBulkPlacementColInTx(
          tx,
          userId,
          liveCab.id,
          targetRow,
          liveSr,
          targetCol,
          bottleId
        );
        if (allocated === null) {
          throw new McpTxAbort(
            `Bulk bin '${liveSr.name}' is full.`,
            "BIN_FULL"
          );
        }
        finalCol = allocated;
      }

      const check = await checkSlotPlacementAvailable(tx, userId, liveCab, {
        row: targetRow,
        col: finalCol,
        depth: liveSr ? 0 : targetDepth,
        bottleSize,
        excludeWineId: bottleId,
        checkFit: true,
      });
      if (!check.ok) {
        throw new McpTxAbort(check.error, check.code, {
          ...(check.occupant ? { occupant: check.occupant } : {}),
        });
      }

      const destData = {
        cabinetId: targetCab.id,
        row: targetRow,
        col: finalCol,
        depth: liveSr ? 0 : targetDepth,
        orientation: finalOrientation,
      };

      if (exp && typeof exp === "object" && typeof tx.wine.updateMany === "function") {
        const expectedWhere: Record<string, unknown> = { id: bottleId, userId };
        if (exp.cabinetId !== undefined) expectedWhere.cabinetId = exp.cabinetId;
        if (exp.row !== undefined) expectedWhere.row = exp.row;
        if (exp.col !== undefined) expectedWhere.col = exp.col;
        if (exp.depth !== undefined) expectedWhere.depth = exp.depth;
        const res = await tx.wine.updateMany({ where: expectedWhere, data: destData });
        if (res.count === 0) {
          throw new McpTxAbort(
            "Bottle location has changed since it was last read. Inspect the current state before retrying.",
            "STALE_STATE"
          );
        }
      } else {
        await tx.wine.update({
          where: { id: bottleId },
          data: destData,
        });
      }

      const newLocation = describeWineLocation(
        {
          cabinetId: destData.cabinetId,
          row: destData.row,
          col: destData.col,
          depth: destData.depth,
          orientation: destData.orientation,
        },
        cabinets,
        walls
      );

      const resPayload = {
        bottleId,
        name: existing.name,
        previousLocation,
        newLocation,
      };

      if (idemKey) {
        await recordIdempotencyInTx(tx, {
          userId,
          key: idemKey,
          method: "MCP",
          path: "cellar_move_bottle",
          requestHash,
          statusCode: 200,
          body: resPayload,
        });
      }

      return { replayed: false as const, payload: resPayload };
    });

    if (txOut.replayed) {
      return okResult("Replayed previously completed move (idempotency hit).", {
        replayed: true,
        ...txOut.payload,
      });
    }

    return okResult(`Moved ${existing.name} to ${txOut.payload.newLocation.fullText}.`, txOut.payload);
  } catch (err) {
    if (idemKey && (err instanceof McpTxAbort || isUniqueConstraintError(err))) {
      const replay = await checkIdempotencyReplay(
        userId,
        idemKey,
        "MCP",
        "cellar_move_bottle",
        requestHash
      );
      if (replay.status === "hit") {
        return okResult("Replayed previously completed move (idempotency hit).", {
          replayed: true,
          ...(replay.body as Record<string, unknown>),
        });
      }
      if (replay.status === "mismatch") {
        return errResult(
          "Idempotency key was already used with a different request payload.",
          { code: "IDEMPOTENCY_CONFLICT" }
        );
      }
    }
    if (err instanceof McpTxAbort) {
      const needsAlts =
        err.code === "SLOT_OCCUPIED" ||
        err.code === "BIN_FULL" ||
        err.code === "INCOMPATIBLE_BOTTLE_SIZE";
      const alternatives = needsAlts
        ? await findFreeAlternatives(userId, cabinets, walls, bottleSize, targetCab.id)
        : undefined;
      return errResult(err.messageText, {
        code: err.code,
        ...(err.details ?? {}),
        ...(alternatives ? { alternatives } : {}),
      });
    }
    throw err;
  }
}

async function handleConsumeBottle(
  userId: string,
  args: Record<string, unknown>
): Promise<McpToolResult> {
  const idemKey = typeof args.idempotencyKey === "string" ? args.idempotencyKey.trim() : undefined;
  const requestHash = idemKey ? hashIdempotentPayload(stripIdempotencyKey(args)) : "";
  if (idemKey) {
    const replay = await checkIdempotencyReplay(
      userId,
      idemKey,
      "MCP",
      "cellar_consume_bottle",
      requestHash
    );
    if (replay.status === "hit") {
      return okResult("Replayed previously recorded consumption (idempotency hit).", {
        replayed: true,
        ...(replay.body as Record<string, unknown>),
      });
    }
    if (replay.status === "mismatch") {
      return errResult(
        "Idempotency key was already used with a different request payload.",
        { code: "IDEMPOTENCY_CONFLICT" }
      );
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
      (exp.col !== undefined && wine.col !== exp.col) ||
      (exp.depth !== undefined && wine.depth !== exp.depth)
    ) {
      return errResult(
        "Bottle location has changed since it was last read. Verify the bottle before consuming.",
        {
          code: "STALE_STATE",
          actualLocation: {
            cabinetId: wine.cabinetId,
            row: wine.row,
            col: wine.col,
            depth: wine.depth,
          },
        }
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
  const parsedConsumedAt = parseRemovedAtInput(
    args.consumedAt as string | null | undefined
  );
  if (!parsedConsumedAt.ok) {
    return errResult(parsedConsumedAt.error, { code: "INVALID_ARGUMENTS" });
  }

  try {
    const payload = await prisma.$transaction(async (tx) => {
      const expectedWhere: Record<string, unknown> = { id: bottleId, userId };
      if (exp && typeof exp === "object") {
        if (exp.cabinetId !== undefined) expectedWhere.cabinetId = exp.cabinetId;
        if (exp.row !== undefined) expectedWhere.row = exp.row;
        if (exp.col !== undefined) expectedWhere.col = exp.col;
        if (exp.depth !== undefined) expectedWhere.depth = exp.depth;
      }

      if (typeof tx.wine.deleteMany === "function") {
        const deleted = await tx.wine.deleteMany({ where: expectedWhere });
        if (deleted.count === 0) {
          const stillThere = await tx.wine.findFirst({
            where: { id: bottleId, userId },
            select: { cabinetId: true, row: true, col: true, depth: true },
          });
          if (stillThere) {
            throw new McpTxAbort(
              "Bottle location has changed since it was last read. Verify the bottle before consuming.",
              "STALE_STATE",
              { actualLocation: stillThere }
            );
          }
          throw new McpTxAbort(
            `Bottle '${bottleId}' was already consumed or removed.`,
            "ALREADY_CONSUMED"
          );
        }
      } else {
        const live = await tx.wine.findFirst({ where: { id: bottleId, userId } });
        if (!live) {
          throw new McpTxAbort(
            `Bottle '${bottleId}' was already consumed or removed.`,
            "ALREADY_CONSUMED"
          );
        }
        if (
          exp &&
          typeof exp === "object" &&
          ((exp.cabinetId !== undefined && live.cabinetId !== exp.cabinetId) ||
            (exp.row !== undefined && live.row !== exp.row) ||
            (exp.col !== undefined && live.col !== exp.col) ||
            (exp.depth !== undefined && live.depth !== exp.depth))
        ) {
          throw new McpTxAbort(
            "Bottle location has changed since it was last read. Verify the bottle before consuming.",
            "STALE_STATE",
            {
              actualLocation: {
                cabinetId: live.cabinetId,
                row: live.row,
                col: live.col,
                depth: live.depth,
              },
            }
          );
        }
        await tx.wine.delete({ where: { id: bottleId } });
      }

      const createdHistory = await tx.wineHistory.create({
        data: wineHistoryData(userId, wine, {
          reason,
          consumeRating: rating,
          consumeNotes: notes,
          removedAt: parsedConsumedAt.date,
        }),
      });

      const resPayload = {
        consumed: true,
        bottleId,
        historyId: createdHistory.id,
        name: wine.name,
        vintage: wine.vintage,
        bottleSize: wine.bottleSize,
        reason,
        removedAt:
          createdHistory.removedAt instanceof Date
            ? createdHistory.removedAt.toISOString()
            : (parsedConsumedAt.date?.toISOString() ?? new Date().toISOString()),
        freedLocation,
      };

      if (idemKey) {
        await recordIdempotencyInTx(tx, {
          userId,
          key: idemKey,
          method: "MCP",
          path: "cellar_consume_bottle",
          requestHash,
          statusCode: 200,
          body: resPayload,
        });
      }

      return resPayload;
    });

    return okResult(
      `Recorded ${wine.vintage ? `${wine.vintage} ` : ""}${wine.name} [${wine.bottleSize}] as '${reason}' in history and freed ${freedLocation.fullText}.`,
      payload
    );
  } catch (err) {
    if (err instanceof McpTxAbort) {
      return errResult(err.messageText, { code: err.code, ...(err.details ?? {}) });
    }
    if (idemKey && isUniqueConstraintError(err)) {
      const replay = await checkIdempotencyReplay(
        userId,
        idemKey,
        "MCP",
        "cellar_consume_bottle",
        requestHash
      );
      if (replay.status === "hit") {
        return okResult("Replayed previously recorded consumption (idempotency hit).", {
          replayed: true,
          ...(replay.body as Record<string, unknown>),
        });
      }
      if (replay.status === "mismatch") {
        return errResult(
          "Idempotency key was already used with a different request payload.",
          { code: "IDEMPOTENCY_CONFLICT" }
        );
      }
    }
    const code = (err as { code?: string })?.code;
    if (code === "P2025") {
      return errResult(`Bottle '${bottleId}' was already consumed or removed.`, {
        code: "ALREADY_CONSUMED",
      });
    }
    throw err;
  }
}

async function handleRestoreBottle(
  userId: string,
  args: Record<string, unknown>
): Promise<McpToolResult> {
  const idemKey =
    typeof args.idempotencyKey === "string" ? args.idempotencyKey.trim() : undefined;
  const requestHash = idemKey ? hashIdempotentPayload(stripIdempotencyKey(args)) : "";
  if (idemKey) {
    const replay = await checkIdempotencyReplay(
      userId,
      idemKey,
      "MCP",
      "cellar_restore_bottle",
      requestHash
    );
    if (replay.status === "hit") {
      return okResult("Replayed previously completed restore (idempotency hit).", {
        replayed: true,
        ...(replay.body as Record<string, unknown>),
      });
    }
    if (replay.status === "mismatch") {
      return errResult(
        "Idempotency key was already used with a different request payload.",
        { code: "IDEMPOTENCY_CONFLICT" }
      );
    }
  }

  const historyId = typeof args.historyId === "string" ? args.historyId.trim() : "";
  if (!historyId) {
    return errResult("Field 'historyId' is required.", { code: "INVALID_ARGUMENTS" });
  }

  const restoreToOriginalSlot = args.restoreToOriginalSlot !== false;
  const { walls, cabinets } = await loadCellarContext(userId);

  try {
    const txOut = await prisma.$transaction(async (tx) => {
      // Lock the history row FIRST so two concurrent restores (with or without
      // an idempotencyKey) serialize cleanly before any check or mutation (#29).
      await lockHistoryForUpdate(tx, historyId);

      if (idemKey) {
        const txReplay = await checkIdempotencyReplayInTx(
          tx,
          userId,
          idemKey,
          "MCP",
          "cellar_restore_bottle",
          requestHash
        );
        if (txReplay.status === "hit") {
          return {
            replayed: true as const,
            payload: txReplay.body as Record<string, unknown>,
          };
        }
        if (txReplay.status === "mismatch") {
          throw new McpTxAbort(
            "Idempotency key was already used with a different request payload.",
            "IDEMPOTENCY_CONFLICT"
          );
        }
      }

      const restored = await restoreBottleFromHistoryTx(
        tx as unknown as RestoreTxClient,
        userId,
        historyId,
        { restoreToOriginalSlot }
      );
      if (!restored.ok) {
        throw new McpTxAbort(restored.error, restored.code);
      }

      const created = restored.wine;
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
      const formerLocation = restored.formerPlacement
        ? describeWineLocation(
            {
              cabinetId: restored.formerPlacement.cabinetId,
              row: restored.formerPlacement.row,
              col: restored.formerPlacement.col,
              depth: restored.formerPlacement.depth,
              orientation: restored.formerPlacement.orientation,
            },
            cabinets,
            walls
          )
        : null;

      const resPayload: Record<string, unknown> = {
        restored: true,
        bottleId: created.id,
        historyId,
        originalBottleId: restored.historyItem.originalId ?? null,
        name: created.name,
        winery: created.winery,
        vintage: created.vintage,
        type: created.type,
        sparkling: created.sparkling,
        bottleSize: created.bottleSize,
        recordedBottleSize: restored.recordedBottleSize,
        drinkWindow: created.drinkWindow,
        disposition: created.disposition,
        price: created.price ?? null,
        retailPrice: created.retailPrice ?? null,
        placementStatus: restored.placementStatus,
        missingSnapshotFields: restored.missingSnapshotFields,
        warnings: restored.warnings,
        formerLocation,
        formerSlotOccupant: restored.formerSlotOccupant,
        location: loc,
        updatedAt: toIsoOrNull(created.updatedAt),
      };

      if (idemKey) {
        await recordIdempotencyInTx(tx, {
          userId,
          key: idemKey,
          method: "MCP",
          path: "cellar_restore_bottle",
          requestHash,
          statusCode: 200,
          body: resPayload,
        });
      }

      return { replayed: false as const, payload: resPayload };
    });

    if (txOut.replayed) {
      return okResult("Replayed previously completed restore (idempotency hit).", {
        replayed: true,
        ...txOut.payload,
      });
    }

    const p = txOut.payload;
    const locObj = p.location as { fullText: string };
    const warningSuffix =
      Array.isArray(p.warnings) && p.warnings.length > 0
        ? ` Note: ${(p.warnings as string[]).join(" ")}`
        : "";
    return okResult(
      `Restored ${p.vintage ? `${p.vintage} ` : ""}${p.name} (bottleId: ${p.bottleId}) to ${locObj.fullText} and removed history entry ${historyId}.${warningSuffix}`,
      p
    );
  } catch (err) {
    if (idemKey && (err instanceof McpTxAbort || isUniqueConstraintError(err))) {
      const replay = await checkIdempotencyReplay(
        userId,
        idemKey,
        "MCP",
        "cellar_restore_bottle",
        requestHash
      );
      if (replay.status === "hit") {
        return okResult("Replayed previously completed restore (idempotency hit).", {
          replayed: true,
          ...(replay.body as Record<string, unknown>),
        });
      }
      if (replay.status === "mismatch") {
        return errResult(
          "Idempotency key was already used with a different request payload.",
          { code: "IDEMPOTENCY_CONFLICT" }
        );
      }
    }
    if (err instanceof McpTxAbort) {
      return errResult(err.messageText, { code: err.code, ...(err.details ?? {}) });
    }
    const code = (err as { code?: string })?.code;
    if (code === "P2025") {
      return errResult(`History entry '${historyId}' was already restored or deleted.`, {
        code: "ALREADY_RESTORED",
      });
    }
    throw err;
  }
}

async function handleCreateWall(
  userId: string,
  args: Record<string, unknown>
): Promise<McpToolResult> {
  const dryRun = args.dryRun === true;
  const idemKey = typeof args.idempotencyKey === "string" ? args.idempotencyKey.trim() : undefined;
  const res = await createWallLayout(userId, args as unknown as WallCreatePayload, {
    dryRun,
    ...(idemKey && !dryRun
      ? {
          idempotency: {
            key: idemKey,
            method: "MCP",
            path: "cellar_create_wall",
            requestHash: hashIdempotentPayload(stripIdempotencyKey(args)),
          },
        }
      : {}),
  });
  if (!res.ok) return errResult(res.error, { code: res.code, affectedBottles: res.affectedBottles });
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
  const idemKey = typeof args.idempotencyKey === "string" ? args.idempotencyKey.trim() : undefined;
  const res = await createSectionLayout(userId, wallId, args as unknown as SectionCreatePayload, {
    dryRun,
    ...(idemKey && !dryRun
      ? {
          idempotency: {
            key: idemKey,
            method: "MCP",
            path: `cellar_create_section:${wallId}`,
            requestHash: hashIdempotentPayload(stripIdempotencyKey(args)),
          },
        }
      : {}),
  });
  if (!res.ok) return errResult(res.error, { code: res.code });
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
