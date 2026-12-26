"use client";

import {
  createContext,
  useContext,
  useState,
  useCallback,
  type ReactNode,
} from "react";
import type { Cabinet, StorageRow, RowSize, RowConfig, Wall, WallLayoutMode, WallZone, Wine } from "@/types/wine";
import { normalizeWallZones } from "@/lib/cellar/layout";
import {
  buildSectionChanges,
  sectionsHaveChanges,
  type SectionChanges,
  type SectionEntry,
} from "./section-changes";

export interface DraftSection {
  id: string; // temp id for new sections
  name: string;
  rows: number;
  cols: number;
  depth: number;
  storageRows: StorageRow[];
  rowSizes: RowSize[];
  rowConfigs?: RowConfig[];
  zoneId?: string | null;
  sortOrder: number;
  revision?: number;
  isNew: boolean;
}

interface EditModeContextValue {
  editMode: boolean;
  setEditMode: (on: boolean) => void;
  selectedSectionId: string | null;
  selectSection: (id: string | null) => void;
  // Draft state: working copies of cabinets & current wall presentation/zones during edit mode
  draftSections: DraftSection[];
  draftLayoutMode: WallLayoutMode;
  setDraftLayoutMode: (mode: WallLayoutMode) => void;
  draftZones: WallZone[];
  setDraftZones: React.Dispatch<React.SetStateAction<WallZone[]>>;
  snapshotWines: Wine[];
  initDrafts: (cabinets: Cabinet[], wall?: Wall | null, winesSnapshot?: Wine[]) => void;
  updateDraft: (id: string, updates: Partial<DraftSection>) => void;
  addDraft: (section: DraftSection) => void;
  removeDraft: (id: string) => void;
  reorderDraft: (fromId: string, toIndex: number) => void;
  moveDraft: (id: string, delta: -1 | 1) => void;
  // Build final SectionChanges from drafts vs original cabinets
  buildChanges: (originalCabinets: Cabinet[], wallId: string) => SectionChanges;
  hasPendingChanges: (originalCabinets: Cabinet[], originalWall?: Wall | null) => boolean;
  deletedIds: string[];
}

const EditModeContext = createContext<EditModeContextValue | null>(null);

export function useEditMode() {
  const ctx = useContext(EditModeContext);
  if (!ctx)
    throw new Error("useEditMode must be used within EditModeProvider");
  return ctx;
}

let tempIdCounter = 0;
export function generateTempId() {
  return `__new_${++tempIdCounter}_${Date.now()}`;
}

export function EditModeProvider({ children }: { children: ReactNode }) {
  const [editMode, setEditMode] = useState(false);
  const [selectedSectionId, setSelectedSectionId] = useState<string | null>(
    null
  );
  const [draftSections, setDraftSections] = useState<DraftSection[]>([]);
  const [draftLayoutMode, setDraftLayoutMode] = useState<WallLayoutMode>("grid");
  const [draftZones, setDraftZones] = useState<WallZone[]>([]);
  const [deletedIds, setDeletedIds] = useState<string[]>([]);
  const [snapshotWines, setSnapshotWines] = useState<Wine[]>([]);

  const selectSection = useCallback((id: string | null) => {
    setSelectedSectionId((prev) => (prev === id ? null : id));
  }, []);

  const initDrafts = useCallback(
    (cabinets: Cabinet[], wall?: Wall | null, winesSnapshot?: Wine[]) => {
      setDraftSections(
        cabinets
          .slice()
          .sort((a, b) => a.sortOrder - b.sortOrder)
          .map((c) => ({
            id: c.id,
            name: c.name,
            rows: c.rows,
            cols: c.cols,
            depth: c.depth,
            storageRows: c.storageRows,
            rowSizes: c.rowSizes ?? [],
            rowConfigs: c.rowConfigs ?? [],
            zoneId: c.zoneId ?? null,
            sortOrder: c.sortOrder,
            revision: c.revision,
            isNew: false,
          }))
      );
      setDraftLayoutMode(wall?.layoutMode === "vertical" ? "vertical" : "grid");
      setDraftZones(normalizeWallZones(wall?.zones));
      setDeletedIds([]);
      setSnapshotWines(winesSnapshot ? winesSnapshot.slice() : []);
      setSelectedSectionId(null);
    },
    []
  );

  const updateDraft = useCallback(
    (id: string, updates: Partial<DraftSection>) => {
      setDraftSections((prev) =>
        prev.map((s) => (s.id === id ? { ...s, ...updates } : s))
      );
    },
    []
  );

  const addDraft = useCallback((section: DraftSection) => {
    setDraftSections((prev) => [...prev, section]);
  }, []);

  const removeDraft = useCallback(
    (id: string) => {
      setDraftSections((prev) => prev.filter((s) => s.id !== id));
      if (!id.startsWith("__new_")) {
        setDeletedIds((prev) => [...prev, id]);
      }
      if (selectedSectionId === id) {
        setSelectedSectionId(null);
      }
    },
    [selectedSectionId]
  );

  const reorderDraft = useCallback((fromId: string, toIndex: number) => {
    setDraftSections((prev) => {
      const arr = [...prev];
      const fromIdx = arr.findIndex((s) => s.id === fromId);
      if (fromIdx === -1) return prev;
      const [item] = arr.splice(fromIdx, 1);
      // DropZone index is measured against the pre-removal list; adjust when moving downward/rightward
      const adjusted = toIndex > fromIdx ? toIndex - 1 : toIndex;
      const bounded = Math.max(0, Math.min(arr.length, adjusted));
      arr.splice(bounded, 0, item);
      // Update sortOrder based on new positions
      return arr.map((s, i) => ({ ...s, sortOrder: i }));
    });
  }, []);

  const moveDraft = useCallback((id: string, delta: -1 | 1) => {
    setDraftSections((prev) => {
      const idx = prev.findIndex((s) => s.id === id);
      if (idx === -1) return prev;
      const nextIdx = idx + delta;
      if (nextIdx < 0 || nextIdx >= prev.length) return prev;
      const arr = [...prev];
      const [item] = arr.splice(idx, 1);
      arr.splice(nextIdx, 0, item);
      return arr.map((s, i) => ({ ...s, sortOrder: i }));
    });
  }, []);

  // Draft → canonical diff entry. New drafts have no saved original; drafts
  // whose saved cabinet vanished mid-edit have nothing to diff against, so
  // they drop out entirely (the previous inline diff skipped them too).
  const toEntries = useCallback(
    (originalCabinets: Cabinet[], drafts: DraftSection[]): SectionEntry[] => {
      const entries: SectionEntry[] = [];
      for (const draft of drafts) {
        const current = {
          name: draft.name,
          rows: draft.rows,
          cols: draft.cols,
          depth: draft.depth,
          storageRows: draft.storageRows,
          rowSizes: draft.rowSizes,
          rowConfigs: draft.rowConfigs ?? [],
          zoneId: draft.zoneId ?? null,
          sortOrder: draft.sortOrder,
        };
        if (draft.isNew) {
          entries.push({
            id: draft.id,
            current,
            original: null,
            isNew: true,
            markedForDelete: false,
          });
          continue;
        }
        const orig = originalCabinets.find((c) => c.id === draft.id);
        if (!orig) continue;
        entries.push({
          id: draft.id,
          current,
          original: {
            name: orig.name,
            rows: orig.rows,
            cols: orig.cols,
            depth: orig.depth,
            storageRows: orig.storageRows,
            rowSizes: orig.rowSizes ?? [],
            rowConfigs: orig.rowConfigs ?? [],
            zoneId: orig.zoneId ?? null,
            sortOrder: orig.sortOrder,
          },
          expectedRevision: draft.revision,
          isNew: false,
          markedForDelete: false,
        });
      }
      return entries;
    },
    []
  );

  const buildChanges = useCallback(
    (originalCabinets: Cabinet[], wallId: string): SectionChanges => {
      return buildSectionChanges(
        toEntries(originalCabinets, draftSections),
        wallId,
        deletedIds
      );
    },
    [draftSections, deletedIds, toEntries]
  );

  const hasPendingChanges = useCallback(
    (originalCabinets: Cabinet[], originalWall?: Wall | null): boolean => {
      if (originalWall) {
        const origMode = originalWall.layoutMode === "vertical" ? "vertical" : "grid";
        if (draftLayoutMode !== origMode) return true;
        if (
          JSON.stringify(normalizeWallZones(draftZones)) !==
          JSON.stringify(normalizeWallZones(originalWall.zones))
        ) {
          return true;
        }
      }
      return sectionsHaveChanges(
        toEntries(originalCabinets, draftSections),
        deletedIds
      );
    },
    [draftSections, draftLayoutMode, draftZones, deletedIds, toEntries]
  );

  return (
    <EditModeContext.Provider
      value={{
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
        removeDraft,
        reorderDraft,
        moveDraft,
        buildChanges,
        hasPendingChanges,
        deletedIds,
      }}
    >
      {children}
    </EditModeContext.Provider>
  );
}
