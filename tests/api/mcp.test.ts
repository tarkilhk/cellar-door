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
}));

const nextId = (p: string) => `${p}_${state.idSeq++}`;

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
        const w = { id: nextId("wine"), addedAt: new Date(), updatedAt: new Date(), ...data };
        state.wines.push(w);
        return w;
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const w = state.wines.find((x) => x.id === where.id)!;
        Object.assign(w, data);
        return w;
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
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const h = { id: nextId("hist"), ...data };
        state.history.push(h);
        return h;
      }),
    },
    $transaction: vi.fn(async (arg: unknown) => {
      if (typeof arg === "function") return arg(db);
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
      imageUrl: "",
      description: "",
      foodPairings: "",
      alcohol: "13.5%",
      aiRatings: null,
      addedAt: new Date(),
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
      imageUrl: "",
      description: "",
      foodPairings: "",
      alcohol: "13.5%",
      aiRatings: null,
      addedAt: new Date(),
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
      imageUrl: "",
      description: "",
      foodPairings: "",
      alcohol: "",
      aiRatings: null,
      addedAt: new Date(),
    },
  ];
  state.history = [];
  state.idempotency.clear();
  state.keys.clear();
  state.idSeq = 1;

  registerKey("cd_rest_only", "u1", ["read", "inventory:write"], false);
  registerKey("cd_mcp_ro", "u1", ["read"], true);
  registerKey("cd_mcp_inv", "u1", ["read", "inventory:write"], true);
  registerKey("cd_mcp_full", "u1", ["read", "inventory:write", "layout:write"], true);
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
});
