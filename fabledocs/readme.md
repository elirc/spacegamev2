# Warband — System Design & Architecture

A server-authoritative, Tribal Wars-style multiplayer strategy game. Players
grow a village economy, train armies, raid neighbours, and conquer villages with
noblemen. Everything happens in real time on a shared 2D grid world, over days
and weeks, with the phone mostly closed.

This document explains how the system is built and — more importantly — *why*
each piece is shaped the way it is. The load-bearing decisions are all
consequences of four hard constraints:

1. **The client is hostile.** It is a React Native bundle on someone's phone.
   Nothing it says about game state may be believed.
2. **Time keeps running while nobody is watching.** A build finishing at 03:14
   must finish at 03:14 whether the player is online, offline, or the server was
   rebooting.
3. **Money-equivalent state must never duplicate.** Resources and troops are the
   game's currency. A single dupe bug ruins a world permanently.
4. **Battles must resolve in a defined order.** When 400 attacks land on one
   village in the same second, the outcome must be deterministic and explainable
   in a report the player can read afterwards.

---

## 1. Stack and repository layout

| Layer | Technology |
|---|---|
| Client | Expo (React Native), Expo Router, Zustand, TanStack Query, socket.io-client |
| API | Node 22, Fastify 5, Zod validation, JWT auth (argon2 password hashing) |
| Persistence | PostgreSQL 16 via Prisma 6 |
| Scheduling | BullMQ 5 on Redis 7 |
| Realtime | Socket.io 4 (server → client only) |
| Push | Expo push (`expo-server-sdk`) |
| Monorepo | pnpm workspaces + Turborepo |
| Tests | Vitest (pure unit + DB/Redis integration) |

```
apps/
  mobile/    Expo app — screens, hooks, stores, socket client
  server/    Fastify API + BullMQ workers + reconciliation (one process, three roles)
packages/
  shared/    config tables · formulas · combat engine · Zod schemas — imported by BOTH apps
```

`packages/shared` is the keystone of the design. Unit stats, building costs,
combat math, and request schemas exist exactly once
([packages/shared/src/](../packages/shared/src/)) and are imported by both the
server and the client. The client uses them to *preview* ("this upgrade will
cost 640 wood and take 41 minutes"); the server uses them to *decide*. Because
both sides compute from the same table, previews are always accurate, and
because the server never reads a number out of a request body, an edited client
gains nothing.

**Static game config lives only in code, never in the database.** There is no
`unit_stats` table. Balance changes ship as a deploy and are reviewable in git.

---

## 2. Runtime topology

```
   ┌──────────────────┐  REST (JWT Bearer)   ┌────────────────────────────────┐
   │  Expo app        │ ───────────────────► │  Fastify API                   │
   │  TanStack Query  │ ◄─────────────────── │  routes/ → services/           │
   │  Zustand stores  │  socket.io (push)    └───────────┬────────────────────┘
   └──────────────────┘ ◄────────────────────┐           │ gameTx()
            ▲                                │           ▼
            │ Expo push                ┌─────┴────┐  ┌──────────────┐
            └──────────────────────────│ Socket.io│  │ PostgreSQL   │  ← truth
                                       └──────────┘  │  (Prisma)    │
                                                     └──────┬───────┘
   ┌────────────────────────────────┐                       │ reads/writes
   │  BullMQ worker (same process)  │───────────────────────┘
   │  concurrency = WORKER_CONCURRENCY
   └───────────┬────────────────────┘
               │ delayed jobs, deterministic jobIds
        ┌──────┴───────┐
        │  Redis       │  ← scheduler only, never truth
        └──────────────┘
```

[apps/server/src/index.ts](../apps/server/src/index.ts) boots one process with
three roles that are deliberately split-ready — each is a separate function call,
so moving workers to their own container later is a deployment change, not a
rewrite:

1. `buildApp()` — the Fastify HTTP surface ([app.ts](../apps/server/src/app.ts)).
2. `startWorkers()` — the BullMQ consumer ([workers/index.ts](../apps/server/src/workers/index.ts)).
3. `reconcile()` + `startReconcileSweep()` — crash recovery and the timer safety
   net ([reconcile.ts](../apps/server/src/reconcile.ts)).

`initSocket()` attaches Socket.io to the same HTTP server after `listen()`.

### The two request paths

**Player action (mutating).** Route → Zod parse → `gameTx()` transaction →
service helper (row locks, validation, state change) → commit → *then* schedule
the BullMQ job and emit socket/push side effects.

The ordering is not incidental. Side effects live outside the transaction
because Redis and Socket.io are not transactional; scheduling a job for a
transaction that later rolls back would fire a worker at a row that does not
exist. So the code commits first and schedules second, and accepts a small
window where the row exists but the job does not — a window the reconciliation
sweep closes (§5).

In the worker, this pattern is formalised as an `Effects` object
([workers/handlers.ts:26](../apps/server/src/workers/handlers.ts#L26)): handlers
accumulate `jobs`, `removeJobs`, `emits`, and `pushes` during the transaction
and `applyEffects()` drains them only after a successful commit.

**Player read (non-mutating).** Route → ownership check → parallel Prisma reads
→ `peekVillage()` for derived economy numbers → JSON. No transaction, no lock,
no write.

That read/write split is worth dwelling on, because the first version got it
wrong. Views used to call `settleResources()`, which does `SELECT … FOR UPDATE`
followed by an `UPDATE`. Every poll of a village screen therefore became a write
transaction that contended with battle resolution — and, worse, let a stranger
grief-lock a village by spamming its URL. `peekVillage()`
([services/economy.ts:156](../apps/server/src/services/economy.ts#L156)) runs
the identical settlement math with no lock and no write; the stored anchors are
advanced only by real mutations. Reads are now free.

---

## 3. Data model

Postgres is the single source of truth. Redis holds only *when to wake up*.

```
User ──1:N── Player ──1:N── Village ──1:N── Building
 │             │  │           │  ├──1:N── BuildQueueItem
 │             │  │           │  ├──1:N── TrainQueueItem
 │             │  │           │  ├──1:N── VillageUnit ──┐ (supportFromVillageId)
 │             │  │           │  ├──N:N── Command ──1:N── CommandUnit
 │             │  │           │  ├──1:N── TradeOffer
 │             │  │           │  └──1:N── TradeShipment
 │             │  ├──1:N── Report
 │             │  └──N:1── Alliance ──1:N── AllianceInvite / AllianceMessage
 │             └──1:N── PlayerBadge / EventScore
 └── World ──1:N── {Player, Village, Alliance, Event, WorldMessage}
```

Full schema: [apps/server/prisma/schema.prisma](../apps/server/prisma/schema.prisma).

A few modelling decisions carry real weight:

**`User` vs `Player`.** An account is a `User`; a *character in one world* is a
`Player`. `@@unique([userId, worldId])` guarantees one character per world per
account, and `User.lastWorldId` selects which character a request acts as. Every
authenticated request therefore carries both `req.userId` (the account) and
`req.playerId`/`req.worldId` (the active character), resolved in
[plugins/auth.ts](../apps/server/src/plugins/auth.ts). World isolation falls out
of this for free: every gameplay query filters on the resolved `worldId`.

**Villages hold resource *anchors*, not resource *values*.** `wood`, `clay`,
`iron` plus `resourcesUpdatedAt` (and `loyalty` plus `loyaltyUpdatedAt`) describe
a line, not a point. See §4.

**`playerId` is nullable on `Village`.** `null` means barbarian village. Abandoned
and deleted players' villages become barbarian by nulling one column rather than
by a separate entity type, so every code path that handles villages handles
barbarians without special-casing.

**`VillageUnit` is keyed `@@unique([villageId, unitType, supportFromVillageId])`.**
Troops in a village are stacks, and a stack remembers which village sent it.
`supportFromVillageId = null` means "these are the owner's own troops"; non-null
means foreign support. That single nullable FK is what makes support losses
attributable to the right player after a battle, and what makes expelling
support on capture a straightforward `deleteMany` + regroup.

**`Command.ownerPlayerId` is denormalised.** A marching army's owner cannot be
derived from its origin village, because the origin village may change hands
while the army is in the field — that is precisely the rule that needs it
("armies returning to a village lost meanwhile are destroyed"). The owner at
*creation* time is captured on the row.

**Reports are `Json` snapshots.** A battle report stores everything: units sent,
losses, survivors, luck roll, wall level, loyalty delta, loot. Reports are never
recomputed, so a balance change tomorrow does not rewrite yesterday's history —
and support staff can audit any battle months later from the row alone.

---

## 4. The economy: lazy settlement

Resources are never ticked. Nothing runs every second per village. Instead each
village stores the last known amounts plus the timestamp they were true at, and
the current amount is computed on demand:

```
current = min(warehouseCapacity, stored + productionPerHour × hoursElapsed)
```

`productionPerHour(level, worldSpeed) = 30 × 1.163^(level-1) × worldSpeed`
([packages/shared/src/formulas.ts](../packages/shared/src/formulas.ts)).

This is the whole reason the game can hold hundreds of thousands of villages on
modest hardware: idle villages cost exactly zero CPU.

`computeSettlement()`
([services/economy.ts:62](../apps/server/src/services/economy.ts#L62)) is the
pure math, shared by two wrappers:

- **`settleResources(villageId, tx)`** — `SELECT … FOR UPDATE`, settle, write
  back, return fresh state. The mandatory serialization point for every
  mutation.
- **`peekVillage(villageId, db)`** — identical math, no lock, no write. For reads.

`spendResources()` and `depositResources()` build on `settleResources()`, so
there is exactly one place in the codebase where a resource balance changes.
`spendResources()` settles first, then checks affordability, then decrements —
inside the caller's transaction, holding the row lock the whole time. Two
concurrent spends cannot both see the same balance.

### Loyalty is settled the same way, with one subtlety

Loyalty regenerates +1/hour × worldSpeed toward 100, but the column is an `Int`.
Naively resetting `loyaltyUpdatedAt = now` on every settle would discard the
fractional progress, and since settles happen on every mutation, a busy village
would never regain a single point. So the anchor advances only by the whole
points actually credited:

```ts
loyaltyAnchor = new Date(village.loyaltyUpdatedAt.getTime() + (gained / regenPerHour) * 3_600_000)
```

([services/economy.ts:79-91](../apps/server/src/services/economy.ts#L79-L91),
regression-tested in `integration.test.ts` — *"loyalty regen survives frequent
settles"*.)

### Population

`usedPopulation()` counts what a village is responsible for: garrisoned own
troops, own troops away supporting or marching, and everything in the training
queue. Support *received* from other villages does not count against the host —
it counts against the sender, which is why outbound support is included via
`supportFromVillageId = villageId`. Farm capacity is `240 × level`; the check
happens at queue time, so a player cannot queue an army they can never house.

---

## 5. Timers: Redis schedules, Postgres is truth

Every future game event exists as a **row** with a due timestamp and as a
**delayed BullMQ job**. The row is authoritative; the job is an alarm clock.

| Job | Row | Due column |
|---|---|---|
| `build.complete` | `BuildQueueItem` | `completesAt` |
| `train.complete` | `TrainQueueItem` | `completesAt` |
| `command.arrive` | `Command` (ATTACK/SUPPORT/SCOUT) | `arrivesAt` |
| `command.return` | `Command` (RETURN) | `arrivesAt` |
| `trade.arrive` / `trade.return` | `TradeShipment` | `arrivesAt` |
| `event.start` / `event.end` | `Event` | `startsAt` / `endsAt` |

**Deterministic job ids** make the whole recovery story work.
`jobIdFor(name, entityId)` returns `"build.complete_<uuid>"`
([lib/queues.ts:36](../apps/server/src/lib/queues.ts#L36)), so re-adding a job is
a no-op in BullMQ. Any code path may blindly re-schedule anything. (BullMQ
forbids `:` in custom ids — hence the underscore.)

**Handlers are idempotent by atomic claim.** Every handler's first act is a
conditional write that only one caller can win:

```ts
const claimed = await tx.command.updateMany({
  where: { id: commandId, status: "MARCHING" },
  data: { status: "RESOLVED" },
});
if (claimed.count === 0) return false;   // someone else got here first
```

Build/train handlers use `deleteMany` for the same purpose, plus a
`completesAt > now + 1500ms` guard to ignore jobs whose row was rescheduled
under them.

**Three layers of recovery** ([reconcile.ts](../apps/server/src/reconcile.ts)):

1. `reconcile()` at boot — drains everything overdue (up to 20 passes of 1000
   rows), then re-schedules every future row. Deterministic ids make double-adds
   free. This is what makes a crash, a deploy, or a wiped Redis a non-event.
2. `startReconcileSweep()` every 60s — resolves anything overdue by >10s. This
   closes the commit-then-schedule window: if the process dies between the DB
   commit and the `queue.add()`, the row is stuck with no alarm, and the sweep
   turns "stuck until next restart" into "stuck ≤60s". An in-flight guard stops
   a slow sweep from overlapping the next tick.
3. Battle resolution's own due-list walk (§6) — a village's next arrival resolves
   any earlier arrivals whose jobs went missing.

---

## 6. Combat and conquest

### Determinism under a wave

The hard requirement: 400 attacks landing on one village in the same second must
resolve in `(arrivesAt, departedAt, id)` order, every time, on any worker count.

The mechanism is that **no job resolves only its own command**. A
`command.arrive` job looks up its target village and calls
`resolveDueAtVillage(villageId, upTo)`, which fetches *every* due command on
that village — returns included — sorted, and resolves them in order
([workers/handlers.ts:160](../apps/server/src/workers/handlers.ts#L160)).

That is what makes `WORKER_CONCURRENCY > 1` safe. A later command's job cannot
jump the queue, because it walks the same ordered list first, and its attempt to
resolve an earlier command blocks on that command's atomic status claim until
whoever holds it commits. Two jobs for the same village always apply effects in
due-list order; jobs for different villages never interact. Different villages
resolving in parallel is exactly what lets a thousand-attack wave drain in
seconds instead of minutes.

### The battle itself

`resolveBattle()` ([packages/shared/src/combat.ts](../packages/shared/src/combat.ts))
is a pure function — no DB, no IO, fully unit-tested:

1. Attacker power splits into infantry and cavalry classes.
2. Luck (uniform ±15%) multiplies attacker power. The roll happens on the
   server; the value is recorded in both reports.
3. Defender power is weighted by the attacker's class mix (`defInf × infShare +
   defCav × cavShare`), then `× (1 + 0.05 × wallLevel)` plus a flat wall bonus.
4. `r = atkPower / defPower`. If `r ≥ 1` the attacker wins, the defender loses
   100%, and the attacker loses `(1/r)^1.5`. Otherwise the attacker loses 100%
   and the defender loses `r^1.5`.

Degenerate cases are explicit: no attackers → nothing happens; zero defence →
attacker wins losslessly.

`resolveArrival()` then does the stateful work in one transaction: apply defender
losses proportionally across every stack (attributing support losses to the
right owners), compute loot capped by carry capacity and available resources,
record event progress, evaluate conquest, create the RETURN command carrying
survivors and loot, and write asymmetric reports.

**Report asymmetry is deliberate.** The attacker sees everything. The defender
sees what was sent at them but not the attacker's survivors *or* losses —
because losses would reveal survivors by subtraction.

### Conquest

Nobles are the only way to take a village. The chain is: `Academy` (needs HQ 20 +
Barracks 15) → mint gold coins → each coin raises `maxLivingNobles` by one → a
noble surviving a *won* battle against a village you don't own applies a uniform
20–35 loyalty hit. At `loyalty ≤ 0` the village flips, loyalty resets to 25, and
one surviving noble is consumed as governor.

Capture cascades, all inside the battle transaction
([handlers.ts:369](../apps/server/src/workers/handlers.ts#L369)): the previous
owner's garrison is destroyed, foreign support is expelled home as RETURN
commands, the training queue is cancelled (build queue keeps running for the new
owner), points are recomputed for both players, and reports fire. If that was
the defender's last village, they are **rimmed** — respawned on the world edge
with 24h protection and `rimmedCount` incremented.

The capture decision is factored out as a pure function, `decideCapture()`
([services/conquest.ts:76](../apps/server/src/services/conquest.ts#L76)), so the
spec's edge-case table is directly unit-testable — including "two noble trains
land in the same second on a loyalty-10 village": the first past zero captures,
the second hits a fresh 25-loyalty village it now owns.

---

## 7. Concurrency discipline

This is the part of the codebase that most repays careful reading, because every
rule in it exists because a specific dupe or overshoot was possible without it.

**`gameTx()`** ([lib/prisma.ts:24](../apps/server/src/lib/prisma.ts#L24)) wraps
every mutation: READ COMMITTED, `maxWait` 10s, `timeout` 30s, with automatic
retry (up to 3 attempts) on Prisma `P2034` and raw Postgres `40P01`
(deadlock) / `40001` (serialization failure). With multi-village transactions and
concurrent workers, the occasional deadlock victim is expected, not exceptional.

**Canonical lock order: village → player → alliance.** Every multi-row lock
follows it, which is what prevents cycles:

- `recomputePoints()` locks the village, then `SELECT … FOR UPDATE` on the
  `Player` row before summing village points — otherwise two concurrent
  recomputes for two villages of the same player each sum with the other's
  uncommitted value and the last writer wins with a stale total.
- Noble training locks the village, then the player, because the living-noble cap
  spans *all* of a player's villages and a single village's row lock cannot
  enforce it.
- `joinAlliance()` locks the `Alliance` row before counting members — two
  officers accepting two applications at 39/40 would otherwise both count 39.

**Sort ids when locking a set.** `acceptOffer()` locks both villages in sorted id
order, because two players accepting each other's offers simultaneously would
otherwise take (A,B) and (B,A) and deadlock
([services/market.ts:214](../apps/server/src/services/market.ts#L214)).
`expelMemberSupport()` sorts village ids for the same reason.

**Re-check ownership under the lock.** Routes that do a cheap pre-lock ownership
check (`train`, `mint-coin`) repeat the check after `settleResources()` has taken
the row lock, because a conquest can commit in the gap.

**Take the lock before reading what you will reprice.** `cancelBuild()` locks the
village *before* touching the queue. Reading the queue first would let a
concurrent `queueBuild` (which locks first) commit a new item that the cancel
transaction's snapshot cannot see — it would skip the repricing shift and let a
player skip a building level for a 90% refund
([services/construction.ts:80-91](../apps/server/src/services/construction.ts#L80-L91)).

**Prefer `ON CONFLICT` to Prisma `upsert` inside a game transaction.** Prisma's
upsert is find-then-insert; a concurrent first-write race raises a unique
violation which, inside the battle transaction, leaves Postgres in an aborted
state and kills the entire battle. `recordEventProgress()` uses raw
`INSERT … ON CONFLICT DO UPDATE`
([services/events.ts:49](../apps/server/src/services/events.ts#L49)).

Two integration tests exist purely to defend this section: *"PARALLEL-SPEND
RACE: concurrent spends cannot dupe resources"* and *"TROOP-DUPE RACE:
concurrent sends cannot march the same garrison twice."*

---

## 8. Realtime and notifications

Socket.io is **strictly server → client**. The server registers no message
handlers at all ([lib/socket.ts](../apps/server/src/lib/socket.ts)), so the
socket is not a gameplay surface and cannot be abused as one. The handshake
verifies the JWT, rejects banned users, resolves the active player, and joins
three rooms: `player:<id>`, `alliance:<id>`, `world:<id>`.

Events are **invalidation signals, not state**: `build:completed`,
`train:completed`, `resources:sync`, `command:incoming`, `command:resolved`,
`report:new`, `village:attacked`, `village:lost`, `alliance:*`, `world:message`.
The client responds by invalidating the matching TanStack Query key and
refetching from the API. Nothing gameplay-relevant ever arrives only over the
socket, so a dropped event costs a stale card, not a wrong game state.

Room membership can change mid-session, so there are two escape hatches:
`refreshAllianceRoom()` moves a player's live sockets between alliance rooms on
join/leave/kick, and `disconnectPlayerSockets()` force-drops sockets after a ban,
account deletion, or world switch — the next handshake re-derives everything.

**Push** ([lib/push.ts](../apps/server/src/lib/push.ts)) is fire-and-forget and
deliberately defensive: a per-`(player, title)` 30s throttle so a coordinated
100-attack wave cannot fire 100 identical "Incoming attack!" notifications at one
phone, plus a 250ms batching buffer so a wave costs one token lookup and chunked
Expo calls per flush instead of a DB query and HTTP request per notification.

---

## 9. Auth and sessions

- **Register** → argon2 hash, create `User` + `Player`, spawn a village on a ring
  from world centre, lazily seed barbarians around it, return a JWT pair.
- **Login** → argon2 verify. Unknown emails are verified against a pre-computed
  dummy hash so response time does not reveal whether an email exists.
- **Access token**: 15 min, `{sub, role, type:"access"}`. **Refresh token**: 30
  days, separate secret, `type` discriminated so one cannot be replayed as the
  other.
- Auth endpoints carry per-IP rate limits (register 5/min, login 15/min, refresh
  60/min) because argon2 burns real CPU and register spawns villages — the
  cheapest DoS in the app.

**The JWT's claims are not trusted for authorization.** `authenticate()` loads
`role`, `bannedAt`, `premiumUntil`, and `lastWorldId` from the database on every
request. A token minted before a ban stops working immediately; premium
entitlements cannot be forged into a token.

`env.ts` refuses to boot in production if `JWT_SECRET` or `JWT_REFRESH_SECRET`
are still the well-known dev defaults.

---

## 10. Trading, events, worlds, community

**Trading** ([services/market.ts](../apps/server/src/services/market.ts)) —
merchants are the scarce resource: 2 per Market level, 1000 capacity each, 6
min/tile. Three flows: direct send, public offer, accept offer. Offers **escrow**
immediately (goods leave the warehouse at creation, so they cannot be
double-spent), and cancelling returns them instantly. Accepting is claimed
atomically before anything ships, then produces two shipments — the acceptor's
payment and the offerer's goods — each carried and returned by its own village's
merchants. Offers are ratio-capped at 3:1 as an anti-pushing measure.

**Events** ([services/events.ts](../apps/server/src/services/events.ts)) — one
event is always scheduled or active per open world, rotating LOOT_RACE →
BARB_HUNT → POINTS_SPRINT. Incremental types accumulate `EventScore` from the
battle worker; POINTS_SPRINT snapshots a baseline at start and scores the delta
live. On end: standings freeze, prizes split 50/30/20 into the winners' first
villages, the winner gets a permanent `PlayerBadge`, and every ranked
participant gets a report.

**Worlds** — multiple worlds coexist with their own `speed` and `size`. Admins
create them and open/close registration; players join (fresh character + village
+ 72h protection) or switch active context. Both paths force live sockets to
reconnect so the handshake re-derives rooms for the new world.

**World generation** ([services/worldgen.ts](../apps/server/src/services/worldgen.ts))
is lazy. Rather than pre-filling 250k tiles, players spawn on an expanding ring
(radius `12 + 3 × floor(playerCount / 12)`) and barbarian villages are seeded to
~30% density in a radius-4 neighbourhood around each new spawn. Indistinguishable
from a pre-filled map, for a fraction of the rows. Rimmed players respawn near
the edge instead.

**Alliances** — 40 members, LEADER/OFFICER/MEMBER, invites and applications with
72h expiry, 24h rejoin cooldown, one alliance creation per player per week,
member chat with @mention pushes, and a war room that shows incoming attacks on
members who opted into `shareIncomingAttacks` (arrival times only, never
composition). Leaving or being kicked auto-expels your support troops out of
alliance villages; the last member leaving disbands the alliance.

---

## 11. Client architecture

Expo Router file-based routing with two groups: `(auth)` and `(game)`.

- **TanStack Query** owns all server state. Query keys are the invalidation
  vocabulary the socket layer speaks (`["village", id]`, `["reports"]`,
  `["war-room", id]`, …). Polling is a fallback, not the mechanism: 60s for
  village, 30s for war room and market.
- **Zustand** owns the little that is genuinely client-side: session tokens (in
  `expo-secure-store`) and the active village id.
- **Countdowns render server timestamps.** The client ticks a local clock purely
  to animate a bar between two server-provided instants. Device time is
  cosmetic; it can be wrong or deliberately skewed without affecting anything.
- **Token refresh is single-flighted** — one shared in-flight promise, so a
  screen firing six queries at once triggers one refresh
  ([api/client.ts:19-49](../apps/mobile/src/api/client.ts#L19-L49)). Only a
  genuine 401/403 ends the session; 429s and 5xx keep the tokens.
- **Reconnect is narrow and jittered.** On *re*connect the client refetches a
  curated set (active village, villages, first page of reports, war room) after
  0–2s of jitter, so a mass reconnect after a network blip does not stampede the
  API. First connect refetches nothing — the queries just loaded.

---

## 12. Configuration

| Var | Default | Notes |
|---|---|---|
| `DATABASE_URL` | local Postgres | add `?connection_limit=20` under load |
| `REDIS_URL` | local Redis | BullMQ requires `maxRetriesPerRequest: null` |
| `JWT_SECRET` / `JWT_REFRESH_SECRET` | dev values | boot fails in production if unchanged |
| `WORKER_CONCURRENCY` | 4 | safe at any value; raise the Prisma pool alongside |
| `WORLD_NAME` / `WORLD_SPEED` / `WORLD_SIZE` | World 1 / 1.0 / 500 | first-world seed |
| `EXPO_PUBLIC_API_URL` | localhost:3000 | set to your LAN IP for device testing |

World speed is applied **at scheduling time**, never at render time — a change
mid-world affects new timers only, and existing timers keep the duration the
player was promised.

---

## 13. Testing and benchmarking

- `packages/shared` — snapshot tests pin every formula across levels 1–25, so a
  balance change that was not intended shows up as a diff. Combat tests cover the
  power curve, wall multiplier and flat bonus, luck clamping and battle flips,
  class weighting, degenerate cases, the `losses + survivors = sent` invariant,
  and loot redistribution.
- `apps/server` — pure conquest tests walk the entire edge-case table. Two
  integration suites (`integration.test.ts`, `community.integration.test.ts`)
  cover the full loop end to end: register → build → train → scout → raid →
  report → mint coin → conquer → rim → alliance → support → trade → event →
  chat, plus the two dupe-race tests, cancel-queue repricing, loyalty-regen
  regression, reconciliation, and cross-world isolation. They need Postgres +
  Redis and **skip themselves cleanly** when neither is reachable.
- `apps/server/scripts/bench-wave.ts` (`pnpm bench:wave`) seeds an isolated
  bench world, fires `WAVE_SIZE` simultaneous attacks across `TARGETS` villages,
  and measures drain time — the load test for the §6 concurrency argument. It
  obliterates the queue and deletes what it created; dev/staging only.

---

## 14. Scaling: what holds and what breaks

**Holds today.** Idle villages cost nothing (lazy settlement). Reads never lock.
Battle waves parallelise across villages. Timers survive Redis loss. Pushes
batch. `migrations/20260723220355_perf_indexes` covers the hot paths: due-timer
scans, per-village command lookups, rankings by points, support lookups.

**Breaks on the second instance.** Several components hold state in process
memory or assume they are the only scheduler:

1. **In-memory rate limiters.** The command limiter
   ([routes/commands.ts:14](../apps/server/src/routes/commands.ts#L14)) and chat
   limiters (`makeRateLimiter`) are per-process `Map`s, and `@fastify/rate-limit`
   defaults to per-process too. N instances multiply every limit by N. Fix: the
   Redis store for `@fastify/rate-limit`, and move the custom limiters to Redis
   `INCR` + `EXPIRE`.
2. **Socket.io has no Redis adapter.** `emitToPlayer` only reaches sockets on the
   emitting process, and `disconnectPlayerSockets` only drops local sockets — so
   ban enforcement on live connections becomes partial. Fix:
   `@socket.io/redis-adapter`.
3. **The reconcile sweep and event scheduler assume a single process.**
   `ensureUpcomingEvents()` guards itself with an in-process boolean and
   check-then-create; N schedulers can create N events per world. Fix: a Redis
   lock (or a single scheduler role in the deployment).
4. **`GET /villages` is N+1.** It loops `villageView()` sequentially, and each
   view runs eight queries plus a three-query `usedPopulation`. A player with 20
   villages issues ~200 queries. Fix: batch per player.

None of these are correctness problems on one instance — Postgres remains the
arbiter of all game state — but they are the checklist for the first horizontal
scale-out.

---

## 15. Known spec gaps

Grep the codebase for `SPEC-GAP:` — every one is annotated at its site. The
notable ones: chosen base costs / build times / point values (the spec fixed only
max levels and effects); buildings consume no population; barbarian composition
and density; ring growth rate; wall flat-defence magnitude; loot spillover when
one resource runs short; no counter-espionage (scouts always succeed and always
survive); defender reports hide attacker losses as well as survivors; the market
was a post-v1 feature, so all its numbers are chosen.

Integrity gaps — the ways a player could try to bend or break this system, which
of them the code already stops, and what still needs writing — are catalogued
separately in [anticheat.md](anticheat.md).
