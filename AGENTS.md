# Cellar Door — Project Context

Self-hosted wine collection manager (Next.js 16 App Router, React 19, TypeScript,
PostgreSQL + Prisma 7 via `@prisma/adapter-pg`, Tailwind v4 + shadcn/ui).
Forked from upstream Cellar Door (AGPL-3.0) and deployed as a single-user Docker
image at `ghcr.io/tarkilhk/cellar-door`.

## Runtime & Publishing

- **Publishing:** Pushing to `master` triggers `.github/workflows/docker-ghcr.yml`,
  which builds and pushes `ghcr.io/tarkilhk/cellar-door:<short_sha>` and `:latest`
  with `NEXT_PUBLIC_SINGLE_USER_MODE=true` and `NEXT_PUBLIC_DEFAULT_TIER=PREMIUM`.
  There is no Vercel deploy.
- **Database sync:** `docker-entrypoint.sh` runs `prisma db push` **without**
  `--accept-data-loss` on every container start. Keep `prisma/schema.prisma`
  changes additive and nullable so startup never fails or drops data.
- **Configuration:** See `.env.docker.example` (container) and `.env.example`
  (local). `ENCRYPTION_KEY` (64 hex chars) encrypts AI provider keys and Home
  Assistant tokens at rest. Never commit `.env*` files or secrets.
- **Inherited SaaS code:** Multi-user Firebase Auth, Stripe tiers, and Capacitor
  wrappers remain in the repo from upstream; keep their existing tests passing
  when touching shared code, but do not treat them as the deployment target.

## Key Architecture & Invariants

- **Auth choke point:** Server actions (`src/server/actions/`) must resolve
  identity through `getAuthenticatedUserId()` / `resolveServerUserId()` in
  `src/server/auth-guard.ts` — never trust a client-supplied `userId`.
- **REST API v1 & Native MCP:** Scoped API keys (`read`, `inventory:write`,
  `layout:write`) gate `/api/v1/*` and `/api/mcp` (`src/server/mcp/tools.ts`);
  MCP additionally requires `mcpEnabled` on the key. Mutations use atomic
  idempotency (`src/server/idempotency.ts`).
- **Shared domain logic (single source of truth across Web, REST, and MCP):**
  - Layout, zones, shelf labels, interleaving, and bottle-size fit:
    `src/lib/cellar/layout.ts`
  - Slot bounds, occupancy, bulk case allocation, and `FOR UPDATE` row locks:
    `src/server/wine-shared.ts`
  - Consumption snapshots, date parsing, and atomic history restore:
    `src/server/wine-history-store.ts`
  - Drinking-window parsing, validation, and readiness assessment:
    `src/lib/drink-window.ts`
  - AI provider router (runtime-configurable in `/admin`):
    `src/lib/ai/provider-router.ts`
- **Client data layer:** Client components call `src/lib/data.ts` (which wraps
  server actions and dev mock mode). Test responsive layouts at mobile and
  desktop widths.
- **Shared UI primitives — reuse rather than re-implement:**
  - `src/components/inventory/wine-list-item.tsx` (`trailing`, `mediaBadge`,
    `extraBadge`, `footer` slots)
  - `src/components/wine/wine-detail-body.tsx` (`actions`, `ratingSlot`,
    `headerExtra`, `children` slots)
  - `src/components/ui/`: shadcn/ui primitives plus `StarRating`, `EmptyState`,
    `PageHeader`; community score via `CdScoreInline` in
    `src/components/community/community-score.tsx`

## Button Hierarchy

Use semantic `Button` variants from `src/components/ui/button.tsx` sitewide
instead of ad-hoc color classes:

| Variant | Meaning | Examples |
|---|---|---|
| `default` (filled burgundy) | Single primary action per view | Save, Submit, Mark Purchased |
| `outline` | Neutral utilities | Edit, Duplicate, Share, Cancel |
| `ai` (soft amber) | AI-powered actions | Enrich, Decant, Terroir Twins, AI scans |
| `destructive` (soft red) | Actions that remove data | Remove, Delete, Confirm removal |
| `ghost` | Low-emphasis inline controls | Collapse toggles, reset links, icon buttons |

**Selection tiles / pickers** (e.g. remove-wine reason tiles): keep each
option's distinguishing accent color visible on its icon at all times, and use
that accent for border + background tint when selected.

## Verification Before Pushing

Run these checks before pushing to `master`:

1. `npx tsc --noEmit`
2. `npm run lint` (0 errors)
3. `npm test`
4. `npx next build`
5. When changing `prisma/schema.prisma`, transactions, or row locks: run
   `tests/server/postgres-concurrency.test.ts` against a disposable Postgres
   instance (`TEST_DATABASE_URL=...`) after `npx prisma db push`.
