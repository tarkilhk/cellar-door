import type { Cabinet, Wall, Wine } from "@/types/wine";

export function makeWall(overrides: Partial<Wall> = {}): Wall {
  return {
    id: "w1",
    userId: "u1",
    name: "Main Wall",
    location: "Home",
    sortOrder: 0,
    layoutMode: "grid",
    zones: [],
    ...overrides,
  };
}

export function makeCabinet(overrides: Partial<Cabinet> = {}): Cabinet {
  return {
    id: "c1",
    userId: "u1",
    wallId: "w1",
    zoneId: null,
    name: "Section",
    rows: 2,
    cols: 4,
    depth: 1,
    storageRows: [],
    rowSizes: [],
    rowConfigs: [],
    sortOrder: 0,
    ...overrides,
  };
}

export function makeWine(overrides: Partial<Wine> = {}): Wine {
  return {
    id: "b1",
    userId: "u1",
    cabinetId: "c1",
    barcode: "",
    name: "Château Margaux",
    winery: "Château Margaux",
    region: "Bordeaux",
    country: "France",
    vintage: 2018,
    type: "red",
    sparkling: false,
    bottleSize: "standard",
    grapeVariety: "Cabernet Sauvignon",
    userRating: null,
    imageUrl: "",
    price: null,
    retailPrice: null,
    purchaseDate: "",
    drinkBy: "",
    notes: "",
    description: "",
    foodPairings: "",
    alcohol: "",
    row: 0,
    col: 0,
    depth: 0,
    zone: "",
    orientation: null,
    tastingNotes: null,
    disposition: "",
    drinkWindow: "",
    aiRatings: null,
    tags: [],
    addedAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}
