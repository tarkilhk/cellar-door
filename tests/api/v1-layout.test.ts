import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

// Stateful in-memory DB mock to verify the complete Issue #1 round trip end-to-end.
const state = vi.hoisted(() => ({
  walls: [] as Array<Record<string, unknown>>,
  cabinets: [] as Array<Record<string, unknown>>,
  wines: [] as Array<Record<string, unknown>>,
  idempotency: new Map<string, { statusCode: number; response: unknown; requestHash?: string }>(),
  keys: new Map<string, Record<string, unknown>>(),
  idSeq: 1,
}));

const nextId = (prefix: string) => `${prefix}_${state.idSeq++}`;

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
      findUnique: vi.fn(async ({ where }: { where: { keyHash: string } }) => {
        return state.keys.get(where.keyHash) ?? null;
      }),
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
        state.walls
          .filter((w) => w.userId === where.userId && (!where.id || w.id === where.id))
          .sort((a, b) => (a.sortOrder as number) - (b.sortOrder as number))
      ),
      findFirst: vi.fn(async ({ where }: { where: { id: string; userId: string } }) =>
        state.walls.find((w) => w.id === where.id && w.userId === where.userId) ?? null
      ),
      count: vi.fn(async ({ where }: { where: { userId: string } }) =>
        state.walls.filter((w) => w.userId === where.userId).length
      ),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const w = { id: nextId("wall"), revision: 1, zones: [], layoutMode: "grid", ...data };
        state.walls.push(w);
        return w;
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const w = state.walls.find((x) => x.id === where.id)!;
        const { revision, ...rest } = data;
        Object.assign(w, rest);
        if (revision && typeof revision === "object" && "increment" in revision) {
          w.revision = (w.revision as number) + 1;
        }
        return w;
      }),
      updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        let count = 0;
        for (const w of state.walls) {
          if (where.id !== undefined && w.id !== where.id) continue;
          if (where.userId !== undefined && w.userId !== where.userId) continue;
          if (where.revision !== undefined && w.revision !== where.revision) continue;
          const { revision, ...rest } = data;
          Object.assign(w, rest);
          if (revision && typeof revision === "object" && "increment" in revision) {
            w.revision = (w.revision as number) + 1;
          }
          count++;
        }
        return { count };
      }),
      delete: vi.fn(async ({ where }: { where: { id: string } }) => {
        state.walls = state.walls.filter((x) => x.id !== where.id);
        return {};
      }),
      deleteMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        const before = state.walls.length;
        state.walls = state.walls.filter((w) => {
          const match =
            (where.id === undefined || w.id === where.id) &&
            (where.userId === undefined || w.userId === where.userId) &&
            (where.revision === undefined || w.revision === where.revision);
          return !match;
        });
        return { count: before - state.walls.length };
      }),
    },
    cabinet: {
      findMany: vi.fn(async ({ where }: { where: { userId: string; wallId?: string } }) =>
        state.cabinets
          .filter((c) => c.userId === where.userId && (!where.wallId || c.wallId === where.wallId))
          .sort((a, b) => (a.sortOrder as number) - (b.sortOrder as number))
      ),
      findFirst: vi.fn(async ({ where }: { where: { id: string; userId: string } }) =>
        state.cabinets.find((c) => c.id === where.id && c.userId === where.userId) ?? null
      ),
      count: vi.fn(async ({ where }: { where: { wallId: string; userId: string } }) =>
        state.cabinets.filter((c) => c.wallId === where.wallId && c.userId === where.userId).length
      ),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const c = {
          id: nextId("sec"),
          revision: 1,
          zoneId: null,
          storageRows: [],
          rowSizes: [],
          rowConfigs: [],
          ...data,
        };
        state.cabinets.push(c);
        return c;
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const c = state.cabinets.find((x) => x.id === where.id)!;
        const { revision, ...rest } = data;
        Object.assign(c, rest);
        if (revision && typeof revision === "object" && "increment" in revision) {
          c.revision = (c.revision as number) + 1;
        }
        return c;
      }),
      updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        let count = 0;
        for (const c of state.cabinets) {
          if (where.id !== undefined && c.id !== where.id) continue;
          if (where.wallId !== undefined && c.wallId !== where.wallId) continue;
          if (where.userId !== undefined && c.userId !== where.userId) continue;
          if (where.revision !== undefined && c.revision !== where.revision) continue;
          if (where.zoneId && typeof where.zoneId === "object") {
            const zc = where.zoneId as { not?: null; notIn?: string[] };
            if (zc.not === null && c.zoneId === null) continue;
            if (zc.notIn && (c.zoneId === null || zc.notIn.includes(c.zoneId as string))) continue;
          }
          const { revision, ...rest } = data;
          Object.assign(c, rest);
          if (revision && typeof revision === "object" && "increment" in revision) {
            c.revision = (c.revision as number) + 1;
          }
          count++;
        }
        return { count };
      }),
      delete: vi.fn(async ({ where }: { where: { id: string } }) => {
        state.cabinets = state.cabinets.filter((x) => x.id !== where.id);
        return {};
      }),
      deleteMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        const before = state.cabinets.length;
        state.cabinets = state.cabinets.filter((c) => {
          const match =
            (where.id === undefined || c.id === where.id) &&
            (where.wallId === undefined || c.wallId === where.wallId) &&
            (where.userId === undefined || c.userId === where.userId) &&
            (where.revision === undefined || c.revision === where.revision);
          return !match;
        });
        return { count: before - state.cabinets.length };
      }),
    },
    wine: {
      findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
        state.wines.filter((w) => {
          if (where.userId && w.userId !== where.userId) return false;
          if (typeof where.cabinetId === "string" && w.cabinetId !== where.cabinetId) return false;
          if (where.cabinetId && typeof where.cabinetId === "object") {
            const cond = where.cabinetId as { not?: null; in?: string[] };
            if (cond.not === null && w.cabinetId == null) return false;
            if (cond.in && !cond.in.includes(w.cabinetId as string)) return false;
          }
          return true;
        })
      ),
    },
    $transaction: vi.fn(async (arg: unknown) => {
      if (typeof arg === "function") return arg(db);
      return Promise.all(arg as Promise<unknown>[]);
    }),
  };
  return { prisma: db };
});

import { createHash } from "crypto";
import { GET as getLayout } from "@/app/api/v1/layout/route";
import { POST as createWall } from "@/app/api/v1/layout/walls/route";
import { PATCH as patchSection, DELETE as deleteSection } from "@/app/api/v1/layout/sections/[id]/route";

function registerKey(token: string, userId: string, scopes: string[]) {
  const hash = createHash("sha256").update(token).digest("hex");
  state.keys.set(hash, {
    id: nextId("key"),
    userId,
    keyHash: hash,
    scopes,
    mcpEnabled: false,
    expiresAt: null,
    user: { id: userId, email: "owner@localhost", tier: "PREMIUM" },
  });
}

function makeReq(url: string, init?: ConstructorParameters<typeof NextRequest>[1]) {
  return new NextRequest(url, init);
}

beforeEach(() => {
  state.walls = [];
  state.cabinets = [];
  state.wines = [];
  state.idempotency.clear();
  state.keys.clear();
  state.idSeq = 1;
  registerKey("cd_read_only", "u1", ["read"]);
  registerKey("cd_layout_admin", "u1", ["read", "inventory:write", "layout:write"]);
});

describe("REST API v1 Layout (Issue #1)", () => {
  it("rejects anonymous access even in single-user mode and blocks writes on read-only grants", async () => {
    const anon = await getLayout(makeReq("http://localhost/api/v1/layout"));
    expect(anon.status).toBe(401);

    const readOk = await getLayout(
      makeReq("http://localhost/api/v1/layout", {
        headers: { Authorization: "Bearer cd_read_only" },
      })
    );
    expect(readOk.status).toBe(200);

    const writeDenied = await createWall(
      makeReq("http://localhost/api/v1/layout/walls", {
        method: "POST",
        headers: {
          Authorization: "Bearer cd_read_only",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "Fridge" }),
      })
    );
    expect(writeDenied.status).toBe(403);
  });

  it("completes the 168-place round trip, renames one of two repeated Bordeaux shelves, and blocks shrinking occupied storage", async () => {
    // 1. Create empty 4-section 168-place fridge with Idempotency-Key
    const createPayload = {
      name: "Main Fridge",
      layoutMode: "vertical",
      zones: [
        { id: "z-up", name: "Upper", targetTemp: 12, tempUnit: "C", sortOrder: 0 },
        { id: "z-lo", name: "Lower", targetTemp: 18, tempUnit: "C", sortOrder: 1 },
      ],
      sections: [
        { name: "Upper 1–3", zoneId: "z-up", rows: 4, cols: 11, depth: 1 },
        { name: "Upper 4", zoneId: "z-up", rows: 1, cols: 8, depth: 1 },
        {
          name: "Lower 1–10",
          zoneId: "z-lo",
          rows: 10,
          cols: 11,
          depth: 1,
          rowConfigs: [
            { row: 0, label: "Bordeaux" },
            { row: 1, label: "Bordeaux" },
          ],
        },
        { name: "Lower Base", zoneId: "z-lo", rows: 1, cols: 6, depth: 1 },
      ],
    };

    const res1 = await createWall(
      makeReq("http://localhost/api/v1/layout/walls", {
        method: "POST",
        headers: {
          Authorization: "Bearer cd_layout_admin",
          "Content-Type": "application/json",
          "Idempotency-Key": "create-fridge-1",
        },
        body: JSON.stringify(createPayload),
      })
    );
    expect(res1.status).toBe(201);
    const body1 = await res1.json();
    expect(body1.data.wall.totals.capacity).toBe(168);

    // Retry with same Idempotency-Key does not create a duplicate wall
    const resReplay = await createWall(
      makeReq("http://localhost/api/v1/layout/walls", {
        method: "POST",
        headers: {
          Authorization: "Bearer cd_layout_admin",
          "Content-Type": "application/json",
          "Idempotency-Key": "create-fridge-1",
        },
        body: JSON.stringify(createPayload),
      })
    );
    expect(resReplay.status).toBe(201);
    expect(state.walls).toHaveLength(1);

    const lowerSection = body1.data.wall.sections[2];
    expect(lowerSection.shelves[0].label).toBe("Bordeaux");
    expect(lowerSection.shelves[1].label).toBe("Bordeaux");

    // 2. Simulate placing a bottle on the second Bordeaux shelf (row 1) at position 11 (col 10)
    state.wines.push({
      id: "bottle-1",
      userId: "u1",
      name: "Château Latour",
      winery: "Château Latour",
      vintage: 2016,
      type: "red",
      bottleSize: "standard",
      cabinetId: lowerSection.id,
      row: 1,
      col: 10,
      depth: 0,
      orientation: null,
    });

    // 3. Read back layout and verify the bottle is found at position 11
    const inspectedRes = await getLayout(
      makeReq("http://localhost/api/v1/layout", {
        headers: { Authorization: "Bearer cd_read_only" },
      })
    );
    const inspected = await inspectedRes.json();
    const secRead = inspected.data.walls[0].sections[2];
    const slot11 = secRead.shelves[1].slots.find((s: { position: number }) => s.position === 11);
    expect(slot11.occupied).toBe(true);
    expect(slot11.bottle.name).toBe("Château Latour");

    // 4. Rename ONLY the second Bordeaux shelf (rowIndex 1) to "Left Bank"
    const renameRes = await patchSection(
      makeReq(`http://localhost/api/v1/layout/sections/${lowerSection.id}`, {
        method: "PATCH",
        headers: {
          Authorization: "Bearer cd_layout_admin",
          "Content-Type": "application/json",
          "If-Match": String(secRead.revision),
        },
        body: JSON.stringify({
          shelves: [{ rowIndex: 1, label: "Left Bank" }],
        }),
      }),
      { params: Promise.resolve({ id: lowerSection.id }) }
    );
    expect(renameRes.status).toBe(200);
    const renamed = await renameRes.json();
    expect(renamed.data.section.shelves[0].label).toBe("Bordeaux");
    expect(renamed.data.section.shelves[1].label).toBe("Left Bank");

    // 5. Attempt to shrink that shelf/section to 8 positions while bottle at pos 11 is still there → 409!
    const shrinkRes = await patchSection(
      makeReq(`http://localhost/api/v1/layout/sections/${lowerSection.id}`, {
        method: "PATCH",
        headers: {
          Authorization: "Bearer cd_layout_admin",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          shelves: [{ rowIndex: 1, cols: 8 }],
        }),
      }),
      { params: Promise.resolve({ id: lowerSection.id }) }
    );
    expect(shrinkRes.status).toBe(409);
    const shrinkErr = await shrinkRes.json();
    expect(shrinkErr.code).toBe("OCCUPIED_STORAGE");
    expect(shrinkErr.affectedBottles).toHaveLength(1);
    expect(shrinkErr.affectedBottles[0].wineId).toBe("bottle-1");

    // Deleting occupied section is also refused (409) and leaves layout intact
    const delRes = await deleteSection(
      makeReq(`http://localhost/api/v1/layout/sections/${lowerSection.id}`, {
        method: "DELETE",
        headers: { Authorization: "Bearer cd_layout_admin" },
      }),
      { params: Promise.resolve({ id: lowerSection.id }) }
    );
    expect(delRes.status).toBe(409);
    expect(state.cabinets.some((c) => c.id === lowerSection.id)).toBe(true);

    // Stale revision is refused (409)
    const staleRes = await patchSection(
      makeReq(`http://localhost/api/v1/layout/sections/${lowerSection.id}`, {
        method: "PATCH",
        headers: {
          Authorization: "Bearer cd_layout_admin",
          "Content-Type": "application/json",
          "If-Match": "1",
        },
        body: JSON.stringify({ name: "Stale Name" }),
      }),
      { params: Promise.resolve({ id: lowerSection.id }) }
    );
    expect(staleRes.status).toBe(409);
    expect((await staleRes.json()).code).toBe("REVISION_CONFLICT");

    // #10: Reusing Idempotency-Key with a different payload returns 409 IDEMPOTENCY_CONFLICT
    const mismatchIdem = await createWall(
      makeReq("http://localhost/api/v1/layout/walls", {
        method: "POST",
        headers: {
          Authorization: "Bearer cd_layout_admin",
          "Content-Type": "application/json",
          "Idempotency-Key": "create-fridge-1",
        },
        body: JSON.stringify({ name: "Completely Different Wall" }),
      })
    );
    expect(mismatchIdem.status).toBe(409);
    expect((await mismatchIdem.json()).code).toBe("IDEMPOTENCY_CONFLICT");

    // #18: Malformed If-Match headers and header/body revision disagreements return 400
    const malformedIfMatch = await patchSection(
      makeReq(`http://localhost/api/v1/layout/sections/${lowerSection.id}`, {
        method: "PATCH",
        headers: {
          Authorization: "Bearer cd_layout_admin",
          "Content-Type": "application/json",
          "If-Match": "rev1x2",
        },
        body: JSON.stringify({ name: "Bad Header" }),
      }),
      { params: Promise.resolve({ id: lowerSection.id }) }
    );
    expect(malformedIfMatch.status).toBe(400);

    const conflictingRev = await patchSection(
      makeReq(`http://localhost/api/v1/layout/sections/${lowerSection.id}`, {
        method: "PATCH",
        headers: {
          Authorization: "Bearer cd_layout_admin",
          "Content-Type": "application/json",
          "If-Match": 'W/"2"',
        },
        body: JSON.stringify({ name: "Conflict Header Body", expectedRevision: 3 }),
      }),
      { params: Promise.resolve({ id: lowerSection.id }) }
    );
    expect(conflictingRev.status).toBe(400);

    // #18: Unmatched quotes and bare W/1 must be rejected (400)
    for (const badHeader of ['"2', '2"', "W/2"]) {
      const badHdrRes = await patchSection(
        makeReq(`http://localhost/api/v1/layout/sections/${lowerSection.id}`, {
          method: "PATCH",
          headers: {
            Authorization: "Bearer cd_layout_admin",
            "Content-Type": "application/json",
            "If-Match": badHeader,
          },
          body: JSON.stringify({ name: "Should Reject" }),
        }),
        { params: Promise.resolve({ id: lowerSection.id }) }
      );
      expect(badHdrRes.status).toBe(400);
    }

    // #7: String dryRun: "true" on REST PATCH must return 400 without persisting
    const badDryRunRest = await patchSection(
      makeReq(`http://localhost/api/v1/layout/sections/${lowerSection.id}`, {
        method: "PATCH",
        headers: {
          Authorization: "Bearer cd_layout_admin",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "Must Not Persist", dryRun: "true" }),
      }),
      { params: Promise.resolve({ id: lowerSection.id }) }
    );
    expect(badDryRunRest.status).toBe(400);
    expect(state.cabinets.find((c) => c.id === lowerSection.id)?.name).not.toBe("Must Not Persist");

    // #7: Unknown key inside nested shelf patch (colz instead of cols) rejects the whole patch
    const badNestedPatch = await patchSection(
      makeReq(`http://localhost/api/v1/layout/sections/${lowerSection.id}`, {
        method: "PATCH",
        headers: {
          Authorization: "Bearer cd_layout_admin",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          shelves: [{ rowIndex: 0, label: "Should Not Apply", colz: 8 }],
        }),
      }),
      { params: Promise.resolve({ id: lowerSection.id }) }
    );
    expect(badNestedPatch.status).toBe(400);
  });
});
