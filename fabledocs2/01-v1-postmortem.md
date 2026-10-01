# 01 — v1 Postmortem: What the First Draft Taught Us

**Status:** case study, findings normative. **Governs:** the KEEP/REDO verdicts cited across the pack.
**Sources:** the v1 codebase as of July 2026, [`../fabledocs/readme.md`](../fabledocs/readme.md),
[`../fabledocs/anticheat.md`](../fabledocs/anticheat.md), and a fresh line-level audit for this pack.
**Addendum:** §5 records the August 2026 hardening waves, which moved the baseline this
postmortem judges. Findings below describe the July snapshot; §5 says what has changed since.

---

## 1. What you will learn

- How to read a working system critically: the difference between *"it passed its tests"*
  and *"it is correct under retry, restart, and concurrency."*
- Five classes of bug that do not show up in development: retry non-determinism, wall-clock
  contamination, NULL semantics in unique constraints, cross-category ordering, and
  single-instance assumptions.
- Why a *candid* engineering culture (v1 documented its own flaws in §14/§15 of its readme
  and shipped a self-audit) is the reason a v2 is even possible. You cannot rebuild what you
  will not honestly describe.

## 2. Verdict at a glance

v1 is a genuinely good first draft. Its server-authoritative core held: no way was found for
a modified client to forge resources, troops, timers, or battle outcomes, and the two classic
dupe races are closed and regression-tested. The failures are structural, and they cluster:

| Cluster | Count | Root cause | v2 answer |
|---|---|---|---|
| Scheduler split-brain | 7 findings | Redis jobs mirror Postgres rows; two copies of "when" | D3 — one `scheduled_event` table |
| Determinism leaks | 6 findings | Wall clock and `Math.random()` inside resolution | D6, D7 — resolve as-of `resolve_at`, seeded PRNG |
| Schema trust gaps | 5 findings | Invariants in code only, not in the database | [07](07-data-model.md) — constraints as guarantees |
| Single-instance assumptions | 6 findings | "One process, three roles" leaked everywhere | R0 honesty rule, D12 |
| Mixed concerns | 5 findings | Rules smeared into a 350-line worker function | D7 — all decisions in `packages/rules` |
| Test/ops blind spots | 6 findings | No CI; infra-less runs vacuously green | D14, [16](16-testing-strategy.md), [04](04-monorepo-and-tooling.md) |

*(August 2026: several individual findings have since been fixed in the v1 tree — §5 has
the item-by-item status. The six cluster verdicts, which are architectural, all stand.)*

## 3. KEEP — designs that earned their place in v2

Each of these survived audit and load. v2 adopts them deliberately, not by inertia.

| # | Design | Where in v1 | Why it stays |
|---|---|---|---|
| K1 | **Lazy settlement** — resources/loyalty as `(anchor, timestamp, rate)`, never ticked | `services/economy.ts` | Idle villages cost zero CPU. The entire scale story. |
| K2 | **Settle/peek split** — locking settle for mutations, lock-free peek for reads | `economy.ts:101,156` | Reads never contend; strangers cannot grief-lock a village by polling it. v1 learned this the hard way. |
| K3 | **Loyalty fractional anchor** — advance the anchor only by whole points credited | `economy.ts:79-91` | Without it, frequent settles starve integer regen forever. Regression-tested; now a rules-level contract in [05](05-rules-engine.md). |
| K4 | **Atomic claim as idempotency** — first act of every handler is a conditional write only one caller wins | `workers/handlers.ts:180-184` | The correct primitive. v2 keeps it as the event-status claim (R5). |
| K5 | **Effects-after-commit** — side effects accumulated in the tx, drained only after commit | `handlers.ts:26-44` | Sockets and push are not transactional; this is the honest ordering. |
| K6 | **Lock-order canon** — village → player → alliance; sorted ids within a set | `training.ts`, `market.ts:211-214` | Deadlock prevention by convention, with war stories attached. Restated in [09](09-api-and-command-pipeline.md). |
| K7 | **Pure combat with injected luck** | `packages/shared/src/combat.ts` | The right shape — v1 just never *supplied* a deterministic input. v2 completes the thought (D7). |
| K8 | **User vs Player split** — account global, character per world, `@@unique(userId, worldId)` | `schema.prisma` | World isolation falls out of the model for free (D10). |
| K9 | **Support stacks keyed by origin** — `(villageId, unitType, supportFromVillageId)` | `schema.prisma:146-157` | Makes support losses attributable and expulsion trivial. (The constraint itself has a NULL bug — see F12.) |
| K10 | **Denormalized `Command.ownerPlayerId`** | `schema.prisma:159` | Origin village can change hands mid-march; owner-at-creation is the rule itself. |
| K11 | **Reports as immutable JSON snapshots** | `schema.prisma:194` | History survives balance changes; support can audit months later. v2 adds `rules_version` + replay seed. |
| K12 | **Sockets carry invalidation signals, not state; zero inbound handlers** | `lib/socket.ts` | A dropped event costs a stale card, never a wrong state; the socket is not an attack surface. |
| K13 | **Single-flight token refresh; narrow jittered reconnect refetch** | `mobile/src/api/client.ts:19-49`, `src/socket/index.ts:43-58` | Six queries → one refresh; a network blip does not stampede the API. |
| K14 | **Job payload is only `{entityId}`** — the row is the truth, the job an alarm | `lib/queues.ts:16-19` | The correct instinct that D3 completes: if the job carries no data, you never needed the job — only the wake-up. |
| K15 | **Auth claims re-read from DB per request** — tokens carry identity, never authorization | `plugins/auth.ts:28-50` | Bans and entitlement changes take effect immediately. |
| K16 | **Candid self-documentation** | `fabledocs/` | The readme's §14 "what breaks" and the anticheat audit are why this postmortem could be written. Keep the culture. |

## 4. REDO — the findings

Each finding: evidence → consequence → the v2 rule that makes it structurally impossible.
Findings are numbered F1–F30 and cited by other docs.

### 4.1 Determinism leaks (the worst class)

**F1 — Battle luck re-rolls on transaction retry.**
`workers/handlers.ts:295` rolls `Math.random()` *inside* the `gameTx` callback, and
`lib/prisma.ts:24-33` retries that callback up to 3× on deadlock/serialization failures. A
deadlock victim re-rolls luck — **the same battle can produce a different outcome depending
on lock contention**. The loyalty hit at `handlers.ts:353` has the same bug. No seed is
persisted; no battle can be replayed. v1's pure `resolveBattle()` takes luck as a parameter
precisely so the caller could seed it — the caller never did.
*Lesson: randomness drawn inside a retryable scope is a different random variable than you
think it is.* → **D7**: PRNG seeded from `(world_seed, event_id)` — retries reproduce the
identical roll; every report stores the seed.

**F2 — Recovery resolves events by category, not by time.**
`reconcile.ts:25-66` drains *all* overdue builds, then all trains, then all commands, then
shipments. A wall upgrade due at `T+10s` applies **before** an attack due at `T+1s`. After
any restart, battles resolve against a different wall level than they would have live —
outcomes depend on whether the server crashed.
*Lesson: ordering guarantees must hold across the whole event space, not within each
subsystem.* → **D3**: one table, one `(resolve_at, seq)` order, one drain path — recovery
*is* the normal path.

**F3 — A mis-timed job can resolve future battles.**
`handlers.ts:142-165`: `command.arrive` never checks whether the command is actually due —
it resolves every command at the village up to *its own* `arrivesAt`. Build/train handlers
have a due-guard (`handlers.ts:64,105`); commands don't. Any early or spurious delivery
(clock skew on the Redis host, a bug, a manual re-enqueue) fights battles before the armies
arrive.
*Lesson: a handler must verify due-ness against the authoritative timestamp, never trust the
alarm that woke it.* → [08](08-timing-engine.md): the claim query itself is the due check
(`resolve_at <= now()` in SQL, on the truth store), and R6 removes the concept of "a job
arriving early" entirely.

**F4 — Late resolution changes loot.**
`handlers.ts:193` settles the defender's resources to `now()`, not to `arrivesAt`
(`economy.ts:67`). A battle resolved 5 minutes late loots 5 extra minutes of production.
**Outcomes depend on worker health** — the textbook R6 violation.
→ **D6**: settlement in resolution is computed as-of `resolve_at`, and the lag-invariance
test ([16](16-testing-strategy.md)) exists to catch any regression.

**F5 — Return trips absorb resolution delay; timestamps get overwritten.**
Return commands stamp `departedAt = now()` (`commands.ts:50-51` via `handlers.ts:441-455`),
so every resolution delay permanently extends the round trip and drift compounds across raid
cycles. Merchant returns re-anchor on `Date.now()` (`handlers.ts:553-554`), and
`handleTradeArrive` *overwrites* `arrivesAt` with the return time (`handlers.ts:555-558`) —
one column, two meanings, no audit trail. `cancelCommand` computes elapsed march from wall
clock (`commands.ts:175-177`).
→ **D6** again: all follow-on events are computed from the parent event's `resolve_at`; a
domain row's timestamps are written once. [07](07-data-model.md) gives return legs their own
columns.

**F6 — The database and the battle report disagree about losses.**
The worker re-derives the defender loss fraction (`handlers.ts:299-303` duplicates
`ratio^1.5` from combat) and rounds **per stack**, while the report uses the engine's
per-type aggregate rounding. Three 10-spear stacks at fraction 0.35: report says 11 lost, DB
deletes 12. The report — the player's only receipt — is not what happened.
*Lesson: the moment a formula exists in two places, they diverge; rounding is part of the
formula.* → **D7**: the rules engine returns *per-stack* results and the server applies them
verbatim; [05](05-rules-engine.md) specifies rounding points explicitly; a property test
asserts DB mutation ≡ report.

**F7 — Noble consumption breaks the report invariant.**
`handlers.ts:371` mutates the battle result in place after computation; the attacker report's
`losses + survivors ≠ sent` for nobles, and loot capacity was computed pre-decrement (safe
today only because nobles carry 0 — an invisible coupling).
→ Conquest consumption becomes part of the pure conquest resolution in
[05](05-rules-engine.md); reports are emitted from the final result only.

### 4.2 Scheduler split-brain

**F8 — Two copies of "when", three layers of tape.**
Every future event is a row *and* a delayed BullMQ job, so v1 needs: boot-time reconcile
(20-pass drain + re-schedule every future row, one Redis round trip each — 100k timers means
100k sequential adds), a 60s sweep (whose 10s grace is a *timing heuristic* to avoid racing
the live worker — two systems resolving the same rows, coordinated by hoping), and the
due-list walk. The commit-then-schedule gap means a build can finish up to 60s late if Redis
blinked at scheduling time. JobId dedupe also means a job can never be *rescheduled* to a new
time without a remove-first discipline that only one call site follows
(`construction.ts:157-161`).
*Lesson: a mirror of state is a second source of truth, and every mirror needs a
reconciliation subsystem you will maintain forever.* → **D3** deletes the mirror. The poll
loop reads the one copy. There is nothing to reconcile, no gap to sweep, no jobId lifecycle.

**F9 — A wave is a sequence of independent transactions with no watermark.**
`resolveDueAtVillage` (`handlers.ts:170-173`) loops per-command transactions; a crash
mid-wave leaves the village half-resolved with nothing recording how far it got, and
correctness falls to the sweep. → [08](08-timing-engine.md): per-event transactions are
kept (deliberately — one giant wave transaction would be worse), but the claim status on
each event *is* the watermark, and the chaos suite kills the resolver mid-wave 200 times to
prove the drain resumes exactly.

**F10 — Event scoring can abort (and re-roll) an entire battle.**
`recordEventProgress` runs inside the battle transaction and propagates errors
(`events.ts:18-55`); a scoring bug rolls back the battle, BullMQ retries, luck re-rolls (F1).
→ Scoring becomes a *follow-on scheduled event* emitted by the battle, not a co-transaction:
a scoring failure can never un-fight a battle.

### 4.3 Schema trust gaps

**F11 — Invariants live in code; the database enforces nothing.**
No `CHECK` constraints anywhere: resources are `DOUBLE PRECISION` that may go negative,
counts are unconstrained, every enum-ish column (`status`, `kind`, `type`, `role` — ~12 of
them) is a bare `String`. Seven columns that are logically FKs (`TradeOffer.worldId`,
`TradeShipment.homeVillageId`, `User.lastWorldId`, …) have no FK.
*Lesson: the database is the last line of defense, and v1 left it unarmed — any service-layer
bug becomes silent corruption.* → [07](07-data-model.md): every invariant that can be a
constraint is one; enums are enums; FKs are real.

**F12 — The troop-stack unique constraint is silently inert.**
`@@unique([villageId, unitType, supportFromVillageId])` — but Postgres treats NULLs as
distinct, so for own troops (`supportFromVillageId IS NULL`) the constraint constrains
nothing. `addUnits` is find-then-create (`training.ts:109-121`), so two concurrent
completions can create duplicate stacks; `removeOwnUnits` then validates against *one* stack
(`commands.ts:17-32`), telling a player "not enough spears" while they hold plenty, while
`usedPopulation` counts all stacks against the farm.
*Lesson: know your database's NULL semantics; a constraint you never see fire may be one
that never could.* → [07](07-data-model.md): partial unique index
`WHERE support_from_village_id IS NULL` + `ON CONFLICT` upsert; a concurrency test creates
the race on purpose.

**F13 — Market merchants can be overcommitted.**
An offerer's merchants are deliberately not gated at offer time (`market.ts:245-258`, the
comment concedes it): N offers accepted simultaneously ship with merchants that don't exist;
`availableMerchants` goes negative. The offer-accept path also claims before validating
(`market.ts:196-221`) — safe today only because every failure throws.
→ [14](14-market-events-economy.md): merchants are escrowed like goods; the constraint
`merchants_committed <= merchants_available` lives in the database per F11's rule.

### 4.4 Single-instance assumptions (R0 violations)

**F14 — Every rate limiter is a per-process `Map`.** Command limiter
(`routes/commands.ts:14-29`), chat limiters (`lib/moderation.ts:7-24`),
`@fastify/rate-limit` default store — N instances multiply every limit by N, with
`size > 10_000 && map.clear()` as memory management. → D12: Redis token buckets.

**F15 — Socket.IO has no Redis adapter.** `emitToPlayer` reaches only local sockets; ban
enforcement on live connections is partial (`lib/socket.ts:84-86`). Sockets are also
authenticated once at handshake and never re-checked. → [10](10-realtime-and-notifications.md):
adapter from day one; bans force-disconnect across all instances.

**F16 — The event scheduler is guarded by a module boolean.** `events.ts:183-211`:
check-then-create; two instances create two events per world. → D12: Redis lease.

**F17 — Push throttle state is an in-memory map with a global-wipe eviction.**
(`lib/push.ts:11,41`) → [10](10-realtime-and-notifications.md): Redis, TTL'd keys.

**F18 — Refresh tokens are irrevocable for 30 days.** No jti table, no token version;
logout is client-side only (`lib/tokens.ts:19-22`). → [09](09-api-and-command-pipeline.md):
rotation with server-side revocation.

### 4.5 Mixed concerns

**F19 — `resolveArrival` is a 350-line transaction in a worker file.**
(`handlers.ts:176-526`) It fights the battle, applies losses, computes loot, records event
scores, evaluates conquest, rims players, respawns them, purges queues, expels support,
writes five report variants, and composes push copy. There is no `services/battle.ts`.
*Lesson: the hardest code in the system ended up in the least-testable place.* → v2's
resolver handler is a thin shell: load state → call one pure `rules` function that returns
`{newState, reports, followOnEvents, effects}` → persist verbatim ([08](08-timing-engine.md)).

**F20 — Rules leaked into the server.** Defender-loss math re-derived in the worker (F6),
barbarian composition and spawn rings in `worldgen.ts`, merchant return legs in
`handlers.ts:553`, beginner-protection duration in *two* places with different values
(`worldgen.ts:7` says 72h; `handlers.ts:429` hardcodes 24h for rimmed respawns), and
`isProtected` server-only so the client cannot preview it. → D7 + the dependency wall:
if it decides an outcome, it lives in `packages/rules`.

**F21 — World generation runs inside the registration transaction.**
Up to 200 sequential existence checks + creates inside user-facing `POST /auth/register`
(`worldgen.ts:123-153`, `auth.ts:63-67`). → [09](09-api-and-command-pipeline.md): spawn
placement is a short transaction; barbarian seeding is a follow-on scheduled event.

**F22 — `GET /villages` is N+1×8.** Sequential `villageView()` per village, ~11 queries
each; 20 villages ≈ 200 queries (`villages.ts:98-99`, `economy.ts:231-258`). → batched
read path, specced in [09](09-api-and-command-pipeline.md).

### 4.6 Test and ops blind spots

**F23 — There is no CI.** No `.github/` exists; the discipline lives in people. → D14,
[04](04-monorepo-and-tooling.md).

**F24 — The server suite can pass vacuously.** Integration tests skip silently when
Postgres/Redis are absent (`tests/integration.test.ts:36-38`) — `pnpm test` is green on a
machine with no infra. → CI runs integration against real services; local skip prints a
*failure-colored* warning and the CI job asserts the suites actually ran.

**F25 — Zero mobile tests** (`"test": "echo \"no mobile tests\""`), and the client's
countdowns trust the device clock with no skew correction (`Countdown.tsx:8,15`) — cosmetic,
but it's the core UX of a timer game and a device 10 minutes fast shows every timer wrong.
→ D13 clock sync; [11](11-mobile-client.md) test plan.

**F26 — Error taxonomy collapses to 409.** Every unmapped `GameError` becomes HTTP 409
(`routes/helpers.ts:16-19`) — `INSUFFICIENT_RESOURCES`, `QUEUE_FULL`, and `RATE_LIMITED`
are indistinguishable to the client. → D9's closed taxonomy with explicit mappings.

**F27 — Production runs uncompiled TypeScript via `tsx`;** `build` is `--noEmit`. → [04](04-monorepo-and-tooling.md): real compile step, dist artifacts, prod parity.

**F28 — Every env var has a working dev fallback.** A typo'd `DATABASE_URL` silently uses
localhost (`lib/env.ts`). → typed env, fail-fast, no fallbacks in production.

**F29 — CORS is `origin: *`** on both HTTP and socket (`app.ts:16`, `socket.ts:11`), and the
profanity filter is a 5-word array applied to chat only — never to player, village, or
alliance names. → [15](15-security-and-anticheat.md).

**F30 — The bench harness isn't wired to anything.** `scripts/bench-wave.ts` is a real
1000-attack load test, run by hand only. → [16](16-testing-strategy.md) wires it into the
weekly suite with pass thresholds.

## 5. Addendum (August 2026): the baseline has moved

Three fix waves landed in v1's tree in August 2026 — roughly sixty fixes, all tested green,
the third wave verified by adversarial review agents (one finding confirmed by live
reproduction against the running server). This postmortem's findings audit the July
snapshot; a reader comparing them against today's code will find several already patched
*in place*. The addendum exists so the pack stays falsifiable: what changed, what it does
to the verdicts, and what it deliberately did not touch.

### 5.1 Findings whose status changed

| Finding | August 2026 status |
|---|---|
| **F1** | *Sharper, not fixed.* Wave 3 discovered `gameTx`'s deadlock retry was **dead code**: Prisma 6 wraps raw-SQL failures as `P2010` with the Postgres SQLSTATE buried in `meta.code`, and every row lock in the codebase is raw `SELECT … FOR UPDATE` — so the retry matcher never fired for the exact class it was written for (`lib/prisma.ts` now unwraps `meta.code` and retries). Consequence: the luck re-roll F1 describes was *unreachable* until August and is reachable now. The v2 answer (D7 — pure retry-safe callbacks) is unchanged and more urgent. |
| **F14** | *Partial.* The global `@fastify/rate-limit` store moved to Redis on a **dedicated fail-fast connection** with `skipOnError` (`app.ts`, `lib/redis.ts`) — sharing BullMQ's `maxRetriesPerRequest: null` connection had meant a Redis outage hung every HTTP request, including `/health`. The command limiter (`routes/commands.ts:14`) and chat limiters (`lib/moderation.ts`) are still per-process Maps. |
| **F17** | *Partial.* Still in-process rather than Redis, but the global-wipe eviction is gone (expired-entries-only, `lib/push.ts:41-46`), and the pipeline now inspects Expo tickets and prunes `DeviceNotRegistered` tokens. |
| **F22** | *Fixed in place.* `GET /villages` is batched to ~10 queries **total** for N villages (`villageViews` in `routes/villages.ts` + `peekVillages` in `services/economy.ts`; was ~13 per village — §4.5's "~11" undercounted — the single largest steady-state DB load). `/build-options` is 1 query; the REST auth preHandler and the socket handshake are 1 query each. v2's batched read path (03 §16) is now specced from a working reference. |
| **F23** | *Fixed in place.* `.github/workflows/ci.yml` exists and runs the suite against real Postgres 16 + Redis 7 service containers on pushes to `main` and every PR — which also blunts F24's worst face (a suite skipping itself in CI). It is one job — v2's staged pipeline with gates ([04 §3.10](04-monorepo-and-tooling.md)) still supersedes it. |
| **F25** | *Partial.* `apps/mobile/tests/` now holds real suites (`client.test.ts`, `session.test.ts`, `socket.test.ts`), and the client estimates server-clock skew from the HTTP `Date` header with latency compensation (`+rtt/2`, samples with rtt > 5 s discarded, best-rtt preferred in a 5-minute window — `src/api/clock.ts`). D13's minimum-RTT design is now prefigured in v1. |
| **F28** | *Partial.* Numeric env vars (`PORT`, `WORLD_SPEED`, `WORLD_SIZE`) fail fast on NaN at boot (`lib/env.ts`). Dev fallbacks for URLs/secrets remain. |

### 5.2 Hardening beyond the findings list

Fixes with no July F-number, grouped; each is a real behavior change a v2 engineer should
know exists in the reference tree:

- **Game-rule closures** (now folded into [02-product-spec.md](02-product-spec.md) as v2
  spec): self-attacks rejected at send time with `BAD_TARGET` (a lossless merchant-free
  self-loot transfer that bypassed the anti-pushing cap); an `ATTACK` landing on a village
  the attacker captured mid-flight bounces home without battle (`SYSTEM` report kind
  `attack-bounced`); accepted market offers charge their **net imbalance** against the same
  24 h `DIRECT_SEND_DAILY_CAP` (`services/market.ts`); the direct-send cap check row-locks
  the sender's `Player`, making it atomic across all the sender's villages.
- **Conquest correctness:** capturing a village deletes the support it had stationed
  elsewhere and cancels its in-flight `SUPPORT` commands — support ownership is derived
  via `supportFromVillage.playerId`, so the conqueror could previously *steal the old
  owner's troops by recalling them*; the loser's points are re-summed on capture
  (`recomputePlayerPoints`); defenders receive a full `BATTLE` report even when captured,
  plus the `CONQUEST` notice, with exactly one push.
- **Lifecycle cascades:** account deletion promotes an alliance successor (officers first,
  then points) or disbands a sole-member alliance, deletes the player's support stationed
  elsewhere, removes dangling invites, and disconnects their sockets in every world
  (`routes/misc.ts`); rim respawns are savepoint-isolated and retried 3× on transient
  errors (a single attempt could permanently strand a rimmed player with zero villages).
- **Reliability:** the reconcile sweep has per-item error isolation (one poisoned row no
  longer kills the sweep — or boot); the BullMQ `Worker` has an `error` listener (an
  unhandled error event killed the combined api+worker process on a Redis blip); graceful
  shutdown on SIGTERM/SIGINT; post-commit scheduling failures are logged, not 500s; admin
  audit rows commit in the same transaction as the action they record; tutorial rewards
  run inside a Postgres `SAVEPOINT` so a reward bug cannot abort the caller's transaction;
  world-event start is transactional and mid-`POINTS_SPRINT` joiners get baseline rows
  (`seedSprintBaselines`).
- **Schema trust (the first case-insensitive uniqueness constraints in v1's tree):**
  functional unique indexes on `lower(name)`/`lower(tag)` for player names and alliance
  tags (migration `ci_unique_names`) — the app-level `mode: "insensitive"` pre-checks
  raced outside the insert transaction. (F11's CHECK/enum/FK gaps are untouched.)
- **Performance:** new indexes `Player.allianceId` and
  `TradeShipment(fromVillageId, kind, departedAt)` (migration
  `perf_indexes_alliance_shipment`); boot reconcile bulk-schedules via `addBulk` in
  chunks of 500; worldgen probes a whole candidate box in one range query; hourly bounded
  retention pruning (reports > 30 d, resolved/cancelled commands > 7 d, `DONE` shipments
  > 25 h, ≤ 5000 rows per sweep); the war room caps at 100 rows; `/me` reads without a
  transaction.
- **Socket/security:** the handshake rate limit keys on the **rightmost**
  `X-Forwarded-For` hop (the leftmost is attacker-controlled behind appending proxies);
  new events `alliance:kicked` (emitted to the player *before* room removal) and
  `alliance:role-changed`, both handled by the mobile client, which also gained a full
  alliance-management UI.

### 5.3 What the waves do not change

The structural verdicts stand untouched: the scheduler is still a Postgres/Redis mirror
with three recovery layers (F2, F3, F8 — the reconcile sweep got *safer*, not simpler),
resolution still settles to the wall clock in the places F4/F5 name, luck is still
`Math.random()` in a (now actually-retrying) transaction (F1), the rules are still smeared
across `shared` and the services (F19, F20), and CORS and forensics are
where §4.5–§4.6 left them except as noted above. (F18's refresh tokens are *fixed in
place* — a jti-keyed `RefreshToken` table with single-use rotation and server-side
revocation landed in `7bf152b`; only the permissive unset-CORS default survives from
that cluster.) Hardening the implementation without
changing the topology is exactly the outcome that justifies v2.

Deliberately left open, with owners: standings/rankings have no TTL cache (product
decision); the ABBA lock-order quirk between queue-item handlers and capture paths is
*neutralized* by the now-working deadlock retry rather than removed (v2 forbids it
structurally via the K6 lock canon); report retention at 30 days is flagged for product
sign-off (it was "forever").

### 5.4 The seventh lesson (see §6)

The dead deadlock retry earns its own distillation: **a recovery path you have never seen
fire may be one that never could.** It joins F12 (the constraint that constrained nothing)
and F24 (the suite that skipped itself) as one family — safety mechanisms verified only by
their existence, never by provoking the failure they guard. Wave 3's fix was verified by
a live forced-deadlock reproduction, but ships **without** a regression test — the
provoked-deadlock test is exercise 6 below, and v2 adopts the provoke-your-safety-nets
discipline wholesale ([16-testing-strategy.md](16-testing-strategy.md) §18.3).

## 6. The lessons, distilled

1. **One copy of every truth.** The scheduler cluster (F2, F3, F8) is one root cause: the
   schedule existed twice. Mirrors need reconciliation; reconciliation needs sweeps; sweeps
   need grace heuristics; heuristics are bugs with good intentions.
2. **Determinism is a property of the whole path, not the pure function.** v1 had a pure,
   tested combat engine and still produced unreplayable battles, because the *caller* rolled
   dice in a retry loop and settled resources to the wall clock (F1, F4). Purity at the leaf
   is necessary, not sufficient — hence R6 covers the resolver, not just the rules.
3. **The database must enforce what the code believes.** Every invariant that stayed in
   TypeScript (F11–F13) was one race away from silent corruption; the one that was *supposed*
   to be in the database (F12) didn't do what it appeared to say. Constraints are
   documentation that fights back.
4. **Design for N instances even when you deploy one.** All six R0 violations were
   individually reasonable shortcuts; collectively they make the first scale-out a rewrite.
   The honest version costs almost nothing on day one.
5. **A report is a contract.** The player's receipt disagreed with the database (F6, F7).
   Constraint 5 (replayability) exists so that can never be ambiguous again.
6. **Green tests must mean something.** A suite that skips itself (F24) plus no CI (F23)
   equals discipline-by-vibes. The gates in D14 are the antidote.
7. **Provoke your safety nets.** (Added August 2026 — §5.4.) The deadlock retry that never
   fired, the constraint that never constrained (F12), the suite that skipped itself (F24):
   every guard needs one test that manufactures the failure it exists for and asserts the
   guard actually engaged. A safety mechanism observed only in the happy path is folklore.

## 7. Common mistakes (when doing a postmortem like this)

- Cataloging flaws without extracting the KEEP list — a rebuild that discards K1–K16 would
  be a worse system with newer bugs.
- Blaming the queue library. BullMQ did nothing wrong; the *mirroring architecture* was the
  bug. Tools rarely deserve the postmortem's verdict; topologies do.
- Fixing findings individually instead of by root cause. F2/F3/F8 are one fix (D3), not
  three patches.
- Writing findings without file:line evidence. Unfalsifiable criticism teaches nothing.

## 8. Exercises

1. Reproduce F1 conceptually: write a 20-line script with a function that rolls
   `Math.random()` inside a retry-on-exception wrapper, inject a 30% failure rate, and log
   how often two "identical" runs disagree. Then fix it by hoisting the seed.
2. Reproduce F12 in raw SQL: create the v1 unique index, insert two identical
   NULL-`support_from_village_id` rows, watch it allow them. Fix with a partial unique index.
3. Order the six clusters in §2 by expected player-visible damage per week of live
   operation. Defend your ranking; compare with a teammate's.
4. Pick any three KEEP items and write the test that would fail if a v2 engineer
   accidentally dropped them.
5. v1's own audit missed F2, F3, F5, F6, and F12. Write one paragraph on *why* — what do
   self-audits systematically not see? (Hint: all five live in the seams between components,
   not inside any one.)
6. Reproduce the dead retry from §5.1/F1: write a `try/catch` whose matcher checks
   `err.code === "40P01"`, then throw an error shaped like Prisma's wrapper —
   `{ code: "P2010", meta: { code: "40P01" } }` — and watch the matcher miss. Fix by
   unwrapping `meta.code` first. Then write the test that would have caught it: provoke a
   real deadlock (two transactions locking two rows in opposite orders) and assert the
   retry counter incremented. This is lesson 7 in miniature.

## 9. Definition of done

- [ ] Every F-finding is either mapped to a D-decision/doc section that prevents it, or
      explicitly accepted as a v2 risk (currently: none accepted).
- [ ] The KEEP list is reflected in the relevant v2 specs by name (K-numbers cited).
- [ ] Exercises 1 and 2 have been performed by every engineer joining the project — they are
      the fastest available inoculation against this codebase's two deepest bug classes.
