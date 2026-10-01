# Warband v2 — Rebuild Design Pack & Engineering Curriculum

**Status:** Normative spec. **Date:** July 2026, revised August 2026 (v1 hardening waves —
see [01 §5](01-v1-postmortem.md)).
**Audience:** the engineer(s) rebuilding Warband from scratch — written so a junior software engineer can follow it as a structured learning program while producing a production system.

---

## 1. What this is

Warband v1 (the code in `apps/` and `packages/` today) works. It is server-authoritative, its
dupe races are closed and regression-tested, and it survived its own review cycles. It is also
a first draft: the scheduler is an alarm-clock bolted to a job queue with three layers of
recovery tape over it, the combat RNG is predictable, there is zero forensic logging, several
components silently assume they are the only process in the world, and the game rules are
smeared across `packages/shared` and the server's service layer.

Since that July snapshot, three hardening waves (August 2026, ~60 fixes, adversarially
reviewed) closed many point defects in place — batched reads, real CI, a working deadlock
retry, several game-rule holes — without touching the topology. [01 §5](01-v1-postmortem.md)
itemizes the deltas; [02](02-product-spec.md) folds the rule changes in as spec. The
critique above still describes the *architecture*, which is exactly why the waves sharpen
rather than weaken the case for v2: sixty fixes hardened every layer except the shape.

This pack is the spec for **v2: the same game, rebuilt on a sounder spine.** It is not a
refactor guide — v2 is a fresh repository that reuses v1's *lessons* (and, where they earned
it, v1's *designs*), not its code.

It is also, deliberately, a **curriculum**. Every document teaches the concepts it uses,
names the classic mistakes in its area, and ends with exercises. A junior engineer who builds
v2 by following this pack in order will come out the other side knowing relational modeling,
transaction and locking discipline, distributed scheduling, deterministic simulation,
protocol design, mobile client architecture, and how to test all of it — because the game
demands every one of those, for real, with no toy examples.

Two companion documents describe v1 as-built and should be read early:

- [`../fabledocs/readme.md`](../fabledocs/readme.md) — v1 architecture and the reasoning behind it
- [`../fabledocs/anticheat.md`](../fabledocs/anticheat.md) — v1 integrity audit (the HOLEs and GAPs v2 must close by design)

## 2. How to read this pack

- **As a spec:** documents use RFC-2119 keywords. **MUST** = the system is wrong without it.
  **SHOULD** = deviate only with a written reason. **MAY** = genuinely optional.
- **As a curriculum:** read in numeric order; build in the milestone order given in
  [18-build-order-and-curriculum.md](18-build-order-and-curriculum.md). Each doc opens with
  *What you will learn* and closes with *Exercises* and a *Definition of done*.
- Decisions that every document depends on live in the **Decision Register** below. Documents
  cite them as `D1`, `D2`, … A change to a register entry is a change to the whole pack and
  requires updating this file first.

## 3. The five constraints

v1's four hard constraints all survive; v2 adds a fifth.

1. **The client is hostile.** It is a JS bundle on someone's phone. Nothing it asserts about
   game state may be believed. It sends *intent*; the server computes *consequences*.
2. **Time runs while nobody watches.** A build finishing at 03:14 finishes at 03:14 whether
   the player is online, the app is suspended, or the server is mid-deploy.
3. **Money-equivalent state must never duplicate.** Resources and troops are currency. One
   dupe bug ruins a world permanently.
4. **Battles resolve in a defined, explainable order.** When 400 attacks land on one village
   in the same second, the outcome must be deterministic, reproducible, and defensible in a
   report a player can read.
5. **Every outcome must be replayable.** *(New in v2.)* Given the event log and the world
   seed, any battle, any balance, any conquest can be recomputed bit-for-bit after the fact.
   This is what turns "the game feels wrong" support tickets into answerable questions, and
   it is what makes the whole system testable.

## 4. Decision Register

These are locked. Each is argued in full in the document cited.

| # | Decision | Where argued |
|---|---|---|
| **D1** | TypeScript everywhere: Node 22 server, Expo React Native (New Architecture) client. One language so the rules package is literally shared. | [03](03-architecture-overview.md) |
| **D2** | pnpm + Turborepo monorepo. Packages: `rules` (pure), `protocol` (contracts), `client-core` (platform-neutral client logic). Apps: `api`, `resolver`, `mobile`, `admin`. `api` and `resolver` are **separate deployables from day one**. | [03](03-architecture-overview.md), [04](04-monorepo-and-tooling.md) |
| **D3** | PostgreSQL is the sole source of truth. Every future game event is a row in one `scheduled_event` table. **The dispatch loop polls Postgres directly; there are no per-event Redis jobs.** Redis holds only caches, locks, rate limits, and pub/sub. | [08](08-timing-engine.md) |
| **D4** | Time is quantized to a **100 ms grid**. Arrival times round down to a slot boundary at scheduling time. Within a slot, events resolve in `seq` (launch) order. The grid is published to players. | [08](08-timing-engine.md) |
| **D5** | One writer per village: all events targeting a village resolve on one worker, serially, in `(resolve_at, seq)` order. Resolution is transactional and idempotent — a crash and retry produces the identical result, once. | [08](08-timing-engine.md) |
| **D6** | **Lag invariance:** resolution math uses `event.resolve_at`, never the wall clock. A resolver 10 minutes behind produces bit-identical outcomes to a healthy one. | [08](08-timing-engine.md) |
| **D7** | `packages/rules` is pure: no I/O, no `Date.now()`, no `Math.random()`. Randomness is a seeded PRNG derived from `(world_seed, event_id)`. Every battle is replayable (constraint 5). | [05](05-rules-engine.md) |
| **D8** | **Scheduled sends are a first-class mechanic.** A player names a desired landing slot; the server computes the launch moment and dispatches it. Troops are reserved at schedule time; scheduled commands are capped per village. This is the deliberate divergence from the browser genre, and it is how the game is playable on a phone that iOS suspends. | [02](02-product-spec.md) |
| **D9** | All contracts live in `packages/protocol` as Zod schemas. Every mutating request carries a client-generated **idempotency key** (per intent, not per retry). Errors come from a closed taxonomy. | [06](06-protocol-and-contracts.md) |
| **D10** | Worlds are shards: global `User`, per-world `Player`, every gameplay row carries `world_id`, per-world config and seed, per-world resolver assignment. A bug in world 7 cannot touch world 6. | [07](07-data-model.md) |
| **D11** | Forensics from day one: an append-only `action_log` (who, what, when, from which IP/device), admin actions audited, reports immutable. v1 launched with zero forensic capability; v2 does not. | [15](15-security-and-anticheat.md) |
| **D12** | Horizontally honest from day one: rate limits in Redis, Socket.IO on the Redis adapter, singleton roles (event rotation, sweeps) behind Redis leases. **No in-process state that a second instance would break.** | [03](03-architecture-overview.md), [10](10-realtime-and-notifications.md) |
| **D13** | Client time discipline: server-clock offset via minimum-RTT sampling; countdowns derive from monotonic clock + offset, never device wall time; timer text renders off the React render path; the world map is a single Skia canvas. Optimistic UI is banned for anything time-critical. | [11](11-mobile-client.md), [12](12-world-map.md) |
| **D14** | CI is the spec's enforcement arm: golden-file review for any rules change, the wave test and lag-invariance test run on every resolver commit, chaos suite runs weekly. A gate that is red blocks the phase. | [16](16-testing-strategy.md) |
| **D15** | Monetization is convenience + cosmetics only, server-validated receipts, no paid randomized rewards. | [02](02-product-spec.md) |

## 5. Document map

| # | Document | One line | Curriculum module |
|---|---|---|---|
| 00 | this file | Orientation, decisions, conventions | — |
| 01 | [01-v1-postmortem.md](01-v1-postmortem.md) | What v1 got right, what it got wrong, the lesson each item teaches — and the Aug 2026 hardening addendum (§5) | M0 |
| 02 | [02-product-spec.md](02-product-spec.md) | The game itself: mechanics, scope, scheduled sends, monetization | M0 |
| 03 | [03-architecture-overview.md](03-architecture-overview.md) | Target system shape, data flows, timing rules R1–R7, and the tx/retry, savepoint, and batched-read disciplines (§14–§16) | M0 |
| 04 | [04-monorepo-and-tooling.md](04-monorepo-and-tooling.md) | Workspace, TS config, lint walls, CI skeleton | M1 |
| 05 | [05-rules-engine.md](05-rules-engine.md) | The pure rules package: every formula, seeded RNG, replay | M1 |
| 06 | [06-protocol-and-contracts.md](06-protocol-and-contracts.md) | Zod contracts, REST + socket surface, errors, idempotency, versioning | M1 |
| 07 | [07-data-model.md](07-data-model.md) | Full schema: tables, constraints-as-invariants, indexes, partitioning | M2 |
| 08 | [08-timing-engine.md](08-timing-engine.md) | **The heart.** `scheduled_event`, dispatch, sharding, idempotent resolution | M3 |
| 09 | [09-api-and-command-pipeline.md](09-api-and-command-pipeline.md) | API server: auth, intake path, locking discipline, every command's write path | M2–M3 |
| 10 | [10-realtime-and-notifications.md](10-realtime-and-notifications.md) | Sockets, invalidation signals, resync watermarks, push, Live Activities | M4 |
| 11 | [11-mobile-client.md](11-mobile-client.md) | Expo app: state layers, clock sync, countdown rendering, resume behavior | M4 |
| 12 | [12-world-map.md](12-world-map.md) | The Skia map: culling, gestures, perf budgets | M4 |
| 13 | [13-alliances-and-social.md](13-alliances-and-social.md) | Alliances, chat, the ops planner, moderation surface, sitting/vacation | M5 |
| 14 | [14-market-events-economy.md](14-market-events-economy.md) | Market escrow, anti-pushing, world events, badges | M5 |
| 15 | [15-security-and-anticheat.md](15-security-and-anticheat.md) | Threat model, forensics pipeline, detection, enforcement ladder | M6 |
| 16 | [16-testing-strategy.md](16-testing-strategy.md) | The full test program: property, golden, wave, lag-invariance, chaos, load | M1–M6 (continuous) |
| 17 | [17-observability-and-operations.md](17-observability-and-operations.md) | SLIs, metrics, logs, alerts, runbooks, deploys, backups | M6 |
| 18 | [18-build-order-and-curriculum.md](18-build-order-and-curriculum.md) | Milestones M0–M7, exercises, review rubrics, "you're ready when" gates | all |

## 6. Curriculum modules at a glance

| Module | Theme | You build | You learn |
|---|---|---|---|
| M0 | Understand the problem | Nothing — you read 01–03 and reproduce v1's wave benchmark | Reading a system critically; requirements thinking |
| M1 | Foundations | The monorepo, `packages/rules` complete with tests, `packages/protocol` | Pure functions, property testing, contracts-first design |
| M2 | Persistence | The schema, migrations, the economy (lazy settlement), first API routes | Transactions, row locks, constraints as guarantees |
| M3 | The timing spine | `scheduled_event`, dispatcher, resolver, the wave + lag-invariance tests green | Distributed scheduling, idempotency, determinism |
| M4 | The client | Expo app: village, build, recruit, map, send attack, read report | Mobile architecture, clock sync, canvas rendering |
| M5 | The living world | Alliances, chat, market, events, ops planner | Social systems, escrow patterns, product thinking |
| M6 | Hardening | Forensics, anti-cheat, load/chaos suites, dashboards, runbooks | Security mindset, operations, on-call literacy |
| M7 | Ship | Closed beta world end-to-end | LiveOps |

## 7. Conventions every document follows

Each numbered doc is structured as:

1. **What you will learn** — the transferable concepts, named plainly.
2. **Context** — where this piece sits, which decisions (D-numbers) govern it.
3. **The spec** — normative content. Tables, schemas, signatures, state machines.
   Anything testable is phrased so a test can be written from the sentence.
4. **Design notes** — the *why*, including rejected alternatives and v1 comparisons.
5. **Common mistakes** — the errors juniors (and v1) actually make in this area.
6. **Exercises** — ordered, concrete, with expected outcomes.
7. **Definition of done** — the checklist that closes the doc's milestone slice.

Writing rules: UTC everywhere; milliseconds since epoch in APIs; `camelCase` in TS,
`snake_case` in SQL; every table/field name in this pack is the real name to use in code.

## 8. Glossary

| Term | Meaning |
|---|---|
| **World** | One game instance: its own map, players, config, seed, lifecycle. A shard. |
| **Slot** | One 100 ms cell of the time grid (D4). All arrivals land on slot boundaries. |
| **`seq`** | Global monotonic sequence assigned at command creation; the within-slot tiebreak. |
| **Settlement** | Lazily materializing a continuous quantity (resources, loyalty) from its stored `(value, timestamp, rate)` anchor. |
| **Anchor** | The stored `(value_at, updated_at)` pair that defines a continuous quantity as a line, not a point. |
| **Wave** | A sequence of attacks timed to land in consecutive slots: clear first, payload behind. |
| **Snipe** | A defensive arrival timed into the gap between an attacker's waves. |
| **Noble train** | 2–4 noble-carrying attacks landing in adjacent slots to stack loyalty hits. |
| **Rimming** | Losing your last village and respawning at the world edge. |
| **ToT** | Time on Target — an alliance operation's shared landing time. |
| **Scheduling lag** | `resolved_at − resolve_at` per event. The system's #1 SLI. |
| **OTA / EAS Update** | Shipping new client JS without an app-store review; the reason protocol versioning exists. |

---

*Next: [01-v1-postmortem.md](01-v1-postmortem.md) — what the first draft taught us.*
