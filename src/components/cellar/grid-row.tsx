import { memo } from "react";
import { PanelTopOpen } from "lucide-react";
import type { GridRowProps } from "./cabinet-grid-types";
import type { BottleOrientation } from "@/types/wine";
import {
  formatShelfHeading,
  getInterleavedRowCounts,
  getInterleavedSlotTier,
  getInterleavedTrackGeometry,
  oppositeOrientation,
  orientationPhrase,
} from "@/lib/cellar/layout";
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
  onInterleavedShelfClick,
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
  const isStaggered = interleaved && cols > 1;
  const leftOrientation: BottleOrientation = shelf?.leftOrientation === "neck" ? "neck" : "base";
  const shelfPrefix = shelf ? formatShelfHeading(shelf) : `Row ${rowIndex + 1}`;
  const { frontCount, backCount } = getInterleavedRowCounts(cols, leftOrientation);

  const buildSlot = (colIndex: number, isBackTier: boolean) => {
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

    const tierLabel = isStaggered ? (isBackTier ? "back row, " : "front row, ") : "";
    const posText = `${tierLabel}position ${colIndex + 1}`;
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

    return (
      <WineSlot
        key={key}
        cabinetId={cabinetId}
        wine={frontWine}
        allWines={winesAtPos}
        depth={depth}
        compact={compact}
        slotSizeClass={
          isStaggered && isBackTier
            ? compact
              ? "h-6 w-6"
              : "h-[34px] w-[34px]"
            : undefined
        }
        staggeredInterleaved={isStaggered}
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
  };

  // Staggered interleaved geometry: base-facing positions form the front row
  // resting on the shelf rail; neck-facing positions nestle in the valleys
  // behind them according to `leftOrientation`.
  const staggeredGeometry = isStaggered
    ? getInterleavedTrackGeometry(cols, compact, leftOrientation)
    : null;

  const frontCells = [];
  const backCells = [];
  const flatCells = [];
  if (isStaggered) {
    for (let colIndex = 0; colIndex < cols; colIndex++) {
      if (getInterleavedSlotTier(colIndex, leftOrientation) === "front") {
        frontCells.push(buildSlot(colIndex, false));
      } else {
        backCells.push(buildSlot(colIndex, true));
      }
    }
  } else {
    for (let colIndex = 0; colIndex < cols; colIndex++) {
      flatCells.push(buildSlot(colIndex, false));
    }
  }

  return (
    <div className="relative mb-0.5">
      {showShelfHeader && shelf && (
        <div className="flex items-center justify-between gap-2 px-1 pt-0.5 pb-1 text-[11px] leading-tight">
          <span
            className="font-medium break-words min-w-0"
            style={{ color: "rgba(245,230,202,0.88)" }}
          >
            {shelfPrefix}
          </span>
          {interleaved &&
            (onInterleavedShelfClick ? (
              <button
                type="button"
                onClick={() => onInterleavedShelfClick(rowIndex, shelf)}
                aria-label={`Pull out shelf ${shelfPrefix} (${frontCount} front, ${backCount} back)`}
                title="Pull out shelf for top-down layout and bottle details"
                className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium shrink-0 cursor-pointer transition-[background-color,border-color,transform] duration-150 ease-out active:scale-[0.97] hover:bg-amber-400/25 hover:border-amber-300/65"
                style={{
                  background: "rgba(196, 151, 59, 0.18)",
                  border: "1px solid rgba(212, 168, 72, 0.42)",
                  color: "rgba(245, 230, 202, 0.92)",
                }}
              >
                <PanelTopOpen className="h-2.5 w-2.5 opacity-85" />
                <span>
                  Pull {frontCount}+{backCount}
                </span>
              </button>
            ) : (
              <span
                className="text-[9px] tracking-wider shrink-0"
                style={{ color: "rgba(245,230,202,0.55)" }}
              >
                {frontCount}+{backCount}
              </span>
            ))}
        </div>
      )}

      {isStaggered && staggeredGeometry ? (
        <div
          className="relative pb-1 w-full"
          data-staggered-interleaved="true"
          style={{ minWidth: staggeredGeometry.width }}
        >
          <div
            className="relative mx-auto"
            data-row-track="true"
            style={{
              width: staggeredGeometry.width,
              height: staggeredGeometry.height,
            }}
          >
            {/* Back row (neck-facing positions) rendered first in DOM order;
                neither row wrapper sets z-index so hovering or highlighting a
                back bottle lifts it cleanly above the front row. */}
            <div
              className="absolute inset-bs-0 flex items-center"
              data-tier="back"
              style={{
                insetInlineStart: staggeredGeometry.backOffsetLeftPx,
                gap: staggeredGeometry.backGapPx,
              }}
            >
              {backCells}
            </div>
            <div
              className="absolute inset-be-0 flex items-center"
              data-tier="front"
              style={{
                insetInlineStart: staggeredGeometry.frontOffsetLeftPx,
                gap: staggeredGeometry.frontGapPx,
              }}
            >
              {frontCells}
            </div>
          </div>
          {!isLastRow && (
            <div
              className="absolute inset-be-[-2px] inset-x-0 h-[3px] rounded-b-sm pointer-events-none z-0"
              style={{
                background: `linear-gradient(90deg, var(--rack-shelf-edge) 0%, var(--rack-shelf) 50%, var(--rack-shelf-edge) 100%)`,
              }}
            />
          )}
        </div>
      ) : (
        <div className="relative w-full">
          <div className="mx-auto flex w-fit gap-0.5" data-row-track="true">
            {flatCells}
          </div>
          {!isLastRow && (
            <div
              className="absolute inset-be-[-2px] inset-x-0 h-[3px] rounded-b-sm pointer-events-none z-0"
              style={{
                background: `linear-gradient(90deg, var(--rack-shelf-edge) 0%, var(--rack-shelf) 50%, var(--rack-shelf-edge) 100%)`,
              }}
            />
          )}
        </div>
      )}
    </div>
  );
});
