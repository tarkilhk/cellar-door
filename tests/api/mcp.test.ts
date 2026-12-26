import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { createHash } from "crypto";

const state = vi.hoisted(() => ({
  walls: [] as Array<Record<string, unknown>>,
  cabinets: [] as Array<Record<string, unknown>>,
  wines: [] as Array<Record<string, unknown>>,
  history: [] as Array<Record<string, unknown>>,
  idempotency: new Map<string, { statusCode: number; response: unknown; requestHash?: string }>(),
  keys: new Map<string, Record<string, unknown>>(),
  idSeq: 1,
  failNextWineCreate: false,
  txQueue: Promise.resolve(),
}));

const nextId = (p: string) => `${p}_${state.idSeq++}`;

function matchesHistoryClause(
  row: Record<string, unknown>,
  clause: Record<string, unknown>
): boolean {
  for (const [key, cond] of Object.entries(clause)) {
    if (cond === undefined) continue;
    if (key === "AND") {
      const list = Array.isArray(cond) ? cond : [cond];
      if (!list.every((sub) => matchesHistoryClause(row, sub as Record<string, unknown>))) {
        return false;
      }
      continue;
    }
    if (key === "OR") {
      const list = Array.isArray(cond) ? cond : [cond];
      if (!list.some((sub) => matchesHistoryClause(row, sub as Record<string, unknown>))) {
        return false;
      }
      continue;
    }
    const val = row[key];
    if (cond && typeof cond === "object" && !(cond instanceof Date)) {
      const obj = cond as Record<string, unknown>;
      if ("equals" in obj) {
        if (obj.mode === "insensitive") {
          if (String(val ?? "").toLowerCase() !== String(obj.equals).toLowerCase()) return false;
        } else if (val !== obj.equals) {
          return false;
        }
      }
      if ("contains" in obj) {
        const needle = String(obj.contains);
        const hay = String(val ?? "");
        if (obj.mode === "insensitive") {
          if (!hay.toLowerCase().includes(needle.toLowerCase())) return false;
        } else if (!hay.includes(needle)) {
          return false;
        }
      }
      if ("gte" in obj) {
        if (!(val instanceof Date) || val.getTime() < (obj.gte as Date).getTime()) return false;
      }
      if ("lte" in obj) {
        if (!(val instanceof Date) || val.getTime() > (obj.lte as Date).getTime()) return false;
      }
      if ("lt" in obj) {
        if (val instanceof Date && obj.lt instanceof Date) {
          if (!(val.getTime() < obj.lt.getTime())) return false;
        } else if (!(String(val ?? "") < String(obj.lt))) {
          return false;
        }
      }
    } else if (val instanceof Date && cond instanceof Date) {
      if (val.getTime() !== cond.getTime()) return false;
    } else if (val !== cond) {
      return false;
    }
  }
  return true;
}

vi.mock("@/lib/single-user", () => ({
  isSingleUserMode: () => true,
  SINGLE_USER_FIREBASE_UID: "single-user-mode-owner",
  SINGLE_USER_EMAIL: "owner@localhost",
  SINGLE_USER_DISPLAY_NAME: "Cellar Owner",
}));

vi.mock("@/lib/db", () => {
  const db = {
    user: {
      findUnique: vi.fn(async () => ({ tier: "PREMIUM" })),
    },
    apiKey: {
      findUnique: vi.fn(async ({ where }: { where: { keyHash: string } }) =>
        state.keys.get(where.keyHash) ?? null
      ),
      update: vi.fn(async () => ({})),
    },
    apiIdempotencyKey: {
      findUnique: vi.fn(async ({ where }: { where: { userId_key_method_path: { userId: string; key: string; method: string; path: string } } }) => {
        const k = where.userId_key_method_path;
        return state.idempotency.get(`${k.userId}:${k.key}:${k.method}:${k.path}`) ?? null;
      }),
      create: vi.fn(async ({ data }: { data: { userId: string; key: string; method: string; path: string; requestHash?: string; statusCode: number; response: unknown } }) => {
        const mapKey = `${data.userId}:${data.key}:${data.method}:${data.path}`;
        if (state.idempotency.has(mapKey)) {
          throw Object.assign(new Error("Unique constraint"), { code: "P2002" });
        }
        state.idempotency.set(mapKey, {
          statusCode: data.statusCode,
          response: data.response,
          requestHash: data.requestHash ?? "",
        });
        return data;
      }),
      upsert: vi.fn(async ({ create }: { create: { userId: string; key: string; method: string; path: string; requestHash?: string; statusCode: number; response: unknown } }) => {
        state.idempotency.set(`${create.userId}:${create.key}:${create.method}:${create.path}`, {
          statusCode: create.statusCode,
          response: create.response,
          requestHash: create.requestHash ?? "",
        });
        return create;
      }),
    },
    wall: {
      findMany: vi.fn(async ({ where }: { where: { userId: string; id?: string } }) =>
        state.walls.filter((w) => w.userId === where.userId && (!where.id || w.id === where.id))
      ),
      findFirst: vi.fn(async ({ where }: { where: { id: string; userId: string } }) =>
        state.walls.find((w) => w.id === where.id && w.userId === where.userId) ?? null
      ),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const w = state.walls.find((x) => x.id === where.id)!;
        Object.assign(w, data);
        return w;
      }),
    },
    cabinet: {
      findMany: vi.fn(async ({ where }: { where: { userId: string; wallId?: string } }) =>
        state.cabinets.filter(
          (c) => c.userId === where.userId && (!where.wallId || c.wallId === where.wallId)
        )
      ),
      findFirst: vi.fn(async ({ where }: { where: { id: string; userId: string } }) =>
        state.cabinets.find((c) => c.id === where.id && c.userId === where.userId) ?? null
      ),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const c = state.cabinets.find((x) => x.id === where.id)!;
        const { revision, ...rest } = data;
        Object.assign(c, rest);
        if (revision && typeof revision === "object" && "increment" in revision) {
          c.revision = (c.revision as number) + 1;
        }
        return c;
      }),
    },
    wine: {
      findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
        state.wines.filter((w) => {
          if (where.userId && w.userId !== where.userId) return false;
          if (typeof where.id === "string" && w.id !== where.id) return false;
          if (typeof where.cabinetId === "string" && w.cabinetId !== where.cabinetId) return false;
          if (where.cabinetId && typeof where.cabinetId === "object" && "not" in where.cabinetId) {
            if (w.cabinetId == null) return false;
          }
          if (where.name && typeof where.name === "object" && "equals" in where.name) {
            const eq = (where.name as { equals: string }).equals.toLowerCase();
            if (String(w.name).toLowerCase() !== eq) return false;
          }
          if (where.winery && typeof where.winery === "object" && "equals" in where.winery) {
            const eq = (where.winery as { equals: string }).equals.toLowerCase();
            if (String(w.winery).toLowerCase() !== eq) return false;
          }
          if ("vintage" in where && w.vintage !== where.vintage) return false;
          return true;
        })
      ),
      findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
        state.wines.find((w) => {
          if (where.id && typeof where.id === "string" && w.id !== where.id) return false;
          if (where.id && typeof where.id === "object" && "not" in where.id) {
            if (w.id === (where.id as { not: string }).not) return false;
          }
          if (where.userId && w.userId !== where.userId) return false;
          if (where.cabinetId !== undefined && w.cabinetId !== where.cabinetId) return false;
          if (where.row !== undefined && w.row !== where.row) return false;
          if (where.col !== undefined && w.col !== where.col) return false;
          if (where.depth !== undefined && w.depth !== where.depth) return false;
          return true;
        }) ?? null
      ),
      count: vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
        state.wines.filter(
          (w) =>
            w.userId === where.userId &&
            w.cabinetId === where.cabinetId &&
            w.row === where.row
        ).length
      ),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        if (state.failNextWineCreate) {
          state.failNextWineCreate = false;
          throw new Error("Simulated DB failure on wine.create");
        }
        const now = new Date();
        const w = {
          id: nextId("wine"),
          barcode: "",
          winery: "",
          region: "",
          country: "",
          grapeVariety: "",
          userRating: null,
          price: null,
          retailPrice: null,
          retailPriceUpdatedAt: null,
          purchaseDate: "",
          drinkBy: "",
          imageUrl: "",
          notes: "",
          description: "",
          foodPairings: "",
          alcohol: "",
          tastingNotes: null,
          aiRatings: null,
          aiEnrichedAt: null,
          disposition: "",
          drinkWindow: "",
          tags: [],
          sparkling: false,
          bottleSize: "standard",
          cabinetId: null,
          row: null,
          col: null,
          depth: 0,
          orientation: null,
          addedAt: now,
          updatedAt: now,
          ...data,
        };
        state.wines.push(w);
        return w;
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const w = state.wines.find((x) => x.id === where.id)!;
        const prevMs = w.updatedAt instanceof Date ? w.updatedAt.getTime() : 0;
        const nextMs = Math.max(Date.now(), prevMs + 1);
        Object.assign(w, data, { updatedAt: new Date(nextMs) });
        return w;
      }),
      updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        let count = 0;
        for (const w of state.wines) {
          if (where.userId && w.userId !== where.userId) continue;
          if (where.id && typeof where.id === "object" && "not" in where.id) {
            if (w.id === (where.id as { not: string }).not) continue;
          }
          if (where.name && typeof where.name === "object" && "equals" in where.name) {
            if (String(w.name).toLowerCase() !== String((where.name as { equals: string }).equals).toLowerCase()) {
              continue;
            }
          }
          if (where.winery && typeof where.winery === "object" && "equals" in where.winery) {
            if (String(w.winery).toLowerCase() !== String((where.winery as { equals: string }).equals).toLowerCase()) {
              continue;
            }
          }
          if ("vintage" in where && w.vintage !== where.vintage) continue;
          Object.assign(w, data, { updatedAt: new Date() });
          count++;
        }
        return { count };
      }),
      delete: vi.fn(async ({ where }: { where: { id: string } }) => {
        state.wines = state.wines.filter((x) => x.id !== where.id);
        return {};
      }),
      deleteMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        const before = state.wines.length;
        state.wines = state.wines.filter((w) => {
          const match =
            (where.id === undefined || w.id === where.id) &&
            (where.userId === undefined || w.userId === where.userId) &&
            (where.cabinetId === undefined || w.cabinetId === where.cabinetId) &&
            (where.row === undefined || w.row === where.row) &&
            (where.col === undefined || w.col === where.col) &&
            (where.depth === undefined || w.depth === where.depth);
          return !match;
        });
        return { count: before - state.wines.length };
      }),
    },
    wineHistory: {
      findMany: vi.fn(async ({ where, take }: { where?: Record<string, unknown>; take?: number }) => {
        const matched = state.history
          .filter((h) => !where || matchesHistoryClause(h, where))
          .slice()
          .sort((a, b) => {
            const ta = (a.removedAt as Date).getTime();
            const tb = (b.removedAt as Date).getTime();
            if (tb !== ta) return tb - ta;
            return String(b.id).localeCompare(String(a.id));
          });
        return typeof take === "number" ? matched.slice(0, take) : matched;
      }),
      findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
        state.history.find((h) => matchesHistoryClause(h, where)) ?? null
      ),
      count: vi.fn(async ({ where }: { where?: Record<string, unknown> }) =>
        state.history.filter((h) => !where || matchesHistoryClause(h, where)).length
      ),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const h = {
          id: nextId("hist"),
          removedAt: new Date(),
          consumeRating: null,
          consumeNotes: "",
          rating: null,
          description: "",
          foodPairings: "",
          alcohol: "",
          disposition: "",
          drinkWindow: "",
          sparkling: null,
          bottleSize: null,
          notes: null,
          wasPlaced: null,
          cabinetId: null,
          row: null,
          col: null,
          depth: null,
          orientation: null,
          ...data,
        };
        state.history.push(h);
        return h;
      }),
      delete: vi.fn(async ({ where }: { where: { id: string } }) => {
        const before = state.history.length;
        state.history = state.history.filter((h) => h.id !== where.id);
        if (state.history.length === before) {
          throw Object.assign(new Error("Not found"), { code: "P2025" });
        }
        return {};
      }),
      deleteMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        const before = state.history.length;
        state.history = state.history.filter((h) => !matchesHistoryClause(h, where));
        return { count: before - state.history.length };
      }),
    },
    $transaction: vi.fn(async (arg: unknown) => {
      if (typeof arg === "function") {
        // Serialize interactive mock transactions like Postgres row locks so
        // concurrent rollback of tx2 cannot clobber tx1's committed state.
        const run = async () => {
          const snapWines = state.wines.map((w) => ({ ...w }));
          const snapHistory = state.history.map((h) => ({ ...h }));
          const snapIdem = new Map(state.idempotency);
          try {
            return await arg(db);
          } catch (err) {
            state.wines = snapWines;
            state.history = snapHistory;
            state.idempotency = snapIdem;
            throw err;
          }
        };
        const resultPromise = state.txQueue.then(run, run);
        state.txQueue = resultPromise.then(
          () => undefined,
          () => undefined
        );
        return resultPromise;
      }
      return Promise.all(arg as Promise<unknown>[]);
    }),
  };
  return { prisma: db };
});

import { POST as mcpPost } from "@/app/api/mcp/route";

function registerKey(token: string, userId: string, scopes: string[], mcpEnabled: boolean) {
  const hash = createHash("sha256").update(token).digest("hex");
  state.keys.set(hash, {
    id: nextId("key"),
    userId,
    keyHash: hash,
    scopes,
    mcpEnabled,
    expiresAt: null,
    user: { id: userId, email: "owner@localhost", tier: "PREMIUM" },
  });
}

async function rpc(token: string | null, method: string, params?: Record<string, unknown>, extraHeaders?: Record<string, string>) {
  const res = await mcpPost(
    new NextRequest("http://localhost/api/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(extraHeaders ?? {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
    })
  );
  return { status: res.status, headers: res.headers, body: await res.json() };
}

beforeEach(() => {
  state.walls = [
    {
      id: "wall_1",
      userId: "u1",
      name: "Main Fridge",
      location: "Home",
      sortOrder: 0,
      layoutMode: "vertical",
      zones: [{ id: "z_lo", name: "Lower", targetTemp: 18, tempUnit: "C", sortOrder: 0 }],
      revision: 1,
    },
  ];
  state.cabinets = [
    {
      id: "sec_1",
      userId: "u1",
      wallId: "wall_1",
      zoneId: "z_lo",
      name: "Lower 1–3",
      rows: 3,
      cols: 6,
      depth: 1,
      storageRows: [],
      rowSizes: [{ row: 2, maxSize: "magnum" }],
      rowConfigs: [
        { row: 0, label: "Spain", interleaved: true, leftOrientation: "base" },
        { row: 1, label: "Bordeaux" },
        { row: 2, label: "Magnums" },
      ],
      sortOrder: 0,
      revision: 1,
    },
  ];
  state.wines = [
    {
      id: "b_rioja_std",
      userId: "u1",
      name: "Viña Tondonia Reserva",
      winery: "López de Heredia",
      vintage: 2019,
      type: "red",
      sparkling: false,
      bottleSize: "standard",
      region: "Rioja",
      country: "Spain",
      grapeVariety: "Tempranillo",
      userRating: 4.5,
      disposition: "H",
      drinkWindow: "2026-2035",
      notes: "",
      tags: [],
      cabinetId: "sec_1",
      row: 0,
      col: 3, // position 4 -> neck facing door (B,N,B,N)
      depth: 0,
      orientation: null,
      price: 45,
      retailPrice: 55,
      retailPriceUpdatedAt: null,
      imageUrl: "",
      description: "",
      foodPairings: "",
      alcohol: "13.5%",
      aiRatings: null,
      addedAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z"),
    },
    {
      id: "b_rioja_mag",
      userId: "u1",
      name: "Viña Tondonia Reserva",
      winery: "López de Heredia",
      vintage: 2019,
      type: "red",
      sparkling: false,
      bottleSize: "magnum",
      region: "Rioja",
      country: "Spain",
      grapeVariety: "Tempranillo",
      userRating: 4.5,
      disposition: "H",
      drinkWindow: "2028-2040",
      notes: "",
      tags: [],
      cabinetId: "sec_1",
      row: 2,
      col: 0,
      depth: 0,
      orientation: null,
      price: 110,
      retailPrice: 130,
      retailPriceUpdatedAt: null,
      imageUrl: "",
      description: "",
      foodPairings: "",
      alcohol: "13.5%",
      aiRatings: null,
      addedAt: new Date("2026-01-02T00:00:00Z"),
      updatedAt: new Date("2026-01-02T00:00:00Z"),
    },
    {
      id: "b_italian_on_spain",
      userId: "u1",
      name: "Barolo",
      winery: "Giacomo Conterno",
      vintage: 2018,
      type: "red",
      sparkling: false,
      bottleSize: "standard",
      region: "Piedmont",
      country: "Italy",
      grapeVariety: "Nebbiolo",
      userRating: null,
      disposition: "H",
      drinkWindow: "",
      notes: "",
      tags: [],
      cabinetId: "sec_1",
      row: 0,
      col: 0,
      depth: 0,
      orientation: null,
      price: null,
      retailPrice: null,
      retailPriceUpdatedAt: null,
      imageUrl: "",
      description: "",
      foodPairings: "",
      alcohol: "",
      aiRatings: null,
      addedAt: new Date("2026-01-03T00:00:00Z"),
      updatedAt: new Date("2026-01-03T00:00:00Z"),
    },
  ];
  state.history = [];
  state.idempotency.clear();
  state.keys.clear();
  state.idSeq = 1;
  state.failNextWineCreate = false;

  registerKey("cd_rest_only", "u1", ["read", "inventory:write"], false);
  registerKey("cd_mcp_ro", "u1", ["read"], true);
  registerKey("cd_mcp_inv", "u1", ["read", "inventory:write"], true);
  registerKey("cd_mcp_full", "u1", ["read", "inventory:write", "layout:write"], true);
  registerKey("cd_mcp_u2", "u2", ["read", "inventory:write"], true);
});

describe("Native MCP Server (Issue #2)", () => {
  it("enforces opt-in MCP auth, Origin validation, and negotiates latest protocol version", async () => {
    const anon = await rpc(null, "initialize", { protocolVersion: "2026-07-28" });
    expect(anon.status).toBe(401);

    const restKeyDenied = await rpc("cd_rest_only", "initialize", { protocolVersion: "2026-07-28" });
    expect(restKeyDenied.status).toBe(403);

    const badOrigin = await rpc("cd_mcp_ro", "initialize", { protocolVersion: "2026-07-28" }, { Origin: "https://evil.example" });
    expect(badOrigin.status).toBe(403);

    const init = await rpc("cd_mcp_ro", "initialize", { protocolVersion: "2026-07-28" });
    expect(init.status).toBe(200);
    expect(init.body.result.protocolVersion).toBe("2026-07-28");
    expect(init.headers.get("MCP-Protocol-Version")).toBe("2026-07-28");
  });

  it("distinguishes wine origin from shelf label and returns bottle-level locations with orientation", async () => {
    const fromSpain = await rpc("cd_mcp_ro", "tools/call", {
      name: "cellar_find_bottles",
      arguments: { originCountry: "Spain" },
    });
    const spainBottles = fromSpain.body.result.structuredContent.bottles;
    expect(spainBottles).toHaveLength(2);
    const std = spainBottles.find((b: { bottleId: string }) => b.bottleId === "b_rioja_std");
    expect(std.location.fullText).toContain("shelf 1 (Spain)");
    expect(std.location.fullText).toContain("position 4");
    expect(std.location.fullText).toContain("neck facing the door");

    const onSpainShelf = await rpc("cd_mcp_ro", "tools/call", {
      name: "cellar_find_bottles",
      arguments: { shelfLabel: "Spain" },
    });
    const shelfIds = onSpainShelf.body.result.structuredContent.bottles.map(
      (b: { bottleId: string }) => b.bottleId
    );
    expect(shelfIds).toContain("b_italian_on_spain");
    expect(shelfIds).toContain("b_rioja_std");
    expect(shelfIds).not.toContain("b_rioja_mag");
  });

  it("blocks inventory and layout writes on read-only grant, and blocks layout edits without layout:write", async () => {
    const listRo = await rpc("cd_mcp_ro", "tools/list");
    const roNames = listRo.body.result.tools.map((t: { name: string }) => t.name);
    expect(roNames).toContain("cellar_find_bottles");
    expect(roNames).not.toContain("cellar_consume_bottle");
    expect(roNames).not.toContain("cellar_update_section");

    const deniedConsume = await rpc("cd_mcp_ro", "tools/call", {
      name: "cellar_consume_bottle",
      arguments: { bottleId: "b_rioja_std" },
    });
    expect(deniedConsume.body.result.isError).toBe(true);
    expect(state.wines).toHaveLength(3);

    const deniedLayout = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_update_section",
      arguments: { sectionId: "sec_1", shelves: [{ rowIndex: 1, label: "Rhône" }] },
    });
    expect(deniedLayout.body.result.isError).toBe(true);
  });

  it("only offers magnum-compatible shelves in cellar_find_space", async () => {
    const res = await rpc("cd_mcp_ro", "tools/call", {
      name: "cellar_find_space",
      arguments: { bottleSize: "magnum" },
    });
    const spaces = res.body.result.structuredContent.spaces;
    expect(spaces).toHaveLength(1);
    expect(spaces[0].rowIndex).toBe(2);
    expect(spaces[0].fit).toBe("confirmed");
  });

  it("stores into free slot, rejects occupied slot with real alternatives, moves safely, and consumes only the chosen bottle", async () => {
    // Occupied slot returns real alternatives without mutating
    const occupied = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_store_bottle",
      arguments: {
        name: "New Syrah",
        cabinetId: "sec_1",
        row: 0,
        col: 3,
      },
    });
    expect(occupied.body.result.isError).toBe(true);
    expect(occupied.body.result.structuredContent.code).toBe("SLOT_OCCUPIED");
    expect(occupied.body.result.structuredContent.alternatives.length).toBeGreaterThan(0);

    // Move standard Rioja to shelf 2 pos 2 (row 1, col 1)
    const moveRes = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_move_bottle",
      arguments: {
        bottleId: "b_rioja_std",
        cabinetId: "sec_1",
        row: 1,
        col: 1,
      },
    });
    expect(moveRes.body.result.isError).toBeFalsy();
    expect(moveRes.body.result.structuredContent.newLocation.shortText).toContain("Bordeaux");

    // Consume ONLY the 750ml bottle, leaving the magnum intact + recording history once
    const consumeRes = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_consume_bottle",
      arguments: {
        bottleId: "b_rioja_std",
        reason: "drank",
        idempotencyKey: "drink-1",
      },
    });
    expect(consumeRes.body.result.isError).toBeFalsy();
    expect(state.history).toHaveLength(1);
    expect(state.wines.some((w) => w.id === "b_rioja_std")).toBe(false);
    expect(state.wines.some((w) => w.id === "b_rioja_mag")).toBe(true);

    // Retrying with same idempotencyKey does NOT create a second history record
    const retryConsume = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_consume_bottle",
      arguments: {
        bottleId: "b_rioja_std",
        reason: "drank",
        idempotencyKey: "drink-1",
      },
    });
    expect(retryConsume.body.result.structuredContent.replayed).toBe(true);
    expect(state.history).toHaveLength(1);
  });

  it("rejects malformed dryRun strings, unknown keys, incomplete locations, idempotency payload mismatch, and consume depth mismatch (#7, #10, #23)", async () => {
    // #7: string dryRun must be rejected before any write
    const badDryRun = await rpc("cd_mcp_full", "tools/call", {
      name: "cellar_update_section",
      arguments: { sectionId: "sec_1", name: "Oops", dryRun: "true" },
    });
    expect(badDryRun.body.result.isError).toBe(true);
    expect(badDryRun.body.result.structuredContent.code).toBe("INVALID_ARGUMENTS");
    expect(state.cabinets[0].name).toBe("Lower 1–3");

    // #7: unknown parameter sectionId instead of cabinetId must be rejected
    const unknownKey = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_store_bottle",
      arguments: { name: "Test Cab", sectionId: "sec_1", row: 1, col: 0 },
    });
    expect(unknownKey.body.result.isError).toBe(true);
    expect(unknownKey.body.result.structuredContent.code).toBe("INVALID_ARGUMENTS");
    expect(state.wines).toHaveLength(3);

    // #7: row/col without cabinetId must be rejected instead of silently unplaced
    const missingCab = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_store_bottle",
      arguments: { name: "Test Cab", row: 1, col: 0 },
    });
    expect(missingCab.body.result.isError).toBe(true);
    expect(missingCab.body.result.structuredContent.code).toBe("INVALID_ARGUMENTS");
    expect(state.wines).toHaveLength(3);

    // #10: reusing an idempotencyKey with a different payload returns IDEMPOTENCY_CONFLICT
    const firstStore = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_store_bottle",
      arguments: { name: "First Wine", idempotencyKey: "store-k1" },
    });
    expect(firstStore.body.result.isError).toBeFalsy();
    const mismatchStore = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_store_bottle",
      arguments: { name: "Different Wine", idempotencyKey: "store-k1" },
    });
    expect(mismatchStore.body.result.isError).toBe(true);
    expect(mismatchStore.body.result.structuredContent.code).toBe("IDEMPOTENCY_CONFLICT");

    // #7: unknown key inside nested shelf patch (colz instead of cols) must reject the whole patch
    const badShelfPatch = await rpc("cd_mcp_full", "tools/call", {
      name: "cellar_update_section",
      arguments: {
        sectionId: "sec_1",
        shelves: [{ rowIndex: 0, label: "Must Not Apply", colz: 8 }],
      },
    });
    expect(badShelfPatch.body.result.isError).toBe(true);
    expect(badShelfPatch.body.result.structuredContent.code).toBe("INVALID_ARGUMENTS");

    // #23: consume rejects expectedCurrentLocation.depth mismatch without deleting or writing history
    const staleDepth = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_consume_bottle",
      arguments: {
        bottleId: "b_rioja_std",
        expectedCurrentLocation: { cabinetId: "sec_1", row: 0, col: 3, depth: 1 },
      },
    });
    expect(staleDepth.body.result.isError).toBe(true);
    expect(staleDepth.body.result.structuredContent.code).toBe("STALE_STATE");
    expect(state.wines.some((w) => w.id === "b_rioja_std")).toBe(true);
    expect(state.history).toHaveLength(0);
  });

  it("#26: ranks drinking windows by earliest end year before limiting, separates past-peak, distinguishes fallback vs missing/invalid, and manages retailPrice separately", async () => {
    // Seed a focused set of bottles with NO price data to verify drinking advice works without prices
    state.wines = [
      {
        id: "w_long",
        userId: "u1",
        name: "Long Window Red",
        winery: "Estate A",
        vintage: 2020,
        type: "red",
        sparkling: false,
        bottleSize: "standard",
        region: "Bordeaux",
        country: "France",
        grapeVariety: "Cabernet Sauvignon",
        userRating: null,
        price: null,
        retailPrice: null,
        retailPriceUpdatedAt: null,
        disposition: "",
        drinkWindow: "2028-2035",
        notes: "",
        tags: [],
        cabinetId: "sec_1",
        row: 1,
        col: 0,
        depth: 0,
        orientation: null,
        addedAt: new Date("2026-05-01T00:00:00Z"),
        updatedAt: new Date("2026-05-01T00:00:00Z"),
      },
      {
        id: "w_final_yr",
        userId: "u1",
        name: "Final Year Red",
        winery: "Estate B",
        vintage: 2016,
        type: "red",
        sparkling: false,
        bottleSize: "standard",
        region: "Rioja",
        country: "Spain",
        grapeVariety: "Tempranillo",
        userRating: null,
        price: null,
        retailPrice: null,
        retailPriceUpdatedAt: null,
        disposition: "H", // stale disposition — window must win
        drinkWindow: "2025-2028",
        notes: "",
        tags: [],
        cabinetId: "sec_1",
        row: 0,
        col: 1,
        depth: 0,
        orientation: null,
        addedAt: new Date("2026-01-01T00:00:00Z"), // older addedAt, must still rank first by window_end!
        updatedAt: new Date("2026-01-01T00:00:00Z"),
      },
      {
        id: "w_single_yr",
        userId: "u1",
        name: "Single Year Red",
        winery: "Estate C",
        vintage: 2022,
        type: "red",
        sparkling: false,
        bottleSize: "standard",
        region: "Napa",
        country: "USA",
        grapeVariety: "Merlot",
        userRating: null,
        price: null,
        retailPrice: null,
        retailPriceUpdatedAt: null,
        disposition: "",
        drinkWindow: "2028",
        notes: "",
        tags: [],
        cabinetId: null,
        row: null,
        col: null,
        depth: 0,
        orientation: null,
        addedAt: new Date("2026-02-01T00:00:00Z"),
        updatedAt: new Date("2026-02-01T00:00:00Z"),
      },
      {
        id: "w_past",
        userId: "u1",
        name: "Past Peak Red",
        winery: "Estate D",
        vintage: 2012,
        type: "red",
        sparkling: false,
        bottleSize: "magnum",
        region: "Piedmont",
        country: "Italy",
        grapeVariety: "Nebbiolo",
        userRating: null,
        price: null,
        retailPrice: null,
        retailPriceUpdatedAt: null,
        disposition: "D",
        drinkWindow: "2025-2027",
        notes: "",
        tags: [],
        cabinetId: "sec_1",
        row: 2,
        col: 0,
        depth: 0,
        orientation: null,
        addedAt: new Date("2026-03-01T00:00:00Z"),
        updatedAt: new Date("2026-03-01T00:00:00Z"),
      },
      {
        id: "w_hold_window",
        userId: "u1",
        name: "Known Hold Window",
        winery: "Estate E",
        vintage: 2021,
        type: "red",
        sparkling: false,
        bottleSize: "standard",
        region: "Bordeaux",
        country: "France",
        grapeVariety: "Merlot",
        userRating: null,
        price: null,
        retailPrice: null,
        retailPriceUpdatedAt: null,
        disposition: "",
        drinkWindow: "2032-2042",
        notes: "",
        tags: [],
        cabinetId: "sec_1",
        row: 1,
        col: 1,
        depth: 0,
        orientation: null,
        addedAt: new Date("2026-04-01T00:00:00Z"),
        updatedAt: new Date("2026-04-01T00:00:00Z"),
      },
      {
        id: "w_hold_fallback",
        userId: "u1",
        name: "Fallback Hold Only",
        winery: "Estate F",
        vintage: 2021,
        type: "red",
        sparkling: false,
        bottleSize: "standard",
        region: "Bordeaux",
        country: "France",
        grapeVariety: "Merlot",
        userRating: null,
        price: null,
        retailPrice: null,
        retailPriceUpdatedAt: null,
        disposition: "H",
        drinkWindow: "",
        notes: "",
        tags: [],
        cabinetId: null,
        row: null,
        col: null,
        depth: 0,
        orientation: null,
        addedAt: new Date("2026-04-02T00:00:00Z"),
        updatedAt: new Date("2026-04-02T00:00:00Z"),
      },
      {
        id: "w_missing",
        userId: "u1",
        name: "No Window No Disp",
        winery: "Estate G",
        vintage: 2020,
        type: "red",
        sparkling: false,
        bottleSize: "standard",
        region: "Bordeaux",
        country: "France",
        grapeVariety: "Merlot",
        userRating: null,
        price: null,
        retailPrice: null,
        retailPriceUpdatedAt: null,
        disposition: "",
        drinkWindow: "",
        notes: "",
        tags: [],
        cabinetId: null,
        row: null,
        col: null,
        depth: 0,
        orientation: null,
        addedAt: new Date("2026-04-03T00:00:00Z"),
        updatedAt: new Date("2026-04-03T00:00:00Z"),
      },
      {
        id: "w_invalid",
        userId: "u1",
        name: "Corrupt Window",
        winery: "Estate H",
        vintage: 2020,
        type: "red",
        sparkling: false,
        bottleSize: "standard",
        region: "Bordeaux",
        country: "France",
        grapeVariety: "Merlot",
        userRating: null,
        price: null,
        retailPrice: null,
        retailPriceUpdatedAt: null,
        disposition: "",
        drinkWindow: "2030-2025",
        notes: "",
        tags: [],
        cabinetId: null,
        row: null,
        col: null,
        depth: 0,
        orientation: null,
        addedAt: new Date("2026-04-04T00:00:00Z"),
        updatedAt: new Date("2026-04-04T00:00:00Z"),
      },
    ];

    // 2028 query: 2025-2028 (final year) ranks ahead of 2028-2035 (first year); single-year 2028 is drink-now; 2025-2027 excluded (past-peak)
    const drinkNow2028 = await rpc("cd_mcp_ro", "tools/call", {
      name: "cellar_find_bottles",
      arguments: { type: "red", readiness: "drink-now", assessmentYear: 2028 },
    });
    expect(drinkNow2028.body.result.isError).toBeFalsy();
    const dnBottles = drinkNow2028.body.result.structuredContent.bottles;
    expect(dnBottles.map((b: { bottleId: string }) => b.bottleId)).toEqual([
      "w_final_yr",
      "w_single_yr",
      "w_long",
    ]);
    expect(dnBottles[0]).toMatchObject({
      bottleId: "w_final_yr",
      drinkWindow: "2025-2028",
      drinkWindowStart: 2025,
      drinkWindowEnd: 2028,
      assessmentYear: 2028,
      readiness: "drink-now",
      readinessSource: "window",
      windowStatus: "valid",
    });

    // Limit=1 must still return the most urgent bottle (sorted BEFORE limiting)
    const urgentOne = await rpc("cd_mcp_ro", "tools/call", {
      name: "cellar_find_bottles",
      arguments: { type: "red", readiness: "drink-now", assessmentYear: 2028, limit: 1 },
    });
    expect(urgentOne.body.result.structuredContent.bottles).toHaveLength(1);
    expect(urgentOne.body.result.structuredContent.bottles[0].bottleId).toBe("w_final_yr");

    // Combine readiness + maxEndYear + location filter
    const placedEnding2028 = await rpc("cd_mcp_ro", "tools/call", {
      name: "cellar_find_bottles",
      arguments: {
        type: "red",
        readiness: "drink-now",
        maxEndYear: 2028,
        placed: true,
        shelfLabel: "Spain",
        assessmentYear: 2028,
      },
    });
    expect(
      placedEnding2028.body.result.structuredContent.bottles.map((b: { bottleId: string }) => b.bottleId)
    ).toEqual(["w_final_yr"]);

    // Past-peak is separately selectable
    const pastPeak = await rpc("cd_mcp_ro", "tools/call", {
      name: "cellar_find_bottles",
      arguments: { readiness: "past-peak", assessmentYear: 2028 },
    });
    expect(
      pastPeak.body.result.structuredContent.bottles.map((b: { bottleId: string }) => b.bottleId)
    ).toEqual(["w_past"]);

    // Missing and invalid windows are "unknown", NOT conflated with "hold"
    const unknowns = await rpc("cd_mcp_ro", "tools/call", {
      name: "cellar_find_bottles",
      arguments: { readiness: "unknown", assessmentYear: 2028 },
    });
    const unknownIds = unknowns.body.result.structuredContent.bottles.map(
      (b: { bottleId: string }) => b.bottleId
    );
    expect(unknownIds.sort()).toEqual(["w_invalid", "w_missing"]);
    for (const b of unknowns.body.result.structuredContent.bottles) {
      expect(b.drinkWindowStart).toBeNull();
      expect(b.drinkWindowEnd).toBeNull();
      expect(b.readinessSource).toBe("none");
    }

    // Hold separates window hold from disposition_fallback hold
    const holdsAll = await rpc("cd_mcp_ro", "tools/call", {
      name: "cellar_find_bottles",
      arguments: { readiness: "hold", assessmentYear: 2028 },
    });
    const fbHold = holdsAll.body.result.structuredContent.bottles.find(
      (b: { bottleId: string }) => b.bottleId === "w_hold_fallback"
    );
    expect(fbHold).toMatchObject({
      readiness: "hold",
      readinessSource: "disposition_fallback",
      drinkWindowStart: null,
      drinkWindowEnd: null,
    });
    const holdsWindowOnly = await rpc("cd_mcp_ro", "tools/call", {
      name: "cellar_find_bottles",
      arguments: { readiness: "hold", includeDispositionFallback: false, assessmentYear: 2028 },
    });
    expect(
      holdsWindowOnly.body.result.structuredContent.bottles.map((b: { bottleId: string }) => b.bottleId)
    ).toEqual(["w_hold_window"]);

    // Reject reversed window on write without mutating anything
    const revErr = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_update_bottle",
      arguments: { bottleId: "w_missing", drinkWindow: "2032-2028" },
    });
    expect(revErr.body.result.isError).toBe(true);
    expect(revErr.body.result.structuredContent.code).toBe("INVALID_ARGUMENTS");

    // Set, correct, and clear drinkWindow on selected bottle without touching siblings
    const setWin = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_update_bottle",
      arguments: { bottleId: "w_missing", drinkWindow: "2026–2029" },
    });
    expect(setWin.body.result.isError).toBeFalsy();
    expect(setWin.body.result.structuredContent.bottle.drinkWindow).toBe("2026-2029");
    expect(setWin.body.result.structuredContent.bottle.drinkWindowStart).toBe(2026);
    expect(setWin.body.result.structuredContent.bottle.drinkWindowEnd).toBe(2029);

    const clearWin = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_update_bottle",
      arguments: { bottleId: "w_missing", drinkWindow: null },
    });
    expect(clearWin.body.result.isError).toBeFalsy();
    expect(clearWin.body.result.structuredContent.bottle.drinkWindow).toBe("");

    // retailPrice: independent from purchase price, 0 distinct from null, currency & valuationDate without live quote
    const setPriceAndRetail = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_update_bottle",
      arguments: { bottleId: "w_final_yr", price: 42 },
    });
    expect(setPriceAndRetail.body.result.structuredContent.bottle.price).toBe(42);
    expect(setPriceAndRetail.body.result.structuredContent.bottle.retailPrice).toBeNull();
    expect(setPriceAndRetail.body.result.structuredContent.bottle.valuation).toMatchObject({
      retailPrice: null,
      currency: null,
      valuationDate: null,
      isLiveQuote: false,
    });

    const setRetail = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_update_bottle",
      arguments: { bottleId: "w_final_yr", retailPrice: 0 },
    });
    expect(setRetail.body.result.isError).toBeFalsy();
    expect(setRetail.body.result.structuredContent.bottle.price).toBe(42); // untouched!
    expect(setRetail.body.result.structuredContent.bottle.retailPrice).toBe(0); // 0 distinct from null!
    expect(setRetail.body.result.structuredContent.bottle.valuation.currency).toBe("USD");
    expect(typeof setRetail.body.result.structuredContent.bottle.valuation.valuationDate).toBe("string");
    expect(setRetail.body.result.structuredContent.bottle.valuation.isLiveQuote).toBe(false);
  });

  it("#27: patches one bottle in place with strict validation, stale-edit protection, read-only price inspection, and no sibling merge or history", async () => {
    // Store two copies in different positions at different purchase prices
    const store1 = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_store_bottle",
      arguments: {
        name: "Reserve Syrah",
        winery: "Domaine North",
        vintage: 2019,
        type: "red",
        sparkling: false,
        country: "France",
        region: "Rhône",
        grapeVariety: "Syrah",
        price: 50,
        notes: "Bottle A note",
        cabinetId: "sec_1",
        row: 1,
        col: 0,
      },
    });
    expect(store1.body.result.isError).toBeFalsy();
    const id1 = store1.body.result.structuredContent.bottleId as string;

    const store2 = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_store_bottle",
      arguments: {
        name: "Reserve Syrah",
        winery: "Domaine North",
        vintage: 2019,
        type: "red",
        sparkling: false,
        country: "France",
        region: "Rhône",
        grapeVariety: "Syrah",
        price: 65,
        notes: "Bottle B note",
        cabinetId: "sec_1",
        row: 1,
        col: 1,
        allowDuplicateWine: true,
      },
    });
    expect(store2.body.result.isError).toBeFalsy();
    const id2 = store2.body.result.structuredContent.bottleId as string;

    // Read-only client can inspect current values including purchase price
    const roInspect = await rpc("cd_mcp_ro", "tools/call", {
      name: "cellar_find_bottles",
      arguments: { bottleId: id1 },
    });
    expect(roInspect.body.result.isError).toBeFalsy();
    const b1Before = roInspect.body.result.structuredContent.bottles[0];
    expect(b1Before.price).toBe(50);
    expect(b1Before.notes).toBe("Bottle A note");
    const initialUpdatedAt = b1Before.updatedAt as string;

    // Read-only client cannot patch
    const roPatchDenied = await rpc("cd_mcp_ro", "tools/call", {
      name: "cellar_update_bottle",
      arguments: { bottleId: id1, vintage: 2018 },
    });
    expect(roPatchDenied.body.result.isError).toBe(true);
    expect(roPatchDenied.body.result.structuredContent.code).toBe("PERMISSION_DENIED");

    // Reject unknown field (e.g. placement field row) and invalid values with ZERO partial changes
    const badUnknown = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_update_bottle",
      arguments: { bottleId: id1, vintage: 2018, row: 2 },
    });
    expect(badUnknown.body.result.isError).toBe(true);
    expect(badUnknown.body.result.structuredContent.code).toBe("INVALID_ARGUMENTS");

    const badMixed = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_update_bottle",
      arguments: { bottleId: id1, vintage: 2018, type: "purple" },
    });
    expect(badMixed.body.result.isError).toBe(true);
    expect(badMixed.body.result.structuredContent.code).toBe("INVALID_ARGUMENTS");
    expect(state.wines.find((w) => w.id === id1)?.vintage).toBe(2019); // zero partial change!

    // Correct vintage, price, and clear notes on bottle 1 only
    const wineCountBefore = state.wines.length;
    const patch1 = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_update_bottle",
      arguments: {
        bottleId: id1,
        vintage: 2018,
        price: 58,
        notes: null,
        expectedUpdatedAt: initialUpdatedAt,
      },
    });
    expect(patch1.body.result.isError).toBeFalsy();
    expect(patch1.body.result.structuredContent.changedFields.sort()).toEqual([
      "notes",
      "price",
      "vintage",
    ]);
    expect(patch1.body.result.structuredContent.changes.vintage).toEqual({
      before: 2019,
      after: 2018,
    });
    expect(patch1.body.result.structuredContent.changes.price).toEqual({
      before: 50,
      after: 58,
    });

    // Stale edit using old expectedUpdatedAt is rejected with ZERO partial changes
    const stalePatch = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_update_bottle",
      arguments: {
        bottleId: id1,
        price: 999,
        expectedUpdatedAt: initialUpdatedAt,
      },
    });
    expect(stalePatch.body.result.isError).toBe(true);
    expect(stalePatch.body.result.structuredContent.code).toBe("STALE_STATE");
    expect(state.wines.find((w) => w.id === id1)?.price).toBe(58);

    // Verify both records through MCP: bottle 1 updated & placement preserved; bottle 2 untouched; no history or merge
    const checkBoth = await rpc("cd_mcp_ro", "tools/call", {
      name: "cellar_find_bottles",
      arguments: { name: "Reserve Syrah" },
    });
    const found = checkBoth.body.result.structuredContent.bottles;
    expect(found).toHaveLength(2);
    const f1 = found.find((b: { bottleId: string }) => b.bottleId === id1);
    const f2 = found.find((b: { bottleId: string }) => b.bottleId === id2);
    expect(f1).toMatchObject({ vintage: 2018, price: 58, notes: "", winery: "Domaine North" });
    expect(f1.location).toMatchObject({ cabinetId: "sec_1", rowIndex: 1, position: 1 });
    expect(f2).toMatchObject({ vintage: 2019, price: 65, notes: "Bottle B note" });
    expect(f2.location).toMatchObject({ cabinetId: "sec_1", rowIndex: 1, position: 2 });
    expect(state.wines).toHaveLength(wineCountBefore);
    expect(state.history).toHaveLength(0);

    // Retrying the same correction creates no new bottle or history event, and never merges even if matching bottle 2
    const retrySame = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_update_bottle",
      arguments: { bottleId: id1, vintage: 2018, price: 58, notes: null },
    });
    expect(retrySame.body.result.isError).toBeFalsy();
    expect(retrySame.body.result.structuredContent.changedFields).toEqual([]);
    const matchSibling = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_update_bottle",
      arguments: { bottleId: id1, vintage: 2019, price: 65, notes: "Bottle B note" },
    });
    expect(matchSibling.body.result.isError).toBeFalsy();
    expect(state.wines).toHaveLength(wineCountBefore);
    expect(state.history).toHaveLength(0);
  });

  it("#28: searches consumption history, separates tastings from gifts after stock hits 0, keeps ratings/notes distinct, paginates stably, and enforces tenant isolation", async () => {
    // Store 3 bottles of 2016 Rioja, then consume 2 as drank + 1 as gifted until stock reaches 0
    state.wines = [
      {
        id: "r1",
        userId: "u1",
        name: "Gran Reserva 904",
        winery: "La Rioja Alta",
        vintage: 2016,
        type: "red",
        sparkling: false,
        bottleSize: "standard",
        region: "Rioja",
        country: "Spain",
        grapeVariety: "Tempranillo",
        userRating: 4.0,
        price: 70,
        retailPrice: 85,
        retailPriceUpdatedAt: null,
        imageUrl: "",
        notes: "",
        description: "Classic traditional Rioja description",
        foodPairings: "Roast lamb",
        alcohol: "14%",
        disposition: "D",
        drinkWindow: "2024-2034",
        aiRatings: null,
        tags: [],
        cabinetId: "sec_1",
        row: 0,
        col: 1,
        depth: 0,
        orientation: null,
        addedAt: new Date("2025-01-01T00:00:00Z"),
        updatedAt: new Date("2025-01-01T00:00:00Z"),
      },
      {
        id: "r2",
        userId: "u1",
        name: "Gran Reserva 904",
        winery: "La Rioja Alta",
        vintage: 2016,
        type: "red",
        sparkling: false,
        bottleSize: "standard",
        region: "Rioja",
        country: "Spain",
        grapeVariety: "Tempranillo",
        userRating: null,
        price: 70,
        retailPrice: 85,
        retailPriceUpdatedAt: null,
        imageUrl: "",
        notes: "",
        description: "Classic traditional Rioja description",
        foodPairings: "Roast lamb",
        alcohol: "14%",
        disposition: "D",
        drinkWindow: "2024-2034",
        aiRatings: null,
        tags: [],
        cabinetId: "sec_1",
        row: 0,
        col: 2,
        depth: 0,
        orientation: null,
        addedAt: new Date("2025-01-01T00:00:00Z"),
        updatedAt: new Date("2025-01-01T00:00:00Z"),
      },
      {
        id: "r3",
        userId: "u1",
        name: "Gran Reserva 904",
        winery: "La Rioja Alta",
        vintage: 2016,
        type: "red",
        sparkling: false,
        bottleSize: "standard",
        region: "Rioja",
        country: "Spain",
        grapeVariety: "Tempranillo",
        userRating: 4.0,
        price: 70,
        retailPrice: 85,
        retailPriceUpdatedAt: null,
        imageUrl: "",
        notes: "",
        description: "Classic traditional Rioja description",
        foodPairings: "Roast lamb",
        alcohol: "14%",
        disposition: "D",
        drinkWindow: "2024-2034",
        aiRatings: null,
        tags: [],
        cabinetId: "sec_1",
        row: 0,
        col: 3,
        depth: 0,
        orientation: null,
        addedAt: new Date("2025-01-01T00:00:00Z"),
        updatedAt: new Date("2025-01-01T00:00:00Z"),
      },
    ];

    const c1 = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_consume_bottle",
      arguments: { bottleId: "r1", reason: "drank", rating: 4.7, notes: "Silky cedar and dill" },
    });
    const h1 = c1.body.result.structuredContent.historyId as string;
    const c2 = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_consume_bottle",
      arguments: { bottleId: "r2", reason: "gifted", notes: "Brought to Alex's dinner" },
    });
    const h2 = c2.body.result.structuredContent.historyId as string;
    const c3 = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_consume_bottle",
      arguments: { bottleId: "r3", reason: "drank", notes: "Even better after 2h decant" },
    });
    const h3 = c3.body.result.structuredContent.historyId as string;

    // Assign deterministic timestamps (including two identical timestamps to test stable cursor pagination)
    state.history.find((h) => h.id === h1)!.removedAt = new Date("2026-01-10T20:00:00Z");
    state.history.find((h) => h.id === h2)!.removedAt = new Date("2026-02-15T19:00:00Z");
    state.history.find((h) => h.id === h3)!.removedAt = new Date("2026-02-15T19:00:00Z");

    // Stock is now zero
    expect(state.wines).toHaveLength(0);

    // Drank-only query returns exact two tastings, newest first, distinct ratings/notes, missing ratings as null (never 0)
    const drankOnly = await rpc("cd_mcp_ro", "tools/call", {
      name: "cellar_find_history",
      arguments: { winery: "La Rioja Alta", vintage: 2016, reason: "drank" },
    });
    expect(drankOnly.body.result.isError).toBeFalsy();
    const drankEntries = drankOnly.body.result.structuredContent.entries;
    expect(drankEntries).toHaveLength(2);
    expect(drankEntries.map((e: { historyId: string }) => e.historyId)).toEqual([h3, h1]);
    expect(drankEntries[0]).toMatchObject({
      historyId: h3,
      originalBottleId: "r3",
      reason: "drank",
      consumeRating: null, // missing rating is null, never 0!
      consumeNotes: "Even better after 2h decant",
      wineRating: 4.0,
      description: "Classic traditional Rioja description",
    });
    expect(drankEntries[1]).toMatchObject({
      historyId: h1,
      originalBottleId: "r1",
      reason: "drank",
      consumeRating: 4.7,
      consumeNotes: "Silky cedar and dill",
      wineRating: 4.0,
      description: "Classic traditional Rioja description",
    });

    // Exact lookup by historyId returned from cellar_consume_bottle
    const byId = await rpc("cd_mcp_ro", "tools/call", {
      name: "cellar_find_history",
      arguments: { historyId: h2 },
    });
    expect(byId.body.result.structuredContent.entry).toMatchObject({
      historyId: h2,
      reason: "gifted",
      consumeRating: null,
      wineRating: null,
      consumeNotes: "Brought to Alex's dinner",
    });

    // Stable cursor pagination across identical removedAt timestamps (page size 1 -> 3 distinct pages)
    const p1 = await rpc("cd_mcp_ro", "tools/call", {
      name: "cellar_find_history",
      arguments: { limit: 1 },
    });
    expect(p1.body.result.structuredContent.hasMore).toBe(true);
    const p2 = await rpc("cd_mcp_ro", "tools/call", {
      name: "cellar_find_history",
      arguments: { limit: 1, cursor: p1.body.result.structuredContent.nextCursor },
    });
    expect(p2.body.result.structuredContent.hasMore).toBe(true);
    const p3 = await rpc("cd_mcp_ro", "tools/call", {
      name: "cellar_find_history",
      arguments: { limit: 1, cursor: p2.body.result.structuredContent.nextCursor },
    });
    expect(p3.body.result.structuredContent.hasMore).toBe(false);
    expect(p3.body.result.structuredContent.nextCursor).toBeNull();
    const pagedIds = [
      p1.body.result.structuredContent.entries[0].historyId,
      p2.body.result.structuredContent.entries[0].historyId,
      p3.body.result.structuredContent.entries[0].historyId,
    ];
    expect(new Set(pagedIds).size).toBe(3);

    // Date range boundaries (inclusive UTC) and validation
    const janOnly = await rpc("cd_mcp_ro", "tools/call", {
      name: "cellar_find_history",
      arguments: { removedAfter: "2026-01-10", removedBefore: "2026-01-10" },
    });
    expect(
      janOnly.body.result.structuredContent.entries.map((e: { historyId: string }) => e.historyId)
    ).toEqual([h1]);

    const badDate = await rpc("cd_mcp_ro", "tools/call", {
      name: "cellar_find_history",
      arguments: { removedAfter: "2026-02-30" },
    });
    expect(badDate.body.result.isError).toBe(true);

    // Cross-user isolation & zero side effects
    const otherUser = await rpc("cd_mcp_u2", "tools/call", {
      name: "cellar_find_history",
      arguments: { historyId: h1 },
    });
    expect(otherUser.body.result.structuredContent.entries).toHaveLength(0);
    expect(state.wines).toHaveLength(0);
    expect(state.history).toHaveLength(3);
  });

  it("#29: restores one exact history entry atomically, handles occupied slot, legacy snapshot missing fields, failed restore rollback, idempotency, and concurrent attempts", async () => {
    // 1. Consume magnum bottle (records size + placement + drinkWindow + prices)
    const consumeMag = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_consume_bottle",
      arguments: { bottleId: "b_rioja_mag", reason: "drank" },
    });
    expect(consumeMag.body.result.isError).toBeFalsy();
    const magHistId = consumeMag.body.result.structuredContent.historyId as string;

    // Read-only key cannot restore; cross-user key cannot restore caller's entry
    const roRestore = await rpc("cd_mcp_ro", "tools/call", {
      name: "cellar_restore_bottle",
      arguments: { historyId: magHistId },
    });
    expect(roRestore.body.result.isError).toBe(true);
    expect(roRestore.body.result.structuredContent.code).toBe("PERMISSION_DENIED");

    const u2Restore = await rpc("cd_mcp_u2", "tools/call", {
      name: "cellar_restore_bottle",
      arguments: { historyId: magHistId },
    });
    expect(u2Restore.body.result.isError).toBe(true);
    expect(u2Restore.body.result.structuredContent.code).toBe("NOT_FOUND");

    // 2. Failed restore (simulated DB error on wine.create) must roll back and NOT lose the history entry
    state.failNextWineCreate = true;
    const failed = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_restore_bottle",
      arguments: { historyId: magHistId, idempotencyKey: "restore-mag-1" },
    });
    expect(failed.body.error).toBeDefined();
    expect(state.history.some((h) => h.id === magHistId)).toBe(true); // history NOT lost!

    // 3. Occupy the former magnum slot (sec_1, row 2, col 0) with another magnum
    const occupantRes = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_store_bottle",
      arguments: {
        name: "Replacement Magnum",
        bottleSize: "magnum",
        cabinetId: "sec_1",
        row: 2,
        col: 0,
      },
    });
    expect(occupantRes.body.result.isError).toBeFalsy();
    const occupantId = occupantRes.body.result.structuredContent.bottleId as string;

    // Restore after failure: slot is now occupied -> restores UNPLACED without displacing occupant, preserves details!
    const restoredOccupied = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_restore_bottle",
      arguments: { historyId: magHistId, idempotencyKey: "restore-mag-1" },
    });
    expect(restoredOccupied.body.result.isError).toBeFalsy();
    const rp = restoredOccupied.body.result.structuredContent;
    expect(rp).toMatchObject({
      restored: true,
      historyId: magHistId,
      bottleSize: "magnum",
      recordedBottleSize: "magnum",
      drinkWindow: "2028-2040",
      price: 110,
      retailPrice: 130,
      placementStatus: "unplaced_original_slot_occupied",
      missingSnapshotFields: [],
    });
    expect(rp.location.placed).toBe(false);
    expect(rp.formerSlotOccupant.id).toBe(occupantId);
    // Occupant is untouched in slot (2,0), history entry is resolved, sibling standard Rioja untouched
    expect(state.wines.find((w) => w.id === occupantId)).toMatchObject({
      cabinetId: "sec_1",
      row: 2,
      col: 0,
    });
    expect(state.history.some((h) => h.id === magHistId)).toBe(false);
    expect(state.wines.some((w) => w.id === "b_rioja_std")).toBe(true);

    // 4. Retry with SAME idempotencyKey returns original result without restoring a second copy
    const countAfterRestore = state.wines.length;
    const replayRestore = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_restore_bottle",
      arguments: { historyId: magHistId, idempotencyKey: "restore-mag-1" },
    });
    expect(replayRestore.body.result.isError).toBeFalsy();
    expect(replayRestore.body.result.structuredContent.replayed).toBe(true);
    expect(replayRestore.body.result.structuredContent.bottleId).toBe(rp.bottleId);
    expect(state.wines).toHaveLength(countAfterRestore);

    // 5. Repeat WITHOUT idempotencyKey fails cleanly without restoring a second copy
    const repeatNoKey = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_restore_bottle",
      arguments: { historyId: magHistId },
    });
    expect(repeatNoKey.body.result.isError).toBe(true);
    expect(state.wines).toHaveLength(countAfterRestore);

    // 6. Older snapshot lacking bottleSize and placement reports missing info and defaults to unplaced
    state.history.push({
      id: "hist_legacy",
      userId: "u1",
      originalId: "old_w1",
      name: "Legacy Claret",
      winery: "Chateau Old",
      vintage: 2015,
      type: "red",
      sparkling: null,
      bottleSize: null,
      region: "Bordeaux",
      country: "France",
      grapeVariety: "Cabernet Sauvignon",
      rating: 4.2,
      consumeRating: 4.5,
      consumeNotes: "Oops wrong bottle",
      notes: null,
      price: 80,
      retailPrice: 120,
      imageUrl: "",
      description: "Aged nicely",
      foodPairings: "",
      alcohol: "13%",
      disposition: "D",
      drinkWindow: "2023-2030",
      aiRatings: null,
      wasPlaced: null,
      cabinetId: null,
      row: null,
      col: null,
      depth: null,
      orientation: null,
      addedAt: new Date("2024-01-01T00:00:00Z"),
      removedAt: new Date("2026-01-01T00:00:00Z"),
      reason: "drank",
    });

    // 7. Two concurrent attempts on hist_legacy without idempotency key -> exactly ONE succeeds
    const [conc1, conc2] = await Promise.all([
      rpc("cd_mcp_inv", "tools/call", {
        name: "cellar_restore_bottle",
        arguments: { historyId: "hist_legacy" },
      }),
      rpc("cd_mcp_inv", "tools/call", {
        name: "cellar_restore_bottle",
        arguments: { historyId: "hist_legacy" },
      }),
    ]);
    const concOk = [conc1, conc2].filter((r) => !r.body.result.isError);
    const concErr = [conc1, conc2].filter((r) => r.body.result.isError);
    expect(concOk).toHaveLength(1);
    expect(concErr).toHaveLength(1);
    const legacyRes = concOk[0].body.result.structuredContent;
    expect(legacyRes).toMatchObject({
      restored: true,
      name: "Legacy Claret",
      recordedBottleSize: null,
      drinkWindow: "2023-2030",
      price: 80,
      retailPrice: 120,
      placementStatus: "unplaced_snapshot_missing",
    });
    expect(legacyRes.missingSnapshotFields.sort()).toEqual(["bottleSize", "placement"]);
    expect(legacyRes.warnings.length).toBeGreaterThanOrEqual(2);
    expect(legacyRes.location.placed).toBe(false);
    expect(state.wines.filter((w) => w.name === "Legacy Claret")).toHaveLength(1);

    // 8. Consuming and immediately restoring when former slot is still FREE puts it back in the exact slot
    const consumeStd = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_consume_bottle",
      arguments: { bottleId: "b_rioja_std", reason: "drank" },
    });
    const stdHistId = consumeStd.body.result.structuredContent.historyId as string;
    const restoreFree = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_restore_bottle",
      arguments: { historyId: stdHistId },
    });
    expect(restoreFree.body.result.isError).toBeFalsy();
    expect(restoreFree.body.result.structuredContent.placementStatus).toBe("restored_to_original_slot");
    expect(restoreFree.body.result.structuredContent.location).toMatchObject({
      placed: true,
      cabinetId: "sec_1",
      rowIndex: 0,
      position: 4,
      depthIndex: 0,
    });
  });

  it("backdated consumption: records past consumedAt date in WineHistory, rejects future/invalid dates, and matches cellar_find_history range", async () => {
    // Reject future date without touching stock or history
    const futureRes = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_consume_bottle",
      arguments: {
        bottleId: "b_rioja_std",
        reason: "drank",
        consumedAt: "2099-01-01",
      },
    });
    expect(futureRes.body.result.isError).toBe(true);
    expect(futureRes.body.result.structuredContent.code).toBe("INVALID_ARGUMENTS");
    expect(state.wines.some((w) => w.id === "b_rioja_std")).toBe(true);
    expect(state.history).toHaveLength(0);

    // Reject invalid calendar date without touching stock
    const badRes = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_consume_bottle",
      arguments: {
        bottleId: "b_rioja_std",
        reason: "drank",
        consumedAt: "2026-02-30",
      },
    });
    expect(badRes.body.result.isError).toBe(true);
    expect(state.wines.some((w) => w.id === "b_rioja_std")).toBe(true);

    // Backdate consumption to a past date
    const backdated = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_consume_bottle",
      arguments: {
        bottleId: "b_rioja_std",
        reason: "drank",
        rating: 4.6,
        notes: "Opened last Friday with steak",
        consumedAt: "2026-12-18",
      },
    });
    expect(backdated.body.result.isError).toBeFalsy();
    const sc = backdated.body.result.structuredContent;
    expect(sc.removedAt).toBe("2026-12-18T12:00:00.000Z");

    // Verify cellar_find_history finds it on that exact backdated UTC day
    const found = await rpc("cd_mcp_ro", "tools/call", {
      name: "cellar_find_history",
      arguments: { removedAfter: "2026-12-18", removedBefore: "2026-12-18", reason: "drank" },
    });
    expect(found.body.result.structuredContent.entries).toHaveLength(1);
    expect(found.body.result.structuredContent.entries[0]).toMatchObject({
      historyId: sc.historyId,
      removedAt: "2026-12-18T12:00:00.000Z",
      consumeRating: 4.6,
      consumeNotes: "Opened last Friday with steak",
    });
  });

  it("stores, inspects, replaces, and clears wine label images via cellar_update_bottle, cellar_store_bottle, and cellar_set_bottle_image", async () => {
    const TINY_PNG_B64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_B64}`;

    // Read-only key cannot call cellar_set_bottle_image and does not see it in tools/list
    const roList = await rpc("cd_mcp_ro", "tools/list");
    expect(roList.body.result.tools.map((t: { name: string }) => t.name)).not.toContain(
      "cellar_set_bottle_image"
    );
    const roDenied = await rpc("cd_mcp_ro", "tools/call", {
      name: "cellar_set_bottle_image",
      arguments: { bottleId: "b_rioja_std", imageDataUrl: TINY_PNG_DATA_URL },
    });
    expect(roDenied.body.result.isError).toBe(true);
    expect(roDenied.body.result.structuredContent.code).toBe("PERMISSION_DENIED");

    // Store two copies of a wine, one with an image at creation time
    const stored1 = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_store_bottle",
      arguments: {
        name: "Châteauneuf-du-Pape",
        winery: "Château de Beaucastel",
        vintage: 2020,
        type: "red",
        imageDataUrl: TINY_PNG_DATA_URL,
      },
    });
    expect(stored1.body.result.isError).toBeFalsy();
    const id1 = stored1.body.result.structuredContent.bottleId as string;
    expect(stored1.body.result.structuredContent.hasImage).toBe(true);
    expect(stored1.body.result.structuredContent.imageUrl).toMatch(
      new RegExp(`^/api/v1/wines/${id1}/image\\?v=`)
    );

    const stored2 = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_store_bottle",
      arguments: {
        name: "Châteauneuf-du-Pape",
        winery: "Château de Beaucastel",
        vintage: 2020,
        type: "red",
        allowDuplicateWine: true,
      },
    });
    expect(stored2.body.result.isError).toBeFalsy();
    const id2 = stored2.body.result.structuredContent.bottleId as string;
    expect(stored2.body.result.structuredContent.hasImage).toBe(false);

    // cellar_find_bottles exposes hasImage and short API ref (never raw base64)
    const found = await rpc("cd_mcp_ro", "tools/call", {
      name: "cellar_find_bottles",
      arguments: { bottleId: id1 },
    });
    const b1 = found.body.result.structuredContent.bottles[0];
    expect(b1.hasImage).toBe(true);
    expect(b1.imageUrl).toMatch(new RegExp(`^/api/v1/wines/${id1}/image\\?v=`));
    expect(b1.imageUrl).not.toContain("data:image/");

    // cellar_update_bottle stores an image inline while editing metadata (single bottle only)
    const patchWithImage = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_update_bottle",
      arguments: {
        bottleId: id2,
        region: "Southern Rhône",
        imageBase64: TINY_PNG_B64,
        imageMimeType: "image/png",
      },
    });
    expect(patchWithImage.body.result.isError).toBeFalsy();
    expect(patchWithImage.body.result.structuredContent.changedFields.sort()).toEqual([
      "imageUrl",
      "region",
    ]);
    expect(patchWithImage.body.result.structuredContent.changes.imageUrl.before).toBe("");
    expect(patchWithImage.body.result.structuredContent.changes.imageUrl.after).toMatch(
      new RegExp(`^/api/v1/wines/${id2}/image\\?v=`)
    );
    expect(patchWithImage.body.result.structuredContent.image).toMatchObject({
      stored: true,
      source: "base64",
      contentType: "image/png",
      width: 1,
      height: 1,
    });
    // Raw data URL is actually persisted in DB for rendering via /api/wine-image/[id]
    expect(String(state.wines.find((w) => w.id === id2)?.imageUrl)).toMatch(
      /^data:image\/png;base64,/
    );

    // Passing invalid SVG alongside a valid metadata edit fails atomically with ZERO partial changes
    const badPatch = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_update_bottle",
      arguments: {
        bottleId: id2,
        notes: "Should not persist",
        imageUrl: "data:image/svg+xml;base64,PHN2Zy8+",
      },
    });
    expect(badPatch.body.result.isError).toBe(true);
    expect(badPatch.body.result.structuredContent.code).toBe("INVALID_IMAGE");
    expect(state.wines.find((w) => w.id === id2)?.notes).toBe("");

    // Round-tripping the bottle's own image ref is a clean no-op
    const ownRef = patchWithImage.body.result.structuredContent.bottle.imageUrl as string;
    const noopRef = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_update_bottle",
      arguments: { bottleId: id2, imageUrl: ownRef },
    });
    expect(noopRef.body.result.isError).toBeFalsy();
    expect(noopRef.body.result.structuredContent.changedFields).toEqual([]);
    expect(String(state.wines.find((w) => w.id === id2)?.imageUrl)).toMatch(
      /^data:image\/png;base64,/
    );

    // cellar_set_bottle_image with applyToMatchingBottles clears BOTH copies atomically
    const clearAll = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_set_bottle_image",
      arguments: {
        bottleId: id1,
        clear: true,
        applyToMatchingBottles: true,
        idempotencyKey: "clear-img-1",
      },
    });
    expect(clearAll.body.result.isError).toBeFalsy();
    expect(clearAll.body.result.structuredContent.hasImage).toBe(false);
    expect(clearAll.body.result.structuredContent.siblingBottlesUpdated).toBe(1);
    expect(state.wines.find((w) => w.id === id1)?.imageUrl).toBe("");
    expect(state.wines.find((w) => w.id === id2)?.imageUrl).toBe("");

    // Idempotent replay of cellar_set_bottle_image
    const replayClear = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_set_bottle_image",
      arguments: {
        bottleId: id1,
        clear: true,
        applyToMatchingBottles: true,
        idempotencyKey: "clear-img-1",
      },
    });
    expect(replayClear.body.result.isError).toBeFalsy();
    expect(replayClear.body.result.structuredContent.replayed).toBe(true);
  });

  it("#30: reads and writes bottle photos and structured wine details across two copies, with single-score merge, explicit clearing, guards, and synthetic cleanup", async () => {
    const TINY_PNG_B64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const TINY_PNG_BYTES = Buffer.from(TINY_PNG_B64, "base64");
    const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_B64}`;
    // Distinct 1x1 blue PNG for verifying photo replacement
    const BLUE_PNG_B64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==";
    const BLUE_PNG_DATA_URL = `data:image/png;base64,${BLUE_PNG_B64}`;

    // 1. tools/list exposes all structured detail fields on cellar_store_bottle and cellar_update_bottle
    const listRes = await rpc("cd_mcp_inv", "tools/list");
    const toolsByName = new Map<string, { inputSchema: { properties: Record<string, unknown> } }>(
      listRes.body.result.tools.map((t: { name: string; inputSchema: { properties: Record<string, unknown> } }) => [t.name, t])
    );
    const expectedDetailFields = [
      "description",
      "foodPairings",
      "alcohol",
      "imageUrl",
      "imageDataUrl",
      "imageBase64",
      "imageMimeType",
      "aiRatings",
      "tastingNotes",
      "purchaseDate",
      "drinkBy",
      "barcode",
      "tags",
    ];
    for (const toolName of ["cellar_store_bottle", "cellar_update_bottle"]) {
      const props = toolsByName.get(toolName)!.inputSchema.properties;
      for (const field of expectedDetailFields) {
        expect(props).toHaveProperty(field);
      }
      // aiEnrichedAt is read-only status, never writable
      expect(props).not.toHaveProperty("aiEnrichedAt");
    }

    // 2. Two copies of the same wine with different private comments, costs, and positions
    // Copy 1: stored at intake with validated HTTPS product image + full structured metadata
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(TINY_PNG_BYTES, {
        status: 200,
        headers: { "Content-Type": "image/png" },
      })
    );
    const storeCopy1 = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_store_bottle",
      arguments: {
        name: "Hermitage La Chapelle",
        winery: "Paul Jaboulet Aîné",
        vintage: 2018,
        type: "red",
        region: "Northern Rhône",
        country: "France",
        grapeVariety: "Syrah",
        price: 185,
        retailPrice: 230,
        notes: "Copy 1 personal comment: bought in Lyon",
        description: "Deep blackberry, smoked meat, black olive, and crushed granite.",
        foodPairings: "Venison loin, pepper-crusted ribeye, aged Comté",
        alcohol: "14.5%",
        aiRatings: { rating_ws: 96, rating_rp: 98, rating_jd: 99, rating_ag: 97 },
        tastingNotes: "Tasted from barrel: intense cassis and graphite.",
        purchaseDate: "2025-11-04",
        drinkBy: "2045",
        drinkWindow: "2026-2045",
        disposition: "H",
        barcode: "00328294012345",
        tags: ["Cellar Favorite", "Rhône Icon"],
        imageUrl: "https://93.184.216.34/la-chapelle-2018.png",
        cabinetId: "sec_1",
        row: 1,
        col: 0,
        idempotencyKey: "store-chapelle-copy1",
      },
    });
    fetchSpy.mockRestore();
    expect(storeCopy1.body.result.isError).toBeFalsy();
    const copy1Id = storeCopy1.body.result.structuredContent.bottleId as string;
    expect(storeCopy1.body.result.structuredContent.aiEnrichedAt).toBeNull();
    expect(storeCopy1.body.result.structuredContent.bottle).toMatchObject({
      bottleId: copy1Id,
      description: "Deep blackberry, smoked meat, black olive, and crushed granite.",
      foodPairings: "Venison loin, pepper-crusted ribeye, aged Comté",
      alcohol: "14.5%",
      aiRatings: { rating_ws: 96, rating_rp: 98, rating_jd: 99, rating_ag: 97 },
      tastingNotes: "Tasted from barrel: intense cassis and graphite.",
      purchaseDate: "2025-11-04",
      drinkBy: "2045",
      drinkWindow: "2026-2045",
      disposition: "H",
      barcode: "00328294012345",
      tags: ["Cellar Favorite", "Rhône Icon"],
      notes: "Copy 1 personal comment: bought in Lyon",
      hasImage: true,
      aiEnrichedAt: null,
    });
    expect(storeCopy1.body.result.structuredContent.imageUrl).toMatch(
      new RegExp(`^/api/v1/wines/${copy1Id}/image\\?v=`)
    );
    expect(storeCopy1.body.result.structuredContent.imageUrl).not.toContain("data:image/");

    // Copy 2: stored with different cost, position, and private comment (and personal userRating set)
    const storeCopy2 = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_store_bottle",
      arguments: {
        name: "Hermitage La Chapelle",
        winery: "Paul Jaboulet Aîné",
        vintage: 2018,
        type: "red",
        region: "Northern Rhône",
        country: "France",
        grapeVariety: "Syrah",
        price: 210,
        retailPrice: 235,
        notes: "Copy 2 personal comment: anniversary bottle",
        drinkWindow: "2027-2048",
        disposition: "H",
        cabinetId: "sec_1",
        row: 1,
        col: 2,
        allowDuplicateWine: true,
      },
    });
    expect(storeCopy2.body.result.isError).toBeFalsy();
    const copy2Id = storeCopy2.body.result.structuredContent.bottleId as string;
    // Set personal userRating directly on Copy 2 to verify critic scores never touch or substitute it
    state.wines.find((w) => w.id === copy2Id)!.userRating = 4.8;
    const copy2InitialRead = await rpc("cd_mcp_ro", "tools/call", {
      name: "cellar_find_bottles",
      arguments: { bottleId: copy2Id },
    });
    const copy2UpdatedAt1 = copy2InitialRead.body.result.structuredContent.bottle.updatedAt as string;

    // Patch Copy 2 with rich metadata + local photo (imageBase64), omitting notes/price/retailPrice/drinkWindow/disposition
    const patchCopy2 = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_update_bottle",
      arguments: {
        bottleId: copy2Id,
        description: "Structured Northern Rhône Syrah with violet, pepper, and dark plum.",
        foodPairings: "Braised beef cheeks, roast duck",
        alcohol: "14.5%",
        aiRatings: { rating_ws: 95, rating_rp: 98 },
        tastingNotes: "Decanted 2h on bottle opening night.",
        purchaseDate: "2026-01-20",
        drinkBy: "2045-12-31",
        barcode: "0000123456789",
        tags: ["Anniversary", "Hold Long"],
        imageBase64: TINY_PNG_B64,
        imageMimeType: "image/png",
        expectedUpdatedAt: copy2UpdatedAt1,
        expectedCurrentLocation: { cabinetId: "sec_1", row: 1, col: 2, depth: 0 },
        idempotencyKey: "patch-chapelle-copy2-v1",
      },
    });
    expect(patchCopy2.body.result.isError).toBeFalsy();
    const copy2UpdatedAt2 = patchCopy2.body.result.structuredContent.updatedAt as string;
    expect(copy2UpdatedAt2).not.toBe(copy2UpdatedAt1);

    // Read both copies back via cellar_find_bottles
    const readBoth = await rpc("cd_mcp_ro", "tools/call", {
      name: "cellar_find_bottles",
      arguments: { name: "Hermitage La Chapelle" },
    });
    expect(readBoth.body.result.structuredContent.bottles).toHaveLength(2);
    const r1 = readBoth.body.result.structuredContent.bottles.find(
      (b: { bottleId: string }) => b.bottleId === copy1Id
    );
    const r2 = readBoth.body.result.structuredContent.bottles.find(
      (b: { bottleId: string }) => b.bottleId === copy2Id
    );
    // Copy 1 is completely untouched by Copy 2's patch
    expect(r1).toMatchObject({
      price: 185,
      notes: "Copy 1 personal comment: bought in Lyon",
      barcode: "00328294012345",
      purchaseDate: "2025-11-04",
      drinkBy: "2045",
      tags: ["Cellar Favorite", "Rhône Icon"],
      aiRatings: { rating_ws: 96, rating_rp: 98, rating_jd: 99, rating_ag: 97 },
      aiEnrichedAt: null,
    });
    expect(r1.location).toMatchObject({ cabinetId: "sec_1", rowIndex: 1, position: 1 });
    // Copy 2 kept omitted personal comments, userRating, prices, drinkWindow, disposition, and position
    expect(r2).toMatchObject({
      price: 210,
      retailPrice: 235,
      userRating: 4.8,
      notes: "Copy 2 personal comment: anniversary bottle",
      description: "Structured Northern Rhône Syrah with violet, pepper, and dark plum.",
      foodPairings: "Braised beef cheeks, roast duck",
      alcohol: "14.5%",
      aiRatings: { rating_ws: 95, rating_rp: 98 },
      tastingNotes: "Decanted 2h on bottle opening night.",
      purchaseDate: "2026-01-20",
      drinkBy: "2045-12-31",
      drinkWindow: "2027-2048",
      disposition: "H",
      barcode: "0000123456789",
      tags: ["Anniversary", "Hold Long"],
      hasImage: true,
      aiEnrichedAt: null,
    });
    expect(r2.imageUrl).toMatch(new RegExp(`^/api/v1/wines/${copy2Id}/image\\?v=`));
    expect(r2.imageUrl).not.toContain("data:image/");
    expect(r2.location).toMatchObject({ cabinetId: "sec_1", rowIndex: 1, position: 3 });
    expect(state.history).toHaveLength(0);

    // 3. Idempotent retry replays without duplicating or appending text
    const wineCountBeforeRetry = state.wines.length;
    const retryCopy2 = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_update_bottle",
      arguments: {
        bottleId: copy2Id,
        description: "Structured Northern Rhône Syrah with violet, pepper, and dark plum.",
        foodPairings: "Braised beef cheeks, roast duck",
        alcohol: "14.5%",
        aiRatings: { rating_ws: 95, rating_rp: 98 },
        tastingNotes: "Decanted 2h on bottle opening night.",
        purchaseDate: "2026-01-20",
        drinkBy: "2045-12-31",
        barcode: "0000123456789",
        tags: ["Anniversary", "Hold Long"],
        imageBase64: TINY_PNG_B64,
        imageMimeType: "image/png",
        expectedUpdatedAt: copy2UpdatedAt1,
        expectedCurrentLocation: { cabinetId: "sec_1", row: 1, col: 2, depth: 0 },
        idempotencyKey: "patch-chapelle-copy2-v1",
      },
    });
    expect(retryCopy2.body.result.isError).toBeFalsy();
    expect(retryCopy2.body.result.structuredContent.replayed).toBe(true);
    expect(state.wines).toHaveLength(wineCountBeforeRetry);
    expect(state.wines.find((w) => w.id === copy2Id)?.notes).toBe(
      "Copy 2 personal comment: anniversary bottle"
    );

    // 4. Photo-only change updates image ref while preserving every other field
    const imageRefBefore = r2.imageUrl as string;
    const photoOnly = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_update_bottle",
      arguments: {
        bottleId: copy2Id,
        imageDataUrl: BLUE_PNG_DATA_URL,
        expectedUpdatedAt: copy2UpdatedAt2,
      },
    });
    expect(photoOnly.body.result.isError).toBeFalsy();
    expect(photoOnly.body.result.structuredContent.changedFields).toEqual(["imageUrl"]);
    expect(photoOnly.body.result.structuredContent.bottle.imageUrl).not.toBe(imageRefBefore);
    expect(photoOnly.body.result.structuredContent.bottle.notes).toBe(
      "Copy 2 personal comment: anniversary bottle"
    );
    expect(photoOnly.body.result.structuredContent.bottle.tastingNotes).toBe(
      "Decanted 2h on bottle opening night."
    );
    expect(state.history).toHaveLength(0);

    // 5. Single critic score correction & single-key clear preserve other scores and never touch userRating
    const fixOneScore = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_update_bottle",
      arguments: {
        bottleId: copy2Id,
        aiRatings: { rating_rp: 99, rating_ag: 97 },
      },
    });
    expect(fixOneScore.body.result.isError).toBeFalsy();
    expect(fixOneScore.body.result.structuredContent.bottle.aiRatings).toEqual({
      rating_ws: 95,
      rating_rp: 99,
      rating_ag: 97,
    });
    expect(fixOneScore.body.result.structuredContent.bottle.userRating).toBe(4.8);

    const clearOneScore = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_update_bottle",
      arguments: {
        bottleId: copy2Id,
        aiRatings: { rating_ws: null },
      },
    });
    expect(clearOneScore.body.result.isError).toBeFalsy();
    expect(clearOneScore.body.result.structuredContent.bottle.aiRatings).toEqual({
      rating_rp: 99,
      rating_ag: 97,
    });
    expect(clearOneScore.body.result.structuredContent.bottle.userRating).toBe(4.8);

    // 6. Existing aiEnrichedAt is exposed and preserved on unrelated manual edits
    const enrichedTs = new Date("2026-02-01T08:00:00.000Z");
    state.wines.find((w) => w.id === copy1Id)!.aiEnrichedAt = enrichedTs;
    const partialEditEnriched = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_update_bottle",
      arguments: { bottleId: copy1Id, alcohol: "14.2%" },
    });
    expect(partialEditEnriched.body.result.isError).toBeFalsy();
    expect(partialEditEnriched.body.result.structuredContent.bottle.aiEnrichedAt).toBe(
      "2026-02-01T08:00:00.000Z"
    );

    // 7. Explicit clearing vs omission (including tags replace/clear, drinkBy distinct from drinkWindow/disposition)
    const replaceTags = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_update_bottle",
      arguments: { bottleId: copy2Id, tags: ["Replaced Tag"] },
    });
    expect(replaceTags.body.result.structuredContent.bottle.tags).toEqual(["Replaced Tag"]);

    const explicitClear = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_update_bottle",
      arguments: {
        bottleId: copy2Id,
        description: "",
        foodPairings: null,
        alcohol: null,
        aiRatings: null,
        tastingNotes: null,
        purchaseDate: null,
        drinkBy: null,
        barcode: null,
        tags: [],
        imageUrl: null,
      },
    });
    expect(explicitClear.body.result.isError).toBeFalsy();
    expect(explicitClear.body.result.structuredContent.bottle).toMatchObject({
      description: "",
      foodPairings: "",
      alcohol: "",
      aiRatings: null,
      tastingNotes: null,
      purchaseDate: "",
      drinkBy: "",
      barcode: "",
      tags: [],
      hasImage: false,
      imageUrl: "",
      // Omitted fields remain intact:
      notes: "Copy 2 personal comment: anniversary bottle",
      drinkWindow: "2027-2048",
      disposition: "H",
      price: 210,
      retailPrice: 235,
      userRating: 4.8,
    });

    // 8. Read-only denial, cross-user isolation, stale edit, and malformed inputs fail atomically with ZERO partial writes
    const roDenied = await rpc("cd_mcp_ro", "tools/call", {
      name: "cellar_update_bottle",
      arguments: { bottleId: copy1Id, description: "Denied" },
    });
    expect(roDenied.body.result.isError).toBe(true);
    expect(roDenied.body.result.structuredContent.code).toBe("PERMISSION_DENIED");

    const otherUserDenied = await rpc("cd_mcp_u2", "tools/call", {
      name: "cellar_update_bottle",
      arguments: { bottleId: copy1Id, description: "Wrong owner" },
    });
    expect(otherUserDenied.body.result.isError).toBe(true);
    expect(otherUserDenied.body.result.structuredContent.code).toBe("NOT_FOUND");

    const staleEdit = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_update_bottle",
      arguments: {
        bottleId: copy2Id,
        alcohol: "99%",
        expectedUpdatedAt: copy2UpdatedAt1,
      },
    });
    expect(staleEdit.body.result.isError).toBe(true);
    expect(staleEdit.body.result.structuredContent.code).toBe("STALE_STATE");
    expect(state.wines.find((w) => w.id === copy2Id)?.alcohol).toBe("");

    // Malformed payloads alongside valid edits must reject atomically
    const malformedPayloads: Array<Record<string, unknown>> = [
      { bottleId: copy2Id, description: "Nope", imageUrl: "https://127.0.0.1/private.png" },
      { bottleId: copy2Id, description: "Nope", imageDataUrl: "data:image/svg+xml;base64,PHN2Zy8+" },
      { bottleId: copy2Id, description: "Nope", purchaseDate: "2026-02-30" },
      { bottleId: copy2Id, description: "Nope", purchaseDate: "2026-03-15T00:00:00Z" },
      { bottleId: copy2Id, description: "Nope", drinkBy: "2026-2032" },
      { bottleId: copy2Id, description: "Nope", aiRatings: { rating_ws: 4.5 } },
      { bottleId: copy2Id, description: "Nope", aiRatings: { rating_rp: 105 } },
      { bottleId: copy2Id, description: "Nope", aiRatings: { rating_custom: 95 } },
      { bottleId: copy2Id, description: "Nope", aiRatings: {} },
      { bottleId: copy2Id, description: "Nope", barcode: 12345 },
      { bottleId: copy2Id, description: "Nope", tags: [""] },
      { bottleId: copy2Id, description: "Nope", aiEnrichedAt: "2026-03-01T00:00:00Z" },
    ];
    for (const badArgs of malformedPayloads) {
      const badRes = await rpc("cd_mcp_inv", "tools/call", {
        name: "cellar_update_bottle",
        arguments: badArgs,
      });
      expect(badRes.body.result.isError).toBe(true);
      expect(state.wines.find((w) => w.id === copy2Id)?.description).toBe("");
    }

    // Malformed cellar_store_bottle inputs also fail atomically without creating any bottle
    const countBeforeBadStore = state.wines.length;
    for (const badStore of [
      { name: "Bad Date Wine", purchaseDate: "2026-02-30" },
      { name: "Bad DrinkBy Wine", drinkBy: "2026-2032" },
      { name: "Bad Score Wine", aiRatings: { rating_ws: 4.2 } },
      { name: "Bad Tags Wine", tags: ["ok", ""] },
      { name: "Bad Barcode Wine", barcode: 123456 },
      { name: "Bad Image Wine", imageDataUrl: "data:image/svg+xml;base64,PHN2Zy8+" },
      { name: "Bad Unknown Wine", aiEnrichedAt: "2026-01-01T00:00:00Z" },
    ]) {
      const badStoreRes = await rpc("cd_mcp_inv", "tools/call", {
        name: "cellar_store_bottle",
        arguments: badStore,
      });
      expect(badStoreRes.body.result.isError).toBe(true);
    }
    expect(state.wines).toHaveLength(countBeforeBadStore);

    // Unrelated edit preserves existing legacy structured tastingNotes and reads it back as free text
    state.wines.find((w) => w.id === copy2Id)!.tastingNotes = {
      aroma: "Blackberry and violet",
      taste: "Velvety tannins",
    };
    const unrelatedEdit = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_update_bottle",
      arguments: { bottleId: copy2Id, alcohol: "14.4%" },
    });
    expect(unrelatedEdit.body.result.isError).toBeFalsy();
    expect(unrelatedEdit.body.result.structuredContent.bottle.tastingNotes).toBe(
      "Aroma: Blackberry and violet\nTaste: Velvety tannins"
    );
    expect(state.wines.find((w) => w.id === copy2Id)?.tastingNotes).toEqual({
      aroma: "Blackberry and violet",
      taste: "Velvety tannins",
    });

    // 9. Synthetic cleanup example: never auto-parse notes; in one guarded patch, populate dedicated fields & explicitly restore original notes
    const messyNotes =
      "Bought at estate with Mom\n[Assistant research] 14.5% ABV, RP 98, pairs with braised short ribs";
    state.wines.find((w) => w.id === copy2Id)!.notes = messyNotes;
    const beforeCleanup = await rpc("cd_mcp_ro", "tools/call", {
      name: "cellar_find_bottles",
      arguments: { bottleId: copy2Id },
    });
    const cleanupUpdatedAt1 = beforeCleanup.body.result.structuredContent.bottle.updatedAt as string;

    // First verify setting dedicated fields WITHOUT notes leaves messyNotes completely untouched
    const noAutoParse = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_update_bottle",
      arguments: {
        bottleId: copy2Id,
        alcohol: "14.5%",
        expectedUpdatedAt: cleanupUpdatedAt1,
      },
    });
    expect(noAutoParse.body.result.isError).toBeFalsy();
    expect(noAutoParse.body.result.structuredContent.bottle.notes).toBe(messyNotes);
    const cleanupUpdatedAt2 = noAutoParse.body.result.structuredContent.updatedAt as string;

    // Now perform the guarded synthetic cleanup in ONE atomic patch
    const cleanupPatch = await rpc("cd_mcp_inv", "tools/call", {
      name: "cellar_update_bottle",
      arguments: {
        bottleId: copy2Id,
        description: "Full-bodied Hermitage Syrah with blackberry, violet, and cracked pepper.",
        foodPairings: "Braised short ribs, herb-crusted venison",
        alcohol: "14.5%",
        aiRatings: { rating_rp: 98, rating_ws: 96 },
        drinkBy: "2045",
        tags: ["Estate Visit", "Rhône"],
        imageDataUrl: TINY_PNG_DATA_URL,
        notes: "Bought at estate with Mom",
        expectedUpdatedAt: cleanupUpdatedAt2,
        expectedCurrentLocation: { cabinetId: "sec_1", row: 1, col: 2, depth: 0 },
        idempotencyKey: "synthetic-cleanup-copy2",
      },
    });
    expect(cleanupPatch.body.result.isError).toBeFalsy();

    // Verify exact personal comment preservation and dedicated fields on readback
    const afterCleanup = await rpc("cd_mcp_ro", "tools/call", {
      name: "cellar_find_bottles",
      arguments: { bottleId: copy2Id },
    });
    expect(afterCleanup.body.result.structuredContent.bottle).toMatchObject({
      bottleId: copy2Id,
      notes: "Bought at estate with Mom",
      description: "Full-bodied Hermitage Syrah with blackberry, violet, and cracked pepper.",
      foodPairings: "Braised short ribs, herb-crusted venison",
      alcohol: "14.5%",
      aiRatings: { rating_rp: 98, rating_ws: 96 },
      drinkBy: "2045",
      tags: ["Estate Visit", "Rhône"],
      hasImage: true,
      aiEnrichedAt: null,
    });
    expect(afterCleanup.body.result.structuredContent.bottle.location).toMatchObject({
      cabinetId: "sec_1",
      rowIndex: 1,
      position: 3,
    });
    expect(state.history).toHaveLength(0);
  });
});
