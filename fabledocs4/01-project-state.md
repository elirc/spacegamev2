# Project State — Warband / spacegamev2

Snapshot of the project as of the end of the hardening + quality-infra
session (commit `7bf152b` plus the uncommitted quality wave). Companion:
`00-session-report.md` for how it got here; `fabledocs3/pm-onboarding.md`
for the product-side view.

---

## 1. What this is

A server-authoritative, real-time strategy game (Tribal Wars lineage):
persistent multi-world map, villages, real-time build/train/march timers,
deterministic combat, alliances with a shared war room, trading with
merchant logistics, conquest via loyalty, auto-rotating public events, and
a 6-tab Expo mobile client. Feature-complete v1; pre-launch, pre-analytics,
pre-monetization.

## 2. System architecture

```mermaid
flowchart LR
    subgraph Mobile["apps/mobile — Expo / React Native"]
        UI["6 tabs + hidden screens<br/>Expo Router"]
        RQ["TanStack Query<br/>~40 hooks"]
        SIO["socket.io-client<br/>receive-only"]
        SS["Zustand stores<br/>tokens in SecureStore"]
        UI --> RQ
        SIO -- "events → invalidate" --> RQ
        UI --> SS
    end

    subgraph Server["apps/server — one Node 22 process"]
        API["Fastify 5 API<br/>zod-validated routes"]
        SOCK["Socket.io<br/>player/alliance/world rooms"]
        WORK["BullMQ workers<br/>concurrency 4"]
        REC["Reconciler<br/>boot drain + 60s sweep"]
        PUSH["Expo push<br/>batched + throttled"]
    end

    subgraph Shared["packages/shared"]
        CFG["game config + formulas<br/>+ deterministic combat<br/>+ zod schemas"]
    end

    PG[("PostgreSQL 16<br/>source of truth<br/>Prisma 6, 22 models")]
    RD[("Redis 7<br/>BullMQ delayed jobs<br/>+ rate-limit store")]

    RQ -- "REST + Bearer JWT" --> API
    SIO -- "handshake (JWT)" --> SOCK
    API --> PG
    API -- "schedule jobs" --> RD
    RD -- "due jobs" --> WORK
    WORK --> PG
    WORK -- "post-commit effects" --> SOCK
    WORK --> PUSH
    REC --> PG
    REC --> RD
    Server -.imports.- CFG
    Mobile -.imports.- CFG
```

Key invariants ("the physics"):
- **Postgres is truth; Redis schedules.** Every game timer is a BullMQ
  delayed job with a deterministic jobId (`name_entityId`), so re-adds
  dedupe and a Redis wipe self-heals from DB state.
- All resource mutations go through `settleResources`/`spendResources`
  inside row-locked transactions; `gameTx` retries deadlock victims.
- Workers are idempotent via atomic status claims; side effects (jobs,
  socket emits, pushes) apply only **after commit**.
- Clients never compute outcomes; they render server timestamps.

## 3. Timer lifecycle (the heart of the game)

```mermaid
sequenceDiagram
    participant C as Client
    participant A as Fastify API
    participant P as Postgres
    participant R as Redis (BullMQ)
    participant W as Worker
    participant S as Socket.io

    C->>A: POST /commands (attack)
    A->>P: tx: validate, lock village,<br/>spend troops, insert Command
    P-->>A: commit (arrivesAt)
    A->>R: add job command.arrive_id (delay)
    A-->>C: 201 (server timestamps)
    Note over R: …travel time passes…
    R->>W: job due
    W->>P: tx: claim (updateMany status),<br/>resolve battle, write reports
    P-->>W: commit
    W->>R: schedule return job (post-commit)
    W->>S: emit command:resolved, report:new
    S-->>C: invalidation hints → refetch
    Note over P,R: crash between commit and schedule?<br/>60s reconcile sweep re-adds the job<br/>(deterministic jobId = idempotent)
```

Battle ordering: same-tick commands resolve in `(arrivesAt, departedAt,
id)` order; per-village ordering holds at any worker concurrency via
due-list walking + row locks. Bench: 1,000-attack wave drain measured by
`scripts/bench-wave.ts` (guarded: `BENCH=1` + localhost DB only).

## 4. Data model (core relations)

```mermaid
erDiagram
    User ||--o{ Player : "one per world"
    User ||--o{ RefreshToken : "jti sessions"
    World ||--o{ Player : ""
    World ||--o{ Village : ""
    World ||--o{ Event : "auto-rotating"
    World ||--o{ WorldMessage : "world chat"
    Player ||--o{ Village : "0 = barbarian"
    Player }o--o| Alliance : "role L/O/M"
    Alliance ||--o{ AllianceMessage : ""
    Alliance ||--o{ AllianceInvite : "invites + applications"
    Village ||--o{ Building : "10 types"
    Village ||--o{ BuildQueueItem : ""
    Village ||--o{ TrainQueueItem : ""
    Village ||--o{ VillageUnit : "garrison + support origin"
    Village ||--o{ Command : "origin/target"
    Command ||--o{ CommandUnit : ""
    Village ||--o{ TradeOffer : "escrowed"
    Village ||--o{ TradeShipment : "kind SEND|OFFER"
    Event ||--o{ EventScore : "baseline + score"
    Player ||--o{ PlayerBadge : "permanent"
    Player ||--o{ Report : "7 types"
```

25 models total (also: AdminAuditLog, NewsCard). 5 migrations. Notable
columns: `Command.ownerPlayerId` (armies returning to a lost village die),
`Village.loyalty` + anchor timestamp (fractional regen without losing
sub-hour progress), `TradeShipment.kind` (anti-pushing exemption for
ratio-compensated offer legs).

## 5. Security & fairness posture

| Layer | State |
|---|---|
| AuthN | argon2id, 15-min access JWT + 30-day refresh with **jti rotation** (single redemption), logout single/everywhere, revocation on ban/delete, HS256 pinned |
| AuthZ | per-request DB-loaded user + active player; ownership checks on every mutating path; admin role DB-authoritative + audit-logged |
| Rate limiting | Redis-backed global per-IP (300/min) + stricter per-route (register 5/min, login 15/min, refresh 60/min, world-join 3/min); in-memory limiters for chat/commands; socket handshake 20/10s per IP + 5 sockets/player |
| Input | zod on every body/query; length/bounds everywhere; chat trim + control-char rejection; player names case-insensitive-unique + padding-proof |
| Economy integrity | escrowed offers reserve merchants; 10-offer cap; **direct-send anti-pushing cap** (100k/24h/recipient); 3:1 offer ratio; negative-cost guard; conservation verified by concurrency probes (races: 1 winner, resources conserved) |
| Known remaining HOLEs (deferred to v2 by `fabledocs/anticheat.md`) | botting, self-attack resource shuttle, event-score farming, predictable RNG, no forensic logging |

## 6. Quality infrastructure

| Piece | State |
|---|---|
| CI | GitHub Actions: Postgres+Redis services, migrations, typecheck ×3, lint, shared+server+mobile tests, **anti-hollow-green guard** (fails if integration suites skip) |
| Server tests | 58 (4 files) against live infra: races, battle e2e, conquest, trading incl. the closed exploits, events, worlds, chat, auth rotation |
| Shared tests | 44: combat spec (20 cases), formula snapshots (rebalance = deliberate diff), schema rules |
| Mobile tests | 17: session store, api client refresh/retry, socket event mapping |
| Lint/format | ESLint 10 flat + typescript-eslint + Prettier, clean, in CI |
| Fresh clone | `pnpm install` → shared auto-builds (`prepare`), Prisma client auto-generates (`postinstall`); `.env` auto-consumed; boot verified end-to-end |

## 7. Repository layout

```
apps/server        Fastify API + BullMQ workers + reconciler (one process)
apps/mobile        Expo RN client (6 tabs), vitest smoke tests
packages/shared    config, formulas, combat engine, zod schemas (both sides)
fabledocs/         v1 as-built + anticheat audit (honest threat model)
fabledocs2/        v2 rebuild spec pack (19 docs + curriculum)
fabledocs3/        PM onboarding · naming/space-theme review · feature+monetization research
fabledocs4/        this report pair
.github/workflows  CI
docker-compose.yml Postgres 16 + Redis 7 (loopback-bound, healthchecked)
```

## 8. Honest gaps (ranked)

1. **No analytics/telemetry** — cannot measure retention/funnel/economy;
   prerequisite for every roadmap item in `fabledocs3/feature-ideas-research.md`.
2. **No end-of-world / seasons** — worlds run forever (genre's biggest
   structural retention risk).
3. **Monetization unwired** — premium hook exists (`premiumUntil`, queue
   slots), nothing sells it; recommended stack documented.
4. **Single-process assumptions** — in-memory chat/command limiters,
   per-process event-scheduler flag; fine at current scale, enumerated for v2.
5. **No email verification / password reset**; no moderation UI (API-only);
   report growth unbounded by design.
6. **Naming identity crisis** — repo says space, game says medieval;
   decision doc ready (`fabledocs3/naming-review.md`).
