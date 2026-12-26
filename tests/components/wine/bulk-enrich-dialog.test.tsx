import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import type { Wine } from "@/types/wine";

const aiEnrichWine = vi.fn();
const aiFetchWineImage = vi.fn();

vi.mock("@/server/actions/ai", () => ({
  aiEnrichWine: (...args: unknown[]) => aiEnrichWine(...args),
  aiFetchWineImage: (...args: unknown[]) => aiFetchWineImage(...args),
}));

vi.mock("@/hooks/use-tier", () => ({
  useTier: () => ({
    userId: "u1",
    tier: "PREMIUM",
    isLoading: false,
    canUseAi: () => true,
    hasAI: true,
    can: () => true,
  }),
}));

import { BulkEnrichDialog } from "@/components/wine/bulk-enrich-dialog";

function makeWine(overrides: Partial<Wine> = {}): Wine {
  return {
    id: "w-1",
    userId: "u1",
    cabinetId: null,
    barcode: "",
    name: "Estate Reserve",
    winery: "Domaine Alpha",
    region: "Bordeaux",
    country: "France",
    vintage: 2019,
    type: "red",
    sparkling: false,
    grapeVariety: "Cabernet Sauvignon",
    userRating: null,
    imageUrl: "https://example.com/label.png",
    price: 45,
    retailPrice: null,
    purchaseDate: "",
    drinkBy: "",
    notes: "",
    description: "",
    foodPairings: "",
    alcohol: "",
    row: null,
    col: null,
    depth: 1,
    zone: "",
    tastingNotes: null,
    disposition: "",
    drinkWindow: "",
    aiRatings: null,
    tags: [],
    addedAt: "",
    updatedAt: "",
    ...overrides,
  };
}

function enrichmentResponse(overrides: Record<string, unknown> = {}) {
  return {
    success: true,
    isMock: false,
    data: {
      description: "Fresh AI tasting profile",
      foodPairings: "Braised short ribs, aged Gruyère",
      pairingNotes: "",
      estimatedPrice: 85,
      priceRange: { low: 70, high: 95 },
      disposition: "D",
      drinkBy: "2031",
      drinkWindow: "2026-2031",
      ratings: { rating_ws: 94, rating_rp: 93 },
      confidence: "high",
      ...overrides,
    },
  };
}

describe("BulkEnrichDialog — re-enriching previously enriched wines", () => {
  beforeEach(() => {
    aiEnrichWine.mockReset();
    aiFetchWineImage.mockReset();
  });

  it("skips already-enriched wines by default, and re-enriches them (with cache bypass) when opted in", async () => {
    const wine1 = makeWine({
      id: "w-1",
      aiEnrichedAt: "2026-01-01T00:00:00.000Z",
      description: "Old mock description",
      foodPairings: "Old pairings",
      retailPrice: 30,
      disposition: "H",
      drinkBy: "2028",
      drinkWindow: "2025-2028",
      aiRatings: { rating_ws: 88 },
    });
    const wine1Dupe = makeWine({
      id: "w-2",
      aiEnrichedAt: "2026-01-01T00:00:00.000Z",
      description: "Old mock description",
      foodPairings: "Old pairings",
      retailPrice: 30,
      disposition: "H",
      drinkBy: "2028",
      drinkWindow: "2025-2028",
      aiRatings: { rating_ws: 88 },
    });

    aiEnrichWine.mockResolvedValue(enrichmentResponse());
    const onUpdate = vi.fn().mockResolvedValue(undefined);

    render(<BulkEnrichDialog wines={[wine1, wine1Dupe]} onUpdate={onUpdate} />);

    // Open the dialog
    fireEvent.click(screen.getByRole("button", { name: /ai enrich all/i }));

    // By default, already-enriched wines are skipped and primary CTA is disabled
    expect(screen.getByText(/2 wines already enriched — will be skipped/i)).toBeInTheDocument();
    const startBtn = screen.getByRole("button", { name: /enrich 0 wines/i });
    expect(startBtn).toBeDisabled();

    // Opt into re-enriching already-enriched wines
    const reEnrichCheckbox = screen.getByLabelText(/re-enrich already-enriched wines/i);
    fireEvent.click(reEnrichCheckbox);

    expect(
      screen.getByText(/2 previously enriched wines will be refreshed with new ai data/i)
    ).toBeInTheDocument();
    const reEnrichBtn = screen.getByRole("button", { name: /^re-enrich 2 wines$/i });
    expect(reEnrichBtn).toBeEnabled();

    fireEvent.click(reEnrichBtn);

    await waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(2));

    // Only 1 deduplicated AI call, forced to bypass cache, without stale description/drinkBy
    expect(aiEnrichWine).toHaveBeenCalledTimes(1);
    expect(aiEnrichWine).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Estate Reserve",
        winery: "Domaine Alpha",
        description: undefined,
        drinkBy: undefined,
      }),
      "u1",
      { forceRefresh: true }
    );

    // Both the primary wine and its duplicate receive refreshed AI fields
    for (const [id, updates] of onUpdate.mock.calls) {
      expect(["w-1", "w-2"]).toContain(id);
      expect(updates).toMatchObject({
        description: "Fresh AI tasting profile",
        foodPairings: "Braised short ribs, aged Gruyère",
        retailPrice: 85,
        disposition: "D",
        drinkBy: "2031",
        drinkWindow: "2026-2031",
        aiRatings: { rating_ws: 94, rating_rp: 93 },
      });
    }
  });

  it("preserves user-entered fields on never-enriched wines while refreshing previously enriched ones in a mixed batch", async () => {
    const alreadyEnriched = makeWine({
      id: "w-old",
      name: "Old Enriched",
      aiEnrichedAt: "2026-01-01T00:00:00.000Z",
      description: "Stale AI description",
      foodPairings: "Stale pairings",
    });
    const neverEnriched = makeWine({
      id: "w-new",
      name: "Manual Notes Wine",
      description: "My handwritten cellar notes",
      foodPairings: "",
    });

    aiEnrichWine.mockResolvedValue(enrichmentResponse());
    const onUpdate = vi.fn().mockResolvedValue(undefined);

    render(<BulkEnrichDialog wines={[alreadyEnriched, neverEnriched]} onUpdate={onUpdate} />);
    fireEvent.click(screen.getByRole("button", { name: /ai enrich all/i }));
    fireEvent.click(screen.getByLabelText(/re-enrich already-enriched wines/i));
    fireEvent.click(screen.getByRole("button", { name: /^enrich 2 wines$/i }));

    await waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(2));

    const byId = new Map(onUpdate.mock.calls.map(([id, updates]) => [id, updates]));
    // Previously enriched wine gets refreshed description
    expect(byId.get("w-old")?.description).toBe("Fresh AI tasting profile");
    // Never-enriched wine keeps its manually entered description
    expect(byId.get("w-new")?.description).toBeUndefined();
    expect(byId.get("w-new")?.foodPairings).toBe("Braised short ribs, aged Gruyère");
  });
});
