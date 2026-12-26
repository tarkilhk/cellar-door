import { useEffect } from "react";
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { ViewModeGrid } from "@/components/cellar/view-mode-grid";
import { DepthSideView } from "@/components/cellar/depth-side-view";
import { InterleavedShelfView } from "@/components/cellar/interleaved-shelf-view";
import { EditModeProvider, useEditMode } from "@/components/cellar/edit-mode-context";
import { EditModeView } from "@/components/cellar/edit-mode-view";
import { DragDropProvider } from "@/components/cellar/drag-drop-context";
import { TooltipProvider } from "@/components/ui/tooltip";
import { filterUnfiledWines } from "@/lib/cellar-utils";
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

  it("preserves saved section sortOrder across zones and unassigned sections (#21) and dims filtered bottles instead of showing them empty (#19)", () => {
    const wall = makeWall();
    // Saved order puts Lower first, an Unassigned section in the middle, and Upper last.
    const cabinets = [
      makeCabinet({ id: "c-lower", zoneId: "z-lower", name: "Lower First", rows: 1, cols: 2, sortOrder: 0 }),
      makeCabinet({ id: "c-mid", zoneId: null, name: "Middle Rack", rows: 1, cols: 2, sortOrder: 1 }),
      makeCabinet({ id: "c-upper", zoneId: "z-upper", name: "Upper Last", rows: 1, cols: 2, sortOrder: 2 }),
    ];
    const wines = [
      makeWine({ id: "w-red", cabinetId: "c-lower", row: 0, col: 0, type: "red", name: "Latour" }),
      makeWine({ id: "w-white", cabinetId: "c-upper", row: 0, col: 0, type: "white", name: "Montrachet" }),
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
            matchedWineIds={new Set(["w-red"])}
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

    // #21: DOM order matches saved sortOrder (Lower First -> Middle Rack -> Upper Last)
    const cabIds = Array.from(container.querySelectorAll('[id^="cabinet-"]')).map((el) => el.id);
    expect(cabIds).toEqual(["cabinet-c-lower", "cabinet-c-mid", "cabinet-c-upper"]);

    // #19: Overall wall total still reports both real bottles (2/6), and non-matching bottle is dimmed, not empty
    expect(screen.getByText(/Overall:\s*2\/6/i)).toBeInTheDocument();
    const dimmed = container.querySelectorAll('[data-dimmed="true"]');
    expect(dimmed).toHaveLength(1);
    expect(dimmed[0].getAttribute("aria-label")).toContain("Montrachet");
  });

  it("passes selected depth index when clicking Back slot in DepthSideView (#12) and excludes bulk-bin bottles from unfiled (#13)", () => {
    const onEmpty = vi.fn();
    const frontWine = makeWine({ id: "w-front", cabinetId: "c1", row: 0, col: 0, depth: 0, name: "Front Bottle" });
    render(
      <DepthSideView
        open
        onOpenChange={vi.fn()}
        row={0}
        col={0}
        depth={2}
        wines={[frontWine]}
        sectionName="Deep Rack"
        onEmptySlotClick={onEmpty}
      />
    );
    fireEvent.click(screen.getByText("Tap to add wine"));
    expect(onEmpty).toHaveBeenCalledWith(1);

    // #13: bulk-row wine with col: null must NOT be treated as unfiled
    const bulkCab = makeCabinet({
      id: "c-bulk",
      rows: 2,
      cols: 4,
      storageRows: [{ row: 1, name: "Bottom Bin", type: "bulk", capacity: 12 }],
    });
    const bulkBottle = makeWine({ id: "w-bulk", cabinetId: "c-bulk", row: 1, col: null });
    const realUnfiled = makeWine({ id: "w-unfiled", cabinetId: null, row: null, col: null });
    const unfiled = filterUnfiledWines([bulkBottle, realUnfiled], [bulkCab]);
    expect(unfiled.map((w) => w.id)).toEqual(["w-unfiled"]);
  });

  it("renders vertical DropZones between stacked wine racks in vertical layout edit mode", () => {
    const cab1 = makeCabinet({ id: "c1", name: "Upper Rack", rows: 1, cols: 3, sortOrder: 0 });
    const cab2 = makeCabinet({ id: "c2", name: "Lower Rack", rows: 1, cols: 3, sortOrder: 1 });
    const verticalWall = makeWall({ layoutMode: "vertical" });

    function Harness() {
      const { initDrafts, draftSections, draftLayoutMode, draftZones } = useEditMode();
      useEffect(() => {
        initDrafts([cab1, cab2], verticalWall);
      }, [initDrafts]);
      return (
        <EditModeView
          draftSections={draftSections}
          draftLayoutMode={draftLayoutMode}
          draftZones={draftZones}
          selectedSectionId={null}
          selectedWallId="w1"
          displayWines={[]}
          activeRowPopover={null}
          onChangeLayoutMode={vi.fn()}
          onChangeZones={vi.fn()}
          onUpdateDraft={vi.fn()}
          onDropTemplate={vi.fn()}
          onDropReorder={vi.fn()}
          onWineClick={vi.fn()}
          onWineDrop={vi.fn()}
          onRowStorageDrop={vi.fn()}
          onRowCaseDrop={vi.fn()}
          onRowClick={vi.fn()}
          onBulkZoneClick={vi.fn()}
          onCloseRowPopover={vi.fn()}
          onRowTypeChange={vi.fn()}
          onRowStorageUpdate={vi.fn()}
          onRowConfigUpdate={vi.fn()}
          onRowSizeChange={vi.fn()}
        />
      );
    }

    const { container } = render(
      <TooltipProvider>
        <DragDropProvider>
          <EditModeProvider>
            <Harness />
          </EditModeProvider>
        </DragDropProvider>
      </TooltipProvider>
    );

    const verticalZones = container.querySelectorAll('[data-orientation="vertical"][data-drop-index]');
    expect(verticalZones).toHaveLength(3);
    expect(Array.from(verticalZones).map((el) => el.getAttribute("data-drop-index"))).toEqual([
      "0",
      "1",
      "2",
    ]);
  });

  it("renders 11-slot interleaved shelves as staggered 6-front + 5-back rows and opens the top-down shelf drawer", () => {
    const wall = makeWall();
    const cab = makeCabinet({
      id: "c-bn",
      zoneId: "z-lower",
      name: "Wine Rack",
      rows: 1,
      cols: 11,
      rowConfigs: [{ row: 0, label: "Bordeaux", interleaved: true, leftOrientation: "base" }],
    });
    const wines = [
      makeWine({ id: "w-f1", cabinetId: "c-bn", row: 0, col: 0, name: "Château Margaux" }),
      makeWine({ id: "w-b1", cabinetId: "c-bn", row: 0, col: 1, name: "Pichon Lalande" }),
    ];
    const onPullShelf = vi.fn();

    const { container } = render(
      <TooltipProvider>
        <DragDropProvider>
          <ViewModeGrid
            wallCabinets={[cab]}
            selectedWall={wall}
            walls={[wall]}
            cabinets={[cab]}
            displayWines={wines}
            moveMode={false}
            highlightedWineId={null}
            allTags={[]}
            onWineClick={vi.fn()}
            onWineLongPress={vi.fn()}
            onWineDrop={vi.fn()}
            onSlotClick={vi.fn()}
            onDepthSlotClick={vi.fn()}
            onInterleavedShelfClick={onPullShelf}
            onBulkZoneClick={vi.fn()}
            onEnterEditMode={vi.fn()}
            onWallChanges={vi.fn().mockResolvedValue(undefined)}
            onWallsChanged={vi.fn().mockResolvedValue(undefined)}
            onAddWine={vi.fn().mockResolvedValue(undefined)}
          />
        </DragDropProvider>
      </TooltipProvider>
    );

    // Staggered layout: 6 front slots + 5 back slots
    expect(container.querySelector('[data-staggered-interleaved="true"]')).toBeTruthy();
    const frontTier = container.querySelector('[data-tier="front"]');
    const backTier = container.querySelector('[data-tier="back"]');
    expect(frontTier?.querySelectorAll('[role="button"]')).toHaveLength(6);
    expect(backTier?.querySelectorAll('[role="button"]')).toHaveLength(5);

    // Pull 6+5 button triggers top-down drawer callback
    const pullBtn = screen.getByRole("button", { name: /Pull out shelf 1 · Bordeaux/i });
    fireEvent.click(pullBtn);
    expect(onPullShelf).toHaveBeenCalledTimes(1);
    expect(onPullShelf.mock.calls[0][0]).toBe("c-bn");
    expect(onPullShelf.mock.calls[0][1]).toBe(0);

    // Top-down InterleavedShelfView renders all 11 interlocking silhouettes and routes clicks
    const onWineClick = vi.fn();
    const onEmptySlotClick = vi.fn();
    render(
      <InterleavedShelfView
        open
        onOpenChange={vi.fn()}
        shelf={onPullShelf.mock.calls[0][2]}
        sectionName="Wine Rack"
        wines={wines}
        onWineClick={onWineClick}
        onEmptySlotClick={onEmptySlotClick}
      />
    );

    expect(screen.getByText(/Front Row \(1 \/ 6\)/i)).toBeInTheDocument();
    expect(screen.getByText(/Back Row \(1 \/ 5\)/i)).toBeInTheDocument();

    // Clicking a filled back bottle in the top-down SVG opens that wine
    const backBottleSvg = document.querySelector('[data-topdown-col="1"]');
    expect(backBottleSvg).toBeTruthy();
    fireEvent.click(backBottleSvg!);
    expect(onWineClick).toHaveBeenCalledWith(wines[1]);

    // Clicking an empty back slot in the top-down SVG targets that exact colIndex (3)
    const emptyBackSvg = document.querySelector('[data-topdown-col="3"]');
    expect(emptyBackSvg).toBeTruthy();
    fireEvent.click(emptyBackSvg!);
    expect(onEmptySlotClick).toHaveBeenCalledWith(3);
  });

  it("centers narrower shelves horizontally within the fridge width for both staggered interleaved and regular rows", () => {
    const wall = makeWall();
    const cab = makeCabinet({
      id: "c-mixed",
      zoneId: "z-upper",
      name: "Upper",
      rows: 4,
      cols: 11,
      rowConfigs: [
        { row: 0, label: "Loire", interleaved: true, leftOrientation: "base" },
        { row: 1, label: "NZ-AU / AU-DE-CH", cols: 9, interleaved: true, leftOrientation: "base" },
        { row: 2, label: "Wide Flat", cols: 6 },
        { row: 3, label: "Narrow Flat", cols: 4 },
      ],
    });

    const { container } = render(
      <TooltipProvider>
        <DragDropProvider>
          <ViewModeGrid
            wallCabinets={[cab]}
            selectedWall={wall}
            walls={[wall]}
            cabinets={[cab]}
            displayWines={[]}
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

    const tracks = Array.from(
      container.querySelectorAll<HTMLElement>('[data-row-track="true"]')
    );
    expect(tracks).toHaveLength(4);

    // Every row track is horizontally centered inside a full-width shelf wrapper
    for (const track of tracks) {
      expect(track.className).toContain("mx-auto");
      expect(track.parentElement?.className).toContain("w-full");
    }

    // Staggered 6+5 row track is 260px; narrower 5+4 row track is 216px
    expect(tracks[0].style.width).toBe("260px");
    expect(tracks[1].style.width).toBe("216px");
    expect(tracks[1].querySelector('[data-tier="front"]')?.querySelectorAll('[role="button"]')).toHaveLength(5);
    expect(tracks[1].querySelector('[data-tier="back"]')?.querySelectorAll('[role="button"]')).toHaveLength(4);

    // Regular flat rows shrink-wrap with w-fit so mx-auto centers shorter rows
    expect(tracks[2].className).toContain("w-fit");
    expect(tracks[3].className).toContain("w-fit");
    expect(tracks[3].querySelectorAll('[role="button"]')).toHaveLength(4);
  });
});
