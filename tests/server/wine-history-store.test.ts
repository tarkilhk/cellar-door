import { describe, it, expect } from "vitest";
import { parseRemovedAtInput, wineHistoryData } from "@/server/wine-history-store";

function wineRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "w1",
    name: "Bordeaux 2019",
    winery: "Chateau X",
    vintage: 2019,
    type: "red",
    region: "Bordeaux",
    country: "France",
    grapeVariety: "Merlot",
    userRating: 4.5,
    price: 40,
    retailPrice: 55,
    imageUrl: "img.jpg",
    description: "Plummy",
    foodPairings: "Beef",
    alcohol: "13.5%",
    disposition: "D",
    drinkWindow: "2025-2030",
    aiRatings: { rating_rp: 91 },
    addedAt: new Date("2024-01-01"),
    ...overrides,
  };
}

describe("wineHistoryData", () => {
  it("snapshots the bottle plus the removal context", () => {
    expect(
      wineHistoryData("u1", wineRow(), { reason: "drank", consumeRating: 4, consumeNotes: "great" })
    ).toEqual({
      userId: "u1",
      originalId: "w1",
      name: "Bordeaux 2019",
      winery: "Chateau X",
      vintage: 2019,
      type: "red",
      region: "Bordeaux",
      country: "France",
      grapeVariety: "Merlot",
      rating: 4.5,
      consumeRating: 4,
      consumeNotes: "great",
      price: 40,
      retailPrice: 55,
      imageUrl: "img.jpg",
      description: "Plummy",
      foodPairings: "Beef",
      alcohol: "13.5%",
      disposition: "D",
      drinkWindow: "2025-2030",
      aiRatings: { rating_rp: 91 },
      addedAt: new Date("2024-01-01"),
      reason: "drank",
    });
  });

  it("defaults the consume fields when the bottle was not tasted", () => {
    const row = wineHistoryData("u1", wineRow(), { reason: "api_delete" });
    expect(row.consumeRating).toBeNull();
    expect(row.consumeNotes).toBe("");
    expect(row.reason).toBe("api_delete");
  });

  it("leaves aiRatings unset when the bottle never had critic scores", () => {
    expect(wineHistoryData("u1", wineRow({ aiRatings: null }), { reason: "other" }).aiRatings).toBeUndefined();
  });

  it("retains bottleSize, sparkling, notes, and physical placement snapshot for new removals", () => {
    const placed = wineHistoryData(
      "u1",
      wineRow({
        sparkling: true,
        bottleSize: "magnum",
        notes: "Birthday magnum",
        cabinetId: "cab-1",
        row: 2,
        col: 3,
        depth: 1,
        orientation: "neck",
      }),
      { reason: "drank", consumeRating: 4.8, consumeNotes: "Superb" }
    );
    expect(placed.sparkling).toBe(true);
    expect(placed.bottleSize).toBe("magnum");
    expect(placed.notes).toBe("Birthday magnum");
    expect(placed.wasPlaced).toBe(true);
    expect(placed.cabinetId).toBe("cab-1");
    expect(placed.row).toBe(2);
    expect(placed.col).toBe(3);
    expect(placed.depth).toBe(1);
    expect(placed.orientation).toBe("neck");

    const unplaced = wineHistoryData(
      "u1",
      wineRow({
        bottleSize: "half",
        cabinetId: null,
        row: null,
        col: null,
        depth: 0,
        orientation: null,
      }),
      { reason: "gifted" }
    );
    expect(unplaced.bottleSize).toBe("half");
    expect(unplaced.wasPlaced).toBe(false);
    expect(unplaced.cabinetId).toBeNull();
    expect(unplaced.row).toBeNull();
  });

  it("includes explicit removedAt when provided for backdated consumption", () => {
    const past = new Date("2026-12-19T12:00:00.000Z");
    const row = wineHistoryData("u1", wineRow(), {
      reason: "drank",
      removedAt: past,
    });
    expect(row.removedAt).toEqual(past);
  });
});

describe("parseRemovedAtInput", () => {
  const fixedNow = new Date("2026-12-26T15:00:00.000Z");

  it("returns undefined date when omitted, null, or empty", () => {
    expect(parseRemovedAtInput(undefined, fixedNow)).toEqual({ ok: true, date: undefined });
    expect(parseRemovedAtInput(null, fixedNow)).toEqual({ ok: true, date: undefined });
    expect(parseRemovedAtInput("   ", fixedNow)).toEqual({ ok: true, date: undefined });
  });

  it("parses past YYYY-MM-DD at noon UTC and accepts past ISO-8601 timestamps", () => {
    const dayRes = parseRemovedAtInput("2026-12-19", fixedNow);
    expect(dayRes.ok).toBe(true);
    if (dayRes.ok) expect(dayRes.date?.toISOString()).toBe("2026-12-19T12:00:00.000Z");

    const isoRes = parseRemovedAtInput("2026-12-19T20:30:00+08:00", fixedNow);
    expect(isoRes.ok).toBe(true);
    if (isoRes.ok) expect(isoRes.date?.toISOString()).toBe("2026-12-19T12:30:00.000Z");
  });

  it("rejects future dates, invalid calendar dates, and malformed strings", () => {
    expect(parseRemovedAtInput("2026-12-28", fixedNow).ok).toBe(false);
    expect(parseRemovedAtInput("2026-12-26T16:00:00Z", fixedNow).ok).toBe(false);
    expect(parseRemovedAtInput("2026-02-30", fixedNow).ok).toBe(false);
    expect(parseRemovedAtInput("last week", fixedNow).ok).toBe(false);
    expect(parseRemovedAtInput("1899-12-31", fixedNow).ok).toBe(false);
  });
});
