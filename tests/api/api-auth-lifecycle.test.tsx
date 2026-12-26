import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { render, screen } from "@testing-library/react";

// Stateful in-memory DB covering users, keys, walls, cabinets, and wines
// so we exercise the real key creation -> auth -> scope -> revocation lifecycle.
const state = vi.hoisted(() => ({
  currentUserId: null as string | null,
  singleUserMode: false,
  users: new Map<string, { id: string; firebaseUid: string; email: string; tier: "FREE" | "PRO" | "PREMIUM" }>(),
  apiKeys: [] as Array<{
    id: string;
    userId: string;
    name: string;
    keyHash: string;
    prefix: string;
    scopes: string[];
    mcpEnabled: boolean;
    lastUsed: Date | null;
    expiresAt: Date | null;
    createdAt: Date;
  }>,
  walls: [] as Array<Record<string, unknown>>,
  cabinets: [] as Array<Record<string, unknown>>,
  wines: [] as Array<Record<string, unknown>>,
  auditLogs: [] as Array<unknown[]>,
  idSeq: 1,
}));

const nextId = (prefix: string) => `${prefix}_${state.idSeq++}`;

vi.mock("@/lib/single-user", () => ({
  isSingleUserMode: () => state.singleUserMode,
  SINGLE_USER_FIREBASE_UID: "single-user-mode-owner",
  SINGLE_USER_EMAIL: "owner@localhost",
  SINGLE_USER_DISPLAY_NAME: "Cellar Owner",
}));

vi.mock("@/lib/firebase-admin", () => ({
  getAdminAuth: () => null, // Proves single-user mode works without Firebase configured
}));

vi.mock("@/server/auth-guard", () => ({
  getAuthenticatedUserId: vi.fn(async () => {
    if (state.singleUserMode) return "u_single";
    return state.currentUserId;
  }),
  resolveServerUserId: vi.fn(async () => {
    const uid = state.singleUserMode ? "u_single" : state.currentUserId;
    if (!uid) throw new Error("Unauthorized");
    return uid;
  }),
}));

vi.mock("@/server/audit-log", () => ({
  logAudit: vi.fn(async (...args: unknown[]) => {
    state.auditLogs.push(args);
  }),
}));

vi.mock("@/lib/db", () => {
  const db = {
    user: {
      findUnique: vi.fn(async ({ where }: { where: { id?: string; firebaseUid?: string } }) => {
        if (where.id) return state.users.get(where.id) ?? null;
        if (where.firebaseUid) {
          for (const u of state.users.values()) {
            if (u.firebaseUid === where.firebaseUid) return u;
          }
        }
        return null;
      }),
    },
    apiKey: {
      count: vi.fn(async ({ where }: { where: { userId: string } }) =>
        state.apiKeys.filter((k) => k.userId === where.userId).length
      ),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = {
          id: nextId("key"),
          userId: data.userId as string,
          name: (data.name as string) ?? "Default",
          keyHash: data.keyHash as string,
          prefix: data.prefix as string,
          scopes: (data.scopes as string[]) ?? ["read"],
          mcpEnabled: data.mcpEnabled === true,
          lastUsed: null,
          expiresAt: (data.expiresAt as Date | null) ?? null,
          createdAt: new Date(),
        };
        state.apiKeys.push(row);
        return row;
      }),
      findMany: vi.fn(async ({ where }: { where: { userId: string } }) =>
        state.apiKeys.filter((k) => k.userId === where.userId)
      ),
      findFirst: vi.fn(async ({ where }: { where: { id: string; userId: string } }) =>
        state.apiKeys.find((k) => k.id === where.id && k.userId === where.userId) ?? null
      ),
      findUnique: vi.fn(async ({ where }: { where: { keyHash: string } }) => {
        const k = state.apiKeys.find((x) => x.keyHash === where.keyHash);
        if (!k) return null;
        const user = state.users.get(k.userId);
        if (!user) return null;
        return { ...k, user };
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const k = state.apiKeys.find((x) => x.id === where.id);
        if (k) Object.assign(k, data);
        return k ?? {};
      }),
      delete: vi.fn(async ({ where }: { where: { id: string } }) => {
        state.apiKeys = state.apiKeys.filter((x) => x.id !== where.id);
        return {};
      }),
    },
    wall: {
      findMany: vi.fn(async ({ where }: { where: { userId: string; id?: string } }) =>
        state.walls.filter((w) => w.userId === where.userId && (!where.id || w.id === where.id))
      ),
      count: vi.fn(async ({ where }: { where: { userId: string } }) =>
        state.walls.filter((w) => w.userId === where.userId).length
      ),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const w = { id: nextId("wall"), revision: 1, zones: [], layoutMode: "grid", ...data };
        state.walls.push(w);
        return w;
      }),
    },
    cabinet: {
      findMany: vi.fn(async ({ where }: { where: { userId: string; wallId?: string } }) =>
        state.cabinets.filter((c) => c.userId === where.userId && (!where.wallId || c.wallId === where.wallId))
      ),
      findFirst: vi.fn(async ({ where }: { where: { id: string; userId: string } }) =>
        state.cabinets.find((c) => c.id === where.id && c.userId === where.userId) ?? null
      ),
    },
    wine: {
      findMany: vi.fn(async ({ where }: { where: { userId: string } }) =>
        state.wines.filter((w) => w.userId === where.userId)
      ),
      findFirst: vi.fn(async ({ where }: { where: { id?: string; userId?: string } }) =>
        state.wines.find(
          (w) =>
            (where.id === undefined || w.id === where.id) &&
            (where.userId === undefined || w.userId === where.userId)
        ) ?? null
      ),
      count: vi.fn(async ({ where }: { where: { userId: string } }) =>
        state.wines.filter((w) => w.userId === where.userId).length
      ),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const w = { id: nextId("wine"), addedAt: new Date(), updatedAt: new Date(), ...data };
        state.wines.push(w);
        return w;
      }),
    },
    $transaction: vi.fn(async (arg: unknown) => {
      if (typeof arg === "function") return arg(db);
      return Promise.all(arg as Promise<unknown>[]);
    }),
  };
  return { prisma: db };
});

// UI mocks for ApiKeysCard policy consistency test
const uiTierState = vi.hoisted(() => ({
  tier: "FREE" as "FREE" | "PRO" | "PREMIUM",
}));

vi.mock("@/hooks/use-tier", async () => {
  const { hasFeature } = await import("@/lib/tier");
  return {
    useTier: () => ({
      tier: uiTierState.tier,
      can: (feature: Parameters<typeof hasFeature>[1]) => hasFeature(uiTierState.tier, feature),
      userId: state.currentUserId,
    }),
  };
});

vi.mock("@/components/tier/upgrade-prompt", () => ({
  UpgradePrompt: ({ feature }: { feature: string }) => <div>Upgrade required: {feature}</div>,
}));

import { generateApiKey, listApiKeys, revokeApiKey } from "@/server/actions/api-keys";
import { authenticateApiKey } from "@/lib/api-auth";
import { GET as getWines, POST as postWine } from "@/app/api/v1/wines/route";
import { GET as getWineById } from "@/app/api/v1/wines/[id]/route";
import { POST as postWall } from "@/app/api/v1/layout/walls/route";
import { POST as mcpPost } from "@/app/api/mcp/route";
import { ApiKeysCard } from "@/components/settings/api-keys-card";

const ORIGINAL_DEFAULT_TIER = process.env.NEXT_PUBLIC_DEFAULT_TIER;

function makeReq(url: string, init?: ConstructorParameters<typeof NextRequest>[1]) {
  return new NextRequest(url, init);
}

beforeEach(() => {
  state.currentUserId = null;
  state.singleUserMode = false;
  state.users.clear();
  state.users.set("u_alice", { id: "u_alice", firebaseUid: "fb_alice", email: "alice@example.com", tier: "PREMIUM" });
  state.users.set("u_bob", { id: "u_bob", firebaseUid: "fb_bob", email: "bob@example.com", tier: "PREMIUM" });
  state.users.set("u_free", { id: "u_free", firebaseUid: "fb_free", email: "free@example.com", tier: "FREE" });
  state.users.set("u_single", { id: "u_single", firebaseUid: "single-user-mode-owner", email: "owner@localhost", tier: "FREE" });
  state.apiKeys = [];
  state.walls = [];
  state.cabinets = [];
  state.wines = [
    { id: "w_bob_1", userId: "u_bob", name: "Bob's Private Wine", winery: "Domaine Bob", vintage: 2019, type: "red", addedAt: new Date(), updatedAt: new Date() },
  ];
  state.auditLogs = [];
  state.idSeq = 1;
  delete process.env.NEXT_PUBLIC_DEFAULT_TIER;
});

afterEach(() => {
  if (ORIGINAL_DEFAULT_TIER === undefined) delete process.env.NEXT_PUBLIC_DEFAULT_TIER;
  else process.env.NEXT_PUBLIC_DEFAULT_TIER = ORIGINAL_DEFAULT_TIER;
});

describe("API key lifecycle, permissions, ownership, and tier policy", () => {
  it("creates read-only keys by default, enforces scopes and MCP opt-in, and rejects expired or revoked keys", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      state.currentUserId = "u_alice";

      // 1. Default key is read-only with MCP disabled
      const roCreated = await generateApiKey({ name: "Read Only" });
      expect("key" in roCreated).toBe(true);
      if (!("key" in roCreated)) throw new Error("expected key");
      expect(roCreated.scopes).toEqual(["read"]);
      expect(roCreated.mcpEnabled).toBe(false);

      // Raw key never appears in audit logs, console output, DB keyHash, or listApiKeys
      expect(JSON.stringify(state.auditLogs)).not.toContain(roCreated.key);
      expect(JSON.stringify(logSpy.mock.calls)).not.toContain(roCreated.key);
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(roCreated.key);
      expect(JSON.stringify(errSpy.mock.calls)).not.toContain(roCreated.key);
      expect(state.apiKeys[0].keyHash).not.toBe(roCreated.key);
      const listed = await listApiKeys();
      expect("keys" in listed && JSON.stringify(listed.keys)).not.toContain(roCreated.key);

      // Read works; inventory write, layout write, and MCP are rejected (403)
      const getRes = await getWines(
        makeReq("http://localhost/api/v1/wines", { headers: { Authorization: `Bearer ${roCreated.key}` } })
      );
      expect(getRes.status).toBe(200);

      const postWineDenied = await postWine(
        makeReq("http://localhost/api/v1/wines", {
          method: "POST",
          headers: { Authorization: `Bearer ${roCreated.key}`, "Content-Type": "application/json" },
          body: JSON.stringify({ name: "Blocked Wine" }),
        })
      );
      expect(postWineDenied.status).toBe(403);

      const postWallDenied = await postWall(
        makeReq("http://localhost/api/v1/layout/walls", {
          method: "POST",
          headers: { Authorization: `Bearer ${roCreated.key}`, "Content-Type": "application/json" },
          body: JSON.stringify({ name: "Blocked Wall" }),
        })
      );
      expect(postWallDenied.status).toBe(403);

      const mcpDenied = await mcpPost(
        makeReq("http://localhost/api/mcp", {
          method: "POST",
          headers: { Authorization: `Bearer ${roCreated.key}`, "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
        })
      );
      expect(mcpDenied.status).toBe(403);

      // 2. Scoped inventory:write key allows wines POST, still blocks layout:write
      const invCreated = await generateApiKey({
        name: "Inventory Writer",
        scopes: ["inventory:write"],
        mcpEnabled: true,
      });
      if (!("key" in invCreated)) throw new Error("expected inv key");
      expect(invCreated.scopes).toEqual(["read", "inventory:write"]);
      expect(invCreated.mcpEnabled).toBe(true);

      const postWineOk = await postWine(
        makeReq("http://localhost/api/v1/wines", {
          method: "POST",
          headers: { Authorization: `Bearer ${invCreated.key}`, "Content-Type": "application/json" },
          body: JSON.stringify({ name: "Allowed Wine" }),
        })
      );
      expect(postWineOk.status).toBe(201);

      const postWallStillDenied = await postWall(
        makeReq("http://localhost/api/v1/layout/walls", {
          method: "POST",
          headers: { Authorization: `Bearer ${invCreated.key}`, "Content-Type": "application/json" },
          body: JSON.stringify({ name: "Blocked Wall" }),
        })
      );
      expect(postWallStillDenied.status).toBe(403);

      // Opt-in MCP succeeds
      const mcpOk = await mcpPost(
        makeReq("http://localhost/api/mcp", {
          method: "POST",
          headers: { Authorization: `Bearer ${invCreated.key}`, "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
        })
      );
      expect(mcpOk.status).toBe(200);

      // 3. layout:write key allows wall creation, blocks inventory writes
      const layoutCreated = await generateApiKey({ name: "Layout Editor", scopes: ["layout:write"] });
      if (!("key" in layoutCreated)) throw new Error("expected layout key");
      const postWallOk = await postWall(
        makeReq("http://localhost/api/v1/layout/walls", {
          method: "POST",
          headers: { Authorization: `Bearer ${layoutCreated.key}`, "Content-Type": "application/json" },
          body: JSON.stringify({ name: "Main Wall" }),
        })
      );
      expect(postWallOk.status).toBe(201);

      // 4. Expired key is rejected (401)
      const storedLayout = state.apiKeys.find((k) => k.id === layoutCreated.id)!;
      storedLayout.expiresAt = new Date(Date.now() - 60_000);
      const expiredAuth = await authenticateApiKey(
        makeReq("http://localhost/api/v1/layout", { headers: { Authorization: `Bearer ${layoutCreated.key}` } })
      );
      expect(expiredAuth.ok).toBe(false);
      if (!expiredAuth.ok) expect(expiredAuth.response.status).toBe(401);

      // 5. Revoked key is immediately rejected (401)
      const revokeRes = await revokeApiKey(invCreated.id);
      expect(revokeRes.success).toBe(true);
      const revokedAuth = await authenticateApiKey(
        makeReq("http://localhost/api/v1/wines", { headers: { Authorization: `Bearer ${invCreated.key}` } })
      );
      expect(revokedAuth.ok).toBe(false);
      if (!revokedAuth.ok) expect(revokedAuth.response.status).toBe(401);
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  it("enforces authentication and cross-user ownership isolation for key management and API access", async () => {
    // Unauthenticated callers cannot list, create, or revoke keys
    state.currentUserId = null;
    expect("error" in (await generateApiKey({ name: "Anon" }))).toBe(true);
    expect("error" in (await listApiKeys())).toBe(true);
    expect((await revokeApiKey("key_1")).success).toBe(false);

    // Alice creates a key
    state.currentUserId = "u_alice";
    const aliceKey = await generateApiKey({ name: "Alice Key" });
    if (!("key" in aliceKey)) throw new Error("expected alice key");

    // Bob cannot see or revoke Alice's key
    state.currentUserId = "u_bob";
    const bobList = await listApiKeys();
    expect("keys" in bobList && bobList.keys).toHaveLength(0);
    const bobRevoke = await revokeApiKey(aliceKey.id);
    expect(bobRevoke.success).toBe(false);
    expect(state.apiKeys).toHaveLength(1);

    // Alice's key cannot read Bob's wine
    const crossRead = await getWineById(
      makeReq("http://localhost/api/v1/wines/w_bob_1", {
        headers: { Authorization: `Bearer ${aliceKey.key}` },
      }),
      { params: Promise.resolve({ id: "w_bob_1" }) }
    );
    expect(crossRead.status).toBe(404);
  });

  it("applies one consistent effective-tier policy across hosted FREE/PREMIUM, self-hosted tier overrides, and single-user mode without Firebase", async () => {
    // Case A: Hosted FREE (no tier override) -> blocked in key creation, request auth, and Settings UI
    state.singleUserMode = false;
    state.currentUserId = "u_free";
    delete process.env.NEXT_PUBLIC_DEFAULT_TIER;

    const freeCreate = await generateApiKey({ name: "Free Key" });
    expect("error" in freeCreate).toBe(true);

    uiTierState.tier = "FREE";
    const { unmount: unmountFree } = render(<ApiKeysCard />);
    expect(screen.getByText(/Upgrade required: REST API & MCP Access/i)).toBeInTheDocument();
    unmountFree();

    // Case B: Self-hosted single-user WITHOUT tier override (DB tier FREE, DEFAULT_TIER=FREE)
    // -> consistently blocked (single-user auth mode alone does NOT grant PREMIUM entitlement)
    state.singleUserMode = true;
    state.currentUserId = null;
    delete process.env.NEXT_PUBLIC_DEFAULT_TIER;

    const singleFreeCreate = await generateApiKey({ name: "Single Free" });
    expect("error" in singleFreeCreate).toBe(true);

    // Case C: Self-hosted single-user WITH NEXT_PUBLIC_DEFAULT_TIER=PREMIUM (no Firebase configured)
    // -> allowed consistently across key creation, request auth, and Settings UI
    process.env.NEXT_PUBLIC_DEFAULT_TIER = "PREMIUM";

    const singlePremiumCreate = await generateApiKey({ name: "Homelab MCP", mcpEnabled: true });
    expect("key" in singlePremiumCreate).toBe(true);
    if (!("key" in singlePremiumCreate)) throw new Error("expected single-user key");

    const singleAuth = await authenticateApiKey(
      makeReq("http://localhost/api/mcp", {
        headers: { Authorization: `Bearer ${singlePremiumCreate.key}` },
      }),
      { requireMcp: true }
    );
    expect(singleAuth.ok).toBe(true);

    uiTierState.tier = "PREMIUM";
    const { unmount: unmountPrem } = render(<ApiKeysCard />);
    expect(screen.getByText(/API & MCP Keys/i)).toBeInTheDocument();
    unmountPrem();

    // Case D: Hosted/self-hosted multi-user with DB tier FREE + NEXT_PUBLIC_DEFAULT_TIER=PREMIUM
    // -> tier override grants API access consistently
    state.singleUserMode = false;
    state.currentUserId = "u_free";
    const overrideCreate = await generateApiKey({ name: "Override Key" });
    expect("key" in overrideCreate).toBe(true);
    if (!("key" in overrideCreate)) throw new Error("expected override key");

    // If tier floor is later lowered back to FREE, existing key is rejected with 403
    delete process.env.NEXT_PUBLIC_DEFAULT_TIER;
    const downgradedAuth = await authenticateApiKey(
      makeReq("http://localhost/api/v1/wines", {
        headers: { Authorization: `Bearer ${overrideCreate.key}` },
      })
    );
    expect(downgradedAuth.ok).toBe(false);
    if (!downgradedAuth.ok) expect(downgradedAuth.response.status).toBe(403);
  });
});
