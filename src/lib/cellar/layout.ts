/**
 * Shared cellar layout, shelf numbering, orientation, capacity, and location
 * formatting helpers. Used across the UI, REST API v1, and MCP server so every
 * surface agrees on capacities, bounds, shelf numbers, zones, and labels.
 */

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
import { bottleFitsSlot } from "@/types/wine";

// ── Row config helpers ──────────────────────────────────────

export function normalizeRowLabel(label: string | null | undefined): string | undefined {
  if (typeof label !== "string") return undefined;
  const trimmed = label.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function normalizeRowConfigs(configs: RowConfig[] | null | undefined, maxRows?: number): RowConfig[] {
  if (!Array.isArray(configs)) return [];
  const byRow = new Map<number, RowConfig>();
  for (const raw of configs) {
    if (!raw || typeof raw.row !== "number" || !Number.isInteger(raw.row) || raw.row < 0) {
      continue;
    }
    if (maxRows !== undefined && raw.row >= maxRows) continue;
    const label = normalizeRowLabel(raw.label);
    const layer = normalizeRowLabel(raw.layer);
    const cols =
      typeof raw.cols === "number" && Number.isInteger(raw.cols) && raw.cols >= 1 && raw.cols <= 20
        ? raw.cols
        : undefined;
    const depth =
      typeof raw.depth === "number" && Number.isInteger(raw.depth) && raw.depth >= 1 && raw.depth <= 6
        ? raw.depth
        : undefined;
    const interleaved = raw.interleaved === true ? true : undefined;
    const leftOrientation: BottleOrientation | undefined =
      interleaved && (raw.leftOrientation === "neck" || raw.leftOrientation === "base")
        ? raw.leftOrientation
        : interleaved
          ? "base"
          : undefined;
    const stackedWithPrev = raw.stackedWithPrev === true && raw.row > 0 ? true : undefined;

    const clean: RowConfig = { row: raw.row };
    if (label !== undefined) clean.label = label;
    if (layer !== undefined) clean.layer = layer;
    if (stackedWithPrev !== undefined) clean.stackedWithPrev = stackedWithPrev;
    if (cols !== undefined) clean.cols = cols;
    if (depth !== undefined) clean.depth = depth;
    if (interleaved !== undefined) {
      clean.interleaved = true;
      clean.leftOrientation = leftOrientation ?? "base";
    }

    // Only keep entries that carry actual configuration beyond `row`.
    if (Object.keys(clean).length > 1) {
      byRow.set(raw.row, clean);
    }
  }
  return Array.from(byRow.values()).sort((a, b) => a.row - b.row);
}

export function getRowConfig(
  cabinet: Pick<Cabinet, "rowConfigs">,
  rowIndex: number
): RowConfig | undefined {
  return cabinet.rowConfigs?.find((rc) => rc.row === rowIndex);
}

export function getRowCols(
  cabinet: Pick<Cabinet, "cols" | "rowConfigs">,
  rowIndex: number
): number {
  const override = getRowConfig(cabinet, rowIndex)?.cols;
  return override && override >= 1 ? override : cabinet.cols;
}

export function getRowDepth(
  cabinet: Pick<Cabinet, "depth" | "rowConfigs">,
  rowIndex: number
): number {
  const rc = getRowConfig(cabinet, rowIndex);
  // Interleaved rows hold 1 bottle per alternating position (never 2 stacked behind each other).
  if (rc?.interleaved) return 1;
  return rc?.depth && rc.depth >= 1 ? rc.depth : cabinet.depth || 1;
}

export function getRowMaxSize(
  cabinet: Pick<Cabinet, "rowSizes">,
  rowIndex: number
): { maxSize: BottleSize; explicit: boolean } {
  const entry = cabinet.rowSizes?.find((rs) => rs.row === rowIndex);
  if (entry) return { maxSize: entry.maxSize, explicit: true };
  return { maxSize: "standard", explicit: false };
}

export function getMaxColsInCabinet(cabinet: Pick<Cabinet, "rows" | "cols" | "rowConfigs">): number {
  let max = cabinet.cols;
  if (!cabinet.rowConfigs?.length) return max;
  for (const rc of cabinet.rowConfigs) {
    if (rc.row >= 0 && rc.row < cabinet.rows && rc.cols && rc.cols > max) {
      max = rc.cols;
    }
  }
  return max;
}

export type InterleavedTier = "front" | "back";

/**
 * Determine which staggered row (front = base nearest the door, back = neck
 * facing the door / base behind) a 0-based position occupies on an interleaved
 * shelf. Derived strictly from the shelf's `leftOrientation` pattern so empty
 * slots and individual bottle orientation overrides never shift other positions.
 */
export function getInterleavedSlotTier(
  colIndex: number,
  leftOrientation: BottleOrientation | null | undefined = "base"
): InterleavedTier {
  const left: BottleOrientation = leftOrientation === "neck" ? "neck" : "base";
  const expected: BottleOrientation =
    colIndex % 2 === 0 ? left : oppositeOrientation(left);
  return expected === "base" ? "front" : "back";
}

/**
 * Count how many positions sit in the front row (bases nearest the door) vs
 * back row (bases behind, necks facing the door) on an interleaved shelf.
 */
export function getInterleavedRowCounts(
  cols: number,
  leftOrientation: BottleOrientation | null | undefined = "base"
): { frontCount: number; backCount: number } {
  if (cols <= 0) return { frontCount: 0, backCount: 0 };
  const evenCount = Math.ceil(cols / 2);
  const oddCount = Math.floor(cols / 2);
  return leftOrientation === "neck"
    ? { frontCount: oddCount, backCount: evenCount }
    : { frontCount: evenCount, backCount: oddCount };
}

export interface InterleavedTrackGeometry {
  width: number;
  height: number;
  frontOffsetLeftPx: number;
  backOffsetLeftPx: number;
  frontGapPx: number;
  backGapPx: number;
}

/**
 * Compute staggered interleaved row track geometry for a given width, density,
 * and leftmost orientation. Adjacent positions always advance by half a pitch
 * from left to right so a neck-first top layer (5 front + 6 back) aligns
 * symmetrically above a base-first bottom layer (6 front + 5 back).
 */
export function getInterleavedTrackGeometry(
  cols: number,
  compact = false,
  leftOrientation: BottleOrientation | null | undefined = "base"
): InterleavedTrackGeometry {
  const frontSlotPx = compact ? 28 : 40;
  const frontGapPx = compact ? 2 : 4;
  const pitchPx = frontSlotPx + frontGapPx;
  const backSlotPx = compact ? 24 : 34;
  const backGapPx = pitchPx - backSlotPx;
  const height = compact ? 48 : 66;

  const isNeckFirst = leftOrientation === "neck";
  const frontOffsetLeftPx = isNeckFirst
    ? pitchPx / 2 - (frontSlotPx - backSlotPx) / 2
    : 0;
  const backOffsetLeftPx = isNeckFirst
    ? 0
    : pitchPx / 2 + (frontSlotPx - backSlotPx) / 2;

  const { frontCount, backCount } = getInterleavedRowCounts(cols, leftOrientation);
  const frontRightEdge =
    frontCount > 0
      ? frontOffsetLeftPx +
        frontCount * frontSlotPx +
        Math.max(0, frontCount - 1) * frontGapPx
      : 0;
  const backRightEdge =
    backCount > 0
      ? backOffsetLeftPx +
        backCount * backSlotPx +
        Math.max(0, backCount - 1) * backGapPx
      : 0;

  return {
    width: Math.max(frontRightEdge, backRightEdge),
    height,
    frontOffsetLeftPx,
    backOffsetLeftPx,
    frontGapPx,
    backGapPx,
  };
}

/**
 * Compute pixel width of a single slotted row's bottle track.
 * - Normal rows lay out `cols` slots side-by-side (`slotPx` + `2px` gap).
 * - Interleaved rows nest back-row necks in the upper valleys between
 *   front-row bases (e.g. 11 base-first = 6 front + 5 back; 11 neck-first =
 *   5 front + 6 back), so a real 6-wide wine fridge renders at ~6-bottle width
 *   instead of 11.
 */
export function getRowTrackPixelWidth(
  cols: number,
  interleaved: boolean,
  compact = false,
  leftOrientation: BottleOrientation | null | undefined = "base"
): number {
  if (cols <= 0) return 0;
  const frontSlotPx = compact ? 28 : 40;
  if (!interleaved || cols === 1) {
    const gapPx = 2;
    return cols * frontSlotPx + Math.max(0, cols - 1) * gapPx;
  }
  return getInterleavedTrackGeometry(cols, compact, leftOrientation).width;
}

/**
 * Compute the widest visual bottle track (in pixels) across all slotted rows
 * in a cabinet, accounting for interleaved rows taking ~half the frontage width.
 */
export function getMaxRowTrackPixelWidth(
  cabinet: Pick<Cabinet, "rows" | "cols" | "storageRows" | "rowConfigs">,
  compact = false
): number {
  const bulkRows = new Set((cabinet.storageRows ?? []).map((sr) => sr.row));
  let maxPx = 0;
  for (let r = 0; r < cabinet.rows; r++) {
    if (bulkRows.has(r)) continue;
    const rc = getRowConfig(cabinet, r);
    const cols = getRowCols(cabinet, r);
    const w = getRowTrackPixelWidth(
      cols,
      rc?.interleaved === true,
      compact,
      rc?.leftOrientation
    );
    if (w > maxPx) maxPx = w;
  }
  if (maxPx === 0) {
    return getRowTrackPixelWidth(cabinet.cols, false, compact);
  }
  return maxPx;
}

// ── Orientation helpers (Issue #3) ──────────────────────────

export function oppositeOrientation(o: BottleOrientation): BottleOrientation {
  return o === "base" ? "neck" : "base";
}

export function getExpectedOrientation(
  cabinet: Pick<Cabinet, "rowConfigs">,
  rowIndex: number | null | undefined,
  colIndex: number | null | undefined
): BottleOrientation | null {
  if (rowIndex == null || colIndex == null || rowIndex < 0 || colIndex < 0) return null;
  const rc = getRowConfig(cabinet, rowIndex);
  if (!rc?.interleaved) return null;
  const left: BottleOrientation = rc.leftOrientation === "neck" ? "neck" : "base";
  return colIndex % 2 === 0 ? left : oppositeOrientation(left);
}

export function getEffectiveOrientation(
  wine: Pick<Wine, "row" | "col" | "orientation">,
  cabinet: Pick<Cabinet, "rowConfigs"> | null | undefined
): { orientation: BottleOrientation | null; isOverride: boolean; expected: BottleOrientation | null } {
  if (!cabinet) {
    return { orientation: null, isOverride: false, expected: null };
  }
  const expected = getExpectedOrientation(cabinet, wine.row, wine.col);
  // Only interleaved shelves have a door-facing orientation; ignore stale overrides on ordinary rows.
  if (expected === null) {
    return { orientation: null, isOverride: false, expected: null };
  }
  const manual = wine.orientation === "base" || wine.orientation === "neck" ? wine.orientation : null;
  if (manual) {
    return {
      orientation: manual,
      isOverride: manual !== expected,
      expected,
    };
  }
  return { orientation: expected, isOverride: false, expected };
}

export function orientationPhrase(orientation: BottleOrientation): string {
  return orientation === "neck" ? "neck facing the door" : "base facing the door";
}

// ── Zone & Wall helpers (Issues #4 & #5) ────────────────────

export function getWallLayoutMode(wall?: Pick<Wall, "layoutMode"> | null): WallLayoutMode {
  return wall?.layoutMode === "vertical" ? "vertical" : "grid";
}

export function normalizeWallZones(zones: WallZone[] | null | undefined): WallZone[] {
  if (!Array.isArray(zones)) return [];
  const seen = new Set<string>();
  const cleaned: WallZone[] = [];
  for (let i = 0; i < zones.length; i++) {
    const z = zones[i];
    if (!z || typeof z.id !== "string" || !z.id.trim()) continue;
    const id = z.id.trim();
    if (seen.has(id)) continue;
    seen.add(id);
    const name = typeof z.name === "string" ? z.name.trim() : "";
    if (!name) continue;
    const targetTemp =
      typeof z.targetTemp === "number" && Number.isFinite(z.targetTemp)
        ? z.targetTemp
        : null;
    const tempUnit: "C" | "F" = z.tempUnit === "F" ? "F" : "C";
    cleaned.push({
      id,
      name,
      targetTemp,
      tempUnit,
      sortOrder: typeof z.sortOrder === "number" ? z.sortOrder : i,
    });
  }
  return cleaned.sort((a, b) => a.sortOrder - b.sortOrder);
}

export function formatZoneTarget(zone: Pick<WallZone, "targetTemp" | "tempUnit">): string | null {
  if (zone.targetTemp == null || !Number.isFinite(zone.targetTemp)) return null;
  const unit = zone.tempUnit === "F" ? "°F" : "°C";
  return `Target ${zone.targetTemp} ${unit}`;
}

// ── Capacity & Occupancy ────────────────────────────────────

export function calcCabinetCapacity(
  cabinet: Pick<Cabinet, "rows" | "cols" | "depth" | "storageRows" | "rowConfigs">
): number {
  const storageMap = new Map<number, StorageRow>();
  for (const sr of cabinet.storageRows ?? []) {
    if (sr.row >= 0 && sr.row < cabinet.rows) {
      storageMap.set(sr.row, sr);
    }
  }
  let total = 0;
  for (let r = 0; r < cabinet.rows; r++) {
    const sr = storageMap.get(r);
    if (sr) {
      total += sr.capacity;
    } else {
      total += getRowCols(cabinet, r) * getRowDepth(cabinet, r);
    }
  }
  return total;
}

export interface ZoneSummary {
  zone: WallZone;
  cabinets: Cabinet[];
  occupied: number;
  capacity: number;
  available: number;
}

export interface WallTotals {
  occupied: number;
  capacity: number;
  available: number;
  zones: ZoneSummary[];
  unassigned: {
    cabinets: Cabinet[];
    occupied: number;
    capacity: number;
    available: number;
  };
}

/**
 * Compute occupied/capacity totals for a Wall and each of its zones.
 * Each section belongs to at most one zone; unassigned sections remain visible
 * and count toward the wall total only.
 */
export function calcWallTotals(
  wall: Wall | null | undefined,
  wallCabinets: Cabinet[],
  wines: Wine[]
): WallTotals {
  const sortedCabs = wallCabinets.slice().sort((a, b) => a.sortOrder - b.sortOrder);
  const zones = normalizeWallZones(wall?.zones);
  const validZoneIds = new Set(zones.map((z) => z.id));

  const countByCab = new Map<string, number>();
  for (const w of wines) {
    if (!w.cabinetId) continue;
    countByCab.set(w.cabinetId, (countByCab.get(w.cabinetId) ?? 0) + 1);
  }

  const assigned = new Set<string>();
  const zoneSummaries: ZoneSummary[] = zones.map((zone) => {
    const cabs = sortedCabs.filter((c) => c.zoneId === zone.id && !assigned.has(c.id));
    cabs.forEach((c) => assigned.add(c.id));
    const capacity = cabs.reduce((s, c) => s + calcCabinetCapacity(c), 0);
    const occupied = cabs.reduce((s, c) => s + (countByCab.get(c.id) ?? 0), 0);
    return {
      zone,
      cabinets: cabs,
      occupied,
      capacity,
      available: Math.max(0, capacity - occupied),
    };
  });

  const unassignedCabs = sortedCabs.filter(
    (c) => !c.zoneId || !validZoneIds.has(c.zoneId) || !assigned.has(c.id)
  );
  const unassignedCap = unassignedCabs.reduce((s, c) => s + calcCabinetCapacity(c), 0);
  const unassignedOcc = unassignedCabs.reduce((s, c) => s + (countByCab.get(c.id) ?? 0), 0);

  const wallCapacity =
    zoneSummaries.reduce((s, z) => s + z.capacity, 0) + unassignedCap;
  const wallOccupied =
    zoneSummaries.reduce((s, z) => s + z.occupied, 0) + unassignedOcc;

  return {
    occupied: wallOccupied,
    capacity: wallCapacity,
    available: Math.max(0, wallCapacity - wallOccupied),
    zones: zoneSummaries,
    unassigned: {
      cabinets: unassignedCabs,
      occupied: unassignedOcc,
      capacity: unassignedCap,
      available: Math.max(0, unassignedCap - unassignedOcc),
    },
  };
}

// ── Shelf Numbering & Canonical Location Formatting ─────────

export interface ShelfDescriptor {
  cabinetId: string;
  rowIndex: number;
  /** 1-based physical shelf number (restarts at 1 for each zone when zoned, or per section). */
  shelfNumber: number;
  label?: string;
  layer?: string;
  isBulk: boolean;
  bulkName?: string;
  cols: number;
  depth: number;
  maxSize: BottleSize;
  maxSizeExplicit: boolean;
  interleaved: boolean;
  leftOrientation: BottleOrientation | null;
  zoneId: string | null;
  zoneName: string | null;
}

/**
 * Compute stable 1-based shelf numbers across all sections on a wall.
 * - Sections assigned to a zone share continuous shelf numbering within that
 *   zone, restarting at 1 for each zone.
 * - Unassigned sections number their shelves starting at 1 per section.
 * - Rows marked `stackedWithPrev: true` share the previous row's shelf number
 *   so two stacked layers on one physical shelf read as e.g. `1 (Top)` / `1 (Bottom)`.
 */
export function buildWallShelfMap(
  wallCabinets: Cabinet[],
  wall?: Wall | null
): Map<string, ShelfDescriptor> {
  const map = new Map<string, ShelfDescriptor>();
  const sortedCabs = wallCabinets.slice().sort((a, b) => a.sortOrder - b.sortOrder);
  const zones = normalizeWallZones(wall?.zones);
  const zoneById = new Map(zones.map((z) => [z.id, z]));
  const zoneCounters = new Map<string, number>();

  for (const cab of sortedCabs) {
    const zone = cab.zoneId ? zoneById.get(cab.zoneId) ?? null : null;
    let currentShelf = zone ? (zoneCounters.get(zone.id) ?? 0) : 0;

    const storageMap = new Map<number, StorageRow>();
    for (const sr of cab.storageRows ?? []) {
      storageMap.set(sr.row, sr);
    }

    for (let r = 0; r < cab.rows; r++) {
      const sr = storageMap.get(r);
      const rc = getRowConfig(cab, r);
      const isStacked = !sr && rc?.stackedWithPrev === true && r > 0 && currentShelf > 0;
      if (!isStacked) {
        currentShelf += 1;
      }
      const { maxSize, explicit } = getRowMaxSize(cab, r);
      map.set(`${cab.id}:${r}`, {
        cabinetId: cab.id,
        rowIndex: r,
        shelfNumber: currentShelf,
        label: normalizeRowLabel(rc?.label),
        layer: normalizeRowLabel(rc?.layer),
        isBulk: !!sr,
        bulkName: sr?.name,
        cols: sr ? 0 : getRowCols(cab, r),
        depth: sr ? 1 : getRowDepth(cab, r),
        maxSize,
        maxSizeExplicit: explicit,
        interleaved: !sr && rc?.interleaved === true,
        leftOrientation: !sr && rc?.interleaved ? (rc.leftOrientation ?? "base") : null,
        zoneId: zone?.id ?? null,
        zoneName: zone?.name ?? null,
      });
    }

    // If multiple rows in this cabinet share one physical shelf number via
    // `stackedWithPrev`, ensure every row in that group has a distinct layer
    // label (synthesizing "Layer 1", "Layer 2", ... when left blank).
    const rowsByShelf = new Map<number, ShelfDescriptor[]>();
    for (let r = 0; r < cab.rows; r++) {
      const d = map.get(`${cab.id}:${r}`);
      if (!d || d.isBulk) continue;
      const arr = rowsByShelf.get(d.shelfNumber) ?? [];
      arr.push(d);
      rowsByShelf.set(d.shelfNumber, arr);
    }
    for (const group of rowsByShelf.values()) {
      if (group.length > 1) {
        group.forEach((d, idx) => {
          if (!d.layer) d.layer = `Layer ${idx + 1}`;
        });
      }
    }

    if (zone) {
      zoneCounters.set(zone.id, currentShelf);
    }
  }

  return map;
}

export function formatShelfHeading(desc: Pick<ShelfDescriptor, "shelfNumber" | "label" | "layer" | "isBulk" | "bulkName">): string {
  if (desc.isBulk) {
    return desc.bulkName?.trim() || `Row ${desc.shelfNumber} (Bulk)`;
  }
  const parts: string[] = [String(desc.shelfNumber)];
  if (desc.layer) parts[0] = `${desc.shelfNumber} (${desc.layer})`;
  if (desc.label) parts.push(desc.label);
  return parts.join(" · ");
}

export interface WineLocationDetails {
  placed: boolean;
  wallId: string | null;
  wallName: string | null;
  zoneId: string | null;
  zoneName: string | null;
  cabinetId: string | null;
  cabinetName: string | null;
  rowIndex: number | null;
  shelfNumber: number | null;
  shelfLabel: string | null;
  layer: string | null;
  isBulk: boolean;
  bulkName: string | null;
  position: number | null; // 1-based from left
  depthIndex: number;
  depthTotal: number;
  depthLabel: string | null;
  orientation: BottleOrientation | null;
  orientationOverride: boolean;
  orientationText: string | null;
  /** Compact UI location string, e.g. "Lower · 3 · Rhône / Italy · position 7". */
  shortText: string;
  /** Full descriptive location string including wall/fridge name and orientation when relevant. */
  fullText: string;
}

export function describeWineLocation(
  wine: Pick<Wine, "cabinetId" | "row" | "col" | "depth" | "orientation">,
  cabinets: Cabinet[],
  walls: Wall[] = []
): WineLocationDetails {
  const empty: WineLocationDetails = {
    placed: false,
    wallId: null,
    wallName: null,
    zoneId: null,
    zoneName: null,
    cabinetId: null,
    cabinetName: null,
    rowIndex: null,
    shelfNumber: null,
    shelfLabel: null,
    layer: null,
    isBulk: false,
    bulkName: null,
    position: null,
    depthIndex: 0,
    depthTotal: 1,
    depthLabel: null,
    orientation: null,
    orientationOverride: false,
    orientationText: null,
    shortText: "Unplaced",
    fullText: "Unplaced",
  };

  if (!wine.cabinetId) return empty;
  const cab = cabinets.find((c) => c.id === wine.cabinetId);
  if (!cab) return empty;
  const wall = walls.find((w) => w.id === cab.wallId) ?? null;
  const wallCabinets = cabinets.filter((c) => c.wallId === cab.wallId);
  const shelfMap = buildWallShelfMap(wallCabinets, wall);

  if (wine.row == null) {
    const scope = wall?.zones?.find((z) => z.id === cab.zoneId)?.name ?? cab.name;
    return {
      ...empty,
      placed: true,
      wallId: wall?.id ?? cab.wallId,
      wallName: wall?.name ?? null,
      zoneId: cab.zoneId ?? null,
      zoneName: wall?.zones?.find((z) => z.id === cab.zoneId)?.name ?? null,
      cabinetId: cab.id,
      cabinetName: cab.name,
      shortText: scope,
      fullText: wall ? `${wall.name} · ${scope}` : scope,
    };
  }

  const desc = shelfMap.get(`${cab.id}:${wine.row}`);
  const zoneName = desc?.zoneName ?? null;
  const shelfNumber = desc?.shelfNumber ?? wine.row + 1;
  const shelfLabel = desc?.label ?? null;
  const layer = desc?.layer ?? null;
  const isBulk = desc?.isBulk ?? false;
  const bulkName = desc?.bulkName ?? null;
  const depthTotal = desc?.depth ?? getRowDepth(cab, wine.row);
  const depthIndex = wine.depth ?? 0;

  let depthLabel: string | null = null;
  if (!isBulk && depthTotal >= 2) {
    if (depthTotal === 2) depthLabel = depthIndex === 0 ? "Front" : "Back";
    else if (depthIndex === 0) depthLabel = "Front";
    else if (depthIndex === depthTotal - 1) depthLabel = "Back";
    else depthLabel = `Depth ${depthIndex + 1}`;
  }

  const { orientation, isOverride } = isBulk
    ? { orientation: null, isOverride: false }
    : getEffectiveOrientation(wine, cab);
  const orientationText = orientation ? orientationPhrase(orientation) : null;

  const scopePrefix = zoneName ?? cab.name;
  const shortParts: string[] = [scopePrefix];

  if (isBulk) {
    shortParts.push(bulkName || `Row ${shelfNumber} (Bulk)`);
  } else {
    const shelfPart = layer ? `${shelfNumber} (${layer})` : String(shelfNumber);
    shortParts.push(shelfPart);
    if (shelfLabel) shortParts.push(shelfLabel);
    if (wine.col != null) shortParts.push(`position ${wine.col + 1}`);
    if (depthLabel) shortParts.push(depthLabel);
  }

  const shortText = shortParts.join(" · ");
  const fullParts: string[] = [];
  if (wall?.name) fullParts.push(wall.name);
  if (zoneName) {
    fullParts.push(zoneName);
  } else {
    fullParts.push(cab.name);
  }
  if (isBulk) {
    fullParts.push(bulkName || `Row ${shelfNumber} (Bulk)`);
  } else {
    const shelfDesc = layer
      ? `shelf ${shelfNumber} (${layer})`
      : `shelf ${shelfNumber}`;
    fullParts.push(shelfLabel ? `${shelfDesc} (${shelfLabel})` : shelfDesc);
    if (wine.col != null) fullParts.push(`position ${wine.col + 1}`);
    if (depthLabel) fullParts.push(depthLabel.toLowerCase());
    if (orientationText) fullParts.push(orientationText);
  }

  return {
    placed: true,
    wallId: wall?.id ?? cab.wallId,
    wallName: wall?.name ?? null,
    zoneId: desc?.zoneId ?? null,
    zoneName,
    cabinetId: cab.id,
    cabinetName: cab.name,
    rowIndex: wine.row,
    shelfNumber,
    shelfLabel,
    layer,
    isBulk,
    bulkName,
    position: !isBulk && wine.col != null ? wine.col + 1 : null,
    depthIndex,
    depthTotal,
    depthLabel,
    orientation,
    orientationOverride: isOverride,
    orientationText,
    shortText,
    fullText: fullParts.join(", "),
  };
}

// ── Displacement & Fit Checks (shared by UI, API v1, MCP) ───

export interface DisplacedBottle {
  wineId: string;
  name: string;
  vintage: number | null;
  cabinetId: string;
  row: number | null;
  col: number | null;
  depth: number;
  reason: string;
}

/**
 * Find bottles that would be displaced by resizing a cabinet, changing a row's
 * columns/depth, or converting a slotted row into a bulk row (or shrinking a
 * bulk row's capacity below its current count).
 */
export function findDisplacedBottlesForCabinetEdit(
  existing: Pick<Cabinet, "id" | "rows" | "cols" | "depth" | "storageRows" | "rowConfigs">,
  next: {
    rows: number;
    cols: number;
    depth: number;
    storageRows: StorageRow[];
    rowConfigs?: RowConfig[];
  },
  cabinetWines: Array<Pick<Wine, "id" | "name" | "vintage" | "cabinetId" | "row" | "col" | "depth">>
): DisplacedBottle[] {
  const displaced: DisplacedBottle[] = [];
  const existingBulkRows = new Set((existing.storageRows ?? []).map((sr) => sr.row));
  const nextBulkMap = new Map<number, StorageRow>();
  for (const sr of next.storageRows ?? []) {
    nextBulkMap.set(sr.row, sr);
  }

  // Track bulk row counts
  const bulkCounts = new Map<number, number>();
  for (const w of cabinetWines) {
    if (w.row == null) continue;
    if (w.row >= next.rows) {
      displaced.push({
        wineId: w.id,
        name: w.name,
        vintage: w.vintage,
        cabinetId: existing.id,
        row: w.row,
        col: w.col,
        depth: w.depth,
        reason: `Row ${w.row + 1} would be removed (new row count is ${next.rows})`,
      });
      continue;
    }

    const nextBulk = nextBulkMap.get(w.row);
    const wasBulk = existingBulkRows.has(w.row);

    if (nextBulk && !wasBulk) {
      displaced.push({
        wineId: w.id,
        name: w.name,
        vintage: w.vintage,
        cabinetId: existing.id,
        row: w.row,
        col: w.col,
        depth: w.depth,
        reason: `Row ${w.row + 1} is occupied and cannot be converted to bulk storage`,
      });
      continue;
    }

    if (!nextBulk && wasBulk) {
      displaced.push({
        wineId: w.id,
        name: w.name,
        vintage: w.vintage,
        cabinetId: existing.id,
        row: w.row,
        col: w.col,
        depth: w.depth,
        reason: `Bulk row ${w.row + 1} is occupied and cannot be converted to slots`,
      });
      continue;
    }

    if (nextBulk) {
      const count = (bulkCounts.get(w.row) ?? 0) + 1;
      bulkCounts.set(w.row, count);
      if (count > nextBulk.capacity) {
        displaced.push({
          wineId: w.id,
          name: w.name,
          vintage: w.vintage,
          cabinetId: existing.id,
          row: w.row,
          col: w.col,
          depth: w.depth,
          reason: `Bulk row ${w.row + 1} holds more bottles than new capacity (${nextBulk.capacity})`,
        });
      }
      continue;
    }

    const nextCols = getRowCols({ cols: next.cols, rowConfigs: next.rowConfigs }, w.row);
    const nextDepth = getRowDepth({ depth: next.depth, rowConfigs: next.rowConfigs }, w.row);

    if (w.col != null && w.col >= nextCols) {
      displaced.push({
        wineId: w.id,
        name: w.name,
        vintage: w.vintage,
        cabinetId: existing.id,
        row: w.row,
        col: w.col,
        depth: w.depth,
        reason: `Position ${w.col + 1} on row ${w.row + 1} exceeds new width (${nextCols})`,
      });
    } else if (w.depth >= nextDepth) {
      displaced.push({
        wineId: w.id,
        name: w.name,
        vintage: w.vintage,
        cabinetId: existing.id,
        row: w.row,
        col: w.col,
        depth: w.depth,
        reason: `Depth ${w.depth + 1} on row ${w.row + 1} exceeds new depth (${nextDepth})`,
      });
    }
  }

  return displaced;
}

/**
 * Evaluate whether a bottle size fits a row, distinguishing confirmed fit
 * (explicitly sized or standard/half on a standard row) from unknown fit
 * (e.g., bulk bin with no slot-size limit, or oversized bottle on unconfigured row).
 */
export function evaluateBottleFit(
  bottleSize: BottleSize,
  row: { isBulk: boolean; maxSize: BottleSize; maxSizeExplicit: boolean }
): "confirmed" | "unknown" | "incompatible" {
  if (row.isBulk) {
    // Bulk bins don't enforce slot geometry — standard/half fit, larger formats are unknown.
    return bottleSize === "half" || bottleSize === "standard" ? "confirmed" : "unknown";
  }
  if (bottleFitsSlot(bottleSize, row.maxSize)) {
    return "confirmed";
  }
  // A shelf restricted to standard bottles (explicitly or by default) must not be offered for a magnum.
  return "incompatible";
}

/**
 * Keep rowSizes and rowConfigs trimmed to valid row indices (< newRows) so
 * shrinking a rack never silently reassigns a label to another shelf.
 */
export function pruneRowMetadataForRows<T extends { row: number }>(
  entries: T[] | undefined,
  maxRows: number
): T[] {
  if (!entries?.length) return [];
  return entries.filter((e) => e.row >= 0 && e.row < maxRows);
}

export function normalizeRowSizes(sizes: RowSize[] | null | undefined, maxRows?: number): RowSize[] {
  if (!Array.isArray(sizes)) return [];
  const validSizes = new Set<BottleSize>(["half", "standard", "magnum", "large"]);
  const byRow = new Map<number, RowSize>();
  for (const rs of sizes) {
    if (!rs || typeof rs.row !== "number" || !Number.isInteger(rs.row) || rs.row < 0) continue;
    if (maxRows !== undefined && rs.row >= maxRows) continue;
    if (!validSizes.has(rs.maxSize)) continue;
    if (rs.maxSize === "standard") {
      byRow.delete(rs.row);
    } else {
      byRow.set(rs.row, { row: rs.row, maxSize: rs.maxSize });
    }
  }
  return Array.from(byRow.values()).sort((a, b) => a.row - b.row);
}
