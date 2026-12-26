/**
 * Shared validation & normalization helpers for structured wine detail fields
 * (description, foodPairings, alcohol, aiRatings, tastingNotes, purchaseDate,
 * drinkBy, barcode, tags).
 *
 * Pure TypeScript module (no server/client directive) so it can be shared
 * across MCP tools, REST handlers, and unit tests.
 */

import type { AiRatings } from "@/types/wine";
import { WINE_TEXT_LIMITS } from "@/lib/wine-text-limits";

export const AI_RATING_KEYS = [
  "rating_ws",
  "rating_rp",
  "rating_jd",
  "rating_ag",
] as const;

export type AiRatingKey = (typeof AI_RATING_KEYS)[number];

/** Standard 100-point wine critic scale (Wine Spectator, Robert Parker, Jeb Dunnuck, Antonio Galloni). */
export const AI_RATING_MIN = 50;
export const AI_RATING_MAX = 100;

const MIN_PURCHASE_YEAR = 1900;
const MAX_PURCHASE_YEAR = 2100;
const MIN_DRINK_BY_YEAR = 1900;
const MAX_DRINK_BY_YEAR = 2200;

export type AiRatingsPatch = Partial<Record<AiRatingKey, number | null>>;

export type AiRatingsValidationResult =
  | { ok: true; kind: "clear" }
  | { ok: true; kind: "patch"; patch: AiRatingsPatch }
  | { ok: false; error: string };

/**
 * Normalize a stored `Wine.aiRatings` Json value for clean readback.
 * Only retains the 4 recognized critic keys with finite numeric scores;
 * returns `null` when absent, Prisma.JsonNull, or empty.
 */
export function normalizeAiRatingsForRead(raw: unknown): AiRatings | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const out: AiRatings = {};
  let count = 0;
  for (const key of AI_RATING_KEYS) {
    const val = obj[key];
    if (typeof val === "number" && Number.isFinite(val)) {
      out[key] = val;
      count++;
    }
  }
  return count > 0 ? out : null;
}

/**
 * Validate caller-supplied `aiRatings` input.
 *
 * - `null`: clears all critic scores.
 * - Object: only keys `rating_ws`, `rating_rp`, `rating_jd`, `rating_ag` are
 *   accepted. Each value must be a finite number in [50, 100] (100-point critic
 *   scale — never a 0-5 userRating) or `null` to clear that single critic score.
 * - Unknown keys, out-of-range numbers, and non-numeric values are rejected.
 */
export function validateAiRatingsInput(
  raw: unknown,
  mode: "create" | "patch"
): AiRatingsValidationResult {
  if (raw === null) {
    return { ok: true, kind: "clear" };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      error:
        "Field 'aiRatings' must be an object with critic keys (rating_ws, rating_rp, rating_jd, rating_ag) or null to clear.",
    };
  }

  const obj = raw as Record<string, unknown>;
  const patch: AiRatingsPatch = {};
  let keyCount = 0;

  for (const [key, val] of Object.entries(obj)) {
    if (val === undefined) continue;
    if (!(AI_RATING_KEYS as readonly string[]).includes(key)) {
      return {
        ok: false,
        error: `Unknown key '${key}' in 'aiRatings'. Allowed keys: ${AI_RATING_KEYS.join(", ")}.`,
      };
    }
    const ratingKey = key as AiRatingKey;
    if (val === null) {
      patch[ratingKey] = null;
      keyCount++;
      continue;
    }
    if (typeof val !== "number" || !Number.isFinite(val)) {
      return {
        ok: false,
        error: `Invalid critic score for 'aiRatings.${ratingKey}'. Expected a number (${AI_RATING_MIN}–${AI_RATING_MAX}) or null to clear.`,
      };
    }
    if (val < AI_RATING_MIN || val > AI_RATING_MAX) {
      return {
        ok: false,
        error: `Critic score ${val} for 'aiRatings.${ratingKey}' is out of range (${AI_RATING_MIN}–${AI_RATING_MAX} on the 100-point scale; never pass a 0–5 userRating).`,
      };
    }
    patch[ratingKey] = val;
    keyCount++;
  }

  if (keyCount === 0) {
    if (mode === "patch") {
      return {
        ok: false,
        error: `Field 'aiRatings' object must include at least one critic key (${AI_RATING_KEYS.join(", ")}), or pass null to clear all critic scores.`,
      };
    }
    return { ok: true, kind: "clear" };
  }

  return { ok: true, kind: "patch", patch };
}

/**
 * Merge a validated `aiRatings` update onto an existing stored `aiRatings` value.
 * Omitted keys stay unchanged; `null` keys are deleted; if no scores remain,
 * returns `null` so missing scores stay unknown.
 */
export function mergeAiRatings(
  existing: unknown,
  validated: Extract<AiRatingsValidationResult, { ok: true }>
): AiRatings | null {
  if (validated.kind === "clear") return null;
  const next: AiRatings = { ...(normalizeAiRatingsForRead(existing) ?? {}) };
  for (const key of AI_RATING_KEYS) {
    if (!(key in validated.patch)) continue;
    const val = validated.patch[key];
    if (val === null || val === undefined) {
      delete next[key];
    } else {
      next[key] = val;
    }
  }
  return Object.keys(next).length > 0 ? next : null;
}

export function aiRatingsEqual(
  a: AiRatings | null,
  b: AiRatings | null
): boolean {
  for (const key of AI_RATING_KEYS) {
    if ((a?.[key] ?? undefined) !== (b?.[key] ?? undefined)) return false;
  }
  return true;
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  );
}

/**
 * Validate `purchaseDate` as a timezone-safe date-only string (`YYYY-MM-DD`).
 * Empty string or `null` clears to `""`. Never converts through local Date
 * formatting so date-only values are preserved verbatim across time zones.
 */
export function validatePurchaseDateInput(
  raw: string | null | undefined
): { ok: true; normalized: string } | { ok: false; error: string } {
  if (raw === null || raw === undefined) return { ok: true, normalized: "" };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, normalized: "" };

  const match = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) {
    return {
      ok: false,
      error: `Invalid purchaseDate '${trimmed}'. Expected date-only format 'YYYY-MM-DD' (e.g. '2026-03-15'), or empty/null to clear.`,
    };
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (
    year < MIN_PURCHASE_YEAR ||
    year > MAX_PURCHASE_YEAR ||
    !isValidCalendarDate(year, month, day)
  ) {
    return {
      ok: false,
      error: `Invalid calendar date '${trimmed}' for purchaseDate (year must be ${MIN_PURCHASE_YEAR}–${MAX_PURCHASE_YEAR}).`,
    };
  }
  return { ok: true, normalized: trimmed };
}

/**
 * Validate `drinkBy` in app-compatible formats:
 * - Year-only: `YYYY` (e.g. `"2032"`, matching AI enrichment & web form)
 * - Date-only: `YYYY-MM-DD` (e.g. `"2032-12-31"`, preserved verbatim across time zones)
 * Empty string or `null` clears to `""`. Kept distinct from `drinkWindow` and `disposition`.
 */
export function validateDrinkByInput(
  raw: string | null | undefined
): { ok: true; normalized: string } | { ok: false; error: string } {
  if (raw === null || raw === undefined) return { ok: true, normalized: "" };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, normalized: "" };

  const yearOnly = trimmed.match(/^(\d{4})$/);
  if (yearOnly) {
    const year = Number(yearOnly[1]);
    if (year < MIN_DRINK_BY_YEAR || year > MAX_DRINK_BY_YEAR) {
      return {
        ok: false,
        error: `Field 'drinkBy' year ${year} must be between ${MIN_DRINK_BY_YEAR} and ${MAX_DRINK_BY_YEAR}.`,
      };
    }
    return { ok: true, normalized: trimmed };
  }

  const dateOnly = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    if (
      year < MIN_DRINK_BY_YEAR ||
      year > MAX_DRINK_BY_YEAR ||
      !isValidCalendarDate(year, month, day)
    ) {
      return {
        ok: false,
        error: `Invalid calendar date '${trimmed}' for drinkBy (year must be ${MIN_DRINK_BY_YEAR}–${MAX_DRINK_BY_YEAR}).`,
      };
    }
    return { ok: true, normalized: trimmed };
  }

  return {
    ok: false,
    error: `Invalid drinkBy '${trimmed}'. Expected 'YYYY' (e.g. '2032') or date-only 'YYYY-MM-DD' (e.g. '2032-12-31'), or empty/null to clear. Use 'drinkWindow' for ranges like '2026-2032'.`,
  };
}

/**
 * Normalize stored `Wine.tastingNotes` (free-text string, legacy structured
 * `{ aroma, taste, finish, overall }`, or null / Prisma.JsonNull) into the
 * app's current free-text format (`string | null`).
 */
export function normalizeTastingNotesForRead(raw: unknown): string | null {
  if (!raw) return null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const parts: string[] = [];
    if (typeof obj.aroma === "string" && obj.aroma.trim()) {
      parts.push(`Aroma: ${obj.aroma.trim()}`);
    }
    if (typeof obj.taste === "string" && obj.taste.trim()) {
      parts.push(`Taste: ${obj.taste.trim()}`);
    }
    if (typeof obj.finish === "string" && obj.finish.trim()) {
      parts.push(`Finish: ${obj.finish.trim()}`);
    }
    if (typeof obj.overall === "string" && obj.overall.trim()) {
      parts.push(`Overall: ${obj.overall.trim()}`);
    }
    return parts.length > 0 ? parts.join("\n") : null;
  }
  return null;
}

/**
 * Validate caller-supplied free-text `tastingNotes`.
 * Empty string or `null` clears to `null` (persisted as Prisma.JsonNull).
 */
export function validateTastingNotesInput(
  raw: string | null | undefined
): { ok: true; value: string | null } | { ok: false; error: string } {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  if (trimmed.length > WINE_TEXT_LIMITS.long) {
    return {
      ok: false,
      error: `Field 'tastingNotes' exceeds maximum length of ${WINE_TEXT_LIMITS.long} characters.`,
    };
  }
  return { ok: true, value: trimmed };
}

/**
 * Validate `tags` list input (replace / clear semantics).
 * - `null` or `[]`: clears all tags (`[]`).
 * - Array of strings: trims each tag, rejects blank entries, enforces
 *   `WINE_TEXT_LIMITS.tagCount` (50) and `WINE_TEXT_LIMITS.tagLength` (60),
 *   and deduplicates exact duplicates while preserving order.
 */
export function validateTagsInput(
  raw: unknown
): { ok: true; tags: string[] } | { ok: false; error: string } {
  if (raw === null || raw === undefined) {
    return { ok: true, tags: [] };
  }
  if (!Array.isArray(raw)) {
    return {
      ok: false,
      error: "Field 'tags' must be an array of strings or null to clear.",
    };
  }
  if (raw.length > WINE_TEXT_LIMITS.tagCount) {
    return {
      ok: false,
      error: `Field 'tags' allows at most ${WINE_TEXT_LIMITS.tagCount} tags.`,
    };
  }

  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (typeof item !== "string") {
      return {
        ok: false,
        error: `Field 'tags[${i}]' must be a string.`,
      };
    }
    const trimmed = item.trim();
    if (!trimmed) {
      return {
        ok: false,
        error: `Field 'tags[${i}]' cannot be empty or whitespace.`,
      };
    }
    if (trimmed.length > WINE_TEXT_LIMITS.tagLength) {
      return {
        ok: false,
        error: `Tag '${trimmed.slice(0, 24)}…' exceeds maximum length of ${WINE_TEXT_LIMITS.tagLength} characters.`,
      };
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return { ok: true, tags: out };
}

export function tagsEqual(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((val, idx) => val === b[idx]);
}
