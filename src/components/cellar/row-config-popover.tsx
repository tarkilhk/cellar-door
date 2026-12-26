"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Grid3X3, Archive, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Stepper } from "./stepper";
import { CASE_SIZES, BOTTLE_SIZE_SHORT } from "@/types/constants";
import type { StorageRow, BottleSize, RowConfig, BottleOrientation } from "@/types/wine";
import { BOTTLE_SIZE_ORDER } from "@/types/wine";
import { cn } from "@/lib/utils";

interface RowConfigPopoverProps {
  rowIndex: number;
  shelfNumber?: number;
  currentType: "slots" | "bulk";
  storageRow?: StorageRow;
  /** Section-default cols and depth */
  cols: number;
  depth: number;
  rowConfig?: RowConfig;
  onChangeType: (type: "slots" | "bulk") => void;
  onUpdateStorageRow: (updates: Partial<StorageRow>) => void;
  onUpdateRowConfig?: (updates: Partial<RowConfig>) => void;
  /** Max bottle size this row's slots accept (slot rows only). */
  rowMaxSize?: BottleSize;
  onChangeRowMaxSize?: (maxSize: BottleSize) => void;
  onClose: () => void;
  /** Anchor element to position near */
  anchorRect?: DOMRect | null;
}

const MOBILE_NAV_BREAKPOINT = 768; // matches Tailwind md: (BottomNav is md:hidden)
const MOBILE_BOTTOM_CLEARANCE = 72; // h-14 (56px) BottomNav + 16px breathing room

function computePosition(
  anchorRect: DOMRect | null | undefined,
  measuredSize?: { width: number; height: number }
): React.CSSProperties {
  if (!anchorRect || typeof window === "undefined") return {};

  const pad = 8;
  const bottomClearance =
    window.innerWidth < MOBILE_NAV_BREAKPOINT ? MOBILE_BOTTOM_CLEARANCE : pad;
  const popoverWidth =
    measuredSize?.width ?? Math.min(320, Math.max(240, window.innerWidth - pad * 2));
  const popoverHeight = measuredSize?.height ?? 360;

  // On narrow screens center horizontally so the inputs are never clipped off-screen
  if (window.innerWidth <= 480) {
    const width = Math.min(340, window.innerWidth - pad * 2);
    const maxTop = Math.max(pad, window.innerHeight - popoverHeight - bottomClearance);
    const top = Math.max(pad, Math.min(anchorRect.bottom + 6, maxTop));
    return { top, left: Math.max(pad, (window.innerWidth - width) / 2), width };
  }

  let left = anchorRect.right + pad;
  if (left + popoverWidth > window.innerWidth - pad) {
    left = Math.max(pad, anchorRect.left - popoverWidth - pad);
  }

  const maxTop = Math.max(pad, window.innerHeight - popoverHeight - bottomClearance);
  const top = Math.max(pad, Math.min(anchorRect.top, maxTop));

  return { top, left };
}

export function RowConfigPopover({
  rowIndex,
  shelfNumber,
  currentType,
  storageRow,
  cols,
  depth,
  rowConfig,
  onChangeType,
  onUpdateStorageRow,
  onUpdateRowConfig,
  rowMaxSize = "standard",
  onChangeRowMaxSize,
  onClose,
  anchorRect,
}: RowConfigPopoverProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<React.CSSProperties>(() =>
    computePosition(anchorRect)
  );

  const reposition = useCallback(() => {
    if (!ref.current || !anchorRect) return;
    const rect = ref.current.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return;
    setPosition(
      computePosition(anchorRect, { width: rect.width, height: rect.height })
    );
  }, [anchorRect]);

  useEffect(() => {
    reposition();
    const el = ref.current;
    if (!el) return;

    const ro =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => reposition())
        : null;
    ro?.observe(el);
    window.addEventListener("resize", reposition);

    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", reposition);
    };
  }, [reposition]);

  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        onClose();
      }
    }
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        onClose();
      }
    }
    const timer = setTimeout(() => {
      document.addEventListener("mousedown", handleClick);
    }, 50);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("mousedown", handleClick);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [onClose]);

  const boxes = storageRow?.boxes || [];
  const totalBoxCapacity = boxes.reduce((sum, b) => sum + b, 0);
  const looseCapacity = (storageRow?.capacity || 0) - totalBoxCapacity;

  const effectiveCols = rowConfig?.cols ?? cols;
  const isInterleaved = rowConfig?.interleaved === true;
  const rawDepth = rowConfig?.depth ?? depth;
  // In the UI, Interleaved is a 2-deep staggered shelf (displayed as Depth 2,
  // while storing 1 bottle per visual slot so 11 positions = 11 bottles).
  const displayDepth = isInterleaved ? 2 : rawDepth;
  const leftOrientation: BottleOrientation =
    rowConfig?.leftOrientation === "neck" ? "neck" : "base";

  const handleDepthChange = (nextDepth: number) => {
    if (!onUpdateRowConfig) return;
    if (nextDepth === 1) {
      onUpdateRowConfig({
        interleaved: false,
        leftOrientation: undefined,
        depth: depth === 1 ? undefined : 1,
      });
    } else if (nextDepth === 2) {
      // Stepping up from 1 → 2 defaults to Interleaved (B-N-B…); stepping down
      // from 3 → 2 keeps Front & Back stacked depth.
      if (displayDepth === 1) {
        onUpdateRowConfig({
          interleaved: true,
          leftOrientation,
          depth: undefined,
        });
      } else {
        onUpdateRowConfig({
          interleaved: false,
          leftOrientation: undefined,
          depth: depth === 2 ? undefined : 2,
        });
      }
    } else {
      onUpdateRowConfig({
        interleaved: false,
        leftOrientation: undefined,
        depth: nextDepth === depth ? undefined : nextDepth,
      });
    }
  };

  const handleDepthStyleChange = (style: "interleaved" | "stacked") => {
    if (!onUpdateRowConfig) return;
    if (style === "interleaved") {
      onUpdateRowConfig({
        interleaved: true,
        leftOrientation,
        depth: undefined,
      });
    } else {
      onUpdateRowConfig({
        interleaved: false,
        leftOrientation: undefined,
        depth: depth === 2 ? undefined : 2,
      });
    }
  };

  const addCase = (size: number) => {
    const newBoxes = [...boxes, size];
    const newTotalBoxCap = newBoxes.reduce((s, b) => s + b, 0);
    onUpdateStorageRow({
      boxes: newBoxes,
      capacity: Math.max(storageRow?.capacity || 0, newTotalBoxCap),
    });
  };

  const removeCase = (idx: number) => {
    const newBoxes = boxes.filter((_, i) => i !== idx);
    onUpdateStorageRow({
      boxes: newBoxes.length > 0 ? newBoxes : undefined,
      capacity: storageRow?.capacity || 20,
    });
  };

  const content = (
    <div
      ref={ref}
      role="dialog"
      aria-label={`Shelf ${shelfNumber ?? rowIndex + 1} settings`}
      className="fixed z-50 bg-popover border border-border rounded-lg shadow-xl p-3 space-y-3 w-[290px] max-w-[calc(100vw-16px)] max-h-[calc(100dvh-5.5rem)] md:max-h-[80vh] overflow-y-auto animate-in fade-in zoom-in-95 duration-150"
      style={position}
      onClick={(e) => e.stopPropagation()}
    >
      {/* Row label + type toggle + close */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-xs font-semibold text-muted-foreground shrink-0">
            Shelf {shelfNumber ?? rowIndex + 1}
          </span>
          <div className="flex rounded-md border border-border overflow-hidden">
            <button
              type="button"
              className={cn(
                "flex items-center gap-1 px-2 py-1 text-xs font-medium transition-colors",
                currentType === "slots"
                  ? "bg-primary/15 text-foreground border-r border-primary/50"
                  : "bg-muted/40 text-muted-foreground hover:bg-muted"
              )}
              onClick={() => onChangeType("slots")}
            >
              <Grid3X3 className="h-3 w-3 text-primary" />
              Slots
            </button>
            <button
              type="button"
              className={cn(
                "flex items-center gap-1 px-2 py-1 text-xs font-medium transition-colors border-l border-border",
                currentType === "bulk"
                  ? "bg-amber-500/15 text-foreground"
                  : "bg-muted/40 text-muted-foreground hover:bg-muted"
              )}
              onClick={() => onChangeType("bulk")}
            >
              <Archive className="h-3 w-3 text-amber-500" />
              Bulk
            </button>
          </div>
        </div>
        <button
          type="button"
          className="h-6 w-6 rounded flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-muted shrink-0"
          onClick={onClose}
          aria-label="Close row settings"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Slots config */}
      {currentType === "slots" && (
        <div className="space-y-3">
          {/* Shelf name (Issue #6) */}
          {onUpdateRowConfig && (
            <div className="space-y-1">
              <div className="flex items-center justify-between">
                <label
                  htmlFor={`shelf-label-${rowIndex}`}
                  className="text-xs font-medium text-muted-foreground"
                >
                  Shelf name (optional)
                </label>
                {rowConfig?.label && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-6 px-1.5 text-[11px] text-muted-foreground"
                    onClick={() => onUpdateRowConfig({ label: "" })}
                  >
                    Clear
                  </Button>
                )}
              </div>
              <Input
                id={`shelf-label-${rowIndex}`}
                value={rowConfig?.label ?? ""}
                onChange={(e) => onUpdateRowConfig({ label: e.target.value })}
                className="h-8 text-xs"
                placeholder="e.g. Bordeaux, Rhône / Italy, Base"
                maxLength={80}
              />
            </div>
          )}

          {/* Stacked layer note (optional) */}
          {onUpdateRowConfig && (
            <div className="space-y-1.5">
              <div className="flex items-center gap-2">
                <label
                  htmlFor={`shelf-layer-${rowIndex}`}
                  className="text-xs font-medium text-muted-foreground shrink-0"
                >
                  Layer
                </label>
                <Input
                  id={`shelf-layer-${rowIndex}`}
                  value={rowConfig?.layer ?? ""}
                  onChange={(e) => onUpdateRowConfig({ layer: e.target.value })}
                  className="h-7 text-xs flex-1"
                  placeholder="Optional (e.g. Top, Bottom)"
                  maxLength={30}
                />
              </div>
              {rowIndex > 0 && (
                <label className="flex items-center gap-2 text-xs text-muted-foreground cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={rowConfig?.stackedWithPrev === true}
                    onChange={(e) =>
                      onUpdateRowConfig({ stackedWithPrev: e.target.checked })
                    }
                    className="rounded border-border"
                  />
                  <span>Same physical shelf as row above</span>
                </label>
              )}
            </div>
          )}

          {/* Per-row bottle count (cols) and depth (Depth = 2 links to Interleaved B-N-B… or Front & Back) */}
          {onUpdateRowConfig && (
            <div className="space-y-2.5 pt-1 border-t border-border/60">
              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1">
                  <span className="text-xs font-medium text-muted-foreground block">
                    Positions
                  </span>
                  <Stepper
                    value={effectiveCols}
                    min={1}
                    max={20}
                    size="sm"
                    onChange={(nextCols) =>
                      onUpdateRowConfig({
                        cols: nextCols === cols ? undefined : nextCols,
                      })
                    }
                  />
                </div>
                <div className="space-y-1">
                  <span className="text-xs font-medium text-muted-foreground block">
                    Depth
                  </span>
                  <Stepper
                    value={displayDepth}
                    min={1}
                    max={6}
                    size="sm"
                    onChange={handleDepthChange}
                  />
                </div>
              </div>

              {displayDepth === 2 && (
                <div className="space-y-2 rounded-md bg-muted/40 p-2 border border-border/60">
                  <div className="space-y-1">
                    <span className="text-[11px] font-medium text-muted-foreground block">
                      2-deep style
                    </span>
                    <div className="grid grid-cols-2 gap-1">
                      <button
                        type="button"
                        className={cn(
                          "h-8 px-2 text-xs border rounded transition-colors font-medium flex items-center justify-center gap-1.5",
                          isInterleaved
                            ? "bg-amber-500/15 text-foreground border-amber-500"
                            : "hover:bg-muted text-muted-foreground border-border"
                        )}
                        onClick={() => handleDepthStyleChange("interleaved")}
                      >
                        <span aria-hidden="true" className="h-2 w-2 rounded-full bg-amber-500 shrink-0" />
                        Interleaved (B·N)
                      </button>
                      <button
                        type="button"
                        className={cn(
                          "h-8 px-2 text-xs border rounded transition-colors font-medium flex items-center justify-center gap-1.5",
                          !isInterleaved
                            ? "bg-primary/15 text-foreground border-primary"
                            : "hover:bg-muted text-muted-foreground border-border"
                        )}
                        onClick={() => handleDepthStyleChange("stacked")}
                      >
                        <span aria-hidden="true" className="h-2 w-2 rounded-full bg-primary shrink-0" />
                        Front &amp; Back
                      </button>
                    </div>
                  </div>

                  {isInterleaved && (
                    <div className="space-y-1">
                      <span className="text-[11px] text-muted-foreground block">
                        Position 1 (leftmost) faces door with:
                      </span>
                      <div className="grid grid-cols-2 gap-1">
                        {(["base", "neck"] as const).map((dir) => (
                          <button
                            key={dir}
                            type="button"
                            className={cn(
                              "h-7 px-2 text-xs border rounded transition-colors flex items-center justify-center gap-1.5",
                              leftOrientation === dir
                                ? dir === "base"
                                  ? "bg-primary/15 text-foreground border-primary font-medium"
                                  : "bg-amber-500/15 text-foreground border-amber-500 font-medium"
                                : "hover:bg-muted text-muted-foreground border-border"
                            )}
                            onClick={() => onUpdateRowConfig({ leftOrientation: dir })}
                          >
                            <span
                              aria-hidden="true"
                              className={cn(
                                "inline-block h-2 w-2 rounded-full shrink-0",
                                dir === "base"
                                  ? "bg-primary"
                                  : "border border-amber-500 bg-amber-500/40"
                              )}
                            />
                            {dir === "base" ? "Base (B-N-B…)" : "Neck (N-B-N…)"}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
          <p className="text-[11px] text-muted-foreground">
            {isInterleaved
              ? `${effectiveCols} interleaved positions = ${effectiveCols} bottle${effectiveCols !== 1 ? "s" : ""}`
              : `${effectiveCols} across × ${rawDepth} deep = ${effectiveCols * rawDepth} bottle${effectiveCols * rawDepth !== 1 ? "s" : ""}`}
          </p>

          {/* Max bottle size */}
          {onChangeRowMaxSize && (
            <div className="space-y-1">
              <span className="text-xs font-medium text-muted-foreground">
                Fits up to
              </span>
              <div className="flex gap-1">
                {BOTTLE_SIZE_ORDER.filter((s) => s !== "half").map((s) => (
                  <button
                    key={s}
                    type="button"
                    className={cn(
                      "h-6 px-2 flex items-center justify-center text-xs border rounded transition-colors",
                      rowMaxSize === s
                        ? "bg-primary text-primary-foreground border-primary"
                        : "hover:bg-muted text-muted-foreground"
                    )}
                    onClick={() => onChangeRowMaxSize(s)}
                  >
                    {BOTTLE_SIZE_SHORT[s]}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Bulk config */}
      {currentType === "bulk" && storageRow && (
        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <span className="text-xs text-muted-foreground shrink-0">Name</span>
            <Input
              value={storageRow.name}
              onChange={(e) => onUpdateStorageRow({ name: e.target.value })}
              className="h-7 text-xs"
              placeholder="Bulk Storage"
            />
          </div>

          <div className="flex items-center gap-2">
            <span className="text-xs text-muted-foreground shrink-0">
              Capacity
            </span>
            <Stepper
              value={storageRow.capacity}
              min={Math.max(1, totalBoxCapacity)}
              max={100}
              size="sm"
              onChange={(capacity) => onUpdateStorageRow({ capacity })}
            />
          </div>

          <div className="space-y-1.5">
            <span className="text-xs font-medium text-muted-foreground">
              Cases
            </span>
            {boxes.length > 0 ? (
              <div className="flex flex-wrap gap-1.5">
                {boxes.map((size, idx) => (
                  <div
                    key={idx}
                    className="flex items-center gap-1 px-2 py-0.5 rounded-md bg-muted text-xs"
                  >
                    <span className="font-medium">{size}-pk</span>
                    <button
                      type="button"
                      className="text-muted-foreground hover:text-destructive transition-colors ml-0.5"
                      onClick={() => removeCase(idx)}
                    >
                      ✕
                    </button>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground/70">
                No cases — add one below
              </p>
            )}

            <div className="flex items-center gap-1.5">
              <span className="text-xs text-muted-foreground shrink-0">Add:</span>
              {CASE_SIZES.map((size) => (
                <button
                  key={size}
                  type="button"
                  className="h-6 px-2 flex items-center justify-center text-xs border rounded hover:bg-muted transition-colors"
                  onClick={() => addCase(size)}
                >
                  {size}-pk
                </button>
              ))}
            </div>

            {boxes.length > 0 && (
              <p className="text-xs text-muted-foreground">
                Cases: {totalBoxCapacity} + Loose: {Math.max(0, looseCapacity)} ={" "}
                {storageRow.capacity} total
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  );

  if (typeof document === "undefined") return content;
  return createPortal(content, document.body);
}
