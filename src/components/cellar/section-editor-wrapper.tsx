"use client";

import { useState } from "react";
import { GripVertical, Trash2, Plus, Minus, ArrowUp, ArrowDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useEditMode } from "./edit-mode-context";
import { useTouchDrag } from "@/hooks/use-touch-drag";
import { pruneRowMetadataForRows } from "@/lib/cellar/layout";
import type { WallZone } from "@/types/wine";
import type { ReactNode } from "react";

interface SectionEditorWrapperProps {
  sectionId: string;
  sectionIndex: number;
  totalSections: number;
  zones?: WallZone[];
  children: ReactNode;
  /** Number of wines that would be unassigned if grid shrinks */
  outOfBoundsCount?: number;
}

const clamp = (v: number, min: number, max: number) =>
  Math.max(min, Math.min(max, v));

export function SectionEditorWrapper({
  sectionId,
  sectionIndex,
  totalSections,
  zones = [],
  children,
  outOfBoundsCount = 0,
}: SectionEditorWrapperProps) {
  const {
    selectedSectionId,
    selectSection,
    updateDraft,
    removeDraft,
    moveDraft,
    draftSections,
  } = useEditMode();
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);

  const isSelected = selectedSectionId === sectionId;
  const draft = draftSections.find((s) => s.id === sectionId);

  const { isDragging, dragHandleProps } = useTouchDrag({
    type: "section-id",
    data: sectionId,
    ghostLabel: draft?.name,
  });

  if (!draft) return null;

  const adjustSize = (axis: "row" | "col", delta: number) => {
    const newRows = axis === "row" ? clamp(draft.rows + delta, 1, 20) : draft.rows;
    const newCols = axis === "col" ? clamp(draft.cols + delta, 1, 20) : draft.cols;

    // Prune row-bound metadata beyond newRows so shrinking never silently
    // reassigns a shelf label or size to another row.
    const filteredStorage = pruneRowMetadataForRows(draft.storageRows, newRows);
    const filteredSizes = pruneRowMetadataForRows(draft.rowSizes, newRows);
    const filteredConfigs = pruneRowMetadataForRows(draft.rowConfigs, newRows);

    updateDraft(sectionId, {
      rows: newRows,
      cols: newCols,
      storageRows: filteredStorage,
      rowSizes: filteredSizes,
      rowConfigs: filteredConfigs,
    });

    if (!isSelected) selectSection(sectionId);
  };

  return (
    <div
      className={cn(
        "relative group/editor transition-all inline-block max-w-full",
        isSelected && "ring-2 ring-primary rounded-xl sm:mx-12 mb-14",
        !isSelected && "mx-1 sm:mx-2",
        isDragging && "opacity-50"
      )}
      onClick={(e) => {
        e.stopPropagation();
        selectSection(sectionId);
      }}
    >
      {/* Top edit bar: accessible touch & keyboard reorder + optional zone selector + delete */}
      <div
        className="flex flex-wrap items-center justify-between gap-1.5 mb-1.5 px-1"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-1">
          <div
            {...dragHandleProps}
            className="cursor-grab active:cursor-grabbing bg-card border border-border rounded p-1 shadow-xs"
            style={dragHandleProps.style}
            title="Drag to reorder section"
          >
            <GripVertical className="h-3.5 w-3.5 text-muted-foreground" />
          </div>
          <Button
            type="button"
            variant="outline"
            size="icon"
            className="h-7 w-7"
            disabled={sectionIndex <= 0}
            aria-label={`Move ${draft.name} up`}
            title="Move earlier / up"
            onClick={() => moveDraft(sectionId, -1)}
          >
            <ArrowUp className="h-3.5 w-3.5" />
          </Button>
          <Button
            type="button"
            variant="outline"
            size="icon"
            className="h-7 w-7"
            disabled={sectionIndex >= totalSections - 1}
            aria-label={`Move ${draft.name} down`}
            title="Move later / down"
            onClick={() => moveDraft(sectionId, 1)}
          >
            <ArrowDown className="h-3.5 w-3.5" />
          </Button>
        </div>

        <div className="flex items-center gap-1.5">
          {zones.length > 0 && (
            <select
              aria-label={`Zone for ${draft.name}`}
              value={draft.zoneId ?? ""}
              onChange={(e) =>
                updateDraft(sectionId, {
                  zoneId: e.target.value ? e.target.value : null,
                })
              }
              className="h-7 rounded-md border border-border bg-background px-2 text-xs text-foreground"
            >
              <option value="">Unassigned</option>
              {zones.map((z) => (
                <option key={z.id} value={z.id}>
                  {z.name}
                </option>
              ))}
            </select>
          )}

          {showDeleteConfirm ? (
            <div className="flex items-center gap-1 bg-card border border-destructive rounded-lg px-2 py-0.5 shadow-sm">
              <span className="text-xs text-destructive font-medium">Delete?</span>
              <Button
                size="icon"
                variant="destructive"
                className="h-6 w-6"
                aria-label={`Confirm delete ${draft.name}`}
                onClick={() => {
                  removeDraft(sectionId);
                  setShowDeleteConfirm(false);
                }}
              >
                <Trash2 className="h-3 w-3" />
              </Button>
              <Button
                size="icon"
                variant="ghost"
                className="h-6 w-6"
                aria-label="Cancel delete"
                onClick={() => setShowDeleteConfirm(false)}
              >
                <span className="text-xs">✕</span>
              </Button>
            </div>
          ) : (
            <Button
              size="icon"
              variant="destructive"
              className="h-7 w-7"
              aria-label={`Delete ${draft.name}`}
              onClick={() => setShowDeleteConfirm(true)}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
          )}
        </div>
      </div>

      {/* ========= +/- Resize Controls ========= */}

      {/* Column controls — left side on wider screens, inline below on narrow screens */}
      {isSelected && (
        <div className="hidden sm:flex absolute top-1/2 -left-11 -translate-y-1/2 z-20 flex-col items-center gap-1">
          <button
            type="button"
            className="h-9 w-9 rounded-full flex items-center justify-center bg-primary text-primary-foreground shadow-[0_0_10px_2px] shadow-primary/50 hover:scale-105 active:scale-95 transition-all duration-150 disabled:opacity-30 text-sm font-bold"
            onClick={(e) => {
              e.stopPropagation();
              adjustSize("col", 1);
            }}
            disabled={draft.cols >= 20}
            aria-label="Add column"
          >
            <Plus className="h-4 w-4" />
          </button>
          <span className="text-xs font-bold text-foreground bg-card border border-border rounded-full min-w-[1.5rem] text-center py-0.5 shadow-sm">
            {draft.cols}
          </span>
          <button
            type="button"
            className="h-9 w-9 rounded-full flex items-center justify-center bg-muted text-foreground border border-border shadow-sm hover:bg-muted/80 hover:scale-105 active:scale-95 transition-all duration-150 disabled:opacity-30 text-sm font-bold"
            onClick={(e) => {
              e.stopPropagation();
              adjustSize("col", -1);
            }}
            disabled={draft.cols <= 1}
            aria-label="Remove column"
          >
            <Minus className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Row (and mobile column) controls — bottom */}
      {isSelected && (
        <div className="absolute -bottom-12 left-0 sm:left-1/2 sm:-translate-x-1/2 z-20 flex items-center gap-3 whitespace-nowrap">
          <div className="flex items-center gap-1">
            <span className="text-[10px] text-muted-foreground mr-0.5">Rows</span>
            <button
              type="button"
              className="h-9 w-9 rounded-full flex items-center justify-center bg-muted text-foreground border border-border shadow-sm hover:bg-muted/80 hover:scale-105 active:scale-95 transition-all disabled:opacity-30 text-sm font-bold"
              onClick={(e) => {
                e.stopPropagation();
                adjustSize("row", -1);
              }}
              disabled={draft.rows <= 1}
              aria-label="Remove row"
            >
              <Minus className="h-3.5 w-3.5" />
            </button>
            <span className="text-xs font-bold text-foreground bg-card border border-border rounded-full min-w-[1.5rem] text-center py-0.5 shadow-sm">
              {draft.rows}
            </span>
            <button
              type="button"
              className="h-9 w-9 rounded-full flex items-center justify-center bg-primary text-primary-foreground shadow-sm hover:scale-105 active:scale-95 transition-all disabled:opacity-30 text-sm font-bold"
              onClick={(e) => {
                e.stopPropagation();
                adjustSize("row", 1);
              }}
              disabled={draft.rows >= 20}
              aria-label="Add row"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="flex sm:hidden items-center gap-1">
            <span className="text-[10px] text-muted-foreground mr-0.5">Cols</span>
            <button
              type="button"
              className="h-9 w-9 rounded-full flex items-center justify-center bg-muted text-foreground border border-border shadow-sm hover:bg-muted/80 disabled:opacity-30"
              onClick={(e) => {
                e.stopPropagation();
                adjustSize("col", -1);
              }}
              disabled={draft.cols <= 1}
              aria-label="Remove column (mobile)"
            >
              <Minus className="h-3.5 w-3.5" />
            </button>
            <span className="text-xs font-bold text-foreground bg-card border border-border rounded-full min-w-[1.5rem] text-center py-0.5 shadow-sm">
              {draft.cols}
            </span>
            <button
              type="button"
              className="h-9 w-9 rounded-full flex items-center justify-center bg-primary text-primary-foreground shadow-sm disabled:opacity-30"
              onClick={(e) => {
                e.stopPropagation();
                adjustSize("col", 1);
              }}
              disabled={draft.cols >= 20}
              aria-label="Add column (mobile)"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      {children}

      {/* Out of bounds warning */}
      {outOfBoundsCount > 0 && (
        <p className="text-xs text-amber-600 dark:text-amber-400 font-medium mt-1 px-2">
          {"\u26A0"} Shrinking will unassign {outOfBoundsCount} wine
          {outOfBoundsCount !== 1 ? "s" : ""} outside new bounds
        </p>
      )}
    </div>
  );
}
