import type { Wine, Wall, Cabinet, StorageRow, RowConfig } from "@/types/wine";
import { calcCabinetCapacity, getRowCols, getRowDepth } from "@/lib/cellar/layout";

/** Calculate total cellar capacity across all cabinets */
export function calcTotalCapacity(cabinets: Cabinet[]): number {
  return cabinets.reduce((sum, c) => sum + calcCabinetCapacity(c), 0);
}

/** Calculate cellar stats from wines and cabinets */
export function calcCellarStats(wines: Wine[], cabinets: Cabinet[]) {
  const totalBottles = wines.length;
  const totalValue = wines.reduce((sum, w) => sum + (w.price ?? 0), 0);
  const totalRetailValue = wines.reduce(
    (sum, w) => sum + (w.retailPrice ?? w.price ?? 0),
    0
  );
  const profitLoss = totalRetailValue - totalValue;
  const totalCapacity = calcTotalCapacity(cabinets);
  return { totalBottles, totalValue, totalRetailValue, profitLoss, totalCapacity };
}

/** Collect all unique tags from wines */
export function collectAllTags(wines: Wine[]): string[] {
  const tagSet = new Set<string>();
  wines.forEach((w) => w.tags?.forEach((t) => tagSet.add(t)));
  return Array.from(tagSet).sort();
}

/** Collect unique storage locations from walls */
export function collectLocations(walls: Wall[]): string[] {
  const locs = new Set<string>();
  walls.forEach((w) => locs.add(w.location || "Home"));
  return Array.from(locs).sort();
}

/** Filter wines that are unfiled (no cabinet or no position). Bulk-bin rows
 *  store wines by (cabinetId, row) without numbered slot columns (Issue #13). */
export function filterUnfiledWines(wines: Wine[], cabinets?: Cabinet[]): Wine[] {
  const bulkRows = new Set<string>();
  if (cabinets) {
    for (const c of cabinets) {
      for (const sr of c.storageRows ?? []) {
        bulkRows.add(`${c.id}:${sr.row}`);
      }
    }
  }
  return wines.filter((w) => {
    if (w.cabinetId === null || w.row === null) return true;
    if (w.col === null) {
      return !bulkRows.has(`${w.cabinetId}:${w.row}`);
    }
    return false;
  });
}

/** Determine if a wine is stored in box or bulk */
export function getWineStorageInfo(
  wine: Wine,
  cabinets: Cabinet[],
  wines: Wine[]
): { type: "box" | "bulk" | null; count: number; capacity: number } {
  if (!wine.cabinetId || wine.row === null || wine.row === undefined)
    return { type: null, count: 0, capacity: 0 };
  const cabinet = cabinets.find((c) => c.id === wine.cabinetId);
  if (!cabinet) return { type: null, count: 0, capacity: 0 };
  const sr = cabinet.storageRows?.find((s) => s.row === wine.row);
  if (!sr) return { type: null, count: 0, capacity: 0 };
  const count = wines.filter(
    (w) => w.cabinetId === wine.cabinetId && w.row === wine.row
  ).length;
  return { type: sr.type, count, capacity: sr.capacity };
}

/** Build edit-mode draft capacity info */
export function calcDraftCapacity(
  draft: { rows: number; cols: number; depth: number; storageRows: StorageRow[]; rowConfigs?: RowConfig[] }
) {
  return calcCabinetCapacity(draft);
}

/** Allocate a valid, visible column inside a bulk/case StorageRow.
 *  - Case-only bins (boxes defined and capacity <= totalBoxCap): allocates
 *    strictly within 0..totalBoxCap-1 so bottles always render inside a case.
 *  - Loose/mixed bins: allocates within totalBoxCap..capacity-1 first, falling
 *    back to any open case slot if loose space is full.
 *  Returns null if the bin has no valid open position. */
export function allocateBulkColumn(
  storageRow: StorageRow,
  existingWinesInRow: Array<{ col: number | null }>
): number | null {
  if (existingWinesInRow.length >= storageRow.capacity) return null;
  const boxes = Array.isArray(storageRow.boxes) ? storageRow.boxes : [];
  const totalBoxCap = boxes.reduce((sum, b) => sum + b, 0);
  const looseCap = Math.max(0, storageRow.capacity - totalBoxCap);
  const usedCols = new Set(
    existingWinesInRow
      .map((w) => w.col)
      .filter((c): c is number => c !== null && c !== undefined)
  );

  // Pick a column inside the first case that still has remaining capacity
  // (counting by per-case occupancy so legacy duplicate cols cannot overfill a case).
  const findOpenCaseCol = (): number | null => {
    let start = 0;
    for (const boxSize of boxes) {
      const end = start + boxSize;
      const inCase = existingWinesInRow.filter((w) => {
        const c = w.col ?? 0;
        return c >= start && c < end;
      }).length;
      if (inCase < boxSize) {
        for (let c = start; c < end; c++) {
          if (!usedCols.has(c)) return c;
        }
        return start;
      }
      start = end;
    }
    return null;
  };

  // Case-only bulk bin: only columns inside [0, totalBoxCap) are visible in cases.
  if (totalBoxCap > 0 && looseCap <= 0) {
    return findOpenCaseCol();
  }

  // Mixed or loose-only bin: prefer loose area [totalBoxCap, capacity) while loose
  // capacity remains, then fall back to any open case slot.
  const looseCount =
    totalBoxCap > 0
      ? existingWinesInRow.filter((w) => (w.col ?? 0) >= totalBoxCap).length
      : existingWinesInRow.length;
  if (looseCount < looseCap) {
    for (let c = totalBoxCap; c < storageRow.capacity; c++) {
      if (!usedCols.has(c)) return c;
    }
  }
  if (totalBoxCap > 0) {
    return findOpenCaseCol();
  }
  return null;
}

/** Return IDs of wines in a draft section that fall outside the new bounds
 *  (including bulk bottles with col=null when their row is removed — #9/#15). */
export function findOutOfBoundsWineIds(
  draft: { id: string; rows: number; cols: number; depth?: number; storageRows: StorageRow[]; rowConfigs?: RowConfig[]; isNew?: boolean },
  wines: Wine[]
): string[] {
  if (draft.isNew) return [];
  const cabinetWines = wines.filter((w) => w.cabinetId === draft.id);
  const storageRowIndicesSet = new Set(draft.storageRows.map((sr) => sr.row));
  return cabinetWines
    .filter((w) => {
      if (w.row === null) return false;
      if (w.row >= draft.rows) return true;
      if (storageRowIndicesSet.has(w.row)) return false;
      if (w.col === null) return true;
      const rowCols = getRowCols({ cols: draft.cols, rowConfigs: draft.rowConfigs }, w.row);
      const rowDepth = getRowDepth({ depth: draft.depth ?? 1, rowConfigs: draft.rowConfigs }, w.row);
      return w.col >= rowCols || (w.depth ?? 0) >= rowDepth;
    })
    .map((w) => w.id);
}

/** Count out-of-bounds wines in a draft section */
export function countOutOfBounds(
  draft: { id: string; rows: number; cols: number; depth?: number; storageRows: StorageRow[]; rowConfigs?: RowConfig[]; isNew?: boolean },
  wines: Wine[]
): number {
  return findOutOfBoundsWineIds(draft, wines).length;
}
