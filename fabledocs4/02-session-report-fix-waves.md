# Session Report — Three Fix Waves: Correctness, Conquest, Resilience

What was done across the three fix waves of August 2026 (all currently
uncommitted, working tree on top of `11522fe`), in order. Companions:
`00-session-report.md` is the previous session; `01-project-state.md` is the
resulting state; `03-open-decisions.md` collects the decisions these waves
deliberately left open. Diff footprint: 53 modified code files (+2,209/−377)
plus 7 new files — two migrations, two test files, and three new mobile
modules (`src/api/clock.ts`, `src/api/config.ts`, `src/lib/resources.ts`);
doc-pack edits additional.

---

## 1. How the waves were run

Same posture as the ten-agent audit, sharpened: each wave started from a
multi-agent review of a live area (server correctness, then conquest, then
process-level resilience), but wave 3 added an **adversarial-verification
pattern** — every proposed finding was handed to a second agent instructed
to *disprove* it against the actual code and, where possible, live infra.
Findings that survived got fixed; findings that didn't were dropped instead
of becoming noise.

One finding was confirmed by **live DB reproduction**, not just reading: the
`gameTx` deadlock retry was dead code. Prisma 6 wraps raw-query failures as
`P2010` with the Postgres code nested in `meta.code`, while the retry
predicate checked only the top-level `P2034` / bare `40P01`. Every row lock
in this codebase is a raw `SELECT … FOR UPDATE`, so the retry never fired
for exactly the statements that can deadlock. A deliberately forced deadlock
against live Postgres confirmed the wrapped shape before the unwrap was
written (`apps/server/src/lib/prisma.ts`, `isRetryableTxError`).

## 2. Wave 1 — server correctness + mobile drift

- **Self-attack blocked at send time** (`services/commands.ts`,
  `BAD_TARGET`): attacking your own village was a lossless, merchant-free
  self-loot transfer — a full bypass of market capacity and the
  anti-pushing send cap.
- **Direct-send cap made atomic** (`services/market.ts`): the 24h
  aggregate was only guarded by the origin *village* row lock, so two sends
  from two villages of the same player could both pass at 90k/100k. The
  sender's `Player` row is now locked (after the village lock — the
  canonical order), making the check-and-insert atomic per player.
- **Account deletion completed** (`routes/misc.ts` `DELETE /account`):
  now deletes the player's support stationed in other villages *before*
  barbarianizing (ownership is derived via `supportFromVillage.playerId`,
  so ordering matters), cancels in-flight SUPPORT, removes dangling
  invites, promotes an alliance successor (officers first, then points,
  then id) or disbands a sole-member alliance, and disconnects sockets in
  **every** world the user played, not just the active one.
- **Event start transactional** (`services/events.ts`): claim + baseline
  snapshot commit in one tx (a crash between them left an ACTIVE sprint
  with no participants that the idempotency check refused to repair); new
  `seedSprintBaselines` gives players who register/join mid-POINTS_SPRINT
  a baseline row so they can actually score (wired into `routes/auth.ts`
  register and `routes/community.ts` world-join).
- **Case-insensitive uniqueness at the DB** (migration
  `20260806120000_ci_unique_names`): functional unique indexes
  `Player_worldId_name_ci_key` / `Alliance_worldId_tag_ci_key` on
  `lower(name)` / `lower(tag)` — the app-level insensitive pre-checks could
  race two concurrent commits of "Bob"/"bob". P2002 on those targets maps
  to the existing friendly errors (`TAG_TAKEN` etc.).
- **Tutorial rewards savepoint-isolated** (`services/tutorial.ts`): the
  old bare try/catch swallowed the error but left the caller's Postgres tx
  aborted — a guaranteed `25P02` at commit. `SAVEPOINT tutorial_event` +
  rollback-to lets a tutorial failure be swallowed AND the tx stay healthy.
- **Post-commit scheduling is best-effort** (`routes/commands.ts`,
  `routes/alliances.ts`): a Redis hiccup after commit no longer 500s a
  command that already marched (the user's retry would send a SECOND army);
  failures are logged and the reconcile sweep recovers the job.
- **Shared formula/schema fixes** (`packages/shared`): level-0 production
  now scales with `worldSpeed`; `warehouseCapacity(0)` gets a 500 floor
  instead of evaluating the curve below its domain;
  `adminResourceAdjustSchema` requires finite bounded ints; admin player
  renames obey `playerNameSchema`; `mapQuerySchema` coordinate bound fixed
  from 10,000 to the real world max of 1000.
- **Mobile drift**: `activeVillageId` self-repairs when absent from the
  fetched list (`app/(game)/_layout.tsx`); world switch/join resets the
  game store only on mutation success (`useJoinWorld`/`useSwitchWorld`);
  rally re-applies prefills on focus and filters unit counts by mission
  kind; clock skew estimated from the HTTP `Date` header
  (`src/api/clock.ts`, `serverNow()`); build/train affordability uses the
  same interpolated resources as the ResourceBar
  (`src/lib/resources.ts`); mark-report-read syncs the detail cache;
  `API_URL` unified in `src/api/config.ts`; reconnect refetch timer
  cleaned up on disconnect.

## 3. Wave 2 — conquest correctness, reliability, performance

Conquest correctness (the regime-change bugs):

- **Capture detaches the old owner's army** (`workers/handlers.ts`):
  support the captured village had stationed elsewhere is deleted and its
  in-flight SUPPORT commands cancelled. Ownership of a support stack is
  derived via `supportFromVillage.playerId`, so leaving the rows let the
  conqueror *recall — i.e. steal — the old owner's troops*, mis-attribute
  their battle losses, and bill their population to the conquered village.
- **Mid-flight self-capture bounces** — the standard noble-train pattern
  (wave 1 captures, wave 2 lands seconds later): an ATTACK landing on a
  village the attacker captured mid-flight now turns around without a
  battle (SYSTEM report kind `attack-bounced`) instead of looting the
  attacker's own resources into a cap-free RETURN and killing allied
  support rushed in.
- **Loser's points re-summed** on capture (`recomputePlayerPoints` in
  `services/construction.ts`) — their total otherwise kept the lost
  village's points until their next build completed.
- **Defenders get a full BATTLE report even when captured** (plus the
  CONQUEST notice; the "Village lost!" push is not doubled) — the notice
  alone stripped the defender of all forensics for their most important
  battle.
- **Rim-respawn savepoint** (also `workers/handlers.ts`): a respawn
  failure (WORLD_FULL) no longer rolls back the battle, which would have
  left the capture MARCHING forever and poisoned every reconcile sweep.

Reliability:

- **Reconcile per-item error isolation** (`reconcile.ts` `resolveOverdue`):
  one poisoned item — ordered first by due-time on EVERY sweep — used to
  abort the whole sweep and kill the safety net for everything behind it.
  Failures are now caught per item and **don't count as progress**, so
  boot's drain loop can't spin its pass budget on the same items; boot
  itself survives a reconcile error (`index.ts`).
- **Admin audit rows commit in the SAME transaction as the action**
  (`routes/admin.ts`): a crash in between used to leave an
  applied-but-unaudited ban/rename/adjust (and a 500 for an action that
  succeeded). The one exception (create-event schedules Redis jobs in its
  own flow) is documented inline.
- **Expo push tickets inspected** (`lib/push.ts`): `DeviceNotRegistered`
  tokens are pruned instead of being re-sent on every flush forever.

Performance:

- **`GET /villages` batched to ~10 queries TOTAL for N villages**
  (`villageViews` + `peekVillages`; was ~13 *per village* — a 10-village
  account polling every 5s was ~130 queries, the single largest
  steady-state DB load in the app). List and single views share one code
  path; population math mirrors `usedPopulation` (locked by a parity
  test).
- `/build-options` is **1 query** (was a full village view); REST auth
  preHandler and the socket handshake are **1 query each** (user with
  `players` include).
- **New indexes** (migration `20260807102359_perf_indexes_alliance_shipment`):
  `Player.allianceId` (member counts, directory/rankings joins, war-room
  resolution) and `TradeShipment(fromVillageId, kind, departedAt)` (the
  anti-pushing 24h aggregate, which runs while holding the sender's player
  row lock).
- War-room capped at `take: 100` (a triage view, not an archive); boot
  reconcile bulk-schedules via `addBulk` in chunks of 500 (a big world's
  restart used to serialize tens of thousands of `queue.add` calls);
  worldgen tile probing loads the whole candidate box in ONE range query
  (`occupiedTiles` helper for `findFreeTileNear`/`seedBarbariansAround` —
  the old per-tile `findFirst` could issue hundreds of round trips inside
  the battle transaction when a capture rims a player); `/me` reads
  without a transaction (it was pinning an interactive-tx slot on a polled
  endpoint).
- **Retention pruning** in the hourly slot of the reconcile sweep:
  reports > 30d, RESOLVED/CANCELLED commands > 7d, DONE shipments > 25h
  (the anti-pushing aggregate only looks back 24h), all bounded at 5,000
  rows per table per sweep so a months-old world's first prune isn't a
  minutes-long lock-heavy statement.

Mobile:

- **Full alliance management UI now exists** (`app/(game)/alliance.tsx` +
  new hooks): applications inbox with accept/decline for
  officers+leaders, invite-by-name, kick/promote/demote/transfer-
  leadership, leave with confirm.
- Map pan/goto clamps to 0..1000 with an error+retry state; SUPPORT /
  CONQUEST / TRADE report payloads render (`reports/[id].tsx`); push
  registration passes the EAS `projectId`; notification taps deep-link
  (report/reports/alliance/village); chat rate-limit/profanity errors
  surface; client-side validation matches server zod (player-name regex,
  tag regex, trimmed emails); rankings dedupe by id; bigger cancel touch
  target.

## 4. Wave 3 — adversarially-verified resilience + one rule change

Every item below survived a dedicated disprove-it pass:

- **`gameTx` deadlock retry resurrected** (the live-reproduction finding,
  §1): `P2010` unwrapped, nested `40P01`/`40001` retried. This also
  neutralizes the known ABBA lock-order quirk between queue-item handlers
  and capture paths — the victim now actually retries.
- **BullMQ `Worker` has an `"error"` listener** (`workers/index.ts`): an
  unhandled EventEmitter error (lock renewal on a dropped connection)
  killed the combined API+worker process over a transient Redis blip.
- **Rim respawn retries 3×** on transient errors (spawn-tile P2002 race,
  deadlock) with savepoint rollback between attempts — a single attempt
  converted a routine tile race into a *permanently villageless player*,
  since the battle commits RESOLVED and nothing ever re-runs the respawn.
- **Socket handshake rate limit keys on the RIGHTMOST X-Forwarded-For
  hop** (`lib/socket.ts`, only when `TRUST_PROXY` is set): standard
  proxies APPEND to a client-supplied header, so the leftmost value is
  attacker-chosen (spoof a fresh IP per connect to bypass the limit, or a
  victim's IP to consume their bucket).
- **Dedicated fail-fast Redis connection for the HTTP rate limiter**
  (`lib/redis.ts` `rateLimitRedis` + `skipOnError` in `app.ts`): sharing
  BullMQ's required `maxRetriesPerRequest: null` connection made a Redis
  outage queue limiter commands forever — every HTTP request, including
  `/health`, hung. Availability over strictness: Redis down → serve
  unthrottled.
- **New socket events** `alliance:kicked` (emitted to the player BEFORE
  room removal — the member-left broadcast can't reach them once they
  leave the alliance room — plus a push) and `alliance:role-changed`;
  both handled by mobile with targeted invalidations.
- **Graceful shutdown** on SIGTERM/SIGINT (`index.ts`): `worker.close()`
  waits for active jobs, `app.close()` drains HTTP, then queue close +
  `prisma.$disconnect()`, 10s hard cap — deploys no longer hard-kill jobs
  mid-transaction into the stalled set.
- `PORT` / `WORLD_SPEED` / `WORLD_SIZE` **fail fast on NaN** at boot
  (`lib/env.ts`) instead of flowing into travel/production formulas as
  500s far from the cause.
- **GAME-RULE CHANGE — offer-cap** (`services/market.ts` `acceptOffer`):
  accepted market offers now count their NET imbalance between the two
  players against the same 24h `DIRECT_SEND_DAILY_CAP` (100k, shared
  config). Lopsided offers were an uncapped transfer channel: post
  3000-for-1000 all day, an accomplice snipes each one — 2,000 net per
  round-trip, recreating the hole the SEND cap closed. Balanced trades
  contribute ~0 and are unaffected; own villages remain exempt. Rejection
  is the same `PUSHING_CAP` error. **Flagged for product sign-off**
  (`03-open-decisions.md` §1).
- Mobile: defender "scouted" reports render (by/origin/target);
  clock-skew sampling compensates latency (+rtt/2, discards rtt > 5s,
  prefers low-latency samples in a 5-minute best-rtt window, 3s deadband).

## 5. Test expansion

Two new server test files (`reconcile.unit.test.ts`, `push.unit.test.ts` —
mocked handlers/Expo over real DB rows) plus regression tests in the
integration suites locking the fixes: mid-flight bounce, reconcile
isolation, `villageViews` population parity, send-cap race (concurrent
sends from two villages cannot both slip under the cap), deletion
ghost-support, leader-deletion succession + sole-member disband,
mid-sprint baseline seeding, admin ban atomicity (failed rename writes no
audit row), push-token pruning.

| Suite | Before | After |
|---|---|---|
| Server (live Postgres/Redis) | 58 / 4 files | **70 / 6 files** |
| Mobile | 17 | **19** |
| Shared | 44 | **44** (formula fixes = deliberate snapshot diff) |

## 6. Live smoke test

A live end-to-end smoke test passed against the running server (real
Postgres/Redis, real boot) with the wave-3 process changes — worker error
listener, dedicated limiter connection, graceful shutdown — active in the
booted process, complementing the suites the same way the live boot
round-trip did in `00-session-report.md` §5.

## 7. Verification totals (end of the three waves)

| Check | Result |
|---|---|
| Typecheck (shared / server / mobile) | clean ×3 |
| Shared tests | 44/44 |
| Server tests (live Postgres/Redis) | 70/70 |
| Mobile tests | 19/19 |
| Live smoke test | passed |

## Known items deliberately left open

Full context in `03-open-decisions.md`:

- **Offer-cap rule change** — implemented, awaiting product sign-off.
- **Report retention 30d** (was: forever) — awaiting product sign-off.
- **Standings/rankings TTL cache** — deliberately NOT added (freshness
  is a product decision; computed DB-side per request).
- **ABBA lock-order quirk** between queue-item handlers and capture paths
  — neutralized by the now-working deadlock retry, not restructured.
- All three waves are **uncommitted** — working tree on top of `11522fe`,
  awaiting the word.
