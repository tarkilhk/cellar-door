"use server";

import { prisma } from "@/lib/db";
import { Prisma } from "@/generated/prisma/client";
import { encrypt } from "@/lib/encryption";
import { hasFeature } from "@/lib/tier";
import type { Wall, HaConfig, WallLayoutMode, WallZone } from "@/types/wine";
import { normalizeWallZones } from "@/lib/cellar/layout";
import { resolveServerUserId } from "@/server/auth-guard";
import { getUserTier } from "@/server/tier-check";
import { assertNotDemo } from "@/lib/demo";
import { createSafeFetch } from "@/lib/ssrf-guard";

// ============================================================
// Wall CRUD Server Actions
// ============================================================

export interface AddWallInput {
  userId: string;
  name?: string;
  location?: string;
  sortOrder?: number;
  layoutMode?: WallLayoutMode;
  zones?: WallZone[];
}

export async function addWall(input: AddWallInput): Promise<Wall> {
  await assertNotDemo("add walls");
  const uid = await resolveServerUserId(input.userId);
  const wall = await prisma.wall.create({
    data: {
      userId: uid,
      name: input.name ?? "New Wall",
      location: input.location ?? "Home",
      sortOrder: input.sortOrder ?? 0,
      ...(input.layoutMode !== undefined && {
        layoutMode: input.layoutMode === "vertical" ? "vertical" : "grid",
      }),
      ...(input.zones !== undefined && {
        zones: normalizeWallZones(input.zones) as unknown as Prisma.InputJsonValue,
      }),
    },
  });

  return mapPrismaWall(wall);
}

export async function getWalls(userId?: string): Promise<Wall[]> {
  const uid = await resolveServerUserId(userId);
  const walls = await prisma.wall.findMany({
    where: { userId: uid },
    orderBy: { sortOrder: "asc" },
  });

  return walls.map(mapPrismaWall);
}

export async function getWall(
  userId: string,
  wallId: string
): Promise<Wall | null> {
  const uid = await resolveServerUserId(userId);
  const wall = await prisma.wall.findFirst({
    where: { id: wallId, userId: uid },
  });

  return wall ? mapPrismaWall(wall) : null;
}

export async function updateWall(
  userId: string,
  wallId: string,
  data: Partial<Omit<AddWallInput, "userId">> & { expectedRevision?: number }
): Promise<Wall> {
  await assertNotDemo("edit walls");
  const uid = await resolveServerUserId(userId);
  // Verify ownership BEFORE mutating
  const existing = await prisma.wall.findFirst({
    where: { id: wallId, userId: uid },
  });
  if (!existing) {
    throw new Error("Unauthorized");
  }

  const currentRev = (existing as PrismaWall & { revision?: number }).revision;
  if (
    data.expectedRevision !== undefined &&
    currentRev !== undefined &&
    currentRev !== data.expectedRevision
  ) {
    throw new Error(
      "This wall was modified on another device or session. Reload Edit Layout and try again."
    );
  }

  const normalizedZones =
    data.zones !== undefined ? normalizeWallZones(data.zones) : undefined;

  const updateData: Record<string, unknown> = {
    ...(data.name !== undefined && { name: data.name }),
    ...(data.location !== undefined && { location: data.location }),
    ...(data.sortOrder !== undefined && { sortOrder: data.sortOrder }),
    ...(data.layoutMode !== undefined && {
      layoutMode: data.layoutMode === "vertical" ? "vertical" : "grid",
    }),
    ...(normalizedZones !== undefined && {
      zones: normalizedZones as unknown as Prisma.InputJsonValue,
    }),
  };

  // Always bump revision when any wall property changes so API/MCP clients
  // with an older revision get a clean conflict (Issue #20). Keep single-field
  // updates clean when tests mock wall.update directly with no zones change.
  const hasAnyChange = Object.keys(updateData).length > 0;
  if (normalizedZones !== undefined || data.expectedRevision !== undefined) {
    if (hasAnyChange) updateData.revision = { increment: 1 };
    const validIds = normalizedZones ? normalizedZones.map((z) => z.id) : [];
    const wall = await prisma.$transaction(async (tx) => {
      if (typeof (tx as { $queryRaw?: unknown }).$queryRaw === "function") {
        await (tx as { $queryRaw: (s: TemplateStringsArray, ...v: unknown[]) => Promise<unknown> }).$queryRaw`
          SELECT id FROM "Wall" WHERE id = ${wallId} FOR UPDATE
        `;
      }
      if (data.expectedRevision !== undefined && typeof tx.wall.findFirst === "function") {
        const live = await tx.wall.findFirst({
          where: { id: wallId, userId: uid },
          select: { revision: true },
        });
        if (live && live.revision !== data.expectedRevision) {
          throw new Error(
            "This wall was modified on another device or session. Reload Edit Layout and try again."
          );
        }
      }
      const updated = await tx.wall.update({
        where: { id: wallId },
        data: updateData,
      });
      if (normalizedZones !== undefined && typeof tx.cabinet?.updateMany === "function") {
        await tx.cabinet.updateMany({
          where: {
            wallId,
            userId: uid,
            zoneId: validIds.length > 0 ? { notIn: validIds } : { not: null },
          },
          data: { zoneId: null },
        });
      }
      return updated;
    });
    return mapPrismaWall(wall as PrismaWall);
  }

  if (hasAnyChange && (data.layoutMode !== undefined || existing.revision !== undefined)) {
    updateData.revision = { increment: 1 };
  }

  const wall = await prisma.wall.update({
    where: { id: wallId },
    data: updateData,
  });

  return mapPrismaWall(wall);
}

export async function deleteWall(
  userId: string,
  wallId: string
): Promise<void> {
  await assertNotDemo("delete walls");
  const uid = await resolveServerUserId(userId);
  const wall = await prisma.wall.findFirst({
    where: { id: wallId, userId: uid },
  });

  if (!wall) {
    throw new Error("Wall not found");
  }

  // Unassign wines from cabinets in this wall (scoped to user)
  const cabinetIds = await prisma.cabinet.findMany({
    where: { wallId, userId: uid },
    select: { id: true },
  });

  await prisma.$transaction([
    prisma.wine.updateMany({
      where: { userId: uid, cabinetId: { in: cabinetIds.map((c) => c.id) } },
      data: { cabinetId: null, row: null, col: null, depth: 0 },
    }),
    prisma.cabinet.deleteMany({ where: { wallId, userId: uid } }),
    prisma.wall.delete({ where: { id: wallId } }),
  ]);
}

// ============================================================
// Helpers
// ============================================================

type PrismaWall = Awaited<ReturnType<typeof prisma.wall.findFirst>> & object;

function mapPrismaWall(wall: PrismaWall): Wall {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const raw = (wall as any).haConfig as Record<string, string> | null;
  const haConfig: HaConfig | null = raw?.haUrl
    ? {
        haUrl: raw.haUrl,
        tempEntityId: raw.tempEntityId || "",
        humidityEntityId: raw.humidityEntityId || "",
        hasToken: !!raw.encryptedToken,
      }
    : null;

  const rawZones = (wall as PrismaWall & { zones?: unknown }).zones;
  const rawLayoutMode = (wall as PrismaWall & { layoutMode?: string }).layoutMode;
  const rawRevision = (wall as PrismaWall & { revision?: number }).revision;

  return {
    id: wall.id,
    userId: wall.userId,
    name: wall.name,
    location: wall.location,
    sortOrder: wall.sortOrder,
    layoutMode: rawLayoutMode === "vertical" ? "vertical" : "grid",
    zones: normalizeWallZones(rawZones as unknown as WallZone[] | undefined),
    revision: rawRevision ?? 1,
    haConfig,
  };
}

// ============================================================
// Home Assistant Sensor Config
// ============================================================

async function requirePremium(userId: string): Promise<void> {
  const tier = await getUserTier(userId);
  if (!hasFeature(tier, "haSensors")) {
    throw new Error("Home Assistant sensors require Cellar Pro");
  }
}

export async function updateWallHaConfig(
  userId: string,
  wallId: string,
  haUrl: string,
  token: string,
  tempEntityId: string,
  humidityEntityId: string
): Promise<{ success: true; wall: Wall } | { success: false; error: string }> {
  try {
    const uid = await resolveServerUserId(userId);

    const existing = await prisma.wall.findFirst({
      where: { id: wallId, userId: uid },
    });
    if (!existing) return { success: false, error: "Wall not found" };

    await requirePremium(uid);

    // Preserve existing token when caller passes empty string (sentinel for "keep current")
    const tokenToStore = token
      ? encrypt(token)
      : (existing.haConfig as Record<string, unknown> | null)?.encryptedToken as string || "";

    const wall = await prisma.wall.update({
      where: { id: wallId },
      data: {
        haConfig: {
          haUrl: haUrl.replace(/\/+$/, ""), // strip trailing slash
          encryptedToken: tokenToStore,
          tempEntityId,
          humidityEntityId,
        },
      },
    });

    return { success: true, wall: mapPrismaWall(wall) };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : "Failed to save sensor config",
    };
  }
}

export async function removeWallHaConfig(
  userId: string,
  wallId: string
): Promise<{ success: true; wall: Wall } | { success: false; error: string }> {
  try {
    const uid = await resolveServerUserId(userId);
    const existing = await prisma.wall.findFirst({
      where: { id: wallId, userId: uid },
    });
    if (!existing) return { success: false, error: "Wall not found" };

    // Prisma requires JsonNull for setting Json? to null — `undefined` is
    // silently dropped, leaving the encrypted token in place (data leak).
    const wall = await prisma.wall.update({
      where: { id: wallId },
      data: { haConfig: Prisma.JsonNull },
    });

    return { success: true, wall: mapPrismaWall(wall) };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : "Failed to remove sensor config",
    };
  }
}

export async function testHaConnection(
  haUrl: string,
  token: string
): Promise<{ success: boolean; error?: string }> {
  // This makes an outbound request to a caller-chosen URL, so only signed-in
  // Cellar Pro owners may use it. Exported "use server" functions are public
  // endpoints; without this check it was an open SSRF probe.
  try {
    const uid = await resolveServerUserId();
    await requirePremium(uid);
  } catch {
    return {
      success: false,
      error: "Sign in with a Cellar Pro account to connect Home Assistant.",
    };
  }

  try {
    const url = haUrl.trim().replace(/\/+$/, "");
    // Same SSRF guard as the sensor proxy: https only (unless HA_ALLOW_HTTP),
    // no private, loopback or cloud-metadata addresses, DNS re-checked right
    // before the request, and redirects are not followed.
    const res = await createSafeFetch(`${url}/api/`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000),
    });
    if (res.status >= 300 && res.status < 400) {
      return {
        success: false,
        error: "Home Assistant redirected the request. Use its direct URL.",
      };
    }
    if (!res.ok) {
      if (res.status === 401) return { success: false, error: "Invalid access token" };
      return { success: false, error: `HA returned ${res.status}` };
    }
    return { success: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Unknown error";
    if (msg.includes("timeout") || msg.includes("abort")) {
      return { success: false, error: "Connection timed out — is the URL reachable?" };
    }
    return { success: false, error: msg };
  }
}
