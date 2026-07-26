# 03 — Architecture Overview

**Governs:** everything. **Governed by:** [D1–D6, D12](00-START-HERE.md#4-decision-register).
**Read first:** [01-v1-postmortem.md](01-v1-postmortem.md), [02-product-spec.md](02-product-spec.md).

---

## 1. What you will learn

- How to shape a system around its *hardest requirement* instead of its most visible feature.
- The difference between a **source of truth** and a **wake-up mechanism**, and why confusing
  them is the defining mistake of v1's scheduler.
- Process topology: why "one process, three roles" decays into hidden single-instance
  assumptions, and what "horizontally honest" costs up front (almost nothing).
- How to write architectural rules (R1–R7) precise enough that a test suite can enforce them.

## 2. The load-bearing requirement

Warband's hardest requirement is not the village screen. It is:

> *Many attacks land on the same village in the same second, and the outcome must be
> deterministic, explainable, and identical no matter how healthy the server was.*

That sentence dictates the database (Postgres — real transactions, exact timestamps, indexed
"what is due" queries), the worker topology (serialized per target), the API contract (server
computes all times), the client (renders server timestamps, never trusts its own clock), and
roughly a third of the test plan. Every section below is downstream of it.

## 3. System context

```
        ┌─────────────────────┐   REST (JWT, idempotency keys)   ┌──────────────────────┐
        │  apps/mobile        │ ───────────────────────────────► │  apps/api            │
        │  Expo RN            │ ◄─────────────────────────────── │  Fastify             │
        │  · TanStack Query   │      Socket.IO (server→client    │  routes → services   │
        │  · Zustand          │        invalidation signals)     └─────────┬────────────┘
        │  · packages/rules   │ ◄──────────────┐                           │ transactions
        │    (previews only)  │                │                           ▼
        └─────────────────────┘         ┌──────┴──────────┐        ┌───────────────┐
                 ▲                      │ Socket.IO layer │        │ PostgreSQL 16 │ ◄─ TRUTH
                 │ APNs/FCM push,       │ (Redis adapter, │        │ scheduled_    │
                 │ Live Activities      │  any instance)  │        │ event table   │
                 │                      └──────▲──────────┘        └──────┬────────┘
        ┌────────┴────────┐                    │ pub/sub                  │ claim loop (poll)
        │  Push pipeline  │◄───────────────────┼──────────────────────────┤
        └─────────────────┘                    │                          ▼
                                        ┌──────┴──────────┐        ┌──────────────────────┐
                                        │  Redis 7        │        │  apps/resolver       │
                                        │  locks · limits │        │  shard workers,      │
                                        │  cache · pubsub │        │  one writer/village  │
                                        └─────────────────┘        └──────────────────────┘
```

Two things are *absent* from this picture by design:

- **No per-event Redis jobs.** v1 mirrored every future event into a delayed BullMQ job and
  then needed three recovery layers to keep Redis and Postgres agreeing. v2's resolver polls
  the `scheduled_event` table directly (D3). Postgres is both the truth *and* the alarm
  clock; there is nothing to reconcile because there is only one copy of the schedule.
- **No client-authoritative anything.** The client's copy of `packages/rules` exists to
  render previews. Every number that matters comes back from the server.

## 4. Deployables

| App | Role | Scales by | State it may hold |
|---|---|---|---|
| `apps/api` | HTTP surface: auth, commands, queries, socket handshake | Adding instances behind the LB | **None.** All shared state in Postgres/Redis (D12) |
| `apps/resolver` | The dispatch loop + event resolution | Adding instances; shards rebalance via leases | Its shard lease (in Redis), nothing else |
| `apps/mobile` | Expo RN client | — | UI state, tokens, cache |
| `apps/admin` | Web panel: moderation queue, support tools, world management, battle replay | Instances | None |

`api` and `resolver` are separate deployables **from the first commit** (D2). v1 ran one
process with three roles and paid for it: in-memory rate limiters that multiply by instance
count, socket emits that only reach local connections, an event scheduler guarded by an
in-process boolean. None of those bugs are *possible* here, because the rule is mechanical:

> **R0 (honesty rule).** No module may hold cross-request state in process memory. If two
> instances of the app would behave differently than one, the design is wrong. Cross-request
> state lives in Postgres (durable) or Redis (ephemeral), chosen by whether losing it may
> change a game outcome (Postgres) or merely cost efficiency (Redis).

In development, a single `pnpm dev` runs all deployables in one terminal via Turborepo —
separate processes, shared docker-compose Postgres/Redis. The dev experience is one command;
the production topology is honest.

## 5. Package layout and the dependency wall

```
packages/
  rules/         PURE. Formulas, combat, travel, costs, PRNG, replay. No I/O, no clocks.
  protocol/      Zod schemas, route contracts, socket event names, error codes.
  client-core/   Server-clock sync, query-key vocabulary, offline/session logic. No React.
apps/
  api/           Fastify. routes/ → services/ → db. Imports rules, protocol.
  resolver/      Dispatch loop + handlers. Imports rules, protocol. NO Fastify.
  mobile/        Expo. Imports rules, protocol, client-core. NO Prisma, no server code.
  admin/         Web panel. Imports protocol.
```

Allowed dependency edges (enforced by ESLint boundaries in CI — see
[04-monorepo-and-tooling.md](04-monorepo-and-tooling.md)):

```
rules      → (nothing)
protocol   → rules            (schemas may reference rule types)
client-core→ protocol, rules
api        → protocol, rules
resolver   → protocol, rules
mobile     → client-core, protocol, rules
admin      → protocol
```

An import that violates an edge fails CI. This wall is what keeps `rules` pure (D7) — purity
enforced by review alone decays; purity enforced by the module graph and a lint rule does not.

## 6. The two kinds of state

Everything in the game is one of these, and the schema marks which:

**Continuous state** — resources, loyalty. Never ticked. Stored as an anchor
`(value_at, updated_at)` plus a derivable rate; the current value is
`clamp(value_at + rate × (now − updated_at), 0, cap)` computed on demand. Idle villages cost
zero CPU. This is v1's best idea, kept verbatim, including the two-wrapper discipline: a
locking `settle` for mutations, a lock-free `peek` for reads. See
[09-api-and-command-pipeline.md](09-api-and-command-pipeline.md) §4.

**Discrete state** — arrivals, build completions, recruitment batches, event boundaries.
Every one is a row in `scheduled_event` with a `resolve_at` slot and a `seq`. Discrete events
are the *only* things that change continuous anchors besides direct player mutations. See
[08-timing-engine.md](08-timing-engine.md).

## 7. The seven timing rules

Normative. Each maps to named tests in [16-testing-strategy.md](16-testing-strategy.md) §4.

- **R1 — The server clock is the only clock.** Client timestamps are requests, validated
  and discarded. Nothing the client sends carries authority over time.
- **R2 — Time is quantized to a 100 ms grid** (D4). Arrival times round *down* to a slot
  boundary at scheduling time, not resolution time. Ten meaningful slots per second: enough
  for wave-tightness skill, coarse enough that connection quality is not destiny. The grid
  is published in-game.
- **R3 — Within a slot, launch order wins.** Two events in the same slot resolve in `seq`
  ascending — the command dispatched earlier resolves first. Deterministic, explainable,
  and not gameable by having a faster connection at landing time.
- **R4 — One writer per target.** All events for a village resolve on exactly one worker,
  serially. Fifty simultaneous attacks are a fifty-element ordered queue, never fifty racing
  transactions.
- **R5 — Resolution is idempotent and transactional.** Read state → run pure rules → write
  state + report → mark resolved, in one transaction, with a uniqueness constraint making
  retry-after-crash produce the same row once.
- **R6 — Lag must not change outcomes.** The resolver computes *as of* `resolve_at`, never
  `now()`. Ten minutes behind means ten minutes of events drained in logical order with
  bit-identical results. This is the single most-violated rule in homegrown implementations;
  v1 violated it in small ways ([01 §4](01-v1-postmortem.md)).
- **R7 — The rules engine is pure.** No I/O, no wall clock, no ambient randomness. The PRNG
  is seeded from `(world_seed, event_id)`, so luck is deterministic per event and every
  battle replays bit-for-bit (constraint 5).

## 8. The four data paths

**Write path (player command).**
`route → auth → Zod parse → idempotency check → gameTx { settle → validate → mutate →
insert scheduled_event(seq) } → commit → respond with server-computed resolve_at → emit
socket signal`. Locks follow the canonical order (village → player → alliance, ids sorted
within a set) inherited from v1. Full spec: [09](09-api-and-command-pipeline.md).

**Resolution path.**
`dispatch loop claims due events for its shards (ORDER BY resolve_at, seq) → per-village
serialized handler → gameTx { settle as-of resolve_at → rules.resolve(...) → write state,
report, follow-on events } → commit → drain side-effects (socket, push)`. Full spec:
[08](08-timing-engine.md).

**Read path.**
No locks, no writes, ever. `peek` computes derived values; list endpoints are batched (v1's
N+1 village view is a named anti-pattern). Reads carry a **watermark** (world version) so
the client can ask "what changed since?" on reconnect. Full spec: [09](09-api-and-command-pipeline.md) §7,
[10](10-realtime-and-notifications.md) §5.

**Realtime path.**
Socket.IO, Redis adapter, server→client only, and the payloads are *invalidation signals,
not state* — a dropped event costs a stale card, never a wrong game state. The client
refetches through the read path. v1's design, kept, now multi-instance-correct. Full spec:
[10](10-realtime-and-notifications.md).

## 9. Postgres vs Redis responsibilities

| Concern | Store | Why |
|---|---|---|
| All game state, users, reports | Postgres | Truth. Transactions, constraints. |
| The schedule (`scheduled_event`) | Postgres | Truth *and* alarm (D3). One copy, nothing to reconcile. |
| Rate limits | Redis `INCR`+`EXPIRE` | Shared across instances; loss is harmless. |
| Socket fan-out | Redis pub/sub (adapter) | Reach sockets on any instance. |
| Singleton roles (event rotation, sweeps, shard assignment) | Redis lease (`SET NX PX` + renewal) | Exactly-one-runner without a coordinator. Loss = brief pause, not corruption. |
| Hot caches (rankings, map tiles) | Redis, TTL'd | Recomputable. |
| Push batching buffers | Redis | Survive instance recycling. |

The test for "which store": *if this key vanished, could a game outcome change?* If yes it
was never allowed in Redis.

## 10. Worlds are shards

Global tables: `user`, `session`, `device`, `push_token`, `purchase`. Everything else carries
`world_id` and a compound index leading with it. Each world has a config row (speed, size,
grid settings, night-bonus window, endgame condition) and a `seed` (D7's replay root).
Resolver shards are assigned per `(world_id, shard)` pair, so a stuck world drains alone and
an accelerated test world runs production code at 100× without touching neighbors. Identity
is global; *characters* are per-world (`player` row per world, `@@unique(user_id, world_id)`).

## 11. Failure modes, walked

| Failure | What happens | Why it's safe |
|---|---|---|
| Resolver crash mid-battle | Transaction rolls back; lease expires; another worker claims the shard and re-resolves | R5 idempotency; result uniqueness constraint |
| Resolver down 10 min | Backlog drains in `(resolve_at, seq)` order on restart; outcomes bit-identical | R6 lag invariance; the schedule is just rows |
| Redis lost entirely | Rate limits reset, sockets reconnect, leases re-acquire. **No game state moved.** | D3/D12 — Redis never held truth |
| API instance dies | LB routes around it; idempotency keys make client retries safe | D9 |
| Postgres failover | Brief write outage; resolver resumes from the table | Single source of truth |
| Two resolvers claim one shard | Lease prevents; if it races anyway, the per-event atomic claim makes the loser a no-op | R5, tested in chaos suite |
| Clock skew on a host | Ordering unaffected (stored `resolve_at`, not wall clock); skew > 500 ms alarms and the worker stops claiming | R6; [17](17-observability-and-operations.md) |

## 12. What changed from v1, in one table

| Area | v1 | v2 | Doc |
|---|---|---|---|
| Scheduling | Row + mirrored BullMQ delayed job + 3 recovery layers | `scheduled_event` + DB claim loop; zero mirroring | [08](08-timing-engine.md) |
| Ordering | `(arrivesAt ms, departedAt, id)`, unquantized | 100 ms slots + global `seq` | [08](08-timing-engine.md) |
| RNG | `Math.random()` at resolve time (predictable, unreplayable) | Seeded PRNG from `(world_seed, event_id)` | [05](05-rules-engine.md) |
| Rules location | Split: formulas in `shared`, stateful logic in server services | All decisions in `packages/rules`; services only load/store | [05](05-rules-engine.md) |
| Process model | One process, three roles, in-memory state | Separate `api`/`resolver`, R0 honesty rule | this doc |
| Idempotent intake | None (client retry could double-send) | Idempotency keys on every mutation | [06](06-protocol-and-contracts.md) |
| Forensics | None | `action_log` + device/IP from day one | [15](15-security-and-anticheat.md) |
| Scheduled sends | Immediate sends only | Desired-landing-slot scheduling, troops reserved | [02](02-product-spec.md) |
| Client timers | Server timestamps, ticked in JS state | Clock-sync offset + UI-thread rendering | [11](11-mobile-client.md) |

What v1 got *right* is kept deliberately: lazy settlement, settle/peek split, the lock-order
discipline, `ON CONFLICT` over upsert-in-transaction, support stacks keyed by origin,
denormalized command ownership, JSON report snapshots, invalidation-signal sockets,
single-flight token refresh. The postmortem ([01](01-v1-postmortem.md)) marks each KEEP/REDO.

## 13. Back-of-envelope scale model

Target: 20k concurrent players, 200k villages, one hot world.

- **Steady state:** ~50–200 events/sec resolved. One claim query per 50 ms per shard set,
  batch ≤ 500 — trivially inside Postgres capacity with the partial index on
  `(world_id, resolve_at) WHERE status='pending'`.
- **Operation spike:** 500 armies on 20 villages in 3 s = 25 serialized queues of ~20 — each
  village drains in well under a second; parallel across villages (R4).
- **The churn problem:** `scheduled_event` writes ~1–5M rows/day at peak. Partition by day,
  detach-and-drop resolved partitions after the retention window
  ([07](07-data-model.md) §8) — this is what keeps autovacuum alive, and it is the one piece
  of operational complexity D3 costs.

## 14. Common mistakes

- **Treating the queue as the truth.** The moment "is this due?" is answered by Redis
  instead of Postgres, you need reconciliation, and reconciliation grows layers forever.
- **Resolving with `now()`.** It works perfectly until the first slow deploy, then produces
  unreproducible outcomes. R6 exists because this bug is invisible in development.
- **"We'll split the process later."** Later never has budget, and by then a dozen modules
  quietly assume locality. The honesty rule is nearly free on day one.
- **Letting the client compute anything binding.** Preview and authority must be the same
  code (shared rules) but never the same *call site*.
- **Premature microservices.** Two deployables is the right number. Not eight.

## 15. Exercises

1. Diagram v1's three recovery layers from [`../fabledocs/readme.md`](../fabledocs/readme.md) §5,
   then diagram v2's recovery story. Count the moving parts in each.
2. Write the SQL for the dispatch loop's claim query from R2–R4 alone, before reading
   [08](08-timing-engine.md). Compare.
3. Find every place in v1's server where two instances would misbehave (start from
   readme §14). For each, name which v2 rule (R0, D12) forbids it.
4. Argue against D3: what does BullMQ give that a poll loop doesn't? Write the counter-case,
   then read [08 §11](08-timing-engine.md) for the rebuttal we chose.

## 16. Definition of done

- [ ] Every team member can state R1–R7 from memory and cite what breaks if each is dropped.
- [ ] The dependency wall is expressed in lint config and CI fails on violation.
- [ ] docker-compose + `pnpm dev` boots api + resolver + Postgres + Redis in one command.
- [ ] The failure-mode table (§11) is reproduced as runnable chaos-test stubs, red until M3.
