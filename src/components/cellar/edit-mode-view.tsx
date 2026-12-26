"use client";

import { Fragment, useMemo, useState } from "react";
import { LayoutGrid, Rows3, Columns3, Thermometer, Plus, Trash2 } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { CabinetGrid } from "@/components/cellar/cabinet-grid";
import { DropZone } from "@/components/cellar/drop-zone";
import { SectionEditorWrapper } from "@/components/cellar/section-editor-wrapper";
import { SectionEditHeader } from "@/components/cellar/section-edit-header";
import { RowConfigPopover } from "@/components/cellar/row-config-popover";
import { calcDraftCapacity, countOutOfBounds } from "@/lib/cellar-utils";
import { buildWallShelfMap, getRowConfig } from "@/lib/cellar/layout";
import type {
  Wine,
  Cabinet,
  StorageRow,
  RowSize,
  RowConfig,
  BottleSize,
  Wall,
  WallLayoutMode,
  WallZone,
} from "@/types/wine";
import type { DraftSection } from "@/components/cellar/edit-mode-context";
import { cn } from "@/lib/utils";

interface EditModeViewProps {
  draftSections: DraftSection[];
  draftLayoutMode: WallLayoutMode;
  draftZones: WallZone[];
  onChangeLayoutMode: (mode: WallLayoutMode) => void;
  onChangeZones: (zones: WallZone[]) => void;
  displayWines: Wine[];
  selectedWallId: string | null;
  selectedSectionId: string | null;
  activeRowPopover: {
    sectionId: string;
    rowIndex: number;
    anchorRect: DOMRect;
  } | null;
  onWineClick: (wine: Wine) => void;
  onWineDrop: (wineId: string, cabinetId: string, row: number, col: number) => void;
  onRowStorageDrop: (sectionId: string, rowIndex: number, type: "slots" | "bulk") => void;
  onRowCaseDrop: (sectionId: string, rowIndex: number, caseSize: number) => void;
  onRowClick: (sectionId: string, rowIndex: number, anchorRect: DOMRect) => void;
  onBulkZoneClick: (cabinetId: string, rowIndex: number, storageRow: StorageRow, sectionName: string) => void;
  onDropTemplate: (index: number, templateJson: string) => void;
  onDropReorder: (fromId: string, toIndex: number) => void;
  onUpdateDraft: (id: string, updates: Partial<DraftSection>) => void;
  onRowTypeChange: (type: "slots" | "bulk") => void;
  onRowStorageUpdate: (updates: Partial<StorageRow>) => void;
  onRowSizeChange: (maxSize: BottleSize) => void;
  onRowConfigUpdate: (updates: Partial<RowConfig>) => void;
  onCloseRowPopover: () => void;
}

export function EditModeView({
  draftSections,
  draftLayoutMode,
  draftZones,
  onChangeLayoutMode,
  onChangeZones,
  displayWines,
  selectedWallId,
  selectedSectionId,
  activeRowPopover,
  onWineClick,
  onWineDrop,
  onRowStorageDrop,
  onRowCaseDrop,
  onRowClick,
  onBulkZoneClick,
  onDropTemplate,
  onDropReorder,
  onUpdateDraft,
  onRowTypeChange,
  onRowStorageUpdate,
  onRowSizeChange,
  onRowConfigUpdate,
  onCloseRowPopover,
}: EditModeViewProps) {
  const [newZoneName, setNewZoneName] = useState("");
  const [newZoneTemp, setNewZoneTemp] = useState("");
  const [newZoneUnit, setNewZoneUnit] = useState<"C" | "F">("C");

  // Build live shelf map across the drafted wall so shelf numbers and labels
  // update immediately as zones, labels, and section order change.
  const tempCabinets: Cabinet[] = useMemo(
    () =>
      draftSections.map((d) => ({
        id: d.id,
        userId: "",
        wallId: selectedWallId || "",
        zoneId: d.zoneId,
        name: d.name,
        rows: d.rows,
        cols: d.cols,
        depth: d.depth,
        storageRows: d.storageRows,
        rowSizes: d.rowSizes,
        rowConfigs: d.rowConfigs,
        sortOrder: d.sortOrder,
      })),
    [draftSections, selectedWallId]
  );

  const tempWall: Wall = useMemo(
    () => ({
      id: selectedWallId || "",
      userId: "",
      name: "",
      location: "",
      sortOrder: 0,
      layoutMode: draftLayoutMode,
      zones: draftZones,
    }),
    [selectedWallId, draftLayoutMode, draftZones]
  );

  const shelfMap = useMemo(
    () => buildWallShelfMap(tempCabinets, tempWall),
    [tempCabinets, tempWall]
  );

  const handleAddZone = () => {
    const trimmed = newZoneName.trim();
    if (!trimmed) return;
    const parsedTemp =
      newZoneTemp.trim() !== "" && !Number.isNaN(Number(newZoneTemp))
        ? Number(newZoneTemp)
        : null;
    const zone: WallZone = {
      id: `zone_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      name: trimmed,
      targetTemp: parsedTemp,
      tempUnit: newZoneUnit,
      sortOrder: draftZones.length,
    };
    onChangeZones([...draftZones, zone]);
    setNewZoneName("");
    setNewZoneTemp("");
  };

  const handleUpdateZone = (zoneId: string, patch: Partial<WallZone>) => {
    onChangeZones(
      draftZones.map((z) => (z.id === zoneId ? { ...z, ...patch } : z))
    );
  };

  const handleDeleteZone = (zoneId: string) => {
    onChangeZones(
      draftZones
        .filter((z) => z.id !== zoneId)
        .map((z, idx) => ({ ...z, sortOrder: idx }))
    );
    // Unassign sections from the removed zone without moving/deleting sections or bottles
    for (const s of draftSections) {
      if (s.zoneId === zoneId) {
        onUpdateDraft(s.id, { zoneId: null });
      }
    }
  };

  const isVertical = draftLayoutMode === "vertical";

  return (
    <div className="space-y-4">
      {/* Wall layout & temperature zones panel (Issues #4 & #5) */}
      <Card className="border-border/70">
        <CardContent className="p-3 space-y-3">
          {/* Arrangement toggle */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="text-xs font-semibold">Wall Arrangement</p>
              <p className="text-[11px] text-muted-foreground">
                Stack sections vertically for a tall wine fridge, or arrange side by side.
              </p>
            </div>
            <div className="inline-flex rounded-md border border-border overflow-hidden">
              <button
                type="button"
                className={cn(
                  "flex items-center gap-1.5 px-2.5 py-2 text-xs font-medium transition-colors",
                  !isVertical
                    ? "bg-primary/15 text-foreground"
                    : "bg-muted/30 text-muted-foreground hover:bg-muted"
                )}
                onClick={() => onChangeLayoutMode("grid")}
              >
                <Columns3 className="h-3.5 w-3.5 text-primary" />
                Side by side
              </button>
              <button
                type="button"
                className={cn(
                  "flex items-center gap-1.5 px-2.5 py-2 text-xs font-medium border-l border-border transition-colors",
                  isVertical
                    ? "bg-amber-500/15 text-foreground"
                    : "bg-muted/30 text-muted-foreground hover:bg-muted"
                )}
                onClick={() => onChangeLayoutMode("vertical")}
              >
                <Rows3 className="h-3.5 w-3.5 text-amber-500" />
                Vertical stack
              </button>
            </div>
          </div>

          {/* Temperature zones */}
          <div className="pt-2 border-t border-border/60 space-y-2">
            <div className="flex items-center gap-1.5">
              <Thermometer className="h-3.5 w-3.5 text-muted-foreground" />
              <p className="text-xs font-semibold">Temperature Zones (optional)</p>
              <span className="text-[11px] text-muted-foreground">
                — manual targets, not live appliance readings
              </span>
            </div>

            {draftZones.length > 0 && (
              <div className="space-y-1.5">
                {draftZones.map((zone) => (
                  <div
                    key={zone.id}
                    className="flex flex-wrap items-center gap-2 rounded-md border border-border/70 bg-muted/20 px-2.5 py-1.5"
                  >
                    <Input
                      value={zone.name}
                      onChange={(e) =>
                        handleUpdateZone(zone.id, { name: e.target.value })
                      }
                      aria-label="Zone name"
                      className="h-7 text-xs flex-1 min-w-[120px]"
                      placeholder="Zone name"
                    />
                    <div className="flex items-center gap-1">
                      <Input
                        type="number"
                        step="0.5"
                        value={zone.targetTemp ?? ""}
                        onChange={(e) => {
                          const v = e.target.value.trim();
                          handleUpdateZone(zone.id, {
                            targetTemp: v === "" ? null : Number(v),
                          });
                        }}
                        aria-label={`${zone.name} target temperature`}
                        className="h-7 w-20 text-xs"
                        placeholder="Target"
                      />
                      <select
                        aria-label={`${zone.name} temperature unit`}
                        value={zone.tempUnit ?? "C"}
                        onChange={(e) =>
                          handleUpdateZone(zone.id, {
                            tempUnit: e.target.value === "F" ? "F" : "C",
                          })
                        }
                        className="h-7 rounded-md border border-border bg-background px-1.5 text-xs"
                      >
                        <option value="C">°C</option>
                        <option value="F">°F</option>
                      </select>
                    </div>
                    <Button
                      type="button"
                      variant="destructive"
                      size="icon"
                      className="h-7 w-7"
                      aria-label={`Remove zone ${zone.name}`}
                      onClick={() => handleDeleteZone(zone.id)}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                ))}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <Input
                value={newZoneName}
                onChange={(e) => setNewZoneName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    handleAddZone();
                  }
                }}
                className="h-7 text-xs flex-1 min-w-[130px]"
                placeholder="New zone (e.g. Upper, Lower)"
              />
              <Input
                type="number"
                step="0.5"
                value={newZoneTemp}
                onChange={(e) => setNewZoneTemp(e.target.value)}
                className="h-7 w-24 text-xs"
                placeholder="Target temp"
              />
              <select
                aria-label="New zone temperature unit"
                value={newZoneUnit}
                onChange={(e) => setNewZoneUnit(e.target.value === "F" ? "F" : "C")}
                className="h-7 rounded-md border border-border bg-background px-1.5 text-xs"
              >
                <option value="C">°C</option>
                <option value="F">°F</option>
              </select>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 text-xs gap-1"
                disabled={!newZoneName.trim()}
                onClick={handleAddZone}
              >
                <Plus className="h-3 w-3" />
                Add Zone
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Sections editor canvas */}
      <div
        data-layout-mode={draftLayoutMode}
        className={cn(
          "relative overflow-visible pb-14",
          isVertical
            ? "flex flex-col items-start gap-3"
            : "flex flex-wrap gap-y-6 items-stretch pr-4 sm:pr-16"
        )}
      >
        <DropZone
          index={0}
          orientation={isVertical ? "vertical" : "horizontal"}
          onDropTemplate={onDropTemplate}
          onDropReorder={onDropReorder}
        />
        {draftSections.map((draft, idx) => {
          const tempCabinet = tempCabinets[idx];
          const cabinetWines = draft.isNew
            ? []
            : displayWines.filter((w) => w.cabinetId === draft.id);

          const outOfBoundsCount = countOutOfBounds(draft, displayWines);
          const totalCap = calcDraftCapacity(draft);

          const isSelected = selectedSectionId === draft.id;
          const editHeaderNode = isSelected ? (
            <SectionEditHeader
              name={draft.name}
              depth={draft.depth}
              wineCount={cabinetWines.length}
              totalCapacity={totalCap}
              onNameChange={(name) => onUpdateDraft(draft.id, { name })}
              onDepthChange={(depth) => onUpdateDraft(draft.id, { depth })}
            />
          ) : undefined;

          return (
            <Fragment key={draft.id}>
              <SectionEditorWrapper
                sectionId={draft.id}
                sectionIndex={idx}
                totalSections={draftSections.length}
                zones={draftZones}
                outOfBoundsCount={outOfBoundsCount}
              >
                <CabinetGrid
                  cabinet={tempCabinet}
                  wines={cabinetWines}
                  shelfMap={shelfMap}
                  editable
                  editHeader={editHeaderNode}
                  onWineClick={onWineClick}
                  onRowStorageDrop={(rowIndex, type) =>
                    onRowStorageDrop(draft.id, rowIndex, type)
                  }
                  onRowCaseDrop={(rowIndex, caseSize) =>
                    onRowCaseDrop(draft.id, rowIndex, caseSize)
                  }
                  onRowClick={(rowIndex, anchorRect) =>
                    onRowClick(draft.id, rowIndex, anchorRect)
                  }
                  onWineDrop={(wineId, row, col) =>
                    onWineDrop(wineId, draft.id, row, col)
                  }
                  onBulkZoneClick={(rowIndex, storageRow) =>
                    onBulkZoneClick(draft.id, rowIndex, storageRow, draft.name)
                  }
                />
              </SectionEditorWrapper>
              <DropZone
                index={idx + 1}
                orientation={isVertical ? "vertical" : "horizontal"}
                onDropTemplate={onDropTemplate}
                onDropReorder={onDropReorder}
              />
            </Fragment>
          );
        })}
        {draftSections.length === 0 && (
          <Card className="border-dashed w-full">
            <CardContent className="flex flex-col items-center justify-center py-16">
              <LayoutGrid className="h-10 w-10 text-muted-foreground mb-4" />
              <h3 className="text-lg font-semibold mb-1">No sections yet</h3>
              <p className="text-muted-foreground text-center max-w-sm">
                Tap or drag a template from above to add your first section.
              </p>
            </CardContent>
          </Card>
        )}

        {/* Row config popover */}
        {activeRowPopover &&
          (() => {
            const popoverDraft = draftSections.find(
              (s) => s.id === activeRowPopover.sectionId
            );
            if (!popoverDraft) return null;
            const popoverSR = popoverDraft.storageRows.find(
              (sr) => sr.row === activeRowPopover.rowIndex
            );
            const popoverType: "slots" | "bulk" = popoverSR ? "bulk" : "slots";
            const shelfDesc = shelfMap.get(
              `${popoverDraft.id}:${activeRowPopover.rowIndex}`
            );
            return (
              <RowConfigPopover
                rowIndex={activeRowPopover.rowIndex}
                shelfNumber={shelfDesc?.shelfNumber}
                currentType={popoverType}
                storageRow={popoverSR}
                cols={popoverDraft.cols}
                depth={popoverDraft.depth}
                rowConfig={getRowConfig(popoverDraft, activeRowPopover.rowIndex)}
                onChangeType={onRowTypeChange}
                onUpdateStorageRow={onRowStorageUpdate}
                onUpdateRowConfig={onRowConfigUpdate}
                rowMaxSize={
                  popoverDraft.rowSizes.find(
                    (rs) => rs.row === activeRowPopover.rowIndex
                  )?.maxSize ?? "standard"
                }
                onChangeRowMaxSize={onRowSizeChange}
                onClose={onCloseRowPopover}
                anchorRect={activeRowPopover.anchorRect}
              />
            );
          })()}
      </div>
    </div>
  );
}
