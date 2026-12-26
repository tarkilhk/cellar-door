import { describe, it, expect } from "vitest";
import {
  aiRatingsEqual,
  mergeAiRatings,
  normalizeAiRatingsForRead,
  normalizeTastingNotesForRead,
  tagsEqual,
  validateAiRatingsInput,
  validateDrinkByInput,
  validatePurchaseDateInput,
  validateTagsInput,
  validateTastingNotesInput,
} from "@/lib/wine-details";

describe("wine-details validators & normalizers", () => {
  describe("aiRatings", () => {
    it("accepts recognized 100-point critic keys and merges/clears individual scores", () => {
      const created = validateAiRatingsInput({ rating_ws: 94, rating_rp: 96.5 }, "create");
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      const initial = mergeAiRatings(null, created);
      expect(initial).toEqual({ rating_ws: 94, rating_rp: 96.5 });

      // Update one score without losing the other
      const patchRp = validateAiRatingsInput({ rating_rp: 97, rating_jd: 95 }, "patch");
      expect(patchRp.ok).toBe(true);
      if (!patchRp.ok) return;
      const updated = mergeAiRatings(initial, patchRp);
      expect(updated).toEqual({ rating_ws: 94, rating_rp: 97, rating_jd: 95 });

      // Clear a single score without losing the others
      const clearWs = validateAiRatingsInput({ rating_ws: null }, "patch");
      expect(clearWs.ok).toBe(true);
      if (!clearWs.ok) return;
      const afterClearOne = mergeAiRatings(updated, clearWs);
      expect(afterClearOne).toEqual({ rating_rp: 97, rating_jd: 95 });

      // Clearing all remaining scores collapses to null (unknown)
      const clearRest = validateAiRatingsInput({ rating_rp: null, rating_jd: null }, "patch");
      expect(clearRest.ok).toBe(true);
      if (!clearRest.ok) return;
      expect(mergeAiRatings(afterClearOne, clearRest)).toBeNull();

      // Explicit null clears all
      const clearAll = validateAiRatingsInput(null, "patch");
      expect(clearAll).toEqual({ ok: true, kind: "clear" });
      if (!clearAll.ok) return;
      expect(mergeAiRatings(updated, clearAll)).toBeNull();
    });

    it("rejects out-of-range scores (including 0–5 userRating), unknown keys, and empty patch objects", () => {
      expect(validateAiRatingsInput({ rating_ws: 4.5 }, "patch").ok).toBe(false);
      expect(validateAiRatingsInput({ rating_ws: 49 }, "patch").ok).toBe(false);
      expect(validateAiRatingsInput({ rating_rp: 101 }, "patch").ok).toBe(false);
      expect(validateAiRatingsInput({ rating_jd: Number.NaN }, "patch").ok).toBe(false);
      expect(validateAiRatingsInput({ rating_ag: "95" }, "patch").ok).toBe(false);
      expect(validateAiRatingsInput({ rating_custom: 95 }, "patch").ok).toBe(false);
      expect(validateAiRatingsInput({ userRating: 4.5 }, "patch").ok).toBe(false);
      expect(validateAiRatingsInput({}, "patch").ok).toBe(false);
      expect(validateAiRatingsInput([95], "patch").ok).toBe(false);
    });

    it("normalizes readback cleanly and compares deeply", () => {
      expect(normalizeAiRatingsForRead(null)).toBeNull();
      expect(normalizeAiRatingsForRead({})).toBeNull();
      expect(normalizeAiRatingsForRead({ rating_ws: 93, extra: 99 })).toEqual({ rating_ws: 93 });
      expect(aiRatingsEqual({ rating_ws: 93, rating_rp: 95 }, { rating_rp: 95, rating_ws: 93 })).toBe(true);
      expect(aiRatingsEqual({ rating_ws: 93 }, { rating_ws: 94 })).toBe(false);
    });
  });

  describe("purchaseDate & drinkBy", () => {
    it("accepts and preserves date-only YYYY-MM-DD verbatim across time zones", () => {
      expect(validatePurchaseDateInput("2026-03-15")).toEqual({ ok: true, normalized: "2026-03-15" });
      expect(validatePurchaseDateInput("2024-02-29")).toEqual({ ok: true, normalized: "2024-02-29" });
      expect(validatePurchaseDateInput("")).toEqual({ ok: true, normalized: "" });
      expect(validatePurchaseDateInput(null)).toEqual({ ok: true, normalized: "" });
    });

    it("rejects malformed purchaseDate values", () => {
      expect(validatePurchaseDateInput("2026-02-29").ok).toBe(false);
      expect(validatePurchaseDateInput("2026-02-30").ok).toBe(false);
      expect(validatePurchaseDateInput("2026-13-01").ok).toBe(false);
      expect(validatePurchaseDateInput("2026-03-15T00:00:00Z").ok).toBe(false);
      expect(validatePurchaseDateInput("03/15/2026").ok).toBe(false);
      expect(validatePurchaseDateInput("2026").ok).toBe(false);
    });

    it("accepts YYYY and date-only YYYY-MM-DD for drinkBy and rejects ranges or invalid dates", () => {
      expect(validateDrinkByInput("2032")).toEqual({ ok: true, normalized: "2032" });
      expect(validateDrinkByInput("2032-12-31")).toEqual({ ok: true, normalized: "2032-12-31" });
      expect(validateDrinkByInput(null)).toEqual({ ok: true, normalized: "" });
      expect(validateDrinkByInput("").ok).toBe(true);

      expect(validateDrinkByInput("2026-2032").ok).toBe(false);
      expect(validateDrinkByInput("2026-02-30").ok).toBe(false);
      expect(validateDrinkByInput("2032-12-31T00:00:00Z").ok).toBe(false);
      expect(validateDrinkByInput("1850").ok).toBe(false);
    });
  });

  describe("tastingNotes", () => {
    it("supports free-text tastingNotes and flattens legacy structured rows on readback", () => {
      expect(validateTastingNotesInput("  Cherry\nCedar  ")).toEqual({
        ok: true,
        value: "Cherry\nCedar",
      });
      expect(validateTastingNotesInput("   ")).toEqual({ ok: true, value: null });
      expect(validateTastingNotesInput(null)).toEqual({ ok: true, value: null });
      expect(validateTastingNotesInput("x".repeat(20_001)).ok).toBe(false);

      expect(normalizeTastingNotesForRead(null)).toBeNull();
      expect(normalizeTastingNotesForRead("")).toBeNull();
      expect(normalizeTastingNotesForRead("Silky finish")).toBe("Silky finish");
      expect(
        normalizeTastingNotesForRead({
          aroma: "Blackberry",
          taste: "Plush",
          finish: "Long",
          overall: "Excellent",
        })
      ).toBe("Aroma: Blackberry\nTaste: Plush\nFinish: Long\nOverall: Excellent");
    });
  });

  describe("tags", () => {
    it("validates, trims, deduplicates, and clears tags cleanly", () => {
      expect(validateTagsInput([" Cellar Favorite ", "Gift", "Gift"])).toEqual({
        ok: true,
        tags: ["Cellar Favorite", "Gift"],
      });
      expect(validateTagsInput([])).toEqual({ ok: true, tags: [] });
      expect(validateTagsInput(null)).toEqual({ ok: true, tags: [] });
      expect(tagsEqual(["a", "b"], ["a", "b"])).toBe(true);
      expect(tagsEqual(["a", "b"], ["b", "a"])).toBe(false);

      expect(validateTagsInput([""]).ok).toBe(false);
      expect(validateTagsInput(["   "]).ok).toBe(false);
      expect(validateTagsInput(["x".repeat(61)]).ok).toBe(false);
      expect(validateTagsInput(Array.from({ length: 51 }, (_, i) => `tag-${i}`)).ok).toBe(false);
    });
  });
});
