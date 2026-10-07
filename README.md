# ⚔️ Warband

A server-authoritative, Tribal Wars-style multiplayer strategy game. Expo (React
Native) client · Node 22 + Fastify API · PostgreSQL via Prisma · BullMQ + Redis
for every game timer · Socket.io realtime · shared config/formulas/Zod package.

This repository is the **hardened v1** codebase: the original game plus the
July–August fix waves and the September 2026 review upgrade. The rule source
is the five-doc master spec cited in code comments ("Doc 01 §10.5"). Those docs
are not in this repo. Static game config (unit stats, building costs, coin
cost) lives **only** in `packages/shared/src/config`, never in the DB.

## Documentation map

| Folder | What it is | Read it when |
| --- | --- | --- |
| `fabledocs4/` | Current project state, fix-wave session reports, open decisions, upgrade/ops runbook | You want to know what the code does **today** (start with `01-project-state.md`) |
| `reports/review-2026-09-04/` | App review + upgrade report for the September changes (outbox, sessions, readiness) | You are deploying or reviewing the latest migration |
| `fabledocs2/` | **v2 rebuild** design pack and 18-part engineering curriculum (`00-START-HERE.md`) | You are learning the system or rebuilding it. It is a forward-looking spec, so expect differences from the current code |
| `fabledocs3/` | Product/PM pack: onboarding, roadmap proposals, live-ops calendar, naming review | Product planning |
| `fabledocs/` | Anti-cheat notes and the original pack readme | Security/fairness work |

## Layout

```
apps/
  mobile/   Expo app (Expo Router, Zustand, TanStack Query, socket.io-client) + e2e/ (Playwright web + Maestro flow)
  server/   Fastify API + BullMQ workers (one process, two roles) + scripts/ (bench, e2e server, upgrade preflight)
packages/
  shared/   config tables · formulas · combat engine · Zod schemas — imported by BOTH apps
```

## Prerequisites

- Node 22, pnpm 9 (`packageManager: pnpm@9.12.3`)
- Docker (for Postgres 16 + Redis 7, see `docker-compose.yml`) — or any reachable Postgres/Redis

## Quick start

```sh
pnpm i                          # install everything
docker compose up -d            # Postgres :5432 + Redis :6379
cp .env.example apps/server/.env
pnpm --filter @warband/server db:migrate   # prisma migrate dev
pnpm dev                        # turbo: API+workers (:3000) and Expo bundler
```

Or individually:

```sh
pnpm --filter @warband/server dev    # API + workers + reconciliation on :3000
pnpm --filter @warband/mobile dev    # Expo dev server (scan QR with Expo Go)
```

Point the app at your machine: set `EXPO_PUBLIC_API_URL=http://<your-lan-ip>:3000`
so a phone on the same network can reach the API.

**Secrets guard.** `apps/server/src/lib/env.ts` (L44-66) **refuses to boot** if
the JWT secrets are weak or identical: under 32 characters, containing
"change-me"/"example"/"placeholder", or too few distinct characters. The one
exception is when `NODE_ENV` is `development`/`test` (an unset `NODE_ENV`
defaults to `development`, L41) **and** `DATABASE_URL` points at localhost. The
`.env.example` values therefore work for local dev only. Generate real ones with
the `node -e …randomBytes(48)…` one-liner in `.env.example` before any deploy.

Other server env worth knowing (all in `.env.example`): `WORKER_CONCURRENCY`
(default 4), `CORS_ORIGINS`, optional `RECOVERY_EMAIL_WEBHOOK_URL`/`_SECRET`
for account recovery mail, and a Prisma `connection_limit` hint for load.

## Tests and quality gates

```sh
pnpm test                             # everything (turbo)
pnpm lint && pnpm format:check        # eslint + prettier (root scripts)
pnpm typecheck
pnpm --filter @warband/shared test    # formula snapshots, combat engine, schemas
pnpm --filter @warband/server test    # unit + integration suites
pnpm --filter @warband/mobile test    # vitest
pnpm --filter @warband/mobile test:e2e   # Playwright (e2e/playwright.config.ts)
```

Server suites in `apps/server/tests/`: `integration`, `community.integration`,
`hardening.integration` (refresh-token rotation, market caps, chat moderation,
rankings, ban+audit atomicity…), `review-upgrade.integration`, plus unit suites
(`conquest`, `env`, `push`, `reconcile`). The integration suites need Postgres +
Redis and skip themselves when those are unreachable. No commands were run while
writing this README. Treat the list as a map, not a result.

## Engineering rules, as the code enforces them now

1. **Resource mutations go through `settleResources()` / `spendResources()`
   inside a row-locked transaction.** `settleResources` does `SELECT … FROM
   "Village" … FOR UPDATE` (`services/economy.ts:97-111`). `gameTx`
   (`lib/prisma.ts:39-48`) runs READ COMMITTED transactions and retries
   deadlock and serialization victims up to twice, including the `P2010` +
   nested `40P01`/`40001` shape that raw `FOR UPDATE` queries produce (L12-31).
2. **Workers are idempotent.** Command resolution claims with
   `updateMany({ where: { id, status: "MARCHING" } … })` inside `resolveArrival`
   (`workers/handlers.ts:154+`) and no-ops on `count === 0`.
3. **Client time is cosmetic.** Countdowns render server timestamps.
4. **Everything is UTC; `worldSpeed` is applied when durations are computed.**
5. **Same-tick ordering holds at any worker concurrency.** v1 relied on
   `concurrency: 1`. Now `WORKER_CONCURRENCY` (default 4) parallelises
   *different* villages. Every arrive/return job calls `resolveDueAtVillage`
   (`workers/handlers.ts:138-152`), which walks **all** due commands for that
   target in `(arrivesAt, departedAt, id)` order. Claims and row locks serialise
   same-village work.
6. **Redis schedules; Postgres is the truth.** Worker side effects (follow-up
   jobs, socket emits, pushes) are written to a `GameOutbox` row in the same
   transaction as the game state (`effectsTx`, `lib/outbox.ts:16-29`) and then
   delivered by `flushOutbox` (L32-61, `FOR UPDATE SKIP LOCKED`). HTTP routes
   still commit first and then call `scheduleGameJob` (with a `.catch`, e.g.
   `routes/villages.ts:242`). A 60 s sweep (`startReconcileSweep`,
   `reconcile.ts:107`) resolves overdue rows in batches and flushes the outbox.
   Queue calls have a 2.5 s deadline (`lib/deadline.ts`) on a separate producer
   Redis connection. Startup `reconcile()` (`reconcile.ts:187`) runs in the
   background, so a Redis outage cannot block boot (`index.ts:46-55`).

**Goal:** be able to explain why rule 5 no longer needs `concurrency: 1`.
**Check:** given two attacks on village A and one on village B, all due in the
same second, you can say which pairs may run in parallel (A-vs-B), which may not
(the two on A), and which mechanism enforces the second answer (the due-list walk
plus the atomic `MARCHING → RESOLVED` claim).

## Operations

- `GET /health` is liveness. `GET /ready` checks Postgres and Redis and returns
  503 if either is down (`app.ts:51-52`).
- `SIGTERM`/`SIGINT` drain the worker and HTTP with a 10 s cap (`index.ts:23-44`).
- Upgrade runbook: `fabledocs4/04-upgrade-and-operations.md`, with
  `apps/server/scripts/upgrade-preflight.ts`.

## Admin

Set `role = 'ADMIN'` on a `User` row, then use the endpoints in
`apps/server/src/routes/admin.ts`:

- `GET /admin/metrics`
- `POST /admin/ban`
- `POST /admin/rename`
- `GET /admin/villages/:id`
- `POST /admin/adjust-resources` (audited)
- `POST /admin/worlds`, `PATCH /admin/worlds/:id` and `POST /admin/worlds/:id/events`
- `POST /admin/broadcast`
- `DELETE /admin/world-messages/:id`

Premium hooks exist (`User.premiumUntil`, `getQueueSlots`, `requirePremium`), but
nothing sells premium yet.

## Review notes (static reading, not reproduced)

- **The outbox flush delivers before it deletes.** `flushOutbox` sends emits,
  pushes and BullMQ adds *inside* the transaction that holds the row lock, and
  deletes the row last (`lib/outbox.ts:37-52`). If the queue add times out, or
  the delete or commit fails, the row is retried, and emits and pushes that already
  went out are sent again. The upgrade report calls duplicate invalidations
  harmless. Duplicate pushes are softened only by the per-process 30 s throttle
  in `lib/push.ts:10-39`.
- **One flusher per process.** The module-level `flushing` flag (`lib/outbox.ts:31-34`)
  makes a second concurrent `effectsTx` return without flushing. Its row is
  normally picked up by the loop that is already running (up to 100 rows). If that
  loop finished just before the new row committed, delivery waits for the next
  action or the 60 s sweep.
- **Routes are not on the outbox yet.** Build, train and command routes still
  commit and then schedule. A crash in that gap is covered only by the sweep, so
  the timer fires up to roughly a minute late.
