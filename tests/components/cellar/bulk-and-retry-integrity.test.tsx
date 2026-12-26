import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, renderHook, act, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import type { Cabinet, Wall, Wine } from "@/types/wine";

// ── Shared fixtures ───────────────────────────────────────────

function makeWall(overrides: Partial<Wall> = {}): Wall {
  return {
    id: "w1",
    userId: "u1",
    name: "Main Wall",
    location: "Home",
    sortOrder: 0,
    layoutMode: "grid",
    zones: [],
    revision: 1,
    ...overrides,
  };
}

function makeCabinet(overrides: Partial<Cabinet> = {}): Cabinet {
  return {
    id: "c1",
    userId: "u1",
    wallId: "w1",
    zoneId: null,
    name: "Case Rack",
    rows: 2,
    cols: 3,
    depth: 1,
    storageRows: [],
    rowSizes: [],
    rowConfigs: [],
    sortOrder: 0,
    revision: 1,
    ...overrides,
  };
}

function makeWine(overrides: Partial<Wine> = {}): Wine {
  return {
    id: "b1",
    userId: "u1",
    cabinetId: null,
    barcode: "",
    name: "Test Bordeaux",
    winery: "Chateau Test",
    region: "Bordeaux",
    country: "France",
    vintage: 2019,
    type: "red",
    sparkling: false,
    bottleSize: "standard",
    grapeVariety: "Merlot",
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
    row: null,
    col: null,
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

// ── Mocks ─────────────────────────────────────────────────────

const mockData = vi.hoisted(() => ({
  wines: [] as Wine[],
  cabinets: [] as Cabinet[],
  walls: [] as Wall[],
  saveWallLayout: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("@/lib/data", () => ({
  fetchWines: vi.fn(async () => mockData.wines),
  fetchCabinets: vi.fn(async () => mockData.cabinets),
  fetchWalls: vi.fn(async () => mockData.walls),
  fetchCellarSettings: vi.fn(async () => ({ cellarName: "", onboarded: true })),
  saveCellarSettings: vi.fn(async () => ({ cellarName: "", onboarded: true })),
  editWine: vi.fn(async () => null),
  bulkDeleteWines: vi.fn(async () => 0),
  createCabinet: vi.fn(),
  editCabinet: vi.fn(),
  removeCabinet: vi.fn(),
  createWall: vi.fn(),
  editWall: vi.fn(),
  removeWall: vi.fn(),
  saveWallLayout: (...args: unknown[]) => mockData.saveWallLayout(...args),
  invalidateReadCache: vi.fn(),
  submitCdRating: vi.fn(),
  fetchCommunityScore: vi.fn().mockResolvedValue(null),
  fetchCommunityRatings: vi.fn().mockResolvedValue([]),
}));

vi.mock("@/components/auth-provider", () => ({
  useAuth: () => ({
    user: { displayName: "Owner" },
    devMode: false,
    demoMode: false,
    userId: "u1",
  }),
}));

vi.mock("@/hooks/use-tier", () => ({
  useTier: () => ({
    tier: "PREMIUM",
    hasAI: false,
    userId: "u1",
    can: () => false,
    canUseAi: () => false,
  }),
}));

vi.mock("@/hooks/use-ai-toggle", () => ({
  useAiToggle: () => ({ aiUserEnabled: false }),
}));

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock("@/components/ui/custom-toast", () => ({
  toast: {
    error: (...args: unknown[]) => mockData.toastError(...args),
    success: vi.fn(),
    info: vi.fn(),
  },
}));

vi.mock("@/contexts/wine-data-context", () => ({
  useWineData: () => ({
    wines: mockData.wines,
    cabinets: mockData.cabinets,
    walls: mockData.walls,
    allTags: [],
    showInCellar: vi.fn(),
  }),
}));

import { WineDetailDialog } from "@/components/wine/wine-detail-dialog";
import { BulkStorageZone } from "@/components/cellar/bulk-storage-zone";
import { DragDropProvider } from "@/components/cellar/drag-drop-context";
import { TooltipProvider } from "@/components/ui/tooltip";
import { EditModeProvider, useEditMode } from "@/components/cellar/edit-mode-context";
import { useCellar } from "@/hooks/use-cellar";

beforeEach(() => {
  vi.clearAllMocks();
  mockData.saveWallLayout.mockReset();
  mockData.wines = [];
  mockData.cabinets = [];
  mockData.walls = [];
});

describe("Issue 1B: Case-only bulk bin placement allocates valid visible position", () => {
  it("places a bottle moved into a case-only bulk bin (boxes=[6], capacity=6) inside 0..5 so it is visible in BulkStorageZone", async () => {
    const caseOnlyCab = makeCabinet({
      id: "c-case",
      rows: 1,
      cols: 4,
      storageRows: [{ row: 0, name: "Case Row", type: "bulk", capacity: 6, boxes: [6] }],
    });
    const placedInCab = makeWine({
      id: "b-move",
      cabinetId: "c-case",
      row: null,
      col: null,
    });
    mockData.walls = [makeWall()];
    mockData.cabinets = [caseOnlyCab];
    mockData.wines = [placedInCab];

    const onSaveMove = vi.fn().mockResolvedValue(undefined);
    const { rerender } = render(
      <WineDetailDialog
        wine={placedInCab}
        open
        initialEditing
        onOpenChange={vi.fn()}
        onSave={onSaveMove}
      />
    );

    const shelfSelect = screen.getByLabelText("Shelf");
    fireEvent.change(shelfSelect, { target: { value: "0" } });
    fireEvent.click(screen.getByRole("button", { name: /Save Changes/i }));

    await waitFor(() => expect(onSaveMove).toHaveBeenCalledTimes(1));
    const savedPatch = onSaveMove.mock.calls[0][1] as Partial<Wine>;
    // Must be inside case capacity (0..5), NEVER col=6 (outside case capacity!)
    expect(savedPatch.col).toBeGreaterThanOrEqual(0);
    expect(savedPatch.col).toBeLessThan(6);

    // Confirm BulkStorageZone visibly displays it inside the 6-pk case (1/6)
    const placedWine = { ...placedInCab, row: 0, col: savedPatch.col! };
    rerender(
      <TooltipProvider>
        <DragDropProvider>
          <BulkStorageZone
            cabinetId="c-case"
            rowIndex={0}
            storageRow={caseOnlyCab.storageRows[0]}
            wines={[placedWine]}
          />
        </DragDropProvider>
      </TooltipProvider>
    );
    // Both the row header AND the 6-pk case visibly display 1/6 (not 0/6 on the case!)
    expect(screen.getAllByText("1/6")).toHaveLength(2);
  });

  it("rejects moving a bottle into a full case-only bulk bin without silently placing it outside capacity", async () => {
    const caseOnlyCab = makeCabinet({
      id: "c-case-full",
      rows: 1,
      cols: 4,
      storageRows: [{ row: 0, name: "Full Case Row", type: "bulk", capacity: 2, boxes: [2] }],
    });
    const b0 = makeWine({ id: "b-0", cabinetId: "c-case-full", row: 0, col: 0 });
    const b1 = makeWine({ id: "b-1", cabinetId: "c-case-full", row: 0, col: 1 });
    const incoming = makeWine({ id: "b-extra", cabinetId: "c-case-full", row: null, col: null });

    mockData.walls = [makeWall()];
    mockData.cabinets = [caseOnlyCab];
    mockData.wines = [b0, b1, incoming];

    const onSaveMove = vi.fn().mockResolvedValue(undefined);
    render(
      <WineDetailDialog
        wine={incoming}
        open
        initialEditing
        onOpenChange={vi.fn()}
        onSave={onSaveMove}
      />
    );

    const shelfSelect = screen.getByLabelText("Shelf");
    fireEvent.change(shelfSelect, { target: { value: "0" } });
    fireEvent.click(screen.getByRole("button", { name: /Save Changes/i }));

    await waitFor(() => expect(mockData.toastError).toHaveBeenCalled());
    expect(onSaveMove).not.toHaveBeenCalled();
  });
});

describe("Issue 2: Failed Edit Layout save retry cannot silently confirm newly placed bottles", () => {
  function wrapper({ children }: { children: ReactNode }) {
    return <EditModeProvider>{children}</EditModeProvider>;
  }

  it("blocks retry after conflict on section deletion from absorbing a newly added bottle", async () => {
    const wall = makeWall({ id: "w1", revision: 1 });
    const emptySec = makeCabinet({ id: "sec-empty", wallId: "w1", name: "Empty Rack", rows: 2, cols: 3, revision: 1 });
    mockData.walls = [wall];
    mockData.cabinets = [emptySec];
    mockData.wines = [];

    const { result } = renderHook(
      () => ({ cellar: useCellar(), edit: useEditMode() }),
      { wrapper }
    );
    await waitFor(() => expect(result.current.cellar.data.loading).toBe(false));

    // Session A enters Edit Layout while sec-empty is empty and removes it
    await act(async () => {
      await result.current.cellar.mode.handleEnterEditMode();
    });
    act(() => {
      result.current.edit.removeDraft("sec-empty");
    });

    // Session B adds a bottle to sec-empty before Session A saves
    const newBottle = makeWine({ id: "b-session-b", cabinetId: "sec-empty", row: 0, col: 0 });
    mockData.wines = [newBottle];
    mockData.saveWallLayout.mockRejectedValueOnce(
      new Error("Cannot delete section: 1 newly placed bottle is now stored in it.")
    );

    // First save fails with conflict
    await act(async () => {
      await result.current.cellar.mode.handleSaveEditMode();
    });
    expect(mockData.saveWallLayout).toHaveBeenCalledTimes(1);
    expect(mockData.saveWallLayout.mock.calls[0][1].deleted[0].expectedOccupantIds).toEqual([]);

    // Wait for post-conflict refresh + draft invalidation to settle
    await waitFor(() => expect(result.current.cellar.data.wines).toHaveLength(1));
    expect(result.current.edit.deletedIds).toEqual([]);
    expect(result.current.edit.draftSections.some((d) => d.id === "sec-empty")).toBe(true);

    // Session A immediately clicks Done again (retry without re-confirming!)
    mockData.saveWallLayout.mockResolvedValueOnce(undefined);
    await act(async () => {
      await result.current.cellar.mode.handleSaveEditMode();
    });

    // Retry must NEVER send expectedOccupantIds containing Session B's newly added bottle
    // (draft was invalidated so Done makes no destructive call at all).
    expect(mockData.saveWallLayout).toHaveBeenCalledTimes(1);
  });

  it("blocks retry after conflict on section resize from absorbing a newly added bottle", async () => {
    const wall = makeWall({ id: "w1", revision: 1 });
    const rack = makeCabinet({ id: "sec-resize", wallId: "w1", name: "Shrinkable", rows: 2, cols: 3, revision: 1 });
    mockData.walls = [wall];
    mockData.cabinets = [rack];
    mockData.wines = [];

    const { result } = renderHook(
      () => ({ cellar: useCellar(), edit: useEditMode() }),
      { wrapper }
    );
    await waitFor(() => expect(result.current.cellar.data.loading).toBe(false));

    // Session A enters Edit Layout and shrinks cols 3 -> 2 while col 2 is empty
    await act(async () => {
      await result.current.cellar.mode.handleEnterEditMode();
    });
    act(() => {
      result.current.edit.updateDraft("sec-resize", { cols: 2 });
    });

    // Session B places a bottle in col 2
    const newBottle = makeWine({ id: "b-col2", cabinetId: "sec-resize", row: 0, col: 2 });
    mockData.wines = [newBottle];
    mockData.saveWallLayout.mockRejectedValueOnce(
      new Error("Cannot save layout: 1 newly placed bottle would be unassigned.")
    );

    // First save fails with conflict
    await act(async () => {
      await result.current.cellar.mode.handleSaveEditMode();
    });
    expect(mockData.saveWallLayout).toHaveBeenCalledTimes(1);
    expect(mockData.saveWallLayout.mock.calls[0][1].updated[0].expectedDisplacedWineIds).toEqual([]);

    await waitFor(() => expect(result.current.cellar.data.wines).toHaveLength(1));
    // Stale shrink draft was invalidated back to cols=3
    expect(result.current.edit.draftSections[0].cols).toBe(3);

    // Session A presses Done again without re-confirming
    mockData.saveWallLayout.mockResolvedValueOnce(undefined);
    await act(async () => {
      await result.current.cellar.mode.handleSaveEditMode();
    });

    // Retry must NEVER silently include b-col2 in expectedDisplacedWineIds
    expect(mockData.saveWallLayout).toHaveBeenCalledTimes(1);
  });
});
