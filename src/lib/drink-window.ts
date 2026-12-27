/**
 * Drinking window parsing & categorization utilities.
 *
 * Shared between server and client — no "use client" / "use server".
 */

import type { Wine } from "@/types/wine";

// ─── Types ────────────────────────────────────────────────────

export type DrinkCategory = "drink-now" | "approaching" | "past-peak" | "hold";
export type DrinkReadiness = DrinkCategory | "unknown";
export type DrinkWindowStatus = "valid" | "missing" | "invalid";
export type DrinkReadinessSource = "window" | "disposition_fallback" | "none";

export interface DrinkWindowAssessment {
  recordedWindow: string;
  windowStatus: DrinkWindowStatus;
  startYear: number | null;
  endYear: number | null;
  assessmentYear: number;
  readiness: DrinkReadiness;
  readinessSource: DrinkReadinessSource;
  effectiveDisposition: "D" | "H" | "P" | "";
}

export type DrinkWindowValidationResult =
  | { ok: true; normalized: string; startYear: number | null; endYear: number | null }
  | { ok: false; error: string };

const MIN_WINDOW_YEAR = 1900;
const MAX_WINDOW_YEAR = 2200;

export const DRINK_CATEGORY_LABELS: Record<DrinkCategory, string> = {
  "drink-now": "Drink Now",
  approaching: "Approaching Peak",
  "past-peak": "Past Peak",
  hold: "Safe to Hold",
};

export const DRINK_CATEGORY_COLORS: Record<DrinkCategory, string> = {
  "drink-now": "#22c55e", // green
  approaching: "#f59e0b", // amber
  "past-peak": "#ef4444", // red
  hold: "#3b82f6", // blue
};

const RANGE_RE = /^(\d{4})\s*[-–]\s*(\d{4})$/;
const SINGLE_YEAR_RE = /^(\d{4})$/;

const DISPOSITION_TO_READINESS: Record<"D" | "H" | "P", DrinkCategory> = {
  D: "drink-now",
  H: "hold",
  P: "past-peak",
};

function classifyWindowYears(start: number, end: number, year: number): DrinkCategory {
  if (year > end) return "past-peak";
  if (year >= start) return "drink-now";
  if (start - year <= 2) return "approaching";
  return "hold";
}

function readinessToDisposition(readiness: DrinkCategory): "D" | "H" | "P" {
  if (readiness === "past-peak") return "P";
  if (readiness === "drink-now") return "D";
  return "H";
}

/**
 * Parse the `drinkWindow` field into start/end years.
 * Handles formats: "2025-2030", "2025–2030", "2025", "", null.
 * Rejects reversed ranges (start > end) as invalid.
 */
export function parseDrinkWindow(
  drinkWindow: string | null | undefined
): { start: number | null; end: number | null } {
  const trimmed = drinkWindow?.trim();
  if (!trimmed) return { start: null, end: null };

  const rangeMatch = trimmed.match(RANGE_RE);
  if (rangeMatch) {
    const start = Number(rangeMatch[1]);
    const end = Number(rangeMatch[2]);
    return start > end ? { start: null, end: null } : { start, end };
  }

  const singleMatch = trimmed.match(SINGLE_YEAR_RE);
  if (singleMatch) {
    const year = Number(singleMatch[1]);
    return { start: year, end: year };
  }

  return { start: null, end: null };
}

/**
 * Validate and normalize a user- or MCP-supplied drinking window string.
 * Empty string or null clears the window (normalized to "").
 * Accepts "YYYY" or "YYYY-YYYY" (hyphen or en-dash) with start <= end.
 */
export function validateDrinkWindowInput(
  raw: string | null | undefined
): DrinkWindowValidationResult {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) {
    return { ok: true, normalized: "", startYear: null, endYear: null };
  }

  const rangeMatch = trimmed.match(RANGE_RE);
  if (rangeMatch) {
    const start = Number(rangeMatch[1]);
    const end = Number(rangeMatch[2]);
    if (start < MIN_WINDOW_YEAR || start > MAX_WINDOW_YEAR || end < MIN_WINDOW_YEAR || end > MAX_WINDOW_YEAR) {
      return {
        ok: false,
        error: `Drinking window years must be between ${MIN_WINDOW_YEAR} and ${MAX_WINDOW_YEAR}.`,
      };
    }
    if (start > end) {
      return {
        ok: false,
        error: `Drinking window '${trimmed}' is reversed (start year ${start} is after end year ${end}).`,
      };
    }
    return { ok: true, normalized: `${start}-${end}`, startYear: start, endYear: end };
  }

  const singleMatch = trimmed.match(SINGLE_YEAR_RE);
  if (singleMatch) {
    const year = Number(singleMatch[1]);
    if (year < MIN_WINDOW_YEAR || year > MAX_WINDOW_YEAR) {
      return {
        ok: false,
        error: `Drinking window year must be between ${MIN_WINDOW_YEAR} and ${MAX_WINDOW_YEAR}.`,
      };
    }
    return { ok: true, normalized: `${year}`, startYear: year, endYear: year };
  }

  return {
    ok: false,
    error: `Invalid drinking window '${trimmed}'. Expected 'YYYY' or 'YYYY-YYYY' (e.g. '2025-2030'), or empty/null to clear.`,
  };
}

/**
 * Full drinking-window assessment for a wine at a given assessment year.
 *
 * Uses the exact same validity & year-boundary rules as `parseDrinkWindow` and
 * `categorizeDrinkWindow`, while keeping missing/invalid windows distinct from
 * a known hold recommendation and flagging when stored `disposition` is used
 * as a fallback. Never invents start or end dates.
 */
export function assessDrinkWindow(
  wine: { drinkWindow?: string | null; disposition?: string | null },
  assessmentYear: number = new Date().getFullYear()
): DrinkWindowAssessment {
  const recordedWindow = (wine.drinkWindow ?? "").trim();
  const { start, end } = parseDrinkWindow(recordedWindow);

  if (start !== null && end !== null) {
    const readiness = classifyWindowYears(start, end, assessmentYear);
    return {
      recordedWindow,
      windowStatus: "valid",
      startYear: start,
      endYear: end,
      assessmentYear,
      readiness,
      readinessSource: "window",
      effectiveDisposition: readinessToDisposition(readiness),
    };
  }

  const windowStatus: DrinkWindowStatus = recordedWindow ? "invalid" : "missing";
  const d = (wine.disposition ?? "").trim().toUpperCase();
  if (d === "D" || d === "H" || d === "P") {
    return {
      recordedWindow,
      windowStatus,
      startYear: null,
      endYear: null,
      assessmentYear,
      readiness: DISPOSITION_TO_READINESS[d],
      readinessSource: "disposition_fallback",
      effectiveDisposition: d,
    };
  }

  return {
    recordedWindow,
    windowStatus,
    startYear: null,
    endYear: null,
    assessmentYear,
    readiness: "unknown",
    readinessSource: "none",
    effectiveDisposition: "",
  };
}

/**
 * Categorize a wine by its drinking readiness.
 *
 * - No window data → "hold" (assume safe)
 * - currentYear > end → "past-peak"
 * - currentYear >= start && currentYear <= end → "drink-now"
 * - start − currentYear <= 2 → "approaching" (within 2 years)
 * - Otherwise → "hold"
 */
export function categorizeDrinkWindow(
  wine: Wine,
  currentYear: number = new Date().getFullYear()
): DrinkCategory {
  const { start, end } = parseDrinkWindow(wine.drinkWindow);
  if (start === null || end === null) return "hold";
  return classifyWindowYears(start, end, currentYear);
}

/**
 * Effective disposition for display, reconciling the stored `disposition`
 * field with the wine's `drinkWindow` based on the current year.
 *
 * If a drinkWindow is set, it is authoritative — stored disposition may be
 * stale (e.g. set to "H" years ago when the wine was still aging). If no
 * drinkWindow, fall back to stored disposition.
 *
 * Returns the DB-style single-letter code: "D" | "H" | "P" | "" (empty = unknown).
 */
export function getEffectiveDisposition(
  wine: Pick<Wine, "disposition" | "drinkWindow">,
  currentYear: number = new Date().getFullYear()
): "D" | "H" | "P" | "" {
  const { start, end } = parseDrinkWindow(wine.drinkWindow);
  if (start !== null && end !== null) {
    return readinessToDisposition(classifyWindowYears(start, end, currentYear));
  }
  const d = wine.disposition;
  return d === "D" || d === "H" || d === "P" ? d : "";
}

/** Group wines by drink-window category. */
export function getDrinkWindowStats(
  wines: Wine[],
  currentYear?: number
): Record<DrinkCategory, Wine[]> {
  const result: Record<DrinkCategory, Wine[]> = {
    "drink-now": [],
    approaching: [],
    "past-peak": [],
    hold: [],
  };
  for (const wine of wines) {
    result[categorizeDrinkWindow(wine, currentYear)].push(wine);
  }
  return result;
}

/** Chart-ready timeline data: for each year, how many wines fall in each category. */
export function getDrinkWindowTimeline(
  wines: Wine[]
): { year: number; drinkNow: number; approaching: number; hold: number; pastPeak: number }[] {
  const yearMap = new Map<
    number,
    { drinkNow: number; approaching: number; hold: number; pastPeak: number }
  >();

  const currentYear = new Date().getFullYear();

  for (const wine of wines) {
    const { start, end } = parseDrinkWindow(wine.drinkWindow);
    if (start === null || end === null) continue;

    let entry = yearMap.get(start);
    if (!entry) {
      entry = { drinkNow: 0, approaching: 0, hold: 0, pastPeak: 0 };
      yearMap.set(start, entry);
    }

    const cat = classifyWindowYears(start, end, currentYear);
    if (cat === "past-peak") entry.pastPeak++;
    else if (cat === "drink-now") entry.drinkNow++;
    else if (cat === "approaching") entry.approaching++;
    else entry.hold++;
  }

  return Array.from(yearMap.entries())
    .map(([year, data]) => ({ year, ...data }))
    .sort((a, b) => a.year - b.year);
}
