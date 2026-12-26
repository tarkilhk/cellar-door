import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { resolve } from "path";

const TEST_DB_URL = process.env.TEST_DATABASE_URL;

describe("ApiIdempotencyKey user cascade and orphan handling", () => {
  it("declares User -> ApiIdempotencyKey with ON DELETE CASCADE in prisma/schema.prisma", () => {
    const schema = readFileSync(
      resolve(process.cwd(), "prisma/schema.prisma"),
      "utf8"
    );
    const modelBlock = schema.slice(
      schema.indexOf("model ApiIdempotencyKey"),
      schema.indexOf("model Wall")
    );
    expect(modelBlock).toContain(
      "user        User     @relation(fields: [userId], references: [id], onDelete: Cascade)"
    );
    expect(schema).toContain("apiIdempotencyKeys  ApiIdempotencyKey[]");
  });

  it("Issue 3: docker-entrypoint.sh uses a read-only orphan preflight and never deletes rows automatically", () => {
    const entrypoint = readFileSync(
      resolve(process.cwd(), "docker-entrypoint.sh"),
      "utf8"
    );
    expect(entrypoint).not.toMatch(/DELETE\s+FROM\s+\\"ApiIdempotencyKey\\"/i);
    expect(entrypoint).not.toMatch(/DELETE\s+FROM\s+"ApiIdempotencyKey"/i);
    expect(entrypoint).toMatch(/SELECT\s+COUNT/i);
    expect(entrypoint).not.toMatch(/\.catch\(\(\)\s*=>\s*\{\}\)/);
  });

  // Live disposable PostgreSQL integration test: runs when TEST_DATABASE_URL is set.
  const runLive = TEST_DB_URL ? it : it.skip;

  runLive(
    "deletes all idempotency records for a deleted user while preserving other users and active retries",
    async () => {
      const { PrismaPg } = await import("@prisma/adapter-pg");
      const { PrismaClient } = await import("@/generated/prisma/client");

      const adapter = new PrismaPg({ connectionString: TEST_DB_URL! });
      const prisma = new PrismaClient({ adapter });

      try {
        const userA = await prisma.user.create({
          data: {
            firebaseUid: `test_cascade_a_${Date.now()}`,
            email: "alice-cascade@example.com",
            tier: "PREMIUM",
          },
        });
        const userB = await prisma.user.create({
          data: {
            firebaseUid: `test_cascade_b_${Date.now()}`,
            email: "bob-cascade@example.com",
            tier: "PREMIUM",
          },
        });

        await prisma.apiIdempotencyKey.create({
          data: {
            userId: userA.id,
            key: "idem-a-1",
            method: "POST",
            path: "/api/v1/layout/walls",
            requestHash: "hash-a",
            statusCode: 201,
            response: { wall: { name: "Alice Private Cellar" } },
          },
        });
        await prisma.apiIdempotencyKey.create({
          data: {
            userId: userB.id,
            key: "idem-b-1",
            method: "POST",
            path: "/api/v1/layout/walls",
            requestHash: "hash-b",
            statusCode: 201,
            response: { wall: { name: "Bob Cellar" } },
          },
        });

        // Active retry lookup works before deletion (#10 coordination)
        const activeHit = await prisma.apiIdempotencyKey.findUnique({
          where: {
            userId_key_method_path: {
              userId: userA.id,
              key: "idem-a-1",
              method: "POST",
              path: "/api/v1/layout/walls",
            },
          },
        });
        expect(activeHit?.requestHash).toBe("hash-a");

        // Deleting User A cascades to all of User A's idempotency records
        await prisma.user.delete({ where: { id: userA.id } });

        const remainingA = await prisma.apiIdempotencyKey.findMany({
          where: { userId: userA.id },
        });
        expect(remainingA).toHaveLength(0);

        // User B's idempotency records and retry lookups are untouched
        const remainingB = await prisma.apiIdempotencyKey.findUnique({
          where: {
            userId_key_method_path: {
              userId: userB.id,
              key: "idem-b-1",
              method: "POST",
              path: "/api/v1/layout/walls",
            },
          },
        });
        expect(remainingB).not.toBeNull();
        expect(remainingB?.requestHash).toBe("hash-b");

        // Cleanup User B
        await prisma.user.delete({ where: { id: userB.id } });
      } finally {
        await prisma.$disconnect();
      }
    }
  );
});
