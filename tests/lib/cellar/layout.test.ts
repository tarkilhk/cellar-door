import { describe, it, expect } from "vitest";
import {
  buildWallShelfMap,
  calcCabinetCapacity,
  calcWallTotals,
  describeWineLocation,
  evaluateBottleFit,
  findDisplacedBottlesForCabinetEdit,
  getEffectiveOrientation,
  getExpectedOrientation,
  getInterleavedRowCounts,
  getInterleavedSlotTier,
  getInterleavedTrackGeometry,
  getMaxRowTrackPixelWidth,
  getRowDepth,
  getRowTrackPixelWidth,
  normalizeRowConfigs,
  normalizeWallZones,
} from "@/lib/cellar/layout";
import type { Cabinet, Wall, Wine } from "@/types/wine";

function makeWall(overrides: Partial<Wall> = {}): Wall {
  return {
    id: "w1",
    userId: "u1",
    name: "Main Fridge",
    location: "Home",
    sortOrder: 0,
    layoutMode: "vertical",
    zones: [
      { id: "z-upper", name: "Upper", targetTemp: 12, tempUnit: "C", sortOrder: 0 },
      { id: "z-lower", name: "Lower", targetTemp: 18, tempUnit: "C", sortOrder: 1 },
    ],
    ...overrides,
  };
}

function makeCabinet(overrides: Partial<Cabinet> = {}): Cabinet {
  return {
    id: "c1",
    userId: "u1",
    wallId: "w1",
    zoneId: null,
    name: "Section",
    rows: 4,
    cols: 11,
    depth: 1,
    storageRows: [],
    rowSizes: [],
    rowConfigs: [],
    sortOrder: 0,
    ...overrides,
  };
}

function makeWine(overrides: Partial<Wine> = {}): Wine {
  return {
    id: "b1",
    userId: "u1",
    cabinetId: "c1",
    barcode: "",
    name: "Test Wine",
    winery: "Domaine Test",
    region: "Bordeaux",
    country: "France",
    vintage: 2019,
    type: "red",
    sparkling: false,
    bottleSize: "standard",
    grapeVariety: "Cabernet",
    userRating: null,
    imageUrl: "",
    price: null,
    retailPrice: null,
    purchaseDate: "",
    drinkBy: "",
    notes: "",
    description: "",
    foodPairings: "",
    alcohol: "",
    row: 0,
    col: 0,
    depth: 0,
    zone: "",
    orientation: null,
    tastingNotes: null,
    disposition: "",
    drinkWindow: "",
    aiRatings: null,
    tags: [],
    addedAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

describe("cellar layout helpers", () => {
  it("computes the Vinvautz 168-bottle dual-zone totals accurately", () => {
    const wall = makeWall();
    const cabinets = [
      makeCabinet({
        id: "u1-3",
        zoneId: "z-upper",
        name: "Upper 1–3",
        rows: 4,
        cols: 11,
        sortOrder: 0,
        rowConfigs: [
          { row: 0, label: "Champagne", layer: "Top" },
          { row: 1, label: "Champagne", layer: "Bottom", stackedWithPrev: true },
        ],
      }),
      makeCabinet({ id: "u4", zoneId: "z-upper", name: "Upper 4", rows: 1, cols: 8, sortOrder: 1 }),
      makeCabinet({
        id: "l1-10",
        zoneId: "z-lower",
        name: "Lower 1–10",
        rows: 10,
        cols: 11,
        sortOrder: 2,
        rowConfigs: [
          { row: 0, label: "Bordeaux" },
          { row: 1, label: "Bordeaux" },
          { row: 2, label: "Rhône / Italy", interleaved: true, leftOrientation: "base" },
        ],
      }),
      makeCabinet({
        id: "lbase",
        zoneId: "z-lower",
        name: "Lower Base",
        rows: 1,
        cols: 6,
        sortOrder: 3,
        rowConfigs: [{ row: 0, label: "Base" }],
      }),
    ];

    const wines = [
      makeWine({ id: "w-up", cabinetId: "u1-3", row: 0, col: 3 }),
      makeWine({ id: "w-lo", cabinetId: "l1-10", row: 2, col: 6 }),
    ];

    const totals = calcWallTotals(wall, cabinets, wines);
    expect(totals.capacity).toBe(168);
    expect(totals.occupied).toBe(2);
    expect(totals.zones[0].capacity).toBe(52);
    expect(totals.zones[0].occupied).toBe(1);
    expect(totals.zones[1].capacity).toBe(116);
    expect(totals.zones[1].occupied).toBe(1);

    // Move upper bottle to lower zone
    const moved = [
      makeWine({ id: "w-up", cabinetId: "l1-10", row: 0, col: 3 }),
      makeWine({ id: "w-lo", cabinetId: "l1-10", row: 2, col: 6 }),
    ];
    const after = calcWallTotals(wall, cabinets, moved);
    expect(after.zones[0].occupied).toBe(0);
    expect(after.zones[1].occupied).toBe(2);
    expect(after.occupied).toBe(2);
    expect(after.capacity).toBe(168);
  });

  it("restarts shelf numbers per zone and distinguishes stacked layers and repeated labels", () => {
    const wall = makeWall();
    const cabinets = [
      makeCabinet({
        id: "u1-3",
        zoneId: "z-upper",
        name: "Upper 1–3",
        rows: 4,
        cols: 11,
        sortOrder: 0,
        rowConfigs: [
          { row: 0, label: "Champagne", layer: "Top" },
          { row: 1, label: "Champagne", layer: "Bottom", stackedWithPrev: true },
        ],
      }),
      makeCabinet({ id: "u4", zoneId: "z-upper", name: "Upper 4", rows: 1, cols: 8, sortOrder: 1 }),
      makeCabinet({
        id: "l1-10",
        zoneId: "z-lower",
        name: "Lower 1–10",
        rows: 4,
        cols: 11,
        sortOrder: 2,
        rowConfigs: [
          { row: 0, label: "Bordeaux" },
          { row: 1, label: "Bordeaux" },
          { row: 2, label: "Rhône / Italy", interleaved: true, leftOrientation: "base" },
        ],
      }),
    ];

    const map = buildWallShelfMap(cabinets, wall);
    expect(map.get("u1-3:0")?.shelfNumber).toBe(1);
    expect(map.get("u1-3:0")?.layer).toBe("Top");
    expect(map.get("u1-3:1")?.shelfNumber).toBe(1);
    expect(map.get("u1-3:1")?.layer).toBe("Bottom");
    expect(map.get("u1-3:2")?.shelfNumber).toBe(2);
    expect(map.get("u4:0")?.shelfNumber).toBe(4);
    // Lower restarts at 1
    expect(map.get("l1-10:0")?.shelfNumber).toBe(1);
    expect(map.get("l1-10:1")?.shelfNumber).toBe(2);
    expect(map.get("l1-10:2")?.shelfNumber).toBe(3);

    const loc1 = describeWineLocation(makeWine({ cabinetId: "l1-10", row: 0, col: 3 }), cabinets, [wall]);
    expect(loc1.shortText).toBe("Lower · 1 · Bordeaux · position 4");
    const loc2 = describeWineLocation(makeWine({ cabinetId: "l1-10", row: 1, col: 3 }), cabinets, [wall]);
    expect(loc2.shortText).toBe("Lower · 2 · Bordeaux · position 4");
    const loc3 = describeWineLocation(makeWine({ cabinetId: "l1-10", row: 2, col: 3 }), cabinets, [wall]);
    expect(loc3.shortText).toBe("Lower · 3 · Rhône / Italy · position 4");
    expect(loc3.orientation).toBe("neck");
    expect(loc3.fullText).toContain("neck facing the door");
    const loc4 = describeWineLocation(makeWine({ cabinetId: "l1-10", row: 3, col: 1 }), cabinets, [wall]);
    expect(loc4.shortText).toBe("Lower · 4 · position 2");
  });

  it("supports per-row bottle counts and depth overrides in capacity calculation", () => {
    const cab = makeCabinet({
      rows: 3,
      cols: 11,
      depth: 1,
      rowConfigs: [
        { row: 1, cols: 8 },
        { row: 2, cols: 6, depth: 2 },
      ],
    });
    expect(calcCabinetCapacity(cab)).toBe(11 + 8 + 12);

    // Interleaved rows always count 1 bottle per position (never 2x), even on a depth-2 cabinet
    const interleavedCab = makeCabinet({
      rows: 1,
      cols: 11,
      depth: 2,
      rowConfigs: [{ row: 0, interleaved: true, leftOrientation: "base" }],
    });
    expect(calcCabinetCapacity(interleavedCab)).toBe(11);
  });

  it("handles interleaved alternating orientation and single-bottle override", () => {
    const cab = makeCabinet({
      rowConfigs: [{ row: 0, interleaved: true, leftOrientation: "base" }],
    });
    expect(getExpectedOrientation(cab, 0, 0)).toBe("base");
    expect(getExpectedOrientation(cab, 0, 1)).toBe("neck");
    expect(getExpectedOrientation(cab, 0, 2)).toBe("base");
    expect(getExpectedOrientation(cab, 0, 3)).toBe("neck");

    const normal = getEffectiveOrientation(makeWine({ row: 0, col: 3, orientation: null }), cab);
    expect(normal).toEqual({ orientation: "neck", isOverride: false, expected: "neck" });

    const flipped = getEffectiveOrientation(makeWine({ row: 0, col: 3, orientation: "base" }), cab);
    expect(flipped).toEqual({ orientation: "base", isOverride: true, expected: "neck" });
  });

  it("strips whitespace-only shelf labels and preserves accents/punctuation", () => {
    const cleaned = normalizeRowConfigs([
      { row: 0, label: "   " },
      { row: 1, label: "  Côte de Nuits / Rhône  " },
    ]);
    expect(cleaned).toEqual([{ row: 1, label: "Côte de Nuits / Rhône" }]);
  });

  it("normalizes wall zones and drops empty names", () => {
    const zones = normalizeWallZones([
      { id: "z1", name: " Upper ", targetTemp: 12, tempUnit: "C", sortOrder: 1 },
      { id: "z2", name: "   ", targetTemp: null, sortOrder: 0 },
    ]);
    expect(zones).toHaveLength(1);
    expect(zones[0].name).toBe("Upper");
  });

  it("detects displaced bottles when shrinking width, depth, rows, or converting to bulk", () => {
    const existing = makeCabinet({ id: "c1", rows: 4, cols: 11, depth: 1 });
    const wines = [makeWine({ id: "b1", cabinetId: "c1", row: 1, col: 10, depth: 0 })];

    const shrinkCol = findDisplacedBottlesForCabinetEdit(
      existing,
      { rows: 4, cols: 8, depth: 1, storageRows: [] },
      wines
    );
    expect(shrinkCol).toHaveLength(1);
    expect(shrinkCol[0].wineId).toBe("b1");

    const convertBulk = findDisplacedBottlesForCabinetEdit(
      existing,
      { rows: 4, cols: 11, depth: 1, storageRows: [{ row: 1, name: "Bin", type: "bulk", capacity: 20 }] },
      wines
    );
    expect(convertBulk).toHaveLength(1);
    expect(convertBulk[0].reason).toMatch(/bulk/i);
  });

  it("evaluates bottle fit distinguishing confirmed, unknown, and incompatible", () => {
    expect(evaluateBottleFit("magnum", { isBulk: false, maxSize: "standard", maxSizeExplicit: false })).toBe("incompatible");
    expect(evaluateBottleFit("magnum", { isBulk: false, maxSize: "magnum", maxSizeExplicit: true })).toBe("confirmed");
    expect(evaluateBottleFit("magnum", { isBulk: true, maxSize: "standard", maxSizeExplicit: false })).toBe("unknown");
  });

  it("computes staggered 6-front width for 11-bottle interleaved shelves", () => {
    // 11 flat slots = 11 * 40 + 10 * 2 = 460px
    expect(getRowTrackPixelWidth(11, false)).toBe(460);
    // 11 interleaved slots = 6 front bases (6 * 40 + 5 * 4 = 260px), 5 back necks tucked within
    expect(getRowTrackPixelWidth(11, true)).toBe(260);
    // 10 interleaved slots = 5 front (216px) + 5 back shifted right (25 + 5*34 + 4*10 = 235px)
    expect(getRowTrackPixelWidth(10, true)).toBe(235);

    const fridge = makeCabinet({
      rows: 2,
      cols: 11,
      rowConfigs: [
        { row: 0, interleaved: true, leftOrientation: "base" },
        { row: 1, interleaved: true, leftOrientation: "base" },
      ],
    });
    expect(getMaxRowTrackPixelWidth(fridge)).toBe(260);
  });

  it("maps neck-first interleaved positions to 5-front + 6-back and preserves base-first, 9-slot, 8-slot, and ordinary 2-deep shelves (#25)", () => {
    // 11-slot neck-first: front = 2,4,6,8,10 (5), back = 1,3,5,7,9,11 (6)
    expect(getInterleavedRowCounts(11, "neck")).toEqual({ frontCount: 5, backCount: 6 });
    const neckFrontPositions: number[] = [];
    const neckBackPositions: number[] = [];
    for (let col = 0; col < 11; col++) {
      if (getInterleavedSlotTier(col, "neck") === "front") {
        neckFrontPositions.push(col + 1);
      } else {
        neckBackPositions.push(col + 1);
      }
    }
    expect(neckFrontPositions).toEqual([2, 4, 6, 8, 10]);
    expect(neckBackPositions).toEqual([1, 3, 5, 7, 9, 11]);

    // 11-slot base-first: front = 1,3,5,7,9,11 (6), back = 2,4,6,8,10 (5)
    expect(getInterleavedRowCounts(11, "base")).toEqual({ frontCount: 6, backCount: 5 });
    // Custom 9-slot base-first: 5+4
    expect(getInterleavedRowCounts(9, "base")).toEqual({ frontCount: 5, backCount: 4 });
    // 8-slot base-first and neck-first: both 4+4 with opposite side assignments
    expect(getInterleavedRowCounts(8, "base")).toEqual({ frontCount: 4, backCount: 4 });
    expect(getInterleavedRowCounts(8, "neck")).toEqual({ frontCount: 4, backCount: 4 });
    expect(
      Array.from({ length: 8 }, (_, col) => col + 1).filter(
        (pos) => getInterleavedSlotTier(pos - 1, "neck") === "front"
      )
    ).toEqual([2, 4, 6, 8]);
    expect(
      Array.from({ length: 8 }, (_, col) => col + 1).filter(
        (pos) => getInterleavedSlotTier(pos - 1, "base") === "front"
      )
    ).toEqual([1, 3, 5, 7]);

    // Staggered track geometry aligns neck-first (254px, back starts at 0, front starts at 19)
    // symmetrically inside a 260px base-first fridge track (+3px on each side)
    const neckGeom = getInterleavedTrackGeometry(11, false, "neck");
    expect(neckGeom.backOffsetLeftPx).toBe(0);
    expect(neckGeom.frontOffsetLeftPx).toBe(19);
    expect(neckGeom.width).toBe(254);
    expect(getRowTrackPixelWidth(11, true, false, "neck")).toBe(254);
    // Even-count shelves have identical total width regardless of leftOrientation
    expect(getRowTrackPixelWidth(8, true, false, "base")).toBe(191);
    expect(getRowTrackPixelWidth(8, true, false, "neck")).toBe(191);

    // Reload normalization preserves neck-first config, capacity stays 11, and ordinary 2-deep is unchanged
    const normalized = normalizeRowConfigs([
      { row: 0, label: "Champagne", layer: "Top", interleaved: true, leftOrientation: "neck" },
      { row: 1, label: "Champagne", layer: "Bottom", stackedWithPrev: true, interleaved: true, leftOrientation: "base" },
      { row: 2, label: "Standard 2-Deep", cols: 6, depth: 2 },
    ]);
    expect(normalized[0]).toEqual({
      row: 0,
      label: "Champagne",
      layer: "Top",
      interleaved: true,
      leftOrientation: "neck",
    });
    const cab = makeCabinet({ rows: 3, cols: 11, depth: 1, rowConfigs: normalized });
    expect(getRowDepth(cab, 0)).toBe(1);
    expect(getRowDepth(cab, 1)).toBe(1);
    expect(getRowDepth(cab, 2)).toBe(2);
    expect(calcCabinetCapacity(cab)).toBe(11 + 11 + 12);
    expect(getMaxRowTrackPixelWidth(cab)).toBe(260);
  });
});
