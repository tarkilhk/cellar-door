"use client";

import { memo, useMemo, useCallback } from "react";
import { Wine as WineIcon, Plus, Pencil, Thermometer } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { CabinetGrid } from "@/components/cellar/cabinet-grid";
import { AddWineDialog } from "@/components/wine/add-wine-dialog";
import {
  WallSettingsDialog,
  type WallChanges,
} from "@/components/cellar/wall-settings-dialog";
import {
  buildWallShelfMap,
  calcWallTotals,
  formatZoneTarget,
  getWallLayoutMode,
  type ShelfDescriptor,
} from "@/lib/cellar/layout";
import { cn } from "@/lib/utils";
import type { Wine, Wall, Cabinet, StorageRow } from "@/types/wine";

interface ViewModeGridProps {
  wallCabinets: Cabinet[];
  selectedWall?: Wall | null;
  walls: Wall[];
  cabinets: Cabinet[];
  displayWines: Wine[];
  moveMode: boolean;
  highlightedWineId: string | null;
  /** Empty slot to glow gold (sort assistant destination). */
  highlightedSlot?: import("./cabinet-grid-types").HighlightSlot | null;
  allTags: string[];
  onWineClick: (wine: Wine) => void;
  onWineLongPress: () => void;
  onWineDrop: (wineId: string, cabinetId: string, row: number, col: number) => void;
  onSlotClick: (cabinetId: string, row: number, col: number) => void;
  onDepthSlotClick: (
    cabinetId: string,
    row: number,
    col: number,
    winesAtPos: Wine[],
    depth: number,
    sectionName: string
  ) => void;
  onBulkZoneClick: (
    cabinetId: string,
    rowIndex: number,
    storageRow: StorageRow,
    sectionName: string
  ) => void;
  onEnterEditMode: () => void;
  onWallChanges: (changes: WallChanges) => Promise<void>;
  onWallsChanged: () => Promise<void>;
  onAddWine: (
    data: Omit<Wine, "id" | "addedAt" | "updatedAt" | "userId">
  ) => Promise<void>;
}

// Memoized: ViewModeGrid hands each wrapper a highlight already scoped to its
// cabinet (null everywhere else), so a highlight flash re-renders the one
// cabinet that shows it and the memos inside skip the rest.
const CabinetGridWrapper = memo(function CabinetGridWrapper({
  cabinet,
  wines,
  shelfMap,
  moveMode,
  onWineClick,
  onWineLongPress,
  onWineDrop,
  onSlotClick,
  onDepthSlotClick,
  onBulkZoneClick,
  highlightedWineId,
  highlightedSlot,
}: {
  cabinet: Cabinet;
  wines: Wine[];
  shelfMap: Map<string, ShelfDescriptor>;
  moveMode: boolean;
  onWineClick: ViewModeGridProps["onWineClick"];
  onWineLongPress: ViewModeGridProps["onWineLongPress"];
  onWineDrop: ViewModeGridProps["onWineDrop"];
  onSlotClick: ViewModeGridProps["onSlotClick"];
  onDepthSlotClick: ViewModeGridProps["onDepthSlotClick"];
  onBulkZoneClick: ViewModeGridProps["onBulkZoneClick"];
  highlightedWineId: ViewModeGridProps["highlightedWineId"];
  highlightedSlot: ViewModeGridProps["highlightedSlot"];
}) {
  const handleWineDrop = useCallback(
    (wineId: string, row: number, col: number) =>
      onWineDrop(wineId, cabinet.id, row, col),
    [onWineDrop, cabinet.id]
  );

  const handleSlotClick = useCallback(
    (row: number, col: number) => onSlotClick(cabinet.id, row, col),
    [onSlotClick, cabinet.id]
  );

  const handleDepthSlotClick = useCallback(
    (row: number, col: number, winesAtPos: Wine[]) => {
      const desc = shelfMap.get(`${cabinet.id}:${row}`);
      const rowDepth = desc?.depth ?? cabinet.depth ?? 2;
      onDepthSlotClick(cabinet.id, row, col, winesAtPos, rowDepth, cabinet.name);
    },
    [onDepthSlotClick, cabinet.id, cabinet.depth, cabinet.name, shelfMap]
  );

  const handleBulkZoneClick = useCallback(
    (rowIndex: number, storageRow: StorageRow) =>
      onBulkZoneClick(cabinet.id, rowIndex, storageRow, cabinet.name),
    [onBulkZoneClick, cabinet.id, cabinet.name]
  );

  if (moveMode) {
    return (
      <CabinetGrid
        cabinet={cabinet}
        wines={wines}
        shelfMap={shelfMap}
        editable
        moveOnly
        onWineClick={onWineClick}
        onWineDrop={handleWineDrop}
        onBulkZoneClick={handleBulkZoneClick}
        highlightedWineId={highlightedWineId}
        highlightedSlot={highlightedSlot}
      />
    );
  }
  return (
    <CabinetGrid
      cabinet={cabinet}
      wines={wines}
      shelfMap={shelfMap}
      onWineClick={onWineClick}
      onWineLongPress={onWineLongPress}
      onSlotClick={handleSlotClick}
      onDepthSlotClick={handleDepthSlotClick}
      onBulkZoneClick={handleBulkZoneClick}
      highlightedWineId={highlightedWineId}
      highlightedSlot={highlightedSlot}
    />
  );
});

export const ViewModeGrid = memo(function ViewModeGrid({
  wallCabinets,
  selectedWall,
  walls,
  cabinets,
  displayWines,
  moveMode,
  highlightedWineId,
  highlightedSlot,
  allTags,
  onWineClick,
  onWineLongPress,
  onWineDrop,
  onSlotClick,
  onDepthSlotClick,
  onBulkZoneClick,
  onEnterEditMode,
  onWallChanges,
  onWallsChanged,
  onAddWine,
}: ViewModeGridProps) {
  const cabinetWineMap = useMemo(() => {
    const map = new Map<string, Wine[]>();
    for (const w of displayWines) {
      if (!w.cabinetId) continue;
      const arr = map.get(w.cabinetId) || [];
      arr.push(w);
      map.set(w.cabinetId, arr);
    }
    return map;
  }, [displayWines]);

  const highlightedCabinetId = useMemo(() => {
    if (!highlightedWineId) return null;
    return displayWines.find((w) => w.id === highlightedWineId)?.cabinetId ?? null;
  }, [highlightedWineId, displayWines]);

  const layoutMode = getWallLayoutMode(selectedWall);
  const isVertical = layoutMode === "vertical";

  const shelfMap = useMemo(
    () => buildWallShelfMap(wallCabinets, selectedWall),
    [wallCabinets, selectedWall]
  );

  const wallTotals = useMemo(
    () => calcWallTotals(selectedWall, wallCabinets, displayWines),
    [selectedWall, wallCabinets, displayWines]
  );

  const renderCabinet = (cabinet: Cabinet) => {
    const cabinetWines = cabinetWineMap.get(cabinet.id) || [];
    const cabinetOwnsHighlight =
      highlightedWineId != null && highlightedCabinetId === cabinet.id;
    return (
      <div
        key={cabinet.id}
        id={`cabinet-${cabinet.id}`}
        className="max-w-full"
      >
        <CabinetGridWrapper
          cabinet={cabinet}
          wines={cabinetWines}
          shelfMap={shelfMap}
          moveMode={moveMode}
          onWineClick={onWineClick}
          onWineLongPress={onWineLongPress}
          onWineDrop={onWineDrop}
          onSlotClick={onSlotClick}
          onDepthSlotClick={onDepthSlotClick}
          onBulkZoneClick={onBulkZoneClick}
          highlightedWineId={cabinetOwnsHighlight ? highlightedWineId : null}
          highlightedSlot={
            highlightedSlot && highlightedSlot.cabinetId === cabinet.id
              ? highlightedSlot
              : null
          }
        />
      </div>
    );
  };

  if (wallCabinets.length > 0) {
    const hasZones = wallTotals.zones.length > 0;
    const containerClass = isVertical
      ? "flex flex-col items-start gap-5 overflow-x-auto max-w-full"
      : "flex flex-wrap gap-6 overflow-x-auto max-w-full";

    if (!hasZones) {
      return (
        <div className={containerClass} data-layout-mode={layoutMode}>
          {wallCabinets.map(renderCabinet)}
        </div>
      );
    }

    return (
      <div className="space-y-5" data-layout-mode={layoutMode}>
        {/* Overall fridge/wall totals bar when zones are configured */}
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/30 px-3 py-2 text-xs">
          <span className="font-semibold text-foreground">
            {selectedWall?.name || "Wall"} Total
          </span>
          <div className="flex flex-wrap items-center gap-3 text-muted-foreground">
            {wallTotals.zones.map((zs) => (
              <span key={zs.zone.id}>
                <span className="font-medium text-foreground">{zs.zone.name}:</span>{" "}
                {zs.occupied}/{zs.capacity}
              </span>
            ))}
            <span className="font-semibold text-foreground">
              Overall: {wallTotals.occupied}/{wallTotals.capacity}
            </span>
          </div>
        </div>

        {/* Grouped zone blocks (each preserves vertical or side-by-side layout) */}
        {wallTotals.zones.map((zs) => {
          const targetLabel = formatZoneTarget(zs.zone);
          return (
            <section
              key={zs.zone.id}
              aria-label={`${zs.zone.name} zone`}
              className="space-y-2.5 rounded-xl border border-border/60 bg-card/40 p-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-sm font-semibold">{zs.zone.name}</h2>
                  {targetLabel && (
                    <Badge
                      variant="outline"
                      className="text-[11px] font-normal gap-1"
                      title="Manually entered target temperature (not a live appliance reading)"
                    >
                      <Thermometer className="h-3 w-3" />
                      {targetLabel} (manual)
                    </Badge>
                  )}
                </div>
                <span className="text-xs font-medium text-muted-foreground">
                  {zs.occupied} / {zs.capacity} ({zs.available} open)
                </span>
              </div>
              {zs.cabinets.length > 0 ? (
                <div className={cn(containerClass)}>
                  {zs.cabinets.map(renderCabinet)}
                </div>
              ) : (
                <p className="text-xs text-muted-foreground italic py-2">
                  No sections assigned to this zone yet.
                </p>
              )}
            </section>
          );
        })}

        {/* Unassigned sections remain visible and count toward overall wall total only */}
        {wallTotals.unassigned.cabinets.length > 0 && (
          <section
            aria-label="Unassigned sections"
            className="space-y-2.5"
          >
            <div className="flex items-center justify-between gap-2 px-1">
              <h2 className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                Other Sections
              </h2>
              <span className="text-xs text-muted-foreground">
                {wallTotals.unassigned.occupied} / {wallTotals.unassigned.capacity}
              </span>
            </div>
            <div className={cn(containerClass)}>
              {wallTotals.unassigned.cabinets.map(renderCabinet)}
            </div>
          </section>
        )}
      </div>
    );
  }

  if (walls.length > 0) {
    return (
      <Card className="border-dashed">
        <CardContent className="flex flex-col items-center justify-center py-16">
          <div className="rounded-full bg-muted p-4 mb-4">
            <WineIcon className="h-10 w-10 text-muted-foreground" />
          </div>
          <h3 className="text-lg font-semibold mb-1">
            No sections on this wall
          </h3>
          <p className="text-muted-foreground text-center max-w-sm mb-4">
            Add rack sections, bulk bins, or case storage to this wall.
          </p>
          <Button variant="outline" onClick={onEnterEditMode}>
            <Pencil className="mr-2 h-4 w-4" />
            Edit Storage
          </Button>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className="border-dashed">
      <CardContent className="flex flex-col items-center justify-center py-16">
        <div className="rounded-full bg-muted p-4 mb-4">
          <WineIcon className="h-10 w-10 text-muted-foreground" />
        </div>
        <h3 className="text-lg font-semibold mb-1">Your cellar is empty</h3>
        <p className="text-muted-foreground text-center max-w-sm mb-6">
          Set up your cellar by adding walls and storage sections, then start
          adding wines.
        </p>
        <div className="flex flex-col sm:flex-row gap-3">
          <WallSettingsDialog
            walls={walls}
            onSave={onWallChanges}
            onWallsChanged={onWallsChanged}
            trigger={
              <Button variant="outline">
                <Pencil className="mr-2 h-4 w-4" />
                Add Walls
              </Button>
            }
          />
          <AddWineDialog
            cabinets={cabinets}
            onAdd={onAddWine}
            allTags={allTags}
            trigger={
              <Button>
                <Plus className="mr-2 h-4 w-4" />
                Add Wine
              </Button>
            }
          />
        </div>
      </CardContent>
    </Card>
  );
});
