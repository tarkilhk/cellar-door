/**
 * Shared wine serialization for the REST API v1.
 * Extracted from duplicate implementations in wines/route.ts and wines/[id]/route.ts.
 */

import { isSparklingType } from "@/types/wine";
import { apiListImageUrl } from "@/lib/wine-image-ref";

export interface SerializeWineOptions {
  /** When true, return raw stored `data:image/...` strings instead of the
   *  short `/api/v1/wines/:id/image?v=...` route URL. Defaults to false. */
  includeImageData?: boolean;
}

/**
 * Accepts both the domain Wine type (date fields are already ISO strings)
 * and raw Prisma results (date fields are Date objects). The function
 * handles both via instanceof checks.
 */
interface WineRecord {
  id: string;
  name: string;
  winery: string;
  region: string;
  country: string;
  vintage: number | null;
  type: string;
  sparkling?: boolean | null;
  bottleSize?: string | null;
  grapeVariety: string;
  barcode: string;
  userRating: number | null;
  imageUrl: string;
  price: number | null;
  retailPrice: number | null;
  retailPriceUpdatedAt?: unknown;
  purchaseDate: string;
  drinkBy: string;
  notes: string;
  description: string;
  foodPairings: string;
  alcohol: string;
  disposition: string;
  drinkWindow: string;
  tags: string[];
  tastingNotes: unknown;
  aiRatings: unknown;
  aiEnrichedAt?: unknown;
  cabinetId: string | null;
  row: number | null;
  col: number | null;
  depth: number;
  zone: string;
  orientation?: string | null;
  addedAt: unknown;
  updatedAt: unknown;
}

function toISODate(v: unknown): string | null {
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "string" && v.length > 0) return v;
  return null;
}

export function serializeWine(wine: WineRecord, options?: SerializeWineOptions) {
  const rawImage = wine.imageUrl ?? "";
  return {
    id: wine.id,
    name: wine.name,
    winery: wine.winery,
    region: wine.region,
    country: wine.country,
    vintage: wine.vintage,
    type: wine.type,
    sparkling: wine.sparkling ?? isSparklingType(wine.type ?? ""),
    bottleSize: wine.bottleSize ?? "standard",
    grapeVariety: wine.grapeVariety,
    barcode: wine.barcode,
    userRating: wine.userRating,
    hasImage: rawImage.length > 0,
    imageUrl: options?.includeImageData ? rawImage : apiListImageUrl(wine.id, rawImage),
    price: wine.price,
    retailPrice: wine.retailPrice,
    retailPriceUpdatedAt: toISODate(wine.retailPriceUpdatedAt),
    purchaseDate: wine.purchaseDate,
    drinkBy: wine.drinkBy,
    notes: wine.notes,
    description: wine.description,
    foodPairings: wine.foodPairings,
    alcohol: wine.alcohol,
    disposition: wine.disposition,
    drinkWindow: wine.drinkWindow,
    tags: wine.tags ?? [],
    tastingNotes: wine.tastingNotes,
    aiRatings: wine.aiRatings,
    aiEnrichedAt: wine.aiEnrichedAt instanceof Date ? wine.aiEnrichedAt.toISOString() : (wine.aiEnrichedAt as string | null | undefined) ?? null,
    cabinetId: wine.cabinetId,
    row: wine.row,
    col: wine.col,
    depth: wine.depth,
    zone: wine.zone,
    orientation: wine.orientation ?? null,
    addedAt: toISODate(wine.addedAt) ?? "",
    updatedAt: toISODate(wine.updatedAt) ?? "",
  };
}
