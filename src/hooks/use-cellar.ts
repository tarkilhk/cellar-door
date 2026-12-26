"use client";

import { useEffect, useState, useCallback, useMemo, useRef } from "react";
import { useSearchParams } from "next/navigation";
import {
  fetchWines,
  fetchCabinets,
  fetchWalls,
  fetchCellarSettings,
  saveCellarSettings,
  editWine,
  bulkDeleteWines,
  createCabinet,
  editCabinet,
  removeCabinet,
  createWall,
  editWall,
  removeWall,
  saveWallLayout,
} from "@/lib/data";
import { useAuth } from "@/components/auth-provider";
import {
  allocateBulkColumn,
  collectAllTags,
  collectLocations,
  filterUnfiledWines,
  findOutOfBoundsWineIds,
  calcCellarStats,
} from "@/lib/cellar-utils";
import { toast } from "@/components/ui/custom-toast";
import {
  addWineAndPrepend,
  buildDuplicateWineInput,
  consumeWineAndSync,
  duplicateWinesAndPrepend,
  editWineAndSync,
} from "@/lib/wine-collection";
import {
  useEditMode,
  generateTempId,
} from "@/components/cellar/edit-mode-context";
import { hapticImpact } from "@/lib/capacitor";
import type { Wine, Wall, Cabinet, WineType, StorageRow, RowConfig, BottleSize, BottleOrientation, NewWineInput } from "@/types/wine";
import {
  getEffectiveOrientation,
  getExpectedOrientation,
  getRowCols,
  getRowDepth,
  normalizeWallZones,
  orientationPhrase,
  type ShelfDescriptor,
} from "@/lib/cellar/layout";
import type { HighlightSlot } from "@/components/cellar/cabinet-grid-types";
import type { SectionTemplate } from "@/components/cellar/storage-type-picker";
import type { SectionChanges } from "@/components/cellar/section-settings-dialog";
import type { WallChanges } from "@/components/cellar/wall-settings-dialog";

// Where older versions kept the cellar name and the first-run setup flag, in
// this browser only. Both now live on the account; values found here are
// copied up once and then removed.
const LEGACY_CELLAR_NAME_KEY = "cellar-door-cellar-name";
const LEGACY_ONBOARDED_KEY = "cellar-door-onboarded";

// Module-level: capture deep-link wine ID before React renders (survives Strict Mode)
let __pendingDeepLinkWineId: string | null = null;
let __deepLinkProcessed = false;
if (typeof window !== "undefined") {
  const params = new URLSearchParams(window.location.search);
  __pendingDeepLinkWineId = params.get("wine");
}

/**
 * The cellar surface's single store: collection state and loading, dialog
 * state, wine actions, and edit/move mode. The sections share one scope, so
 * actions and mode read state directly instead of receiving it through prop
 * interfaces. Consumed by (app)/cellar/page.tsx, which composes the four
 * groups into the page; the memoized grid components must keep receiving
 * plain props, not this object, or every store change re-renders the grid.
 */
export function useCellar() {
  // ── Collection state ────────────────────────────────────────────────
  const [wines, setWines] = useState<Wine[]>([]);
  const [walls, setWalls] = useState<Wall[]>([]);
  const [cabinets, setCabinets] = useState<Cabinet[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [selectedType, setSelectedType] = useState<WineType | "all">("all");
  const [selectedWallId, setSelectedWallId] = useState<string | null>(null);
  const [selectedLocation, setSelectedLocation] = useState<string>("all");
  const [highlightedWineId, setHighlightedWineId] = useState<string | null>(
    __pendingDeepLinkWineId
  );
  // An empty slot to glow gold (sort assistant "put a bottle here" destination).
  const [highlightedSlot, setHighlightedSlot] = useState<HighlightSlot | null>(
    null
  );
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const { user, devMode, demoMode, userId } = useAuth();
  const searchParams = useSearchParams();
  const wineIdFromUrl = searchParams.get("wine");

  // Cellar name and first-run setup flag: stored on the account, so they
  // follow the owner to every device instead of living in one browser.
  const defaultName = useMemo(() => {
    const displayName = user?.displayName || (devMode ? "Dev User" : "");
    const firstName = displayName.split(" ")[0];
    return firstName ? `${firstName}'s Cellar` : "My Cellar";
  }, [user, devMode]);

  const [cellarName, setCellarName] = useState<string>("");
  // null until the account's setting has loaded, so setup never flashes.
  const [onboarded, setOnboarded] = useState<boolean | null>(null);
  const [editingName, setEditingName] = useState(false);

  useEffect(() => {
    if (!userId && !devMode) return;
    let cancelled = false;
    (async () => {
      try {
        let settings = await fetchCellarSettings(userId);
        // Copy values an older version saved in this browser up to the
        // account, once, so nobody loses a name they had already set.
        const legacyName = localStorage.getItem(LEGACY_CELLAR_NAME_KEY) || "";
        const legacyOnboarded = localStorage.getItem(LEGACY_ONBOARDED_KEY) === "true";
        const copyName = !settings.cellarName && legacyName ? legacyName : "";
        const copyOnboarded = !settings.onboarded && legacyOnboarded;
        if (!demoMode && (copyName || copyOnboarded)) {
          settings = await saveCellarSettings(
            {
              ...(copyOnboarded ? { onboarded: true } : {}),
              ...(copyName ? { cellarName: copyName } : {}),
            },
            userId
          );
          localStorage.removeItem(LEGACY_CELLAR_NAME_KEY);
          localStorage.removeItem(LEGACY_ONBOARDED_KEY);
        }
        if (cancelled) return;
        setCellarName(settings.cellarName);
        setOnboarded(settings.onboarded);
      } catch {
        // The name is cosmetic: keep the default, and don't push first-run
        // setup on someone whose settings merely failed to load.
        if (!cancelled) setOnboarded(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [userId, devMode, demoMode]);

  const displayName = cellarName || defaultName;

  const handleNameSave = useCallback(
    (newName: string) => {
      const trimmed = newName.trim();
      const next = trimmed && trimmed !== defaultName ? trimmed : "";
      setCellarName(next);
      setEditingName(false);
      void saveCellarSettings({ cellarName: next }, userId).catch(() => {
        // Keep the new name on screen; the next rename saves again.
      });
    },
    [defaultName, userId]
  );

  // Record first-run setup as done on the account, with the name chosen in
  // the wizard (empty keeps the default name).
  const completeOnboarding = useCallback(
    async (chosenName: string) => {
      const name = chosenName.trim();
      setOnboarded(true);
      if (name) setCellarName(name);
      await saveCellarSettings(
        { onboarded: true, ...(name ? { cellarName: name } : {}) },
        userId
      );
    },
    [userId]
  );

  const loadData = useCallback(async () => {
    // Don't fetch with a null userId. If auth-provider hasn't finished
    // resolving the Prisma user row yet, the server actions would
    // either throw (resolveServerUserId requires a userId) or return
    // empty results — both of which produced the "blank cellar flash"
    // bug observed on Firefox after Google sign-in.
    if (!userId && !devMode) return;
    try {
      setLoadError(false);
      const [wineData, cabinetData, wallData] = await Promise.all([
        fetchWines(userId),
        fetchCabinets(userId),
        fetchWalls(userId),
      ]);
      setWines(wineData);
      setCabinets(cabinetData);
      setWalls(wallData);
      if (wallData.length > 0) {
        setSelectedWallId((prev) =>
          prev && wallData.find((w) => w.id === prev)
            ? prev
            : wallData[0].id
        );
      }
    } catch {
      setLoadError(true);
    } finally {
      setLoading(false);
    }
  }, [userId, devMode]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  // Pull-to-refresh must bypass the lib/data read cache — the whole point of
  // the gesture is "give me fresh data".
  const refreshData = useCallback(async () => {
    const { invalidateReadCache } = await import("@/lib/data");
    invalidateReadCache();
    return loadData();
  }, [loadData]);

  // Retry after a failed load: back to the loading shell (the page has no
  // data to show) and through the cache-bypassing refresh, so a cached read
  // can't pin the error state.
  const retryLoad = useCallback(() => {
    setLoadError(false);
    setLoading(true);
    return refreshData();
  }, [refreshData]);

  // Warm the other tabs' data once the cellar is loaded and the browser is
  // idle — history and buy-list land in the read cache, so switching to those
  // views renders instantly instead of paying a server round trip.
  useEffect(() => {
    if (loading || (!userId && !devMode)) return;
    const idle =
      typeof requestIdleCallback === "function"
        ? requestIdleCallback
        : (cb: () => void) => setTimeout(cb, 1500);
    const handle = idle(() => {
      import("@/lib/data").then(({ fetchHistory, fetchBuyList }) => {
        fetchHistory(userId).catch(() => {});
        fetchBuyList(userId).catch(() => {});
      });
    });
    return () => {
      if (typeof cancelIdleCallback === "function") {
        cancelIdleCallback(handle as number);
      } else {
        clearTimeout(handle as ReturnType<typeof setTimeout>);
      }
    };
  }, [loading, userId, devMode]);

  // Deep-link handling
  const deepLinkRef = useRef<Wine | null>(null);
  useEffect(() => {
    let wineId: string | null = null;
    if (!__deepLinkProcessed && __pendingDeepLinkWineId) {
      wineId = __pendingDeepLinkWineId;
      __deepLinkProcessed = true;
    } else if (wineIdFromUrl) {
      wineId = wineIdFromUrl;
    }

    if (!wineId || loading || wines.length === 0) return;

    const wine = wines.find((w) => w.id === wineId);
    if (wine) {
      if (wine.cabinetId) {
        const cab = cabinets.find((c) => c.id === wine.cabinetId);
        if (cab) setSelectedWallId(cab.wallId);
      }
      // Return info for the caller to open the detail dialog
      deepLinkRef.current = wine;
    }
    window.history.replaceState(null, "", "/cellar");
  }, [loading, wines, cabinets, wineIdFromUrl]);

  const consumeDeepLink = useCallback(() => {
    const wine = deepLinkRef.current;
    deepLinkRef.current = null;
    return wine;
  }, []);

  // Highlight management
  /**
   * Flash a wine in the grid for a few seconds (reuses the deep-link
   * "show in cellar" highlight). Fired after a wine lands in a slot — on add,
   * place, or move — so you can see exactly where the bottle in your hand goes.
   */
  const setHighlightWithTimer = useCallback(
    (wineId: string | null) => {
      setHighlightedWineId(wineId);
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
      if (wineId) {
        highlightTimerRef.current = setTimeout(() => {
          setHighlightedWineId(null);
          highlightTimerRef.current = null;
        }, 4000);
      }
    },
    []
  );

  // Persistent highlight for the sort assistant: glow a source bottle AND its
  // destination empty slot, with NO auto-clear timer — they stay lit until the
  // user advances to the next step. Cancels any pending 4s flash timer so a
  // prior add/move flash can't blank these out mid-step.
  const setSortHighlight = useCallback(
    (wineId: string | null, slot: HighlightSlot | null) => {
      if (highlightTimerRef.current) {
        clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
      setHighlightedWineId(wineId);
      setHighlightedSlot(slot);
    },
    []
  );

  const clearSortHighlight = useCallback(() => {
    if (highlightTimerRef.current) {
      clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
    setHighlightedWineId(null);
    setHighlightedSlot(null);
  }, []);

  // Scroll to wine in cellar
  const scrollToWineInCellar = useCallback(
    (wine: Wine) => {
      if (!wine.cabinetId) return;
      const cab = cabinets.find((c) => c.id === wine.cabinetId);
      if (!cab) return;
      setSelectedWallId(cab.wallId);
      setHighlightWithTimer(wine.id);
      // Track the deferred scroll so it can be cancelled on unmount (quick
      // navigation away) — otherwise it fires on a torn-down view.
      if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
      scrollTimerRef.current = setTimeout(() => {
        scrollTimerRef.current = null;
        const el = document.getElementById(`cabinet-${wine.cabinetId}`);
        if (el) {
          el.scrollIntoView({ behavior: "smooth", block: "center" });
        }
      }, 150);
    },
    [cabinets, setHighlightWithTimer]
  );

  // Cancel any pending highlight/scroll timers on unmount.
  useEffect(() => {
    return () => {
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
      if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
    };
  }, []);

  // Derived data
  const wallCabinets = useMemo(() => {
    if (!selectedWallId) return cabinets;
    return cabinets.filter((c) => c.wallId === selectedWallId);
  }, [cabinets, selectedWallId]);

  const displayWines = useMemo(() => {
    if (selectedType === "all") return wines;
    return wines.filter((w) => w.type === selectedType);
  }, [wines, selectedType]);

  const unfiledWines = useMemo(
    () => filterUnfiledWines(wines, cabinets),
    [wines, cabinets]
  );

  const allTags = useMemo(() => collectAllTags(wines), [wines]);

  const locations = useMemo(() => collectLocations(walls), [walls]);

  const locationWalls = useMemo(() => {
    if (selectedLocation === "all" || locations.length <= 1) return walls;
    return walls.filter((w) => (w.location || "Home") === selectedLocation);
  }, [walls, selectedLocation, locations]);

  const stats = useMemo(
    () => calcCellarStats(wines, cabinets),
    [wines, cabinets]
  );

  // ── Dialogs ─────────────────────────────────────────────────────────
  const [selectedWine, setSelectedWine] = useState<Wine | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [consumeOpen, setConsumeOpen] = useState(false);
  const [wineListScanOpen, setWineListScanOpen] = useState(false);
  const [addWineOpen, setAddWineOpen] = useState(false);
  const [pendingSlot, setPendingSlot] = useState<{
    cabinetId: string;
    row: number;
    col: number;
    depth?: number;
  } | null>(null);

  // Dialog transition: detail -> consume
  const [pendingConsume, setPendingConsume] = useState(false);
  useEffect(() => {
    if (!detailOpen && pendingConsume) {
      const timer = setTimeout(() => {
        setConsumeOpen(true);
        setPendingConsume(false);
      }, 300);
      return () => clearTimeout(timer);
    }
  }, [detailOpen, pendingConsume]);

  const triggerConsume = useCallback(() => {
    setPendingConsume(true);
    setDetailOpen(false);
  }, []);

  // Dialog transition: add-wine -> wine-list-scan
  // Base UI Dialogs don't stack well — opening a new one while another is
  // closing gets swallowed. Use a pending flag + useEffect to defer the
  // open until after AddWineDialog has fully unmounted.
  const [pendingWineListScan, setPendingWineListScan] = useState(false);
  useEffect(() => {
    if (!addWineOpen && pendingWineListScan) {
      const timer = setTimeout(() => {
        setWineListScanOpen(true);
        setPendingWineListScan(false);
      }, 300);
      return () => clearTimeout(timer);
    }
  }, [addWineOpen, pendingWineListScan]);

  const triggerWineListScan = useCallback(() => {
    setPendingWineListScan(true);
    setAddWineOpen(false);
  }, []);

  // Depth view
  const [depthView, setDepthView] = useState<{
    cabinetId: string;
    row: number;
    col: number;
    depth: number;
    wines: Wine[];
    sectionName: string;
  } | null>(null);
  const [depthViewOpen, setDepthViewOpen] = useState(false);

  const handleDepthSlotClick = useCallback(
    (
      cabinetId: string,
      row: number,
      col: number,
      winesAtPos: Wine[],
      depth: number,
      sectionName: string
    ) => {
      setDepthView({
        cabinetId,
        row,
        col,
        depth,
        wines: winesAtPos,
        sectionName,
      });
      setDepthViewOpen(true);
    },
    []
  );

  // Interleaved shelf pull-out view (top-down drawer sheet)
  const [interleavedShelfView, setInterleavedShelfView] = useState<{
    cabinetId: string;
    rowIndex: number;
    shelf: ShelfDescriptor;
    sectionName: string;
  } | null>(null);
  const [interleavedShelfViewOpen, setInterleavedShelfViewOpen] = useState(false);

  const handleInterleavedShelfClick = useCallback(
    (
      cabinetId: string,
      rowIndex: number,
      shelf: ShelfDescriptor,
      sectionName: string
    ) => {
      setInterleavedShelfView({ cabinetId, rowIndex, shelf, sectionName });
      setInterleavedShelfViewOpen(true);
    },
    []
  );

  // Reactive wine data for the interleaved shelf drawer sheet
  const interleavedShelfWines = useMemo(() => {
    if (!interleavedShelfView) return [];
    return wines.filter(
      (w) =>
        w.cabinetId === interleavedShelfView.cabinetId &&
        w.row === interleavedShelfView.rowIndex
    );
  }, [interleavedShelfView, wines]);

  // Bulk zone view
  const [bulkZoneView, setBulkZoneView] = useState<{
    cabinetId: string;
    rowIndex: number;
    storageRow: StorageRow;
    sectionName: string;
  } | null>(null);
  const [bulkZoneViewOpen, setBulkZoneViewOpen] = useState(false);

  const handleBulkZoneClick = useCallback(
    (
      cabinetId: string,
      rowIndex: number,
      storageRow: StorageRow,
      sectionName: string
    ) => {
      setBulkZoneView({ cabinetId, rowIndex, storageRow, sectionName });
      setBulkZoneViewOpen(true);
    },
    []
  );

  // Bulk config dialog
  const [bulkConfigOpen, setBulkConfigOpen] = useState(false);
  const [bulkConfigInsertIndex, setBulkConfigInsertIndex] = useState<
    number | null
  >(null);

  // Reactive wine data for the bulk zone side sheet
  const bulkZoneWines = useMemo(() => {
    if (!bulkZoneView) return [];
    return wines.filter(
      (w) =>
        w.cabinetId === bulkZoneView.cabinetId &&
        w.row === bulkZoneView.rowIndex
    );
  }, [bulkZoneView, wines]);

  // ── Actions ─────────────────────────────────────────────────────────
  const handleAddWine = useCallback(
    async (data: NewWineInput) => {
      const wineData = pendingSlot
        ? {
            ...data,
            cabinetId: pendingSlot.cabinetId,
            row: pendingSlot.row,
            col: pendingSlot.col,
            depth: pendingSlot.depth ?? 0,
          }
        : data;
      const newWine = await addWineAndPrepend(wineData, { userId, setWines });
      setPendingSlot(null);
      // Flash the slot it landed in. Only when it actually got a location —
      // duplicates / receipt adds go to the unfiled pile (no slot to flash).
      if (newWine.cabinetId && newWine.row != null && newWine.col != null) {
        setHighlightWithTimer(newWine.id);
      }
    },
    [userId, pendingSlot, setWines, setPendingSlot, setHighlightWithTimer]
  );

  const handlePlaceWine = useCallback(
    async (
      wineId: string,
      cabinetId: string,
      row?: number,
      col?: number,
      depth?: number
    ) => {
      // One round trip, then patch the row in place — the same sync path a
      // drag-move uses. Refetching the whole cellar here cost a second server
      // action plus a full-list transfer and re-render to place one bottle.
      const updated = await editWineAndSync(
        wineId,
        {
          cabinetId,
          row: row ?? null,
          col: col ?? null,
          ...(depth !== undefined ? { depth } : {}),
          orientation: null,
        },
        { userId, setWines }
      );
      // Flash where the unfiled bottle just landed.
      if (updated) setHighlightWithTimer(wineId);
    },
    [userId, setWines, setHighlightWithTimer]
  );

  const handleWineClick = useCallback(
    (wine: Wine) => {
      setSelectedWine(wine);
      setDetailOpen(true);
    },
    [setSelectedWine, setDetailOpen]
  );

  const handleEditWine = useCallback(
    async (wineId: string, data: Partial<Wine>) => {
      await editWineAndSync(wineId, data, { userId, setWines, setSelectedWine });
    },
    [userId, setWines, setSelectedWine]
  );

  const handleConsumeWine = useCallback(
    async (
      wineId: string,
      reason: string,
      rating?: number | null,
      notes?: string,
      removedAt?: string
    ) => {
      await consumeWineAndSync(
        wineId,
        reason,
        rating,
        notes,
        {
          userId,
          setWines,
          setSelectedWine,
          setDetailOpen,
        },
        removedAt
      );
    },
    [userId, setWines, setSelectedWine, setDetailOpen]
  );

  const handleAddBottle = useCallback(async () => {
    if (!selectedWine) return;
    await handleAddWine(buildDuplicateWineInput(selectedWine, { unfile: false }));
  }, [selectedWine, handleAddWine]);

  const handleDuplicateWine = useCallback(
    async (count: number = 1) => {
      if (!selectedWine) return;
      const created = await duplicateWinesAndPrepend(selectedWine, count, {
        userId,
        setWines,
      });
      toast.success(
        created.length === 1
          ? "Wine duplicated — check unfiled wines"
          : `${created.length} bottles duplicated — check unfiled wines`
      );
    },
    [selectedWine, userId, setWines]
  );

  const handleSectionChanges = useCallback(
    async (changes: SectionChanges) => {
      for (const id of changes.deleted) {
        await removeCabinet(id, userId);
      }
      for (const update of changes.updated) {
        const { id, ...data } = update;
        await editCabinet(id, data, userId);
      }
      for (const create of changes.created) {
        await createCabinet(create, userId);
      }
      const [wineData, cabinetData] = await Promise.all([
        fetchWines(userId),
        fetchCabinets(userId),
      ]);
      setWines(wineData);
      setCabinets(cabinetData);
    },
    [userId, setWines, setCabinets]
  );

  const handleWallChanges = useCallback(
    async (changes: WallChanges) => {
      for (const id of changes.deleted) {
        await removeWall(id, userId);
      }
      for (const update of changes.updated) {
        const { id, ...data } = update;
        await editWall(id, data, userId);
      }
      for (const create of changes.created) {
        await createWall(create, userId);
      }
      const [wineData, cabinetData, wallData] = await Promise.all([
        fetchWines(userId),
        fetchCabinets(userId),
        fetchWalls(userId),
      ]);
      setWines(wineData);
      setCabinets(cabinetData);
      setWalls(wallData);
      if (!wallData.find((w) => w.id === selectedWallId)) {
        setSelectedWallId(wallData[0]?.id ?? null);
      }
    },
    [userId, selectedWallId, setWines, setCabinets, setWalls, setSelectedWallId]
  );

  // Orientation confirmation when moving a bottle onto an interleaved slot
  // whose expected direction opposes the bottle's recorded direction (Issue #3).
  const [pendingOrientationMove, setPendingOrientationMove] = useState<{
    wine: Wine;
    targetCabinetId: string;
    targetRow: number;
    targetCol: number;
    currentOrientation: BottleOrientation;
    expectedOrientation: BottleOrientation;
  } | null>(null);
  const orientationMoveResolverRef = useRef<((confirmed: boolean) => void) | null>(null);

  const commitWineMove = useCallback(
    async (
      wineId: string,
      targetCabinetId: string,
      targetRow: number,
      targetCol: number,
      orientation?: BottleOrientation | null
    ) => {
      if (targetCabinetId.startsWith("__new_")) return;
      await editWineAndSync(
        wineId,
        {
          cabinetId: targetCabinetId,
          row: targetRow,
          col: targetCol,
          depth: 0,
          ...(orientation !== undefined ? { orientation } : {}),
        },
        { userId, setWines }
      );
      setHighlightWithTimer(wineId);
    },
    [userId, setWines, setHighlightWithTimer]
  );

  const handleWineMove = useCallback(
    async (
      wineId: string,
      targetCabinetId: string,
      targetRow: number,
      targetCol: number
    ): Promise<boolean> => {
      if (targetCabinetId.startsWith("__new_")) return false;
      const wine = wines.find((w) => w.id === wineId);
      const targetCabinet = cabinets.find((c) => c.id === targetCabinetId);
      const sourceCabinet = wine?.cabinetId
        ? cabinets.find((c) => c.id === wine.cabinetId)
        : undefined;
      const expected = targetCabinet
        ? getExpectedOrientation(targetCabinet, targetRow, targetCol)
        : null;
      const current = wine
        ? getEffectiveOrientation(wine, sourceCabinet).orientation
        : null;

      if (wine && expected && current && current !== expected) {
        orientationMoveResolverRef.current?.(false);
        return new Promise<boolean>((resolve) => {
          orientationMoveResolverRef.current = resolve;
          setPendingOrientationMove({
            wine,
            targetCabinetId,
            targetRow,
            targetCol,
            currentOrientation: current,
            expectedOrientation: expected,
          });
        });
      }

      // Reset stale orientation override when moving to a non-interleaved row or matching pattern
      await commitWineMove(wineId, targetCabinetId, targetRow, targetCol, null);
      return true;
    },
    [wines, cabinets, commitWineMove]
  );

  const cancelOrientationMove = useCallback(() => {
    setPendingOrientationMove(null);
    const resolve = orientationMoveResolverRef.current;
    orientationMoveResolverRef.current = null;
    resolve?.(false);
  }, []);

  const confirmOrientationMove = useCallback(
    async (chosenOrientation: BottleOrientation | null) => {
      if (!pendingOrientationMove) return;
      const move = pendingOrientationMove;
      const resolve = orientationMoveResolverRef.current;
      orientationMoveResolverRef.current = null;
      setPendingOrientationMove(null);
      try {
        await commitWineMove(
          move.wine.id,
          move.targetCabinetId,
          move.targetRow,
          move.targetCol,
          chosenOrientation
        );
        resolve?.(true);
      } catch (err) {
        resolve?.(false);
        throw err;
      }
    },
    [pendingOrientationMove, commitWineMove]
  );

  const handleUnfileWine = useCallback(
    async (wineId: string) => {
      await editWineAndSync(
        wineId,
        { cabinetId: null, row: null, col: null, orientation: null },
        { userId, setWines }
      );
    },
    [userId, setWines]
  );

  const handleClearUnfiled = useCallback(
    async (unfiledWines: Wine[]) => {
      try {
        const ids = unfiledWines.map((w) => w.id);
        const count = await bulkDeleteWines(ids, "other", userId);
        setWines((prev) => prev.filter((w) => !ids.includes(w.id)));
        toast.success(`Removed ${count} unfiled wines`);
      } catch (err) {
        console.error("Failed to clear unfiled wines:", err);
        toast.error("Failed to remove unfiled wines");
      }
    },
    [userId, setWines]
  );

  /** Batch remove wines from bulk zone / depth view — moves to history. */
  const handleBatchRemoveWines = useCallback(
    async (wineIds: string[]) => {
      if (wineIds.length === 0) return;
      try {
        const count = await bulkDeleteWines(wineIds, "other", userId);
        setWines((prev) => prev.filter((w) => !wineIds.includes(w.id)));
        toast.success(`Removed ${count} wines`);
      } catch (err) {
        console.error("Failed to remove wines:", err);
        toast.error(err instanceof Error ? err.message : "Failed to remove wines");
      }
    },
    [userId, setWines]
  );

  /** Drop a wine into the open bulk zone: first free slot, or nowhere if full. */
  const handleBulkZoneDrop = useCallback(
    async (wineId: string) => {
      if (!bulkZoneView || bulkZoneView.cabinetId.startsWith("__new_")) return;
      const existingInZone = wines.filter(
        (w) =>
          w.cabinetId === bulkZoneView.cabinetId &&
          w.row === bulkZoneView.rowIndex
      );
      const nextCol = allocateBulkColumn(bulkZoneView.storageRow, existingInZone);
      if (nextCol === null) return;
      const placement = {
        cabinetId: bulkZoneView.cabinetId,
        row: bulkZoneView.rowIndex,
        col: nextCol,
        depth: 0,
      };
      await editWine(wineId, placement, userId);
      setWines((prev) =>
        prev.map((w) => (w.id === wineId ? { ...w, ...placement } : w))
      );
      // Flash the bottle in its new bulk-zone home.
      setHighlightWithTimer(wineId);
    },
    [bulkZoneView, wines, userId, setWines, setHighlightWithTimer]
  );

  // Show-in-cellar: close the detail dialog, then switch wall + flash + scroll.
  const handleShowInCellar = useCallback(
    (wine: Wine) => {
      setDetailOpen(false);
      setTimeout(() => scrollToWineInCellar(wine), 300);
    },
    [scrollToWineInCellar, setDetailOpen]
  );

  // ── Edit / move mode ────────────────────────────────────────────────
  const {
    editMode,
    setEditMode,
    selectedSectionId,
    selectSection,
    draftSections,
    draftLayoutMode,
    setDraftLayoutMode,
    draftZones,
    setDraftZones,
    snapshotWines,
    initDrafts,
    updateDraft,
    addDraft,
    reorderDraft,
    buildChanges,
  } = useEditMode();

  const selectedWall = useMemo(
    () => walls.find((w) => w.id === selectedWallId) ?? null,
    [walls, selectedWallId]
  );

  const [saving, setSaving] = useState(false);
  const [showDiscardConfirm, setShowDiscardConfirm] = useState(false);
  const [moveMode, setMoveMode] = useState(false);
  const [activeRowPopover, setActiveRowPopover] = useState<{
    sectionId: string;
    rowIndex: number;
    anchorRect: DOMRect;
  } | null>(null);

  const handleWineLongPress = useCallback(() => {
    if (editMode || moveMode || !selectedWallId) return;
    hapticImpact();
    setMoveMode(true);
  }, [editMode, moveMode, selectedWallId]);

  const handleEnterEditMode = useCallback(
    async (sectionId?: string) => {
      if (moveMode) setMoveMode(false);
      const { invalidateReadCache } = await import("@/lib/data");
      invalidateReadCache();
      const [freshWines, freshCabinets, freshWalls] = await Promise.all([
        fetchWines(userId),
        fetchCabinets(userId),
        fetchWalls(userId),
      ]);
      setWines(freshWines);
      setCabinets(freshCabinets);
      setWalls(freshWalls);
      const currentWall = selectedWallId
        ? freshWalls.find((w) => w.id === selectedWallId) ?? null
        : freshWalls[0] ?? null;
      const freshWallCabs = selectedWallId
        ? freshCabinets.filter((c) => c.wallId === selectedWallId)
        : freshCabinets;
      initDrafts(freshWallCabs, currentWall, freshWines);
      setEditMode(true);
      if (sectionId) {
        selectSection(sectionId);
      }
    },
    [userId, moveMode, selectedWallId, setWines, setCabinets, setWalls, initDrafts, setEditMode, selectSection]
  );

  const handleSaveEditMode = useCallback(async () => {
    if (!selectedWallId) return;
    setSaving(true);
    setActiveRowPopover(null);
    try {
      const normalizedZones = normalizeWallZones(draftZones);
      const origWall = walls.find((w) => w.id === selectedWallId);
      const origMode = origWall?.layoutMode === "vertical" ? "vertical" : "grid";
      const wallChanged =
        origWall != null &&
        (draftLayoutMode !== origMode ||
          JSON.stringify(normalizedZones) !==
            JSON.stringify(normalizeWallZones(origWall.zones)));

      const changes = buildChanges(wallCabinets, selectedWallId);

      if (
        !wallChanged &&
        changes.deleted.length === 0 &&
        changes.updated.length === 0 &&
        changes.created.length === 0
      ) {
        setEditMode(false);
        return;
      }

      // Attach exact confirmed displaced wine IDs per updated section and
      // confirmed occupant IDs per deleted section from the frozen edit-session
      // snapshot (NEVER live wines), so a conflict + refresh retry cannot
      // silently absorb newly placed bottles without renewed confirmation.
      const draftById = new Map(draftSections.map((d) => [d.id, d]));
      const cabById = new Map(wallCabinets.map((c) => [c.id, c]));

      await saveWallLayout(
        selectedWallId,
        {
          ...(wallChanged
            ? {
                wall: {
                  layoutMode: draftLayoutMode,
                  zones: normalizedZones,
                  expectedRevision: origWall?.revision,
                },
              }
            : {}),
          deleted: changes.deleted.map((id) => ({
            id,
            expectedRevision: cabById.get(id)?.revision,
            expectedOccupantIds: snapshotWines
              .filter((w) => w.cabinetId === id)
              .map((w) => w.id),
          })),
          updated: changes.updated.map((u) => {
            const draft = draftById.get(u.id);
            return {
              ...u,
              expectedDisplacedWineIds: draft
                ? findOutOfBoundsWineIds(draft, snapshotWines)
                : [],
            };
          }),
          created: changes.created,
        },
        userId
      );

      const [freshWines, freshCabinets, freshWalls] = await Promise.all([
        fetchWines(userId),
        fetchCabinets(userId),
        fetchWalls(userId),
      ]);
      setWines(freshWines);
      setCabinets(freshCabinets);
      setWalls(freshWalls);
      setEditMode(false);
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message
          : "Failed to save layout changes. Reload and try again."
      );
      try {
        const { invalidateReadCache } = await import("@/lib/data");
        invalidateReadCache();
        const [freshWines, freshCabinets, freshWalls] = await Promise.all([
          fetchWines(userId),
          fetchCabinets(userId),
          fetchWalls(userId),
        ]);
        setWines(freshWines);
        setCabinets(freshCabinets);
        setWalls(freshWalls);
        const currentWall = selectedWallId
          ? freshWalls.find((w) => w.id === selectedWallId) ?? null
          : freshWalls[0] ?? null;
        const freshWallCabs = selectedWallId
          ? freshCabinets.filter((c) => c.wallId === selectedWallId)
          : freshCabinets;
        // Invalidate the stale draft against fresh server state so newly placed
        // stock is visible and requires explicit renewed confirmation.
        initDrafts(freshWallCabs, currentWall, freshWines);
      } catch {
        // Keep the frozen snapshotWines intact if reload fails so retrying still
        // cannot authorize unfiling unconfirmed bottles.
      }
    } finally {
      setSaving(false);
    }
  }, [
    selectedWallId,
    walls,
    draftLayoutMode,
    draftZones,
    wallCabinets,
    draftSections,
    snapshotWines,
    userId,
    buildChanges,
    initDrafts,
    setWines,
    setCabinets,
    setWalls,
    setEditMode,
  ]);

  const handleCancelEditMode = useCallback(() => {
    setActiveRowPopover(null);
    setEditMode(false);
  }, [setEditMode]);

  const handleDropTemplate = useCallback(
    (index: number, templateJson: string) => {
      const template: SectionTemplate = JSON.parse(templateJson);
      const isBulk = template.storageRows.some((sr) => sr.type === "bulk");
      if (isBulk) {
        setBulkConfigInsertIndex(index);
        setBulkConfigOpen(true);
        return;
      }
      const newId = generateTempId();
      addDraft({
        id: newId,
        name: template.name,
        rows: template.rows,
        cols: template.cols,
        depth: template.depth,
        storageRows: template.storageRows,
        rowSizes: [],
        rowConfigs: [],
        zoneId: null,
        sortOrder: index,
        isNew: true,
      });
      reorderDraft(newId, index);
      selectSection(newId);
    },
    [addDraft, reorderDraft, selectSection, setBulkConfigInsertIndex, setBulkConfigOpen]
  );

  const handleBulkConfigConfirm = useCallback(
    (template: SectionTemplate) => {
      const newId = generateTempId();
      const index = draftSections.length;
      addDraft({
        id: newId,
        name: template.name,
        rows: template.rows,
        cols: template.cols,
        depth: template.depth,
        storageRows: template.storageRows,
        rowSizes: [],
        rowConfigs: [],
        zoneId: null,
        sortOrder: index,
        isNew: true,
      });
      reorderDraft(newId, index);
      selectSection(newId);
      setBulkConfigInsertIndex(null);
    },
    [draftSections.length, addDraft, reorderDraft, selectSection, setBulkConfigInsertIndex]
  );

  const handleDropReorder = useCallback(
    (fromId: string, toIndex: number) => {
      reorderDraft(fromId, toIndex);
    },
    [reorderDraft]
  );

  const handleWineMoveInMode = useCallback(
    async (
      wineId: string,
      targetCabinetId: string,
      targetRow: number,
      targetCol: number
    ) => {
      await handleWineMove(wineId, targetCabinetId, targetRow, targetCol);
      // In edit mode (not move mode), exit after a single move
      if (editMode && !moveMode) {
        setEditMode(false);
        setActiveRowPopover(null);
      }
    },
    [editMode, moveMode, handleWineMove, setEditMode]
  );

  // Row handlers
  const handleRowStorageDrop = useCallback(
    (sectionId: string, rowIndex: number, type: "slots" | "bulk") => {
      const draft = draftSections.find((s) => s.id === sectionId);
      if (!draft) return;
      const newStorageRows = draft.storageRows.filter(
        (sr) => sr.row !== rowIndex
      );
      if (type === "bulk") {
        newStorageRows.push({
          row: rowIndex,
          name: "Bulk Storage",
          type: "bulk",
          capacity: 20,
        });
      }
      updateDraft(sectionId, { storageRows: newStorageRows });
    },
    [draftSections, updateDraft]
  );

  const handleRowCaseDrop = useCallback(
    (sectionId: string, rowIndex: number, caseSize: number) => {
      const draft = draftSections.find((s) => s.id === sectionId);
      if (!draft) return;
      const existingSR = draft.storageRows.find(
        (sr) => sr.row === rowIndex
      );
      if (existingSR) {
        const newBoxes = [...(existingSR.boxes || []), caseSize];
        const newCapacity = existingSR.capacity + caseSize;
        const newStorageRows = draft.storageRows.map((sr) =>
          sr.row === rowIndex
            ? { ...sr, boxes: newBoxes, capacity: newCapacity }
            : sr
        );
        updateDraft(sectionId, { storageRows: newStorageRows });
      } else {
        const newStorageRows = [
          ...draft.storageRows,
          {
            row: rowIndex,
            name: "Case Storage",
            type: "bulk" as const,
            capacity: caseSize,
            boxes: [caseSize],
          },
        ];
        updateDraft(sectionId, { storageRows: newStorageRows });
      }
    },
    [draftSections, updateDraft]
  );

  const handleRowClick = useCallback(
    (sectionId: string, rowIndex: number, anchorRect: DOMRect) => {
      setActiveRowPopover((prev) =>
        prev?.sectionId === sectionId && prev?.rowIndex === rowIndex
          ? null
          : { sectionId, rowIndex, anchorRect }
      );
    },
    []
  );

  const handleRowTypeChange = useCallback(
    (type: "slots" | "bulk") => {
      if (!activeRowPopover) return;
      handleRowStorageDrop(
        activeRowPopover.sectionId,
        activeRowPopover.rowIndex,
        type
      );
    },
    [activeRowPopover, handleRowStorageDrop]
  );

  const handleRowStorageUpdate = useCallback(
    (updates: Partial<StorageRow>) => {
      if (!activeRowPopover) return;
      const draft = draftSections.find(
        (s) => s.id === activeRowPopover.sectionId
      );
      if (!draft) return;
      const newStorageRows = draft.storageRows.map((sr) =>
        sr.row === activeRowPopover.rowIndex ? { ...sr, ...updates } : sr
      );
      updateDraft(activeRowPopover.sectionId, {
        storageRows: newStorageRows,
      });
    },
    [activeRowPopover, draftSections, updateDraft]
  );

  // Set a slot row's max bottle size ("standard" entries are dropped from the
  // list — absence means standard, keeping the stored JSON minimal).
  const handleRowSizeChange = useCallback(
    (maxSize: BottleSize) => {
      if (!activeRowPopover) return;
      const draft = draftSections.find(
        (s) => s.id === activeRowPopover.sectionId
      );
      if (!draft) return;
      const others = draft.rowSizes.filter(
        (rs) => rs.row !== activeRowPopover.rowIndex
      );
      updateDraft(activeRowPopover.sectionId, {
        rowSizes:
          maxSize === "standard"
            ? others
            : [...others, { row: activeRowPopover.rowIndex, maxSize }],
      });
    },
    [activeRowPopover, draftSections, updateDraft]
  );

  // Update a slotted row's shelf label, layer, per-row cols/depth, or interleaving.
  const handleRowConfigUpdate = useCallback(
    (updates: Partial<RowConfig>) => {
      if (!activeRowPopover) return;
      const draft = draftSections.find(
        (s) => s.id === activeRowPopover.sectionId
      );
      if (!draft) return;
      const currentConfigs = draft.rowConfigs ?? [];
      const existing = currentConfigs.find(
        (rc) => rc.row === activeRowPopover.rowIndex
      );
      const merged: RowConfig = {
        row: activeRowPopover.rowIndex,
        ...existing,
        ...updates,
      };
      if (!merged.interleaved) {
        delete merged.interleaved;
        delete merged.leftOrientation;
      }
      if (merged.cols === undefined) delete merged.cols;
      if (merged.depth === undefined) delete merged.depth;
      // Keep raw input while typing label/layer so spaces aren't eaten mid-edit;
      // server + normalizeRowConfigs trim whitespace-only labels on save.
      const others = currentConfigs.filter(
        (rc) => rc.row !== activeRowPopover.rowIndex
      );
      const hasAnyValue =
        (merged.label !== undefined && merged.label !== "") ||
        (merged.layer !== undefined && merged.layer !== "") ||
        merged.stackedWithPrev === true ||
        merged.cols !== undefined ||
        merged.depth !== undefined ||
        merged.interleaved === true;
      const nextConfigs = hasAnyValue
        ? [...others, merged].sort((a, b) => a.row - b.row)
        : others;
      updateDraft(activeRowPopover.sectionId, { rowConfigs: nextConfigs });
    },
    [activeRowPopover, draftSections, updateDraft]
  );

  return {
    // Collection state and derived data
    data: {
      wines,
      setWines,
      walls,
      setWalls,
      cabinets,
      setCabinets,
      loading,
      userId,

      selectedWallId,
      selectedWall,
      setSelectedWallId,
      selectedType,
      setSelectedType,
      selectedLocation,
      setSelectedLocation,

      displayName,
      editingName,
      setEditingName,
      handleNameSave,
      onboarded,
      completeOnboarding,

      loadData,
      refreshData,
      loadError,
      retryLoad,

      consumeDeepLink,

      highlightedWineId,
      setHighlightWithTimer,
      highlightedSlot,
      setSortHighlight,
      clearSortHighlight,

      scrollToWineInCellar,

      wallCabinets,
      displayWines,
      unfiledWines,
      allTags,
      locations,
      locationWalls,
      stats,
    },

    // Dialog state
    dialogs: {
      selectedWine,
      setSelectedWine,
      detailOpen,
      setDetailOpen,

      consumeOpen,
      setConsumeOpen,
      triggerConsume,

      wineListScanOpen,
      setWineListScanOpen,
      triggerWineListScan,

      addWineOpen,
      setAddWineOpen,
      pendingSlot,
      setPendingSlot,

      depthView,
      depthViewOpen,
      setDepthViewOpen,
      handleDepthSlotClick,

      interleavedShelfView,
      interleavedShelfViewOpen,
      setInterleavedShelfViewOpen,
      handleInterleavedShelfClick,
      interleavedShelfWines,

      bulkZoneView,
      bulkZoneViewOpen,
      setBulkZoneViewOpen,
      handleBulkZoneClick,
      bulkZoneWines,

      bulkConfigOpen,
      setBulkConfigOpen,
      bulkConfigInsertIndex,
      setBulkConfigInsertIndex,

      pendingOrientationMove,
      setPendingOrientationMove,
      cancelOrientationMove,
      confirmOrientationMove,
      orientationPhrase,
    },

    // Wine and wall mutations
    actions: {
      handleAddWine,
      handlePlaceWine,
      handleWineClick,
      handleEditWine,
      handleConsumeWine,
      handleAddBottle,
      handleDuplicateWine,
      handleSectionChanges,
      handleWallChanges,
      handleWineMove,
      handleUnfileWine,
      handleClearUnfiled,
      handleBatchRemoveWines,
      handleBulkZoneDrop,
      handleShowInCellar,
    },

    // Edit / move mode
    mode: {
      editMode,
      setEditMode,
      selectedSectionId,
      selectSection,
      draftSections,
      draftLayoutMode,
      setDraftLayoutMode,
      draftZones,
      setDraftZones,
      updateDraft,
      saving,
      showDiscardConfirm,
      setShowDiscardConfirm,

      moveMode,
      setMoveMode,

      activeRowPopover,
      setActiveRowPopover,

      handleWineLongPress,
      handleEnterEditMode,
      handleSaveEditMode,
      handleCancelEditMode,
      handleDropTemplate,
      handleBulkConfigConfirm,
      handleDropReorder,
      handleWineMoveInMode,
      handleRowStorageDrop,
      handleRowCaseDrop,
      handleRowClick,
      handleRowTypeChange,
      handleRowStorageUpdate,
      handleRowSizeChange,
      handleRowConfigUpdate,
    },
  };
}

export type CellarStore = ReturnType<typeof useCellar>;
