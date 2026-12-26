import { memo } from "react";
import type { GridRowProps } from "./cabinet-grid-types";
import type { BottleOrientation } from "@/types/wine";
import { formatShelfHeading, oppositeOrientation, orientationPhrase } from "@/lib/cellar/layout";
import { WineSlot } from "./wine-slot";

// Memoized: a highlight flash or slot glow touches one column of one row, and
// CabinetGrid hands each row only the columns that concern it (null for every
// other row). Plain prop equality then skips all untouched rows instead of
// re-rendering every slot on the wall.
export const GridRow = memo(function GridRow({
  cabinetId,
  rowIndex,
  cols,
  depth,
  wineMap,
  compact,
  onWineClick,
  onWineLongPress,
  onSlotClick,
  onDepthSlotClick,
  isLastRow,
  suppressTooltip,
  editable,
  onWineDrop,
  highlightedCol,
  slotHighlightCol,
  shelf,
  showShelfHeader,
  matchedWineIds,
}: GridRowProps) {
  const interleaved = shelf?.interleaved === true;
  const leftOrientation: BottleOrientation = shelf?.leftOrientation === "neck" ? "neck" : "base";
  const shelfPrefix = shelf ? formatShelfHeading(shelf) : `Row ${rowIndex + 1}`;

  const cells = [];
  for (let colIndex = 0; colIndex < cols; colIndex++) {
    const key = `${rowIndex}-${colIndex}`;
    const winesAtPos = wineMap.get(key) || [];
    const frontWine = winesAtPos.length > 0 ? winesAtPos[0] : undefined;

    const expectedOrientation: BottleOrientation | null = interleaved
      ? colIndex % 2 === 0
        ? leftOrientation
        : oppositeOrientation(leftOrientation)
      : null;

    const manualOrientation =
      interleaved &&
      (frontWine?.orientation === "base" || frontWine?.orientation === "neck")
        ? frontWine.orientation
        : null;
    const effectiveOrientation: BottleOrientation | null =
      frontWine && interleaved
        ? manualOrientation ?? expectedOrientation
        : null;
    const isOrientationOverride =
      !!frontWine &&
      manualOrientation !== null &&
      expectedOrientation !== null &&
      manualOrientation !== expectedOrientation;

    const posText = `position ${colIndex + 1}`;
    const orientText = frontWine
      ? effectiveOrientation
        ? `, ${orientationPhrase(effectiveOrientation)}`
        : ""
      : expectedOrientation
        ? `, empty (${orientationPhrase(expectedOrientation)})`
        : ", empty";
    const slotAriaLabel = frontWine
      ? `${frontWine.name}, shelf ${shelfPrefix}, ${posText}${orientText}`
      : `Shelf ${shelfPrefix}, ${posText}${orientText}`;

    const isDimmed =
      !!frontWine &&
      matchedWineIds != null &&
      !winesAtPos.some((w) => matchedWineIds.has(w.id));

    cells.push(
      <WineSlot
        key={key}
        cabinetId={cabinetId}
        wine={frontWine}
        allWines={winesAtPos}
        depth={depth}
        compact={compact}
        suppressTooltip={suppressTooltip}
        editable={editable}
        onWineDrop={onWineDrop}
        rowIndex={rowIndex}
        colIndex={colIndex}
        highlighted={colIndex === highlightedCol}
        slotHighlighted={colIndex === slotHighlightCol}
        expectedOrientation={expectedOrientation}
        effectiveOrientation={effectiveOrientation}
        isOrientationOverride={isOrientationOverride}
        slotAriaLabel={slotAriaLabel}
        dimmed={isDimmed}
        onClick={() => {
          if (depth >= 2 && onDepthSlotClick) {
            onDepthSlotClick(rowIndex, colIndex, winesAtPos);
          } else if (frontWine && onWineClick) {
            onWineClick(frontWine);
          } else if (!frontWine && onSlotClick) {
            onSlotClick(rowIndex, colIndex);
          }
        }}
        onLongPress={
          frontWine && onWineLongPress
            ? (pos: { x: number; y: number }) => onWineLongPress(frontWine, pos)
            : undefined
        }
      />
    );
  }

  return (
    <div className="relative mb-0.5">
      {showShelfHeader && shelf && (
        <div className="flex items-center justify-between gap-2 px-1 pt-0.5 pb-0.5 text-[11px] leading-tight">
          <span
            className="font-medium break-words min-w-0"
            style={{ color: "rgba(245,230,202,0.85)" }}
          >
            {shelfPrefix}
          </span>
          {interleaved && (
            <span
              className="text-[9px] uppercase tracking-wider shrink-0"
              style={{ color: "rgba(245,230,202,0.55)" }}
            >
              {leftOrientation === "neck" ? "N·B" : "B·N"}
            </span>
          )}
        </div>
      )}
      <div className="flex gap-0.5 relative">
        {cells}
        {!isLastRow && (
          <div
            className="absolute bottom-[-2px] left-0 right-0 h-[3px] rounded-b-sm pointer-events-none z-0"
            style={{
              background: `linear-gradient(90deg, var(--rack-shelf-edge) 0%, var(--rack-shelf) 50%, var(--rack-shelf-edge) 100%)`,
            }}
          />
        )}
      </div>
    </div>
  );
});
