"use client";

import { useEffect, useId, useMemo, useRef } from "react";
import {
  Wine as WineIcon,
  PanelTopOpen,
  Plus,
  CheckSquare,
  Square,
} from "lucide-react";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import { WINE_TYPE_COLORS, WINE_TYPE_LABELS } from "@/types/constants";
import {
  isLightWineType,
  type BottleOrientation,
  type Wine,
} from "@/types/wine";
import {
  formatShelfHeading,
  getInterleavedSlotTier,
  orientationPhrase,
  type ShelfDescriptor,
} from "@/lib/cellar/layout";
import { useLongPress } from "@/hooks/use-long-press";
import { brightenColor, getWineColor } from "./cabinet-grid-utils";
import {
  useBatchSelection,
  SelectModeToggle,
  SelectAllBar,
  BatchRemoveBar,
  BatchRemoveDialog,
} from "./batch-selection";

interface InterleavedShelfViewProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  shelf: ShelfDescriptor;
  sectionName: string;
  /** All wines currently placed on this shelf (any column on this row). */
  wines: Wine[];
  onWineClick?: (wine: Wine) => void;
  onWineLongPress?: (wine: Wine) => void;
  /** Called when an empty slot is clicked (receives 0-based colIndex). */
  onEmptySlotClick?: (colIndex: number) => void;
  /** Called with IDs of wines to batch-remove (consume/delete). */
  onBatchRemove?: (wineIds: string[]) => Promise<void>;
}

interface SlotEntry {
  colIndex: number;
  tier: "front" | "back";
  tierIndex: number;
  wine: Wine | undefined;
  expectedOrientation: BottleOrientation;
  effectiveOrientation: BottleOrientation;
  isOverride: boolean;
}

const BOTTLE_BASE_OUT_PATH =
  "M9,0 h6 a2,2 0 0 1 2,2 v12 c0,6 5,9 5,15 v28 a3,3 0 0 1 -3,3 h-14 a3,3 0 0 1 -3,-3 v-28 c0,-6 5,-9 5,-15 v-12 a2,2 0 0 1 2,-2 z";

const BOTTLE_NECK_OUT_PATH =
  "M5,0 h14 a3,3 0 0 1 3,3 v28 c0,6 -5,9 -5,15 v12 a2,2 0 0 1 -2,2 h-6 a2,2 0 0 1 -2,-2 v-12 c0,-6 -5,-9 -5,-15 v-28 a3,3 0 0 1 3,-3 z";

export function InterleavedShelfView({
  open,
  onOpenChange,
  shelf,
  sectionName,
  wines,
  onWineClick,
  onWineLongPress,
  onEmptySlotClick,
  onBatchRemove,
}: InterleavedShelfViewProps) {
  const openedAtRef = useRef<number>(0);
  useEffect(() => {
    if (open) openedAtRef.current = Date.now();
  }, [open]);

  const selection = useBatchSelection(wines, open, onBatchRemove);
  const { selectMode, selectedIds, toggleSelection } = selection;

  const leftOrientation: BottleOrientation =
    shelf.leftOrientation === "neck" ? "neck" : "base";
  const shelfHeading = formatShelfHeading(shelf);

  const { frontEntries, backEntries } = useMemo(() => {
    const byCol = new Map<number, Wine>();
    for (const w of wines) {
      if (w.col != null && !byCol.has(w.col)) {
        byCol.set(w.col, w);
      }
    }

    const front: SlotEntry[] = [];
    const back: SlotEntry[] = [];

    for (let colIndex = 0; colIndex < shelf.cols; colIndex++) {
      const tier = getInterleavedSlotTier(colIndex, leftOrientation);
      const isBack = tier === "back";
      const expectedOrientation: BottleOrientation = isBack ? "neck" : "base";
      const wine = byCol.get(colIndex);
      const manualOrientation =
        wine?.orientation === "base" || wine?.orientation === "neck"
          ? wine.orientation
          : null;
      const effectiveOrientation = manualOrientation ?? expectedOrientation;
      const isOverride =
        !!wine &&
        manualOrientation !== null &&
        manualOrientation !== expectedOrientation;

      const entry: SlotEntry = {
        colIndex,
        tier,
        tierIndex: isBack ? back.length : front.length,
        wine,
        expectedOrientation,
        effectiveOrientation,
        isOverride,
      };
      if (isBack) back.push(entry);
      else front.push(entry);
    }

    return { frontEntries: front, backEntries: back };
  }, [wines, shelf.cols, leftOrientation]);

  const frontFilled = frontEntries.filter((e) => !!e.wine).length;
  const backFilled = backEntries.filter((e) => !!e.wine).length;

  return (
    <>
      <Sheet
        open={open}
        onOpenChange={(newOpen) => {
          if (!newOpen && Date.now() - openedAtRef.current < 400) return;
          onOpenChange(newOpen);
        }}
      >
        <SheetContent side="right" className="sm:max-w-md">
          <SheetHeader>
            <SheetTitle className="flex items-center gap-2">
              <PanelTopOpen className="h-5 w-5 text-muted-foreground shrink-0" />
              <span className="truncate">Shelf {shelfHeading}</span>
            </SheetTitle>
            <SheetDescription className="flex items-center justify-between gap-2">
              <span className="truncate">
                {sectionName} — {frontEntries.length} front, {backEntries.length}{" "}
                back
              </span>
              <SelectModeToggle wines={wines} selection={selection} />
            </SheetDescription>
          </SheetHeader>

          <div className="flex-1 overflow-y-auto px-4 pb-4 space-y-5">
            <SelectAllBar wines={wines} selection={selection} />

            {/* Top-down bird's-eye sliding shelf tray */}
            <TopDownShelfTray
              frontEntries={frontEntries}
              backEntries={backEntries}
              selectMode={selectMode}
              selectedIds={selectedIds}
              onToggleSelection={toggleSelection}
              onWineClick={onWineClick}
              onEmptySlotClick={onEmptySlotClick}
            />

            {/* Front Row list */}
            {frontEntries.length > 0 && (
              <div className="space-y-2" data-shelf-list="front">
                <div className="flex items-center justify-between">
                  <p className="text-xs font-medium text-muted-foreground uppercase tracking-wider">
                    Front Row ({frontFilled} / {frontEntries.length})
                  </p>
                  <span className="text-[11px] text-muted-foreground/75">
                    {orientationPhrase("base")}
                  </span>
                </div>
                {frontEntries.map((entry) => (
                  <ShelfSlotCard
                    key={entry.colIndex}
                    entry={entry}
                    selectMode={selectMode}
                    selected={!!(entry.wine && selectedIds.has(entry.wine.id))}
                    onToggleSelection={() =>
                      entry.wine && toggleSelection(entry.wine.id)
                    }
                    onWineClick={onWineClick}
                    onWineLongPress={onWineLongPress}
                    onEmptyClick={
                      onEmptySlotClick
                        ? () => onEmptySlotClick(entry.colIndex)
                        : undefined
                    }
                  />
                ))}
              </div>
            )}

            {/* Back Row list */}
            {backEntries.length > 0 && (
              <div className="space-y-2" data-shelf-list="back">
                <div className="flex items-center justify-between">
                  <p className="text-xs font-medium text-muted-foreground uppercase tracking-wider">
                    Back Row ({backFilled} / {backEntries.length})
                  </p>
                  <span className="text-[11px] text-muted-foreground/75">
                    {orientationPhrase("neck")}
                  </span>
                </div>
                {backEntries.map((entry) => (
                  <ShelfSlotCard
                    key={entry.colIndex}
                    entry={entry}
                    selectMode={selectMode}
                    selected={!!(entry.wine && selectedIds.has(entry.wine.id))}
                    onToggleSelection={() =>
                      entry.wine && toggleSelection(entry.wine.id)
                    }
                    onWineClick={onWineClick}
                    onWineLongPress={onWineLongPress}
                    onEmptyClick={
                      onEmptySlotClick
                        ? () => onEmptySlotClick(entry.colIndex)
                        : undefined
                    }
                  />
                ))}
              </div>
            )}

            {/* Summary */}
            <div className="text-xs text-muted-foreground text-center pt-2 border-t border-border">
              {wines.length} of {shelf.cols} positions filled
            </div>
          </div>

          <BatchRemoveBar selection={selection} />
        </SheetContent>
      </Sheet>

      <BatchRemoveDialog wines={wines} selection={selection} />
    </>
  );
}

// ============================================================
// TopDownShelfTray — interactive bird's-eye sliding shelf view
// ============================================================

function TopDownShelfTray({
  frontEntries,
  backEntries,
  selectMode,
  selectedIds,
  onToggleSelection,
  onWineClick,
  onEmptySlotClick,
}: {
  frontEntries: SlotEntry[];
  backEntries: SlotEntry[];
  selectMode: boolean;
  selectedIds: Set<string>;
  onToggleSelection: (id: string) => void;
  onWineClick?: (wine: Wine) => void;
  onEmptySlotClick?: (colIndex: number) => void;
}) {
  const gradId = useId();
  const padX = 14;
  const pitch = 42;
  const bottleW = 24;

  const totalCols = frontEntries.length + backEntries.length;
  const lastRightEdge =
    totalCols > 0 ? padX + (totalCols - 1) * (pitch / 2) + bottleW : 0;
  const naturalWidth = lastRightEdge > 0 ? lastRightEdge + padX : 0;
  const viewBoxWidth = Math.max(naturalWidth, 180);
  const centerOffset = (viewBoxWidth - naturalWidth) / 2;

  const renderBottle = (entry: SlotEntry, x: number, y: number) => {
    const { wine, colIndex, effectiveOrientation } = entry;
    const isNeckOut = effectiveOrientation === "neck";
    const path = isNeckOut ? BOTTLE_NECK_OUT_PATH : BOTTLE_BASE_OUT_PATH;
    const isSelected = !!(wine && selectedIds.has(wine.id));

    const bgColor = wine ? getWineColor(wine.type) : "rgba(255,255,255,0.04)";
    const strokeColor = wine
      ? isSelected
        ? "#ffffff"
        : brightenColor(bgColor)
      : "rgba(255,255,255,0.28)";
    const labelColor = wine
      ? isLightWineType(wine.type)
        ? "#222"
        : "#fff"
      : "rgba(255,255,255,0.45)";

    const ariaLabel = wine
      ? `${wine.name}, ${entry.tier} row, position ${colIndex + 1}, ${orientationPhrase(effectiveOrientation)}`
      : `Empty ${entry.tier} row slot, position ${colIndex + 1}, ${orientationPhrase(effectiveOrientation)}`;

    const handleActivate = () => {
      if (wine) {
        if (selectMode) onToggleSelection(wine.id);
        else onWineClick?.(wine);
      } else {
        onEmptySlotClick?.(colIndex);
      }
    };

    return (
      <g
        key={colIndex}
        transform={`translate(${x}, ${y})`}
        role="button"
        tabIndex={0}
        aria-label={ariaLabel}
        data-topdown-col={colIndex}
        data-topdown-tier={entry.tier}
        className="cursor-pointer outline-none focus-visible:opacity-100 hover:opacity-90 transition-opacity"
        onClick={handleActivate}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            handleActivate();
          }
        }}
      >
        <title>
          {wine
            ? `${wine.name}${wine.vintage ? ` (${wine.vintage})` : ""} — Pos ${colIndex + 1}`
            : `Empty — Pos ${colIndex + 1} (click to add)`}
        </title>
        <path
          d={path}
          fill={bgColor}
          stroke={strokeColor}
          strokeWidth={isSelected ? 2.2 : wine ? 1.4 : 1.1}
          strokeDasharray={wine ? undefined : "2.5 2"}
        />
        {/* Foil capsule tip for filled bottles */}
        {wine && (
          <rect
            x={9}
            y={isNeckOut ? 50 : 2}
            width={6}
            height={8}
            rx={1}
            fill={brightenColor(bgColor)}
            opacity={0.75}
            pointerEvents="none"
          />
        )}
        {/* Position number centered in the bottle body */}
        <text
          x={12}
          y={isNeckOut ? 22 : 44}
          textAnchor="middle"
          dominantBaseline="middle"
          fill={labelColor}
          fontSize="8.5"
          fontWeight={wine ? "700" : "500"}
          pointerEvents="none"
        >
          {colIndex + 1}
        </text>
      </g>
    );
  };

  return (
    <div
      className="rounded-xl p-3 border border-amber-500/30 space-y-2"
      style={{
        background:
          "linear-gradient(180deg, var(--rack-interior-from, #1a1a3a) 0%, var(--rack-interior-to, #0d0d2b) 100%)",
      }}
    >
      <div className="flex items-center justify-between text-[10px] uppercase tracking-wider text-amber-100/60">
        <span>Back of fridge</span>
        <span>Top-down shelf view</span>
      </div>

      <div className="overflow-x-auto">
        <svg
          className="w-full h-auto block mx-auto"
          style={{ minWidth: Math.min(viewBoxWidth, 240) }}
          viewBox={`0 0 ${viewBoxWidth} 122`}
          role="img"
          aria-label={`Top-down view of shelf with ${frontEntries.length} front and ${backEntries.length} back positions`}
        >
          <defs>
            <linearGradient id={gradId} x1="0" x2="1" y1="0" y2="0">
              <stop offset="0%" stopColor="#6b5010" />
              <stop offset="50%" stopColor="#c4973b" />
              <stop offset="100%" stopColor="#6b5010" />
            </linearGradient>
          </defs>

          {/* Subtle wooden slats inside sliding shelf */}
          <line
            x1={6}
            y1={24}
            x2={viewBoxWidth - 6}
            y2={24}
            stroke="rgba(196,151,59,0.22)"
            strokeWidth={2}
          />
          <line
            x1={6}
            y1={60}
            x2={viewBoxWidth - 6}
            y2={60}
            stroke="rgba(196,151,59,0.22)"
            strokeWidth={2}
          />
          <line
            x1={6}
            y1={96}
            x2={viewBoxWidth - 6}
            y2={96}
            stroke="rgba(196,151,59,0.22)"
            strokeWidth={2}
          />

          {/* Back-row bottles (bases near the back wall, necks toward the door) */}
          {backEntries.map((entry) =>
            renderBottle(
              entry,
              centerOffset + padX + entry.colIndex * (pitch / 2),
              14
            )
          )}

          {/* Front-row bottles (bases resting at the front rail, necks toward the back) */}
          {frontEntries.map((entry) =>
            renderBottle(
              entry,
              centerOffset + padX + entry.colIndex * (pitch / 2),
              44
            )
          )}

          {/* Front wooden drawer rail */}
          <rect
            x={4}
            y={112}
            width={viewBoxWidth - 8}
            height={6}
            rx={3}
            fill={`url(#${gradId})`}
          />
        </svg>
      </div>

      <div className="flex items-center justify-between text-[10px] text-amber-100/55 pt-0.5">
        <span>Front edge (door)</span>
        <span>Tap any bottle or empty slot</span>
      </div>
    </div>
  );
}

// ============================================================
// ShelfSlotCard — one bottle slot in the front or back row list
// ============================================================

function ShelfSlotCard({
  entry,
  selectMode,
  selected,
  onToggleSelection,
  onWineClick,
  onWineLongPress,
  onEmptyClick,
}: {
  entry: SlotEntry;
  selectMode: boolean;
  selected: boolean;
  onToggleSelection: () => void;
  onWineClick?: (wine: Wine) => void;
  onWineLongPress?: (wine: Wine) => void;
  onEmptyClick?: () => void;
}) {
  const { wine, colIndex, isOverride, effectiveOrientation } = entry;
  const posLabel = `Pos ${colIndex + 1}`;

  const longPressHandlers = useLongPress({
    onLongPress: () => wine && onWineLongPress?.(wine),
    onPress: () => wine && onWineClick?.(wine),
    ms: 500,
    enabled: !!wine && !!onWineLongPress && !selectMode,
  });

  if (!wine) {
    return (
      <div
        role={onEmptyClick ? "button" : undefined}
        tabIndex={onEmptyClick ? 0 : undefined}
        className={cn(
          "flex items-center gap-3 p-2.5 rounded-lg border border-dashed border-border bg-muted/30",
          onEmptyClick && "cursor-pointer hover:bg-muted/60 transition-colors"
        )}
        onClick={onEmptyClick}
        onKeyDown={(e) => {
          if (onEmptyClick && (e.key === "Enter" || e.key === " ")) {
            e.preventDefault();
            onEmptyClick();
          }
        }}
      >
        <div className="shrink-0 w-9 h-9 rounded-full border border-dashed border-muted-foreground/30 flex items-center justify-center">
          <Plus className="h-4 w-4 text-muted-foreground/40" />
        </div>
        <div className="flex-1 min-w-0">
          <p className="text-xs font-medium text-muted-foreground">
            {posLabel}
          </p>
          <p className="text-xs text-muted-foreground/60">
            {onEmptyClick ? "Tap to add wine" : "Empty slot"}
          </p>
        </div>
      </div>
    );
  }

  const typeColor =
    WINE_TYPE_COLORS[wine.type as keyof typeof WINE_TYPE_COLORS] || "#666";
  const typeLabel =
    WINE_TYPE_LABELS[wine.type as keyof typeof WINE_TYPE_LABELS] || wine.type;

  return (
    <div
      role="button"
      tabIndex={0}
      className={cn(
        "flex items-center gap-3 p-2.5 rounded-lg border transition-colors cursor-pointer",
        selectMode
          ? selected
            ? "border-primary bg-primary/5"
            : "border-border hover:bg-accent/30"
          : "border-border bg-card hover:bg-accent/50"
      )}
      {...(onWineLongPress && !selectMode
        ? longPressHandlers
        : {
            onClick: () => {
              if (selectMode) onToggleSelection();
              else onWineClick?.(wine);
            },
          })}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          if (selectMode) onToggleSelection();
          else onWineClick?.(wine);
        }
      }}
    >
      {selectMode && (
        <div className="shrink-0">
          {selected ? (
            <CheckSquare className="h-5 w-5 text-primary" />
          ) : (
            <Square className="h-5 w-5 text-muted-foreground" />
          )}
        </div>
      )}

      <div
        className={cn(
          "shrink-0 w-9 h-9 rounded-full flex items-center justify-center",
          isLightWineType(wine.type) && "border-2 border-border"
        )}
        style={{ backgroundColor: typeColor }}
      >
        <WineIcon
          className="h-4 w-4"
          style={{ color: isLightWineType(wine.type) ? "#333" : "#fff" }}
        />
      </div>

      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-1.5 flex-wrap">
          <span className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wider shrink-0">
            {posLabel}
          </span>
          <span
            className="text-[10px] px-1.5 py-0 rounded-full"
            style={{
              backgroundColor: typeColor,
              color: isLightWineType(wine.type) ? "#333" : "#fff",
            }}
          >
            {typeLabel}
          </span>
          {isOverride && (
            <span className="text-[10px] px-1.5 py-0 rounded-full border border-amber-500/50 text-amber-600 dark:text-amber-300">
              {effectiveOrientation === "neck" ? "Neck out" : "Base out"}
            </span>
          )}
        </div>
        <p className="text-sm font-medium truncate mt-0.5">{wine.name}</p>
        <p className="text-xs text-muted-foreground truncate">
          {wine.winery}
          {wine.vintage ? ` · ${wine.vintage}` : ""}
        </p>
      </div>
    </div>
  );
}
