# ⚔️ Warband

A server-authoritative, Tribal Wars-style multiplayer strategy game. Expo (React
Native) client · Node 22 + Fastify API · PostgreSQL via Prisma · BullMQ + Redis
for every game timer · Socket.io realtime · shared config/formulas/Zod package.

The five design docs in the master spec are the single source of truth. Static
game config (unit stats, building costs, coin cost) lives **only** in
`packages/shared/src/config` — never in the DB.

## Layout

```
apps/
  mobile/   Expo app (Expo Router, Zustand, TanStack Query, socket.io-client)
  server/   Fastify API + BullMQ workers (one process, two roles)
packages/
  shared/   config tables · formulas · combat engine · Zod schemas — imported by BOTH apps
```

## Prerequisites

- Node 22, pnpm 9
- Docker (for Postgres 16 + Redis 7) — or any reachable Postgres/Redis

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
(in `.env` or the shell) so a phone on the same network can reach the API.

## Tests

```sh
pnpm test          # everything (turbo)
pnpm --filter @warband/shared test   # formula snapshots (levels 1–25) + combat engine
pnpm --filter @warband/server test   # isolated pure tests; no database imports
pnpm --filter @warband/server test:integration # disposable Postgres + Redis, requires Docker
pnpm --filter @warband/server bench:bots       # 500 bots, 3 villages each, disposable fixture
```

The integration runner provisions fresh Postgres and Redis containers, applies
migrations, runs the suite, and removes its containers. Required infrastructure
failures fail the run. It never uses the ordinary application database or queues.

## Engineering rules (Doc 01 §10 — enforced in code)

1. Every resource mutation goes through `settleResources()` /
   `spendResources()` inside a row-locked transaction (`SELECT … FOR UPDATE`).
2. Workers are idempotent: they re-check DB state (atomic status claims) before
   applying effects.
3. Client time is cosmetic — all countdowns render server timestamps.
4. Everything is UTC; `worldSpeed` is applied at scheduling time.
5. Same-tick battles resolve in `(arrivesAt, departedAt, id)` order under locks,
   including when workers run concurrently.
6. On boot, `reconcile()` resolves overdue timers and re-schedules future jobs
   (deterministic BullMQ jobIds make re-adds no-ops). Redis schedules; Postgres
   is the truth.

## Admin

Set `role = 'ADMIN'` on an authorized human `User` row. The profile screen then
opens the computer-empire console, with world controls, profiles, weighted
spawning, individual configuration, diagnostics, and rollback. Existing moderation
endpoints remain under `/admin/*`. Premium hooks
exist (`User.premiumUntil`, `getQueueSlots`, `requirePremium`) but nothing
sells premium in v1.

Computer empires start disabled globally and per world. Their decisions use the
ordinary game services; custom rate/cost/combat advantages are explicit settings.
See [the operator guide](docs/autonomous-empires-operations.md),
[the improved project prompt](docs/autonomous-empires-prompt.md), and
[the implementation and verification report](docs/autonomous-empires-status.md).
The [engineering plan](docs/autonomous-empires-plan.md) records the original design.

## Full loop (definition of done)

register → build → train → scout → raid barbarian → read report → mint coin →
conquer barbarian → create alliance → send support — all covered by the
integration suite.
