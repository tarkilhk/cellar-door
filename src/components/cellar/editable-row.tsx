"use client";

import { Grid3X3, Archive, Pencil } from "lucide-react";
import type { EditableRowProps } from "./cabinet-grid-types";

const TYPE_ICONS = {
  slots: Grid3X3,
  bulk: Archive,
} as const;

const TYPE_LABELS = {
  slots: "Shelf",
  bulk: "Bulk",
} as const;

export function EditableRow({
  rowIndex,
  currentType,
  shelfHeading,
  onClick,
  children,
}: EditableRowProps) {
  const Icon = TYPE_ICONS[currentType];

  return (
    <div className="relative group/row transition-all rounded">
      {/* Dedicated non-overlapping row control bar in Edit Layout so mobile
          touch screens (375–430px) can always read long shelf names and tap
          both shelf settings and bottle slots without overlap. */}
      <div className="flex items-center justify-between gap-2 px-1 py-0.5 mb-0.5 rounded bg-black/35">
        <span className="text-[11px] font-medium text-[#f5e6ca]/90 break-words leading-tight min-w-0">
          {shelfHeading || `Row ${rowIndex + 1}`}
        </span>
        <button
          type="button"
          className="shrink-0 flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-medium cursor-pointer transition-colors hover:bg-white/20"
          style={{
            background: "rgba(0,0,0,0.65)",
            color: "rgba(245,230,202,0.95)",
          }}
          aria-label={`Configure row ${rowIndex + 1}`}
          onClick={(e) => {
            e.stopPropagation();
            if (onClick) {
              const rect = e.currentTarget.getBoundingClientRect();
              onClick(rowIndex, rect);
            }
          }}
        >
          <Icon className="h-2.5 w-2.5" />
          <span>{TYPE_LABELS[currentType]}</span>
          <Pencil className="h-2.5 w-2.5 opacity-75" />
        </button>
      </div>

      {children}
    </div>
  );
}
