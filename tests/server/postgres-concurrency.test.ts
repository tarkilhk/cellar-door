import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { NextRequest } from "next/server";
import { createHash } from "crypto";

const TEST_DB_URL = process.env.TEST_DATABASE_URL;

// When running against a real disposable Postgres database, bypass mock auth/demo
// so we exercise the REAL Prisma client, transactions, row locks, and handlers.
const authState = vi.hoisted(() => ({ userId: "" }));

vi.mock("@/server/auth-guard", () => ({
  getAuthenticatedUserId: vi.fn(async () => authState.userId),
  resolveServerUserId: vi.fn(async () => authState.userId),
}));

vi.mock("@/lib/demo", () => ({
  assertNotDemo: vi.fn(async () => undefined),
}));

vi.mock("@/server/audit-log", () => ({
  logAudit: vi.fn(async () => undefined),
}));

vi.mock("@/server/tier-check", () => ({
  getUserTier: vi.fn(async () => "PREMIUM"),
  requireCanAddWine: vi.fn(async () => undefined),
}));

vi.mock("next/server", async () => {
  const actual = await vi.importActual<typeof import("next/server")>("next/server");
  return { ...actual, after: vi.fn() };
});

const describeLive = TEST_DB_URL ? describe : describe.skip;

describeLive("Real PostgreSQL concurrency, atomicity, fit, and validation probes", () => {
  let prisma: typeof import("@/lib/db").prisma;
  let userId: string;
  let apiToken: string;

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL!;
    const dbMod = await import("@/lib/db");
    prisma = dbMod.prisma;

    const user = await prisma.user.create({
      data: {
        firebaseUid: `pg_probe_${Date.now()}`,
        email: "pg-probe@example.com",
        tier: "PREMIUM",
      },
    });
    userId = user.id;
    authState.userId = user.id;

    apiToken = `cd_probe_${Date.now()}_0123456789abcdef`;
    await prisma.apiKey.create({
      data: {
        userId: user.id,
        name: "Probe Key",
        keyHash: createHash("sha256").update(apiToken).digest("hex"),
        prefix: apiToken.slice(0, 11) + "...",
        scopes: ["read", "inventory:write", "layout:write"],
        mcpEnabled: true,
      },
    });
  });

  afterAll(async () => {
    if (prisma && userId) {
      await prisma.user.delete({ where: { id: userId } }).catch(() => {});
      await prisma.$disconnect();
    }
  });

  it("#8: prevents two concurrent partial edits (row=1 & col=1) from double-booking a slot via updateWine and REST PUT", async () => {
    const { updateWine } = await import("@/server/actions/wines");
    const { PUT } = await import("@/app/api/v1/wines/[id]/route");

    const wall = await prisma.wall.create({
      data: { userId, name: "Race Wall" },
    });
    const cab = await prisma.cabinet.create({
      data: { userId, wallId: wall.id, name: "Race Rack", rows: 3, cols: 3, depth: 1 },
    });

    // Bottle A at (0,0), Bottle B at (1,1)
    const a = await prisma.wine.create({
      data: { userId, cabinetId: cab.id, name: "Bottle A", row: 0, col: 0, depth: 0 },
    });
    await prisma.wine.create({
      data: { userId, cabinetId: cab.id, name: "Bottle B", row: 1, col: 1, depth: 0 },
    });

    // Fire two concurrent partial updates via updateWine
    const [r1, r2] = await Promise.allSettled([
      updateWine(userId, a.id, { row: 1 }),
      updateWine(userId, a.id, { col: 1 }),
    ]);

    const occupantsAt11 = await prisma.wine.findMany({
      where: { userId, cabinetId: cab.id, row: 1, col: 1, depth: 0 },
    });
    expect(occupantsAt11).toHaveLength(1);
    expect([r1.status, r2.status]).toContain("rejected");

    // Reset A to (0,0) and repeat through REST PUT
    await prisma.wine.update({ where: { id: a.id }, data: { row: 0, col: 0 } });
    const [put1, put2] = await Promise.all([
      PUT(
        new NextRequest(`http://localhost/api/v1/wines/${a.id}`, {
          method: "PUT",
          headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ row: 1 }),
        }),
        { params: Promise.resolve({ id: a.id }) }
      ),
      PUT(
        new NextRequest(`http://localhost/api/v1/wines/${a.id}`, {
          method: "PUT",
          headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ col: 1 }),
        }),
        { params: Promise.resolve({ id: a.id }) }
      ),
    ]);

    const statuses = [put1.status, put2.status].sort();
    expect(statuses).toEqual([200, 409]);
    const occupantsAfterRest = await prisma.wine.findMany({
      where: { userId, cabinetId: cab.id, row: 1, col: 1, depth: 0 },
    });
    expect(occupantsAfterRest).toHaveLength(1);
  });

  it("prevents stale concurrent cellar_move_bottle calls to different cabinets (and move vs unplace) from both succeeding", async () => {
    const { executeMcpTool } = await import("@/server/mcp/tools");
    const apiUser = {
      id: userId,
      email: "pg-probe@example.com",
      tier: "PREMIUM",
      keyId: "k",
      scopes: ["read", "inventory:write", "layout:write"] as ("read" | "inventory:write" | "layout:write")[],
      mcpEnabled: true,
    };

    const wall = await prisma.wall.create({ data: { userId, name: "Move Race Wall" } });
    const [cab1, cab2, cab3] = await Promise.all([
      prisma.cabinet.create({ data: { userId, wallId: wall.id, name: "Cab 1", rows: 2, cols: 2, depth: 1 } }),
      prisma.cabinet.create({ data: { userId, wallId: wall.id, name: "Cab 2", rows: 2, cols: 2, depth: 1 } }),
      prisma.cabinet.create({ data: { userId, wallId: wall.id, name: "Cab 3", rows: 2, cols: 2, depth: 1 } }),
    ]);
    const bottle = await prisma.wine.create({
      data: { userId, cabinetId: cab1.id, name: "Movable", row: 0, col: 0, depth: 0 },
    });

    const expectedCurrentLocation = { cabinetId: cab1.id, row: 0, col: 0, depth: 0 };
    const [m1, m2] = await Promise.all([
      executeMcpTool(apiUser, "cellar_move_bottle", {
        bottleId: bottle.id,
        cabinetId: cab2.id,
        row: 0,
        col: 0,
        expectedCurrentLocation,
      }),
      executeMcpTool(apiUser, "cellar_move_bottle", {
        bottleId: bottle.id,
        cabinetId: cab3.id,
        row: 0,
        col: 0,
        expectedCurrentLocation,
      }),
    ]);

    const errors = [m1, m2].filter((r) => r.isError);
    const oks = [m1, m2].filter((r) => !r.isError);
    expect(oks).toHaveLength(1);
    expect(errors).toHaveLength(1);
    expect(errors[0].structuredContent?.code).toBe("STALE_STATE");

    // Also test move vs unplace race from the bottle's current location
    const liveBottle = (await prisma.wine.findUnique({ where: { id: bottle.id } }))!;
    const exp2 = {
      cabinetId: liveBottle.cabinetId,
      row: liveBottle.row,
      col: liveBottle.col,
      depth: liveBottle.depth,
    };
    const [u1, u2] = await Promise.all([
      executeMcpTool(apiUser, "cellar_move_bottle", {
        bottleId: bottle.id,
        cabinetId: cab1.id,
        row: 1,
        col: 1,
        expectedCurrentLocation: exp2,
      }),
      executeMcpTool(apiUser, "cellar_move_bottle", {
        bottleId: bottle.id,
        unplace: true,
        expectedCurrentLocation: exp2,
      }),
    ]);
    expect([u1, u2].filter((r) => !r.isError)).toHaveLength(1);
    expect([u1, u2].filter((r) => r.isError)).toHaveLength(1);
  });

  it("#9/#15/#20: rejects stale resize that would unfile newly placed stock AND rolls back wall zone edits atomically", async () => {
    const { saveWallLayoutEdits } = await import("@/server/actions/cabinets");

    const wall = await prisma.wall.create({
      data: { userId, name: "Atomic Wall", zones: [] },
    });
    const cab = await prisma.cabinet.create({
      data: { userId, wallId: wall.id, name: "Shrink Rack", rows: 2, cols: 3, depth: 1 },
    });

    // Newly placed bottle arrives in column 2 AFTER owner opened Edit Layout (so expectedDisplacedWineIds is [])
    const newBottle = await prisma.wine.create({
      data: { userId, cabinetId: cab.id, name: "New Arrival", row: 0, col: 2, depth: 0 },
    });

    await expect(
      saveWallLayoutEdits(userId, wall.id, {
        wall: {
          zones: [{ id: "z1", name: "Upper", targetTemp: 12, tempUnit: "C", sortOrder: 0 }],
          expectedRevision: wall.revision,
        },
        updated: [
          {
            id: cab.id,
            cols: 2,
            expectedRevision: cab.revision,
            expectedDisplacedWineIds: [],
          },
        ],
      })
    ).rejects.toThrow(/newly placed bottle/i);

    // Bottle stays placed, cabinet stays 3 cols, AND wall zones were rolled back (zero partial commit!)
    const [afterBottle, afterCab, afterWall] = await Promise.all([
      prisma.wine.findUnique({ where: { id: newBottle.id } }),
      prisma.cabinet.findUnique({ where: { id: cab.id } }),
      prisma.wall.findUnique({ where: { id: wall.id } }),
    ]);
    expect(afterBottle?.cabinetId).toBe(cab.id);
    expect(afterBottle?.col).toBe(2);
    expect(afterCab?.cols).toBe(3);
    expect(afterWall?.zones).toEqual([]);
  });

  it("#8 fit & #10 simultaneous identical numbered-slot retry", async () => {
    const { addWine, moveWine } = await import("@/server/actions/wines");
    const { executeMcpTool } = await import("@/server/mcp/tools");

    const wall = await prisma.wall.create({ data: { userId, name: "Fit & Retry Wall" } });
    const cab = await prisma.cabinet.create({
      data: { userId, wallId: wall.id, name: "Std Rack", rows: 2, cols: 2, depth: 1 },
    });

    // #8 fit: web addWine and moveWine reject magnum on standard-only row
    await expect(
      addWine({
        userId,
        name: "Magnum Test",
        bottleSize: "magnum",
        cabinetId: cab.id,
        row: 0,
        col: 0,
        skipDuplicateCheck: true,
      })
    ).rejects.toThrow(/does not fit/i);

    const unplacedMag = await prisma.wine.create({
      data: { userId, name: "Unplaced Mag", bottleSize: "magnum" },
    });
    await expect(moveWine(userId, unplacedMag.id, cab.id, 0, 0, 0)).rejects.toThrow(/does not fit/i);

    // #10: two simultaneous identical numbered-slot MCP stores with same idempotencyKey both return the committed bottle
    const apiUser = {
      id: userId,
      email: "pg-probe@example.com",
      tier: "PREMIUM",
      keyId: "k",
      scopes: ["read", "inventory:write", "layout:write"] as ("read" | "inventory:write" | "layout:write")[],
      mcpEnabled: true,
    };
    const storeArgs = {
      name: "Retry Cab",
      cabinetId: cab.id,
      row: 1,
      col: 1,
      idempotencyKey: `slot-retry-${Date.now()}`,
      allowDuplicateWine: true,
    };
    const [s1, s2] = await Promise.all([
      executeMcpTool(apiUser, "cellar_store_bottle", storeArgs),
      executeMcpTool(apiUser, "cellar_store_bottle", storeArgs),
    ]);
    expect(s1.isError).toBeFalsy();
    expect(s2.isError).toBeFalsy();
    expect(s1.structuredContent?.bottleId).toBe(s2.structuredContent?.bottleId);

    const countInSlot = await prisma.wine.count({
      where: { userId, cabinetId: cab.id, row: 1, col: 1, depth: 0 },
    });
    expect(countInSlot).toBe(1);
  });

  it("Issue 1A: rejects converting an occupied bulk row to numbered slots (updateCabinet & saveWallLayoutEdits)", async () => {
    const { updateCabinet, saveWallLayoutEdits } = await import("@/server/actions/cabinets");

    const wall = await prisma.wall.create({ data: { userId, name: "Bulk Convert Wall" } });
    const cab = await prisma.cabinet.create({
      data: {
        userId,
        wallId: wall.id,
        name: "Bulk Rack",
        rows: 2,
        cols: 4,
        depth: 1,
        storageRows: [{ row: 0, name: "Bottom Bin", type: "bulk", capacity: 12 }],
      },
    });

    // Two bottles stored in bulk row 0, both at col=0, depth=0
    await prisma.wine.create({
      data: { userId, cabinetId: cab.id, name: "Bulk A", row: 0, col: 0, depth: 0 },
    });
    await prisma.wine.create({
      data: { userId, cabinetId: cab.id, name: "Bulk B", row: 0, col: 0, depth: 0 },
    });

    // Attempting to convert occupied bulk row 0 -> numbered slots via updateCabinet must reject
    await expect(
      updateCabinet(userId, cab.id, { storageRows: [], expectedRevision: cab.revision })
    ).rejects.toThrow(/bulk/i);

    // Same via saveWallLayoutEdits must reject
    await expect(
      saveWallLayoutEdits(userId, wall.id, {
        updated: [
          {
            id: cab.id,
            storageRows: [],
            expectedRevision: cab.revision,
            expectedDisplacedWineIds: [],
          },
        ],
      })
    ).rejects.toThrow(/bulk/i);

    // Cabinet still has row 0 as bulk, and both bottles remain untouched
    const afterCab = await prisma.cabinet.findUnique({ where: { id: cab.id } });
    expect(Array.isArray(afterCab?.storageRows) && (afterCab!.storageRows as unknown[]).length).toBe(1);
    const afterCount = await prisma.wine.count({ where: { userId, cabinetId: cab.id, row: 0 } });
    expect(afterCount).toBe(2);
  });

  it("Issue 1B: rejects out-of-capacity col in a case-only bulk bin and accepts valid case slots", async () => {
    const { updateWine } = await import("@/server/actions/wines");

    const wall = await prisma.wall.create({ data: { userId, name: "Case Bulk Wall" } });
    const cab = await prisma.cabinet.create({
      data: {
        userId,
        wallId: wall.id,
        name: "Case-Only Rack",
        rows: 1,
        cols: 4,
        depth: 1,
        storageRows: [{ row: 0, name: "6-Pack Case", type: "bulk", capacity: 6, boxes: [6] }],
      },
    });
    const bottle = await prisma.wine.create({
      data: { userId, name: "Case Bottle" },
    });

    // Placing at col=6 (outside 0..5 case capacity) must be rejected server-side
    await expect(
      updateWine(userId, bottle.id, { cabinetId: cab.id, row: 0, col: 6, depth: 0 })
    ).rejects.toThrow(/outside case capacity/i);

    // Placing at col=0 (inside 0..5 case capacity) succeeds
    const moved = await updateWine(userId, bottle.id, {
      cabinetId: cab.id,
      row: 0,
      col: 0,
      depth: 0,
    });
    expect(moved.cabinetId).toBe(cab.id);
    expect(moved.row).toBe(0);
    expect(moved.col).toBe(0);
  });

  it("Issue #24: MCP store and move respect per-case capacity in multi-case bulk bins (including concurrency) while keeping loose bins unnumbered", async () => {
    const { executeMcpTool } = await import("@/server/mcp/tools");

    const wall = await prisma.wall.create({ data: { userId, name: "Multi-Case Wall" } });
    const cab = await prisma.cabinet.create({
      data: {
        userId,
        wallId: wall.id,
        name: "Case Storage",
        rows: 2,
        cols: 4,
        depth: 1,
        storageRows: [
          { row: 0, name: "Two 6-Packs", type: "bulk", capacity: 12, boxes: [6, 6] },
          { row: 1, name: "Loose Bin", type: "bulk", capacity: 12 },
        ],
      },
    });

    const apiUser = {
      id: userId,
      email: "pg-probe@example.com",
      tier: "PREMIUM",
      keyId: "k-cases",
      scopes: ["read", "inventory:write", "layout:write"] as ("read" | "inventory:write" | "layout:write")[],
      mcpEnabled: true,
    };

    // 7 bottles stored concurrently into the two 6-bottle cases with col omitted
    const names = Array.from({ length: 7 }, (_, i) => `Case Wine ${i + 1}`);
    const results = await Promise.all(
      names.map((name) =>
        executeMcpTool(apiUser, "cellar_store_bottle", {
          name,
          cabinetId: cab.id,
          row: 0,
        })
      )
    );
    for (const r of results) {
      expect(r.isError).toBeFalsy();
    }

    // Reload persisted rows and group by case (Case 1: 0..5, Case 2: 6..11)
    const persisted = await prisma.wine.findMany({
      where: { userId, cabinetId: cab.id, row: 0 },
      orderBy: { name: "asc" },
    });
    expect(persisted).toHaveLength(7);
    expect(persisted.map((w) => w.name).sort()).toEqual([...names].sort());

    const case1 = persisted.filter((w) => (w.col ?? 0) >= 0 && (w.col ?? 0) < 6);
    const case2 = persisted.filter((w) => (w.col ?? 0) >= 6 && (w.col ?? 0) < 12);
    expect(case1).toHaveLength(6);
    expect(case2).toHaveLength(1);

    // Move an existing slotted/unplaced bottle into row 0 with explicit col=0 (full Case 1) -> must reject and preserve original location
    const otherCab = await prisma.cabinet.create({
      data: { userId, wallId: wall.id, name: "Source Rack", rows: 1, cols: 2, depth: 1 },
    });
    const mover = await prisma.wine.create({
      data: { userId, cabinetId: otherCab.id, name: "Mover Wine", row: 0, col: 1, depth: 0 },
    });

    const rejectedMove = await executeMcpTool(apiUser, "cellar_move_bottle", {
      bottleId: mover.id,
      cabinetId: cab.id,
      row: 0,
      col: 0,
    });
    expect(rejectedMove.isError).toBe(true);
    const afterRejected = await prisma.wine.findUnique({ where: { id: mover.id } });
    expect(afterRejected?.cabinetId).toBe(otherCab.id);
    expect(afterRejected?.row).toBe(0);
    expect(afterRejected?.col).toBe(1);

    // Move with col omitted -> lands in available Case 2 (col 6..11)
    const okMove = await executeMcpTool(apiUser, "cellar_move_bottle", {
      bottleId: mover.id,
      cabinetId: cab.id,
      row: 0,
    });
    expect(okMove.isError).toBeFalsy();
    const afterMove = await prisma.wine.findUnique({ where: { id: mover.id } });
    expect(afterMove?.cabinetId).toBe(cab.id);
    expect(afterMove?.row).toBe(0);
    expect(afterMove?.col).toBeGreaterThanOrEqual(6);
    expect(afterMove?.col).toBeLessThan(12);

    // Loose bulk bin (no boxes) stays unnumbered (col=0)
    const looseRes = await executeMcpTool(apiUser, "cellar_store_bottle", {
      name: "Loose Bottle 1",
      cabinetId: cab.id,
      row: 1,
    });
    expect(looseRes.isError).toBeFalsy();
    const looseRow = await prisma.wine.findFirst({
      where: { userId, cabinetId: cab.id, row: 1, name: "Loose Bottle 1" },
    });
    expect(looseRow?.col).toBe(0);
  });
});
