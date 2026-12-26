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

  it("renders neck-first interleaved shelves as 5-front (even) + 6-back (odd) across grid, Pull button, top-down view, lists, and aria labels (#25)", () => {
    const wall = makeWall();
    const cab = makeCabinet({
      id: "c-vz",
      zoneId: "z-upper",
      name: "Upper 1–4",
      rows: 5,
      cols: 11,
      rowConfigs: [
        { row: 0, label: "Champagne", layer: "Top", interleaved: true, leftOrientation: "neck" },
        { row: 1, label: "Champagne", layer: "Bottom", stackedWithPrev: true, interleaved: true, leftOrientation: "base" },
        { row: 2, label: "Custom 9", cols: 9, interleaved: true, leftOrientation: "base" },
        { row: 3, label: "Eight Neck", cols: 8, interleaved: true, leftOrientation: "neck" },
        { row: 4, label: "Two Deep", cols: 4, depth: 2 },
      ],
    });

    // Include gaps and an individual orientation override on the neck-first shelf
    const wines = [
      makeWine({
        id: "w-pos1-override",
        cabinetId: "c-vz",
        row: 0,
        col: 0, // pos 1 (back row), manually overridden to base facing door
        orientation: "base",
        name: "Krug Grande Cuvée",
      }),
      makeWine({
        id: "w-pos2",
        cabinetId: "c-vz",
        row: 0,
        col: 1, // pos 2 (front row), default base facing door
        orientation: null,
        name: "Dom Pérignon",
      }),
      makeWine({
        id: "w-pos11",
        cabinetId: "c-vz",
        row: 0,
        col: 10, // pos 11 (back row), default neck facing door
        orientation: null,
        name: "Salon Le Mesnil",
      }),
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

    // Pull buttons: Top neck-first is 5+6, Bottom base-first is 6+5, 9-slot is 5+4, 8-slot is 4+4
    const topPullBtn = screen.getByRole("button", {
      name: /Pull out shelf 1 \(Top\) · Champagne \(5 front, 6 back\)/i,
    });
    expect(topPullBtn).toHaveTextContent("Pull 5+6");

    const bottomPullBtn = screen.getByRole("button", {
      name: /Pull out shelf 1 \(Bottom\) · Champagne \(6 front, 5 back\)/i,
    });
    expect(bottomPullBtn).toHaveTextContent("Pull 6+5");

    const ninePullBtn = screen.getByRole("button", {
      name: /Pull out shelf 2 · Custom 9 \(5 front, 4 back\)/i,
    });
    expect(ninePullBtn).toHaveTextContent("Pull 5+4");

    const eightPullBtn = screen.getByRole("button", {
      name: /Pull out shelf 3 · Eight Neck \(4 front, 4 back\)/i,
    });
    expect(eightPullBtn).toHaveTextContent("Pull 4+4");

    // Inspect the staggered grid tiers for each interleaved row
    const staggeredRows = Array.from(
      container.querySelectorAll<HTMLElement>('[data-staggered-interleaved="true"]')
    );
    expect(staggeredRows).toHaveLength(4); // Ordinary 2-deep row 4 is NOT staggered

    const extractPositions = (tierEl: Element | null) =>
      Array.from(tierEl?.querySelectorAll('[role="button"]') ?? []).map((btn) => {
        const label = btn.getAttribute("aria-label") ?? "";
        const match = label.match(/position (\d+)/i);
        return match ? Number(match[1]) : -1;
      });

    // Row 0 (11 neck-first): front = 2,4,6,8,10; back = 1,3,5,7,9,11
    const topFront = staggeredRows[0].querySelector<HTMLElement>('[data-tier="front"]');
    const topBack = staggeredRows[0].querySelector<HTMLElement>('[data-tier="back"]');
    expect(extractPositions(topFront)).toEqual([2, 4, 6, 8, 10]);
    expect(extractPositions(topBack)).toEqual([1, 3, 5, 7, 9, 11]);
    expect(topBack?.style.insetInlineStart).toBe("0px");
    expect(topFront?.style.insetInlineStart).toBe("19px");

    // Orientation override on pos 1 keeps it in the back row and preserves its override label without shifting others
    const pos1Btn = topBack?.querySelectorAll('[role="button"]')[0];
    expect(pos1Btn?.getAttribute("aria-label")).toBe(
      "Krug Grande Cuvée, shelf 1 (Top) · Champagne, back row, position 1, base facing the door"
    );
    const pos2Btn = topFront?.querySelectorAll('[role="button"]')[0];
    expect(pos2Btn?.getAttribute("aria-label")).toBe(
      "Dom Pérignon, shelf 1 (Top) · Champagne, front row, position 2, base facing the door"
    );

    // Row 1 (11 base-first): front = 1,3,5,7,9,11; back = 2,4,6,8,10
    expect(extractPositions(staggeredRows[1].querySelector('[data-tier="front"]'))).toEqual([
      1, 3, 5, 7, 9, 11,
    ]);
    expect(extractPositions(staggeredRows[1].querySelector('[data-tier="back"]'))).toEqual([
      2, 4, 6, 8, 10,
    ]);

    // Row 2 (9 base-first): front = 1,3,5,7,9; back = 2,4,6,8
    expect(extractPositions(staggeredRows[2].querySelector('[data-tier="front"]'))).toEqual([
      1, 3, 5, 7, 9,
    ]);
    expect(extractPositions(staggeredRows[2].querySelector('[data-tier="back"]'))).toEqual([
      2, 4, 6, 8,
    ]);

    // Row 3 (8 neck-first): front = 2,4,6,8; back = 1,3,5,7
    expect(extractPositions(staggeredRows[3].querySelector('[data-tier="front"]'))).toEqual([
      2, 4, 6, 8,
    ]);
    expect(extractPositions(staggeredRows[3].querySelector('[data-tier="back"]'))).toEqual([
      1, 3, 5, 7,
    ]);

    // Open the pull-out view for the 11-slot neck-first shelf
    fireEvent.click(topPullBtn);
    expect(onPullShelf).toHaveBeenCalledTimes(1);

    render(
      <InterleavedShelfView
        open
        onOpenChange={vi.fn()}
        shelf={onPullShelf.mock.calls[0][2]}
        sectionName="Upper 1–4"
        wines={wines}
      />
    );

    // Sheet description and top-down SVG accessible label agree on 5 front, 6 back
    expect(screen.getByText(/Upper 1–4 — 5 front, 6 back/i)).toBeInTheDocument();
    expect(
      screen.getByRole("img", {
        name: /Top-down view of shelf with 5 front and 6 back positions/i,
      })
    ).toBeInTheDocument();

    // Top-down SVG positions and coordinates: back = 1,3,5,7,9,11 at y=14; front = 2,4,6,8,10 at y=44
    const svgFrontNodes = Array.from(
      document.querySelectorAll<SVGGElement>('[data-topdown-tier="front"]')
    );
    const svgBackNodes = Array.from(
      document.querySelectorAll<SVGGElement>('[data-topdown-tier="back"]')
    );
    expect(svgFrontNodes.map((el) => Number(el.dataset.topdownCol) + 1)).toEqual([
      2, 4, 6, 8, 10,
    ]);
    expect(svgBackNodes.map((el) => Number(el.dataset.topdownCol) + 1)).toEqual([
      1, 3, 5, 7, 9, 11,
    ]);

    const parseTranslate = (el: Element) => {
      const m = (el.getAttribute("transform") ?? "").match(
        /translate\(([\d.]+),\s*([\d.]+)\)/
      );
      return m ? { x: Number(m[1]), y: Number(m[2]) } : { x: -1, y: -1 };
    };
    // Back row sits near back wall (y=14), front row near front rail (y=44)
    for (const el of svgBackNodes) expect(parseTranslate(el).y).toBe(14);
    for (const el of svgFrontNodes) expect(parseTranslate(el).y).toBe(44);
    // Horizontal x progresses strictly left-to-right across positions 1..11
    const allByPos = Array.from({ length: 11 }, (_, col) =>
      parseTranslate(document.querySelector(`[data-topdown-col="${col}"]`)!).x
    );
    for (let i = 1; i < allByPos.length; i++) {
      expect(allByPos[i]).toBeGreaterThan(allByPos[i - 1]);
    }
    // Top-down accessible labels reflect real tier and bottle override
    expect(
      document.querySelector('[data-topdown-col="0"]')?.getAttribute("aria-label")
    ).toBe("Krug Grande Cuvée, back row, position 1, base facing the door");
    expect(
      document.querySelector('[data-topdown-col="1"]')?.getAttribute("aria-label")
    ).toBe("Dom Pérignon, front row, position 2, base facing the door");
    expect(
      document.querySelector('[data-topdown-col="2"]')?.getAttribute("aria-label")
    ).toBe("Empty back row slot, position 3, neck facing the door");

    // Front Row and Back Row lists agree on counts, orientation subtitles, and position numbers
    const frontList = document.querySelector('[data-shelf-list="front"]');
    const backList = document.querySelector('[data-shelf-list="back"]');
    expect(frontList?.textContent).toContain("Front Row (1 / 5)");
    expect(frontList?.textContent).toContain("base facing the door");
    expect(
      Array.from(frontList?.querySelectorAll("p, span") ?? [])
        .map((el) => el.textContent?.trim())
        .filter((t): t is string => !!t && /^Pos \d+$/.test(t))
    ).toEqual(["Pos 2", "Pos 4", "Pos 6", "Pos 8", "Pos 10"]);

    expect(backList?.textContent).toContain("Back Row (2 / 6)");
    expect(backList?.textContent).toContain("neck facing the door");
    expect(
      Array.from(backList?.querySelectorAll("p, span") ?? [])
        .map((el) => el.textContent?.trim())
        .filter((t): t is string => !!t && /^Pos \d+$/.test(t))
    ).toEqual(["Pos 1", "Pos 3", "Pos 5", "Pos 7", "Pos 9", "Pos 11"]);
    expect(backList?.textContent).toContain("Base out");
  });
});
