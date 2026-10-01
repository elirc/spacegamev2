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

Boot is deliberately hard to kill: the startup `reconcile()` is wrapped in a
`.catch` (a server that cannot boot is strictly worse than one with a delayed
timer — the 60s sweep retries the same work), the BullMQ `Worker` has an
`"error"` listener (without one, a Redis blip emits an unhandled `error` event
and kills the combined API+worker process), and `SIGTERM`/`SIGINT` trigger a
graceful drain — `worker.close()` waits for active jobs, `app.close()` drains
HTTP, then queue/Prisma/Redis connections close, all under a 10s hard cap.
The full failure-mode story is §15.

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

The read path is also *batched*. The second version of `GET /villages` looped a
per-village view (~13 queries each), which made the endpoint the single largest
steady-state DB load in the app — a 10-village account polling every 5s cost
~130 queries. Today `villageViews()` in
[routes/villages.ts](../apps/server/src/routes/villages.ts) plus
`peekVillages()` ([services/economy.ts](../apps/server/src/services/economy.ts))
serve any number of villages in ~10 queries **total** (`{ in: villageIds }`
everywhere, grouped in memory), and `/villages/:id/build-options` is one query.
The same discipline applies to auth: the REST `authenticate()` preHandler and
the socket handshake each resolve user + players in **one** query
(`user` with a `players` include) — that query runs on every authenticated
request, so a second round trip there doubles the fixed DB cost of the API.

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
[plugins/auth.ts](../apps/server/src/plugins/auth.ts) by `pickActivePlayer()` —
a pure function shared with the socket handshake so REST and Socket.io can
never disagree about which world a session acts in. World isolation falls out
of this for free: every gameplay query filters on the resolved `worldId`.
Player names (and alliance tags) are additionally unique **case-insensitively**
per world, enforced at the database by functional unique indexes on
`lower("name")` / `lower("tag")` (migration
`20260806120000_ci_unique_names`) — app-level `mode: "insensitive"` pre-checks
alone could race two concurrent registrations of "Bob"/"bob".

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
The domain edges are explicit rather than accidental: level 0 produces a flat
`5 × worldSpeed` (the pre-fix version forgot to scale the floor by world
speed), and `warehouseCapacity(level ≤ 0)` returns a 500 floor instead of
evaluating the exponential curve below its domain.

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
   Re-scheduling uses `queue.addBulk` in chunks of 500 — one Redis round trip
   per ~500 jobs instead of one per job, so a big world's restart no longer
   serializes tens of thousands of `queue.add` calls before boot finishes. A
   boot-time reconcile failure is logged, not fatal (`.catch` in `index.ts`).
2. `startReconcileSweep()` every 60s — resolves anything overdue by >10s. This
   closes the commit-then-schedule window: if the process dies between the DB
   commit and the `queue.add()`, the row is stuck with no alarm, and the sweep
   turns "stuck until next restart" into "stuck ≤60s". An in-flight guard stops
   a slow sweep from overlapping the next tick. The hourly branch of the sweep
   also purges expired refresh tokens and prunes retained history (§16).
3. Battle resolution's own due-list walk (§6) — a village's next arrival resolves
   any earlier arrivals whose jobs went missing.

`resolveOverdue()` isolates every item in its own try/catch. This matters more
than it looks: the queries order by due-time ascending, so without isolation
one permanently-failing item (a battle whose rim respawn throws, say) is first
on *every* sweep and silently kills the safety net for everything behind it.
Failures are logged and — critically — **not counted as progress**, so the boot
drain loop cannot spin its full pass budget re-attempting the same poisoned
rows (regression-tested in `reconcile.unit.test.ts`).

Post-commit scheduling failures on the HTTP path follow the same philosophy:
every `scheduleGameJob()` after a committed transaction is wrapped in a
`.catch` that logs instead of 500ing. A 500 on a build that already committed
would invite a retry that queues and pays for a *second* upgrade; a lost job is
merely a ≤60s delay until the sweep re-schedules it.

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
because losses would reveal survivors by subtraction. Defenders get their full
BATTLE report **even when the village is captured** (with a `captured` flag,
alongside the separate CONQUEST notice) — an earlier version replaced it with
the conquest notice alone, stripping the defender of all forensics for their
most important battle. Only the push notification is deduplicated: on capture,
"Village lost!" fires and "Your village was attacked" does not.

**An attack landing on a village the attacker owns bounces.** The standard
noble-train pattern — wave 1 captures, wave 2 lands seconds later — used to
resolve wave 2 as a normal battle against the attacker's *own* new village,
looting their own resources into a cap-free RETURN and killing any allied
support rushed in. Now `resolveArrival()` short-circuits: the army turns
around without a battle and the attacker gets a SYSTEM report of kind
`"attack-bounced"` (regression-tested: *"mid-flight self-capture … bounces
home without a battle"*). Send-time self-attacks are rejected outright with
`BAD_TARGET` (see [anticheat.md](anticheat.md) §3.1).

### Conquest

Nobles are the only way to take a village. The chain is: `Academy` (needs HQ 20 +
Barracks 15) → mint gold coins → each coin raises `maxLivingNobles` by one → a
noble surviving a *won* battle against a village you don't own applies a uniform
20–35 loyalty hit. At `loyalty ≤ 0` the village flips, loyalty resets to 25, and
one surviving noble is consumed as governor.

Capture cascades, all inside the battle transaction
([handlers.ts:409-470](../apps/server/src/workers/handlers.ts#L409)): the
previous owner's garrison is destroyed, foreign support is expelled home as
RETURN commands, the training queue is cancelled (build queue keeps running for
the new owner), points are recomputed for both players, and reports fire. Two
cascade steps exist because ownership of a support stack is *derived*, not
stored — `VillageUnit` has no owner column, only `supportFromVillageId`:

- **Support the captured village had stationed elsewhere is deleted**
  (`villageUnit.deleteMany({ supportFromVillageId: target.id })`). Leaving the
  rows would hand them to the conqueror, who could recall — i.e. steal — the
  old owner's troops, mis-attribute their battle losses, and bill their
  population to the conquered village.
- **In-flight SUPPORT commands from the captured village are cancelled** (the
  units die mid-march), because arrival would recreate exactly such stacks.
  In-flight ATTACKs are left alone: they resolve under the old owner's name
  and their returns disband at the now-foreign home village.

The loser's `Player.points` is re-summed from their remaining villages via
`recomputePlayerPoints()`
([services/construction.ts](../apps/server/src/services/construction.ts)) —
`recomputePoints()` only refreshes a village's *current* owner, so the loser's
total would otherwise keep the lost village's points until their next build.
All of this is pinned by *"capture detaches the old owner's outbound support
(no unit theft) and re-sums their points"* in `integration.test.ts`.

If that was the defender's last village, they are **rimmed** — respawned on
the world edge with 24h protection and `rimmedCount` incremented. The respawn
runs inside a Postgres `SAVEPOINT` with up to 3 attempts: a spawn-tile race or
deadlock must not roll back the battle (which would leave the command MARCHING
forever and poison every reconcile sweep), and a single attempt used to turn a
routine tile collision into a permanently villageless player. If all attempts
fail (world genuinely full), the battle still commits and the failure is
surfaced in logs for an admin.

The capture decision is factored out as a pure function, `decideCapture()`
([services/conquest.ts:76](../apps/server/src/services/conquest.ts#L76)), so the
spec's edge-case table is directly unit-testable — including "two noble trains
land in the same second on a loyalty-10 village": the first past zero captures,
the second hits a fresh 25-loyalty village it now owns.

---

## 7. Concurrency discipline

This is the part of the codebase that most repays careful reading, because every
rule in it exists because a specific dupe or overshoot was possible without it.

**`gameTx()`** ([lib/prisma.ts:39](../apps/server/src/lib/prisma.ts#L39)) wraps
every mutation: READ COMMITTED, `maxWait` 10s, `timeout` 30s, with automatic
retry (up to 3 attempts) on deadlock / serialization failure. With
multi-village transactions and concurrent workers, the occasional deadlock
victim is expected, not exceptional. The retry predicate matches three shapes:
Prisma `P2034`, bare Postgres `40P01`/`40001` — and, crucially, Prisma
**`P2010`** with the Postgres code nested in `meta.code`. That last one is the
shape that actually occurs in practice: Prisma 6 wraps `$queryRaw` errors as
P2010, and every row lock in this codebase is a raw `SELECT … FOR UPDATE`, so
until the unwrap was added the retry was dead code for exactly the statements
that deadlock (verified against a live forced deadlock — see §15).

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
- The anti-pushing 24h send cap locks the **sender's `Player` row** before its
  aggregate ([services/market.ts](../apps/server/src/services/market.ts)),
  because the check spans all of the sender's villages: two sends from two
  different villages serialize on different village locks and could both pass
  at 90k/100k. Regression-tested as *"PUSHING-CAP RACE"*. `acceptOffer()`'s
  net-imbalance cap takes the same player-row lock so the two checks
  serialize with each other.

**Sort ids when locking a set.** `acceptOffer()` locks both villages in sorted id
order, because two players accepting each other's offers simultaneously would
otherwise take (A,B) and (B,A) and deadlock
([services/market.ts:284](../apps/server/src/services/market.ts#L284)).
`expelMemberSupport()` sorts village ids for the same reason.

**Savepoint-isolate optional sub-work.** When a transaction contains work that
is *nice to have* but must never abort the caller, wrap it in a Postgres
`SAVEPOINT`: an error inside an aborted Postgres transaction poisons every
subsequent statement, so a throwing side quest would otherwise kill the main
mutation. Two sites use the pattern: tutorial rewards
([services/tutorial.ts](../apps/server/src/services/tutorial.ts) — a tutorial
bug must not fail the build/train/command that triggered it) and the rim
respawn inside the battle transaction (§6).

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
verifies the JWT, rejects banned users, resolves the active player (one query,
same `pickActivePlayer` ordering as REST auth), and joins three rooms:
`player:<id>`, `alliance:<id>`, `world:<id>`. Handshakes are rate-limited
per IP; behind a proxy (`TRUST_PROXY=true`) the key is the **rightmost**
`X-Forwarded-For` hop — the one appended by the proxy we trust — because the
leftmost value is attacker-supplied and would let a client spoof a fresh IP
per connect (or burn a victim's bucket).

Events are **invalidation signals, not state**: `build:completed`,
`train:completed`, `resources:sync`, `command:incoming`, `command:resolved`,
`report:new`, `village:attacked`, `village:lost`, `alliance:*`, `world:message`.
The client responds by invalidating the matching TanStack Query key and
refetching from the API. Nothing gameplay-relevant ever arrives only over the
socket, so a dropped event costs a stale card, not a wrong game state.

Two alliance events carry ordering subtleties. `alliance:kicked` is emitted to
the kicked player's *player* room **before** `refreshAllianceRoom()` removes
their sockets from the alliance room — the `alliance:member-left` broadcast
happens after removal and so never reaches them; without the dedicated event
the kicked player's app kept rendering a frozen alliance UI until an unrelated
refetch. `alliance:role-changed` fans out promotions/demotions/leadership
transfers so open apps drop stale role-gated controls immediately.

Room membership can change mid-session, so there are two escape hatches:
`refreshAllianceRoom()` moves a player's live sockets between alliance rooms on
join/leave/kick, and `disconnectPlayerSockets()` force-drops sockets after a ban,
account deletion, or world switch — the next handshake re-derives everything.
Bans and account deletion disconnect the user's players in **every** world,
not just the active one.

**Push** ([lib/push.ts](../apps/server/src/lib/push.ts)) is fire-and-forget and
deliberately defensive: a per-`(player, title)` 30s throttle so a coordinated
100-attack wave cannot fire 100 identical "Incoming attack!" notifications at one
phone, plus a 250ms batching buffer so a wave costs one token lookup and chunked
Expo calls per flush instead of a DB query and HTTP request per notification.
Expo's response tickets are inspected: `DeviceNotRegistered` tokens are nulled
out so dead installs stop being re-sent on every flush forever
(`push.unit.test.ts`).

---

## 9. Auth and sessions

- **Register** → argon2 hash, create `User` + `Player`, spawn a village on a ring
  from world centre, lazily seed barbarians around it, return a JWT pair.
- **Login** → argon2 verify. Unknown emails are verified against a pre-computed
  dummy hash so response time does not reveal whether an email exists.
- **Access token**: 15 min, `{sub, role, type:"access"}`. **Refresh token**: 30
  days, separate secret, `type` discriminated so one cannot be replayed as the
  other, and carrying a `jti` that must match a live `RefreshToken` row —
  rotation deletes the row on use, so each refresh token is redeemable exactly
  once, and logout / "logout everywhere" / bans / account deletion revoke by
  deleting rows. Expired rows are purged hourly by the reconcile sweep.
- Auth endpoints carry per-IP rate limits (register 5/min, login 15/min, refresh
  60/min) because argon2 burns real CPU and register spawns villages — the
  cheapest DoS in the app. These are per-route overrides on a global
  `@fastify/rate-limit` (300/min per IP) backed by a **dedicated fail-fast
  Redis connection** — not BullMQ's — with `skipOnError: true` (§15).
- Registering (or joining a world) during an active POINTS_SPRINT seeds the
  newcomer's baseline row via `seedSprintBaselines()` inside the same
  transaction — without it the standings join skips them and they can never
  score.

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
double-spent), and cancelling returns them instantly. Open offers also
**reserve** their merchants in `availableMerchants()`, so a village cannot
oversubscribe its stated throughput, and are capped at
`MAX_OPEN_OFFERS_PER_VILLAGE` (10). Accepting is claimed atomically before
anything ships, then produces two shipments — the acceptor's payment and the
offerer's goods — each carried and returned by its own village's merchants.

Anti-pushing is layered (see [anticheat.md](anticheat.md) §3.2): offers are
ratio-capped at 3:1; direct sends to another player are capped at
`DIRECT_SEND_DAILY_CAP` (100k resources) per sender→receiver pair per rolling
24h, computed from `TradeShipment` history under the sender's player-row lock;
and accepted offers count their **net imbalance** between the two players
against the same cap — balanced trades contribute ~0, so the real market is
unaffected, while a chain of lopsided offers can no longer recreate the
uncapped transfer channel. Transfers between your own villages are exempt
(internal logistics is core play).

**Events** ([services/events.ts](../apps/server/src/services/events.ts)) — one
event is always scheduled or active per open world, rotating LOOT_RACE →
BARB_HUNT → POINTS_SPRINT. Incremental types accumulate `EventScore` from the
battle worker; POINTS_SPRINT snapshots a baseline at start and scores the delta
live. `handleEventStart()` claims the event and snapshots the baselines in
**one** transaction — a crash between the two used to leave a sprint ACTIVE
with no participants, and the idempotency claim then blocked the retry from
repairing it. Players who register or join mid-sprint get baseline rows via
`seedSprintBaselines()`. On end: standings freeze, prizes split 50/30/20 into
the winners' first villages, the winner gets a permanent `PlayerBadge`, and
every ranked participant gets a report.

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
composition; capped at the soonest 100 — it is a triage view, not an archive).
Leaving or being kicked auto-expels your support troops out of alliance
villages; the last member leaving disbands the alliance.

**Account deletion** (`DELETE /account`,
[routes/misc.ts](../apps/server/src/routes/misc.ts)) covers every world the
user plays in, and has to unwind the same derived-ownership edges as conquest:
the player's support stationed in other villages is deleted *before* their
villages are barbarianized (once `playerId` is null the
`supportFromVillage.playerId` filter matches nothing and the stacks would sit
in allies' villages forever as unrecallable ghost defense), in-flight SUPPORT
is cancelled, pending invites are removed, and alliance bookkeeping mirrors
the leave route — sole member ⇒ disband; departing leader ⇒ promote a
successor (officers first, then points). Live sockets are dropped in every
world. Regression-tested in `hardening.integration.test.ts` (*"ghost-support
cleanup"*, successor promotion, sole-member disband).

---

## 11. Client architecture

Expo Router file-based routing with two groups: `(auth)` and `(game)`.

- **TanStack Query** owns all server state. Query keys are the invalidation
  vocabulary the socket layer speaks (`["village", id]`, `["reports"]`,
  `["war-room", id]`, …). Polling is a fallback, not the mechanism: 60s for
  village, 30s for war room and market.
- **Zustand** owns the little that is genuinely client-side: session tokens (in
  `expo-secure-store`) and the active village id. `activeVillageId`
  self-repairs when it is not in the fetched village list (the village was
  conquered, or the player switched worlds), and world switch/join resets the
  game store only after the mutation *succeeds* — resetting first left the app
  pointing at the old world when the request failed.
- **Countdowns render server timestamps.** The client ticks a local clock purely
  to animate a bar between two server-provided instants — and the clock itself
  is corrected: `serverNow()` ([src/api/clock.ts](../apps/mobile/src/api/clock.ts))
  estimates device-clock skew from the HTTP `Date` header of every API
  response, compensating latency by +rtt/2, discarding samples with rtt > 5s,
  and preferring low-latency samples within a 5-minute best-rtt window. Device
  time can be wrong or deliberately skewed without timers hitting 0:00 early.
- **One resource interpolation.**
  [src/lib/resources.ts](../apps/mobile/src/lib/resources.ts) is the single
  client-side `stored + rate × hours` computation, floored and capped at
  warehouse capacity — the ResourceBar and every build/train affordability
  check use it, so a button is never disabled while the bar shows you can
  afford it.
- **Token refresh is single-flighted** — one shared in-flight promise, so a
  screen firing six queries at once triggers one refresh
  ([api/client.ts:19-49](../apps/mobile/src/api/client.ts#L19-L49)). Only a
  genuine 401/403 ends the session; 429s and 5xx keep the tokens.
- **Reconnect is narrow and jittered.** On *re*connect the client refetches a
  curated set (active village, villages, first page of reports, war room) after
  0–2s of jitter, so a mass reconnect after a network blip does not stampede the
  API. First connect refetches nothing — the queries just loaded. The reconnect
  timer is cleaned up on unmount.
- **The API base URL is resolved once**, in
  [src/api/config.ts](../apps/mobile/src/api/config.ts) (`expoConfig.extra`
  → `EXPO_PUBLIC_API_URL` → localhost) — the REST client, socket client, and
  push registration all import the same `API_URL`.
- **Notification taps deep-link** (report / reports list / alliance / village
  screens), and push registration passes the EAS `projectId`. The full
  alliance-management UI (applications inbox, invite-by-name,
  kick/promote/demote/transfer-leadership, leave-with-confirm) lives in
  [app/(game)/alliance.tsx](../apps/mobile/app/(game)/alliance.tsx) and reacts
  to the `alliance:kicked` / `alliance:role-changed` socket events.

---

## 12. Configuration

| Var | Default | Notes |
|---|---|---|
| `DATABASE_URL` | local Postgres | add `?connection_limit=20` under load |
| `REDIS_URL` | local Redis | BullMQ requires `maxRetriesPerRequest: null` |
| `JWT_SECRET` / `JWT_REFRESH_SECRET` | dev values | boot fails in production if unchanged |
| `WORKER_CONCURRENCY` | 4 | safe at any value; raise the Prisma pool alongside |
| `WORLD_NAME` / `WORLD_SPEED` / `WORLD_SIZE` | World 1 / 1.0 / 500 | first-world seed |
| `TRUST_PROXY` | false | set `true` behind a proxy/LB so per-IP limits key on the real client, not the proxy's own IP. HTTP trusts **exactly one** hop (`trustProxy: 1`, so `request.ip` is the proxy-appended entry); the socket handshake limiter parses the **rightmost** `X-Forwarded-For` hop itself. Either way the leftmost, client-supplied value is never trusted |
| `EXPO_PUBLIC_API_URL` | localhost:3000 | set to your LAN IP for device testing |

Numeric vars (`PORT`, `WORLD_SPEED`, `WORLD_SIZE`) **fail fast at boot** on
NaN — a malformed value used to flow silently into production/travel formulas
and surface as 500s far from the actual cause.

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
- `apps/server` — pure conquest tests walk the entire edge-case table. Three
  integration suites (`integration.test.ts`, `community.integration.test.ts`,
  `hardening.integration.test.ts`) cover the full loop end to end: register →
  build → train → scout → raid → report → mint coin → conquer → rim → alliance
  → support → trade → event → chat, plus the dupe-race tests, cancel-queue
  repricing, loyalty-regen regression, reconciliation, cross-world isolation,
  and the exploit-closure regressions from the hardening waves (self-attack
  rejection, mid-flight bounce, send-cap race, capture support-detachment,
  deletion ghost-support cleanup, admin ban/audit atomicity, view-population
  parity, refresh-token rotation, merchant reservation, case-insensitive name
  uniqueness). Two unit suites need no infrastructure beyond the fakes they
  ship: `reconcile.unit.test.ts` (poisoned-item isolation) and
  `push.unit.test.ts` (DeviceNotRegistered pruning). The DB suites need
  Postgres + Redis and **skip themselves cleanly** when neither is reachable.
- `apps/mobile/tests` — pure unit tests for the client seams: token refresh
  single-flighting, session/store reset rules, and socket invalidation
  mapping. (Clock-skew sampling in `src/api/clock.ts` currently has no test —
  a known gap.)
- `apps/server/scripts/bench-wave.ts` (`pnpm bench:wave`) seeds an isolated
  bench world, fires `WAVE_SIZE` simultaneous attacks across `TARGETS` villages,
  and measures drain time — the load test for the §6 concurrency argument. It
  obliterates the queue and deletes what it created; dev/staging only.

---

## 14. Scaling: what holds and what breaks

**Holds today.** Idle villages cost nothing (lazy settlement). Reads never
lock, and the hot read paths are batched: `GET /villages` is ~10 queries total
for any number of villages (`villageViews` + `peekVillages`),
`/build-options` is one query, auth resolution is one query, `GET /me` runs
without a transaction. Battle waves parallelise across villages. Timers
survive Redis loss, and boot re-schedules them via `addBulk` in chunks of 500.
Worldgen probes candidate tiles from one range query per spawn instead of one
`findFirst` per tile. History tables are pruned on a rolling schedule (§16),
so the hot `MARCHING`/aggregate scans do not degrade as a world ages.
`migrations/20260723220355_perf_indexes` covers the hot paths (due-timer
scans, per-village command lookups, rankings by points, support lookups), and
`20260807102359_perf_indexes_alliance_shipment` adds `Player(allianceId)`
(member counts/listings, war-room resolution) and
`TradeShipment(fromVillageId, kind, departedAt)` (the anti-pushing 24h
aggregate, which runs while holding the sender's player-row lock).

**Breaks on the second instance.** Several components hold state in process
memory or assume they are the only scheduler:

1. **The custom rate limiters are in-memory.** `@fastify/rate-limit` *is*
   Redis-backed now (global 300/min per IP on a dedicated connection), so the
   HTTP limits hold across instances — but the command limiter
   ([routes/commands.ts:14](../apps/server/src/routes/commands.ts#L14)), chat
   limiters (`makeRateLimiter`), and the socket-handshake limiter are still
   per-process `Map`s. N instances multiply those limits by N. Fix: Redis
   `INCR` + `EXPIRE` (or a sorted set for a true sliding window).
2. **Socket.io has no Redis adapter.** `emitToPlayer` only reaches sockets on the
   emitting process, and `disconnectPlayerSockets` only drops local sockets — so
   ban enforcement on live connections becomes partial. Fix:
   `@socket.io/redis-adapter`.
3. **The reconcile sweep and event scheduler assume a single process.**
   `ensureUpcomingEvents()` guards itself with an in-process boolean and
   check-then-create; N schedulers can create N events per world. The
   retention pruning in the sweep would likewise run N times per hour
   (harmless — deletes are idempotent — but wasteful). Fix: a Redis lock (or
   a single scheduler role in the deployment).
4. ~~**`GET /villages` is N+1.**~~ Fixed — see "Holds today" above; the list
   and single-village views share one batched code path, and a regression test
   pins list/single parity (*"list and single views agree on
   popUsed/capacity/popCap"*).

Also known and deliberate: **standings and rankings have no TTL cache** — they
are computed live on every request (a product decision to keep them exact;
revisit if `/rankings` load becomes measurable).

None of these are correctness problems on one instance — Postgres remains the
arbiter of all game state — but they are the checklist for the first horizontal
scale-out.

---

## 15. Failure modes and how the design absorbs them

The 2026-08 hardening waves were less about new features than about making the
failure story explicit. Each of these was found the hard way — by adversarial
review or live reproduction — and each produced a rule worth keeping.

**The deadlock retry that never ran (P2010).** `gameTx()` always advertised
retry-on-deadlock, and the unit under test agreed. But Prisma 6 wraps errors
from `$queryRaw` as `P2010`, with the real Postgres SQLSTATE nested in
`meta.code` — and every row lock in this codebase is a raw
`SELECT … FOR UPDATE`. So the retry predicate, which checked only the
top-level code, was dead code for exactly the statements that deadlock. A live
forced deadlock confirmed both the bug and the fix (unwrap `meta.code`, retry
on `40P01`/`40001`). The lesson generalises: *a retry path that has never
fired in anger is a claim, not a property* — force the failure once. This fix
is also what neutralises the known ABBA lock-order quirk between queue-item
handlers and capture paths: the occasional victim now actually retries.

**Poisoned timers must not kill the safety net.** `resolveOverdue()` orders by
due-time ascending, so a single permanently-failing item used to abort every
sweep at the same point, forever, silently — the worst kind of failure, one
that disables the *recovery* mechanism. Per-item try/catch, failures logged
and excluded from the progress count (so boot's drain loop terminates), and a
regression test that feeds it a throwing handler. Rim respawn got the same
treatment from the other side: savepoint + 3 retries so it cannot wedge the
battle that triggered it, and cannot strand a player villageless on a
transient tile race.

**Redis outages must degrade, not cascade.** Three separate blast radii were
cut down:

1. BullMQ requires `maxRetriesPerRequest: null`, which makes every command on
   that connection queue *forever* during an outage. The HTTP rate limiter
   shared that connection — so a Redis outage hung the limiter's `onRequest`
   await and with it **every HTTP request, including `/health`**, converting a
   scheduler outage into a total API outage that the health check could not
   even report. The limiter now has a dedicated fail-fast connection
   (`maxRetriesPerRequest: 1`, no offline queue, 2s connect timeout) and
   `skipOnError: true`: if Redis is down, requests are served unthrottled.
   Availability over strictness — the game remains playable; the limit
   returns with Redis.
2. BullMQ `Worker` emits `"error"` for run-loop problems (lock renewal on a
   dropped connection). An EventEmitter `"error"` with no listener throws,
   which here killed the combined API+worker process on a Redis blip. One
   listener, one log line; jobs recover via retry + reconcile.
3. Post-commit `scheduleGameJob()` failures are logged, never 500ed — the
   mutation is already committed, and the reconcile sweep re-schedules within
   ~60s (§5).

**Deploys are drains, not kills.** `SIGTERM`/`SIGINT` run: `worker.close()`
(waits for active jobs — an abandoned job otherwise sits in BullMQ's stalled
set ~30s, and two unlucky consecutive deploys move it to failed) and
`app.close()` (drains in-flight HTTP) in parallel, then queue close and
`prisma.$disconnect()`, then Redis disconnects — all under a 10s cap with
`process.exit(1)` as the backstop. Idempotent against double signals.

**Config fails at the boundary.** Malformed numeric env vars abort boot with
the variable's name instead of leaking NaN into every travel-time formula.
The same instinct at the schema layer: `adminResourceAdjustSchema` requires
finite bounded ints (an admin typo of `1e999` was a resource-count of
Infinity), and map coordinates are bounded to the max world size (1000).

---

## 16. Data retention

Until the hardening waves, nothing ever deleted historical rows — on an active
world, `Report`, resolved `Command`, and `DONE TradeShipment` become the
dominant tables within months and slow every hot scan. The hourly branch of
the reconcile sweep ([reconcile.ts](../apps/server/src/reconcile.ts)) now
prunes:

| Data | Kept for | Why that window |
|---|---|---|
| `Report` | 30 days | product/forensics trade-off — **flagged for product sign-off** (was: forever) |
| `Command` (RESOLVED / CANCELLED) + its `CommandUnit`s | 7 days | battle forensics live in reports, not command rows |
| `TradeShipment` (DONE) | 25 hours | the anti-pushing aggregate looks back 24h — pruning earlier would raise the cap |
| Expired `RefreshToken` rows | until expiry | rotation deletes used rows; this catches abandoned sessions |

Every history prune (reports, commands, shipments) is bounded to 5000 rows per
sweep (select-ids-then-delete); the expired refresh-token purge is a plain
unbounded `deleteMany` (small table, indexed filter). Bounding matters — an
unbounded first `DELETE` on a months-old world would be a minutes-long,
lock-heavy statement. The next hour takes the next slice, so backlogs drain
gradually rather than all at once.

The retention windows are load-bearing for anti-cheat forensics (a pushing
investigation older than the shipment window must rely on reports; anything
older than 30 days is gone entirely) — see [anticheat.md](anticheat.md)
"Residual risks" before shortening them further.

---

## 17. Known spec gaps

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
