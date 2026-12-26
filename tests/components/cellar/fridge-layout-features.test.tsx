import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { ViewModeGrid } from "@/components/cellar/view-mode-grid";
import { DragDropProvider } from "@/components/cellar/drag-drop-context";
import { TooltipProvider } from "@/components/ui/tooltip";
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
    rows: 2,
    cols: 4,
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
    name: "Château Margaux",
    winery: "Château Margaux",
    region: "Bordeaux",
    country: "France",
    vintage: 2018,
    type: "red",
    sparkling: false,
    bottleSize: "standard",
    grapeVariety: "Cabernet Sauvignon",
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
    col: 1,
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

describe("Fridge layout features (Issues #3, #4, #5, #6)", () => {
  it("renders vertical stack, zones with manual target temps and totals, named shelves, and interleaved base/neck cues", () => {
    const wall = makeWall();
    const cabinets = [
      makeCabinet({
        id: "c-up",
        zoneId: "z-upper",
        name: "Upper 1–2",
        rows: 2,
        cols: 4,
        sortOrder: 0,
        rowConfigs: [
          { row: 0, label: "Champagne", layer: "Top" },
          { row: 1, label: "Champagne", layer: "Bottom", stackedWithPrev: true },
        ],
      }),
      makeCabinet({
        id: "c-lo",
        zoneId: "z-lower",
        name: "Lower 1",
        rows: 1,
        cols: 4,
        sortOrder: 1,
        rowConfigs: [
          { row: 0, label: "Côte de Nuits", interleaved: true, leftOrientation: "base" },
        ],
      }),
    ];

    const wines = [
      makeWine({ id: "b-up", cabinetId: "c-up", row: 0, col: 0, name: "Krug" }),
      makeWine({ id: "b-lo", cabinetId: "c-lo", row: 0, col: 1, name: "Gevrey" }),
    ];

    const { container } = render(
      <TooltipProvider>
        <DragDropProvider>
          <ViewModeGrid
            wallCabinets={cabinets}
            selectedWall={wall}
            walls={[wall]}
            cabinets={cabinets}
            displayWines={wines}
            moveMode={false}
            highlightedWineId={null}
            allTags={[]}
            onWineClick={vi.fn()}
            onWineLongPress={vi.fn()}
            onWineDrop={vi.fn()}
            onSlotClick={vi.fn()}
            onDepthSlotClick={vi.fn()}
            onBulkZoneClick={vi.fn()}
            onEnterEditMode={vi.fn()}
            onWallChanges={vi.fn().mockResolvedValue(undefined)}
            onWallsChanged={vi.fn().mockResolvedValue(undefined)}
            onAddWine={vi.fn().mockResolvedValue(undefined)}
          />
        </DragDropProvider>
      </TooltipProvider>
    );

    // Vertical stack layout mode (Issue #5)
    expect(container.querySelector('[data-layout-mode="vertical"]')).toBeTruthy();

    // Temperature zones with explicit manual target label and zone + overall totals (Issue #4)
    expect(screen.getByText(/Target 12 °C \(manual\)/i)).toBeInTheDocument();
    expect(screen.getByText(/Target 18 °C \(manual\)/i)).toBeInTheDocument();
    expect(screen.getByText(/Overall:\s*2\/12/i)).toBeInTheDocument();

    // Named shelves + stacked layers + accents (Issue #6)
    expect(screen.getByText("1 (Top) · Champagne")).toBeInTheDocument();
    expect(screen.getByText("1 (Bottom) · Champagne")).toBeInTheDocument();
    expect(screen.getByText("1 · Côte de Nuits")).toBeInTheDocument();

    // Interleaved cues: col 1 (pos 2) with leftOrientation=base has neck facing door (Issue #3)
    const neckBottle = container.querySelector('[data-orientation="neck"]');
    expect(neckBottle).toBeTruthy();
    expect(neckBottle?.getAttribute("aria-label")).toMatch(/neck facing the door/i);

    // Empty slots on the interleaved row indicate expected orientation
    const emptyBase = container.querySelector('[data-expected-orientation="base"]');
    const emptyNeck = container.querySelector('[data-expected-orientation="neck"]');
    expect(emptyBase).toBeTruthy();
    expect(emptyNeck).toBeTruthy();
  });
});
