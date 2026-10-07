# Project State — Warband / spacegamev2

Snapshot of the project as of the end of the three August 2026 fix waves
(commit `11522fe` plus the **uncommitted** wave diff: 53 modified code files,
+2,209/−377, plus 7 new files — two migrations, two test files, three new
mobile modules — and the doc-pack edits). Companions:
`00-session-report.md` and `02-session-report-fix-waves.md` for how it got
here; `03-open-decisions.md` for what is deliberately still open;
`fabledocs3/pm-onboarding.md` for the product-side view.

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
        RQ["TanStack Query<br/>~42 hooks incl. full<br/>alliance management"]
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

    PG[("PostgreSQL 16<br/>source of truth<br/>Prisma 6, 23 models")]
    RD[("Redis 7<br/>BullMQ delayed jobs<br/>+ rate-limit store<br/>(dedicated fail-fast conn)")]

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
  inside row-locked transactions; `gameTx` retries deadlock victims —
  including raw-lock deadlocks, which Prisma 6 wraps as `P2010` with the
  Postgres code in `meta.code` (the retry was dead code until the wave-3
  unwrap; confirmed by a live forced deadlock).
- Workers are idempotent via atomic status claims; side effects (jobs,
  socket emits, pushes) apply only **after commit** and are best-effort:
  a post-commit Redis failure is logged, never a 500 (a 500 on an
  already-marched command invites a retry = a SECOND army), and the
  reconcile sweep re-adds any lost job.
- The reconcile sweep is poison-proof: `resolveOverdue` isolates errors
  per item and failures don't count as progress, so one wedged row can't
  kill the safety net (or boot) for everything behind it.
- Ownership of support stacks is DERIVED (`supportFromVillage.playerId`),
  so every path that changes village ownership — conquest, account
  deletion — must detach that village's stationed support and cancel its
  in-flight SUPPORT, or the troops change hands with the village.
- Clients never compute outcomes; they render server timestamps —
  compared against `serverNow()` (skew estimated from the HTTP `Date`
  header, latency-compensated), not the raw device clock.
- The process drains on SIGTERM/SIGINT (worker ∥ HTTP close together, then
  queue ∥ prisma, 10s cap); a BullMQ `"error"` listener keeps a Redis blip
  from killing the combined API+worker process.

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
    W->>R: schedule return job (post-commit, best-effort)
    W->>S: emit command:resolved, report:new
    S-->>C: invalidation hints → refetch
    Note over P,R: crash between commit and schedule?<br/>60s reconcile sweep re-adds the job<br/>(deterministic jobId = idempotent;<br/>per-item error isolation — one poisoned<br/>row can't kill the sweep)
```

> **Superseded detail (checked against the code on 2026-10-07):** the
> September review upgrade (migration `20260904120000_review_upgrade`) moved
> the *worker* side effects onto a transactional outbox. Worker handlers now
> run inside `effectsTx` (`apps/server/src/lib/outbox.ts:16-29`). That writes
> the follow-up jobs, emits and pushes as a `GameOutbox` row in the same
> transaction as the game state. `flushOutbox` (L32-61) then delivers rows
> with `FOR UPDATE SKIP LOCKED` and deletes each row only after it has been
> delivered. The reconcile sweep also calls `flushOutbox`
> (`apps/server/src/reconcile.ts:86`). The "W→R schedule return job
> (post-commit, best-effort)" arrow above is therefore now at-least-once.
> Delivery happens *inside* the flush transaction, before the row is deleted,
> so a failed delete or commit re-sends the emits and pushes. HTTP routes still
> follow commit-then-schedule (for example `routes/villages.ts:242` and
> `routes/commands.ts:67`) and rely on the 60 s sweep.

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

23 models total (also: AdminAuditLog, NewsCard). 7 migrations — the two
newest are `20260806120000_ci_unique_names` (DB-enforced case-insensitive
uniqueness: `Player_worldId_name_ci_key` / `Alliance_worldId_tag_ci_key`
functional unique indexes on `lower(name)`/`lower(tag)`) and
`20260807102359_perf_indexes_alliance_shipment` (`Player.allianceId`;
`TradeShipment(fromVillageId, kind, departedAt)` for the anti-pushing 24h
aggregate). Notable columns: `Command.ownerPlayerId` (armies returning to
a lost village die), `Village.loyalty` + anchor timestamp (fractional
regen without losing sub-hour progress), `TradeShipment.kind`
(anti-pushing exemption for ratio-compensated offer legs — though offer
NET imbalance now counts against the cap too, see §5).

Retention (hourly slot of the reconcile sweep; bounded 5,000 rows per
table per pass): Reports 30 days, RESOLVED/CANCELLED Commands 7 days,
DONE TradeShipments 25 hours (the pushing aggregate looks back 24h),
expired RefreshTokens purged. The 30-day report window is awaiting
product sign-off (`03-open-decisions.md` §2) — everything else is pure
engineering hygiene.

## 5. Security & fairness posture

| Layer | State |
|---|---|
| AuthN | argon2id, 15-min access JWT + 30-day refresh with **jti rotation** (single redemption), logout single/everywhere, revocation on ban/delete, HS256 pinned |
| AuthZ | per-request DB-loaded user + active player; ownership checks on every mutating path; admin role DB-authoritative + audit-logged |
| Rate limiting | Redis-backed global per-IP (300/min) + stricter per-route (register 5/min, login 15/min, refresh 60/min, world-join 3/min) on a **dedicated fail-fast Redis connection** + `skipOnError` (Redis outage → unthrottled, not a hung API); in-memory limiters for chat/commands; socket handshake 20/10s per IP (keyed on the **rightmost** X-Forwarded-For hop when `TRUST_PROXY` — leftmost is attacker-chosen) + 5 sockets/player |
| Input | zod on every body/query; length/bounds everywhere (map coords ≤1000); chat trim + control-char rejection; player names + alliance tags case-insensitive-unique **at the DB** (functional unique indexes, migration `ci_unique_names`) + padding-proof; admin renames obey `playerNameSchema`; admin resource adjusts are finite bounded ints |
| Economy integrity | escrowed offers reserve merchants; 10-offer cap; **direct-send anti-pushing cap** (100k/24h/recipient, atomic via sender Player-row lock); **accepted offers count their NET imbalance against the same cap** (closes the lopsided-offer channel; balanced trades unaffected; own villages exempt — awaiting product sign-off); **self-attacks rejected at send time** (`BAD_TARGET`) and mid-flight self-captures bounce without a battle (`attack-bounced`); 3:1 offer ratio; negative-cost guard; conservation verified by concurrency probes (races: 1 winner, resources conserved) |
| Conquest integrity | capture detaches the old owner's stationed support + cancels in-flight SUPPORT (no troop theft via recall); loser's points re-summed; defender keeps full BATTLE forensics on capture; rim respawn savepoint-isolated + 3× retried |
| Known remaining HOLEs (deferred to v2 by `fabledocs/anticheat.md`) | botting, event-score farming, predictable RNG, no forensic logging (the *pushing* HOLE is closed on both channels; the self-attack shuttle is closed) |

## 6. Quality infrastructure

| Piece | State |
|---|---|
| CI | GitHub Actions: Postgres+Redis services, migrations, typecheck ×3, lint, shared+server+mobile tests, **anti-hollow-green guard** (fails if integration suites skip) |
| Server tests | 70 (6 files) against live infra: races, battle e2e, conquest incl. mid-flight bounce + support detachment, trading incl. the closed exploits + the send-cap race, events incl. mid-sprint baselines, deletion succession/disband/ghost-support, admin audit atomicity, reconcile poison isolation (`reconcile.unit.test.ts`), push-token pruning (`push.unit.test.ts`) |
| Shared tests | 44: combat spec, formula snapshots (rebalance = deliberate diff — incl. the worldSpeed/warehouse-floor fixes), schema rules |
| Mobile tests | 19: session store, api client refresh/retry, socket event mapping (incl. `alliance:kicked` / `alliance:role-changed`) |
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
fabledocs4/        session reports (00, 02) + this state doc + open decisions
.github/workflows  CI
docker-compose.yml Postgres 16 + Redis 7 (loopback-bound, healthchecked)
```

## 8. Open items awaiting a decision

Tracked in detail in `03-open-decisions.md`:

1. **Uncommitted working tree** — all three fix waves (53 modified code
   files plus 7 new: two migrations, two test files, three mobile modules)
   sit on top of `11522fe`, tested green but not committed/pushed.
2. **Offer-cap game-rule change** — implemented and shipped in the tree;
   needs product sign-off (it changes what a legal trade is).
3. **Report retention = 30 days** — was "forever"; needs product sign-off.
4. **Standings/rankings TTL cache** — deliberately NOT added; freshness
   vs. cost is a product call.

## 9. Honest gaps (ranked)

1. **No analytics/telemetry** — cannot measure retention/funnel/economy;
   prerequisite for every roadmap item in `fabledocs3/feature-ideas-research.md`.
2. **No end-of-world / seasons** — worlds run forever (genre's biggest
   structural retention risk).
3. **Monetization unwired** — premium hook exists (`premiumUntil`, queue
   slots), nothing sells it; recommended stack documented.
4. **Single-process assumptions** — in-memory chat/command limiters,
   per-process event-scheduler flag; fine at current scale, enumerated for v2.
5. **No email verification / password reset**; no moderation UI (API-only);
   report growth now bounded by the 30-day retention (pending sign-off).
6. **Naming identity crisis** — repo says space, game says medieval;
   decision doc ready (`fabledocs3/naming-review.md`).
7. **ABBA lock-order quirk** between queue-item handlers and capture paths
   — neutralized by the now-working `gameTx` deadlock retry rather than
   restructured; a candidate for a v2 lock-ordering pass.
