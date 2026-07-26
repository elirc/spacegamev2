# 09 — API and the Command Pipeline

**Governs:** `apps/api` — the only door into the game. **Governed by:**
[D2, D4, D5, D9, D11, D12](00-START-HERE.md#4-decision-register).
**Read first:** [06-protocol-and-contracts.md](06-protocol-and-contracts.md) (every contract this
server implements), [03-architecture-overview.md](03-architecture-overview.md) §7–§8.
**Siblings:** [07-data-model.md](07-data-model.md) (tables and constraints),
[08-timing-engine.md](08-timing-engine.md) (`scheduled_event` DDL, dispatch, resolution — the API
only *inserts* into the schedule; it never resolves), [13-alliances-and-social.md](13-alliances-and-social.md),
[14-market-events-economy.md](14-market-events-economy.md), [15-security-and-anticheat.md](15-security-and-anticheat.md).

---

## 1. What you will learn

- **Layered server architecture:** routes → services → db, and the discipline of what may
  live in each layer.
- **Transaction and locking craft:** `SELECT … FOR UPDATE`, deadlock avoidance by canonical
  lock ordering, retry-on-serialization-failure — each rule attached to the concrete dupe
  it prevents, because v1 earned every one of them the hard way.
- **Lazy settlement:** representing continuous quantities as anchors, and the settle/peek
  split that keeps reads free.
- **The intake pipeline:** the fixed sequence every mutation walks, and why the order of
  its steps is not negotiable.
- **Token-bucket rate limiting** in Redis, shared across instances (R0/D12).
- **Session security:** argon2, short access tokens, refresh rotation with reuse detection —
  fixing v1's irrevocable-refresh gap.

## 2. Context

`apps/api` is stateless (R0): any instance can serve any request; everything durable is in
Postgres, everything ephemeral in Redis. It owns the **write path** and **read path** of
03 §8. It does *not* resolve events — arrivals, completions, and battles belong to
`apps/resolver` ([08-timing-engine.md](08-timing-engine.md)); the API's entire scheduling
job is to insert correct `scheduled_event` rows with server-computed times (D4) and `seq`.

What v1 got right here is kept deliberately (03 §12): `gameTx` retry discipline, the
canonical lock order, the settle/peek split, ON CONFLICT over upsert, DB-loaded authz.
What v1 got wrong is fixed by design: no idempotency (D9, [06 §3.6](06-protocol-and-contracts.md)),
in-memory rate limiters (D12), irrevocable refresh tokens, and the N+1 village read.

## 3. The spec

### 3.1 App structure and layering

```
apps/api/src/
  index.ts        # boot: env → prisma → redis → buildApp() → listen
  app.ts          # buildApp(): plugins + routes, no listen — test-constructible (v1 pattern, kept)
  env.ts          # Zod-parsed env (04 §3.8)
  plugins/        # fastify-plugin units: protocolVersion, auth, rateLimit, idempotency, errorMapper
  routes/         # one file per protocol domain; thin glue only
  services/       # transactions, locks, invariants; calls packages/rules for decisions
  db/             # prisma client, gameTx, raw lock helpers
  lib/            # redis client, socket emit adapter, push enqueue
```

| Layer | May contain | MUST NOT contain |
|---|---|---|
| `routes/` | Contract lookup, `parse()`, calling one service function, mapping result → reply | Business rules, Prisma calls, loops over entities, any `tx` |
| `services/` | `gameTx` blocks, locks, invariant checks, `rules` calls, `scheduled_event` inserts | Fastify types (`req`/`reply`), HTTP status codes, header reads |
| `db/` | Prisma client, `gameTx`, `SELECT … FOR UPDATE` helpers | Game decisions |
| `plugins/` | Cross-cutting request machinery | Domain logic |

The test for layer placement: *services must be callable from an integration test with no
HTTP server constructed.* v1 mostly honored this and it is why its integration suite could
drive the full game loop directly; v2 makes it a rule.

Hook order on every request (Fastify `onRequest`/`preHandler` chain):
`protocolVersion → authenticate → rateLimit → idempotency → handler`. Rejections happen at
the earliest possible stage — a too-old client is refused before it costs an argon2 hash or
a DB read.

### 3.2 Auth

**Passwords.** argon2id, `m=19456 KiB, t=2, p=1` (OWASP baseline; revisit annually).
Unknown-email logins verify against a precomputed dummy hash so response timing does not
reveal account existence — v1's trick, kept verbatim.

**Tokens.** Access JWT: 15 min, `{sub, type:"access"}`, signed with `JWT_SECRET`. Refresh
JWT: 30 days, `{sub, jti, familyId, type:"refresh"}`, separate secret; the `type`
discrimination (kept from v1) prevents cross-replay.

**Refresh rotation with server-side revocation** — the fix for v1's GAP (a stolen refresh
token was valid for 30 days with no recourse). The `refresh_token` table
([07-data-model.md](07-data-model.md) owns DDL) is a **jti allowlist**: a refresh token is
valid only if its `jti` has a live row. Columns: `jti PK, user_id, family_id, issued_at,
expires_at, revoked_at, replaced_by_jti`.

`POST /auth/refresh`:

1. Verify signature and `type`; load the `jti` row. No row, expired, or `revoked_at` set ⇒
   `UNAUTHENTICATED`.
2. `replaced_by_jti` set ⇒ this token was already rotated. Within a **60 s grace window**
   of the replacement, return the stored successor pair (an idempotent-retry of a
   timed-out refresh, not theft — see [06 §3.5](06-protocol-and-contracts.md) note ¹).
   Outside the grace window ⇒ **reuse detected**: revoke the entire `family_id`, alert,
   `UNAUTHENTICATED`. This is the standard stolen-token tripwire: thief and victim both
   hold the old token; whichever presents it second exposes the theft.
3. Otherwise rotate: insert new row (same `family_id`), set `replaced_by_jti`, return the
   new pair.

`POST /auth/logout` revokes the presented family; `logout-all` and `change-password`
revoke every family for the user. Ban revokes every family *and* is re-checked per request.

**Authorization is loaded, never decoded.** Every authenticated request loads `role`,
`banned_at`, `premium_until`, `last_world_id`, and the active player row from the database;
token claims are identity only (v1's rule, kept — anticheat verified it airtight). A token
minted before a ban dies on the next request. Admin routes additionally require the DB
role; `requireAdmin` reads `req.userRole`, never the JWT.

**Rate limits on auth endpoints** (per-IP, Redis): register 5/min, login 15/min,
refresh 60/min — v1's numbers, now instance-safe. Registration requires email verification
before mutating routes unlock (anticheat P1-7).

### 3.3 The transaction wrapper: `gameTx`

```ts
// apps/api/src/db/gameTx.ts — spec, kept from v1 with the same constants
export const gameTx = async <T>(fn: (tx: Tx) => Promise<T>): Promise<T> => {
  for (let attempt = 0; ; attempt++) {
    try {
      return await prisma.$transaction(fn, { maxWait: 10_000, timeout: 30_000 });
    } catch (err) {
      if (attempt < 2 && isRetryable(err)) continue; // P2034, 40P01, 40001
      throw err;
    }
  }
};
```

Normative properties:

- **READ COMMITTED**, not SERIALIZABLE. Correctness comes from explicit row locks at known
  points, not from optimistic serialization of everything; SERIALIZABLE would convert the
  whole write surface into a retry lottery under battle load for no added guarantee the
  locks don't already give.
- Retries up to 3 total attempts on deadlock (`40P01`), serialization failure (`40001`),
  and Prisma `P2034`. With multi-village transactions and a concurrent resolver, the
  occasional victim is *expected*; the callback MUST therefore be pure with respect to
  process state — it re-runs from scratch against a fresh `tx`.
- `gameTx` MUST NOT nest, and **no side effect may occur inside it**: no Redis writes, no
  socket emits, no push. Side effects accumulate in an effects list and drain after commit
  (v1's `Effects` pattern, generalized). A rolled-back transaction that already emitted
  "attack incoming" has told a player about an attack that does not exist.

### 3.4 The lock canon

**Canonical order: `village → player → alliance`; within any set of same-type rows, lock in
sorted-id order.** Every multi-row lock in the codebase follows this or cites this section
in a comment explaining why it cannot. Cycles are impossible when all lockers agree on one
global order — that is the entire theory; the practice is the war stories that earned each
clause, retold from v1 (readme §7) because each is a lesson with a scar attached:

| Rule | The v1 war story that earned it |
|---|---|
| Lock the village before reading anything you will reprice | `cancelBuild` once read the queue before locking. A concurrent `queueBuild` (which locks first) could commit a new item invisible to the cancel's snapshot — the repricing shift skipped it, and a player could skip a building level for a 90% refund. The fix: take the village lock via settle *first*, then re-read the queue under it. |
| Re-check ownership **under** the lock | Train and mint-coin did a cheap ownership pre-check before locking. A conquest can commit in the gap between check and lock; the re-check under the lock is the one that counts. (Anything else lets you queue troops in a village you just lost.) |
| Escalate to the player row when the invariant spans villages | The living-noble cap counts nobles across *all* of a player's villages; one village's row lock cannot enforce it. Two villages training nobles concurrently both passed the cap until noble training locked village *then* player. Same shape: `recomputePoints` locks the player before summing village points, or two concurrent recomputes each sum with the other's uncommitted value and the last writer wins with a stale total. |
| Lock the alliance row before counting members | Two officers accepting two applications at 39/40 both counted 39. `joinAlliance` locks the `alliance` row first. |
| Sort ids when locking a set | Two players accepting each other's market offers simultaneously locked (A,B) and (B,A) — deadlock. `acceptOffer` and support-expulsion lock village sets in sorted-id order. The retry in `gameTx` would have papered over this; the sort removes it. |
| `INSERT … ON CONFLICT` over Prisma `upsert` inside a transaction | Prisma upsert is find-then-insert; losing the race raises a unique violation that aborts the *entire surrounding transaction* — in v1's case, a whole battle. Raw `ON CONFLICT DO UPDATE` is atomic and race-proof. |

These are regression-tested, not remembered: the M2 suite MUST carry the descendants of
v1's *PARALLEL-SPEND RACE* and *TROOP-DUPE RACE* tests plus one per row above
([16-testing-strategy.md](16-testing-strategy.md)).

### 3.5 Lazy settlement: settle vs peek

Continuous state (03 §6) is stored as anchors and materialized on demand. Two wrappers over
one pure math function, and the discipline is the point:

- **`settle(villageId, tx)`** — `SELECT … FOR UPDATE` the village row, compute current
  resources and loyalty from the anchors, write the new anchors, return fresh state.
  **The mandatory serialization point for every mutation.** Because `spend` and `deposit`
  are built on it, there is *exactly one code path in the system where a balance changes* —
  the property that makes "resources cannot be forged" auditable in one file.
- **`peek(village, world, levels)`** — identical math, no lock, no write, callable on
  already-fetched rows. **Mandatory for every read.** v1 learned this the expensive way:
  views once called the locking settle, which made every village-screen poll a write
  transaction contending with battle resolution, and let a stranger grief-lock a village by
  spamming its URL. Anchors advance only on real mutations.

**The loyalty fractional-anchor subtlety** (kept from v1, regression-tested): loyalty is an
integer that regenerates fractionally (+1/h × speed). Resetting `loyalty_updated_at = now()`
on every settle discards sub-hour progress — and since every mutation settles, a busy
village would never regain a point. The anchor advances only by the whole points actually
credited: `anchor += gained / regenPerHour` hours. Any quantity stored as
`(int value, timestamp)` with fractional accrual has this bug lurking; name it when you see
it.

The resolver settles **as of `event.resolve_at`**, never `now()` (R6); the settle function
therefore takes an explicit `asOf` timestamp and the API passes `now()` while the resolver
passes the slot time ([08-timing-engine.md](08-timing-engine.md)).

### 3.6 The command intake pipeline

The fixed sequence for every mutating request. Order is normative; each step names what it
rejects.

```
 1. protocolVersion   → 426 PROTOCOL_TOO_OLD (before any cost)
 2. authenticate      → 401/403; loads user+player from DB (never the token)
 3. Zod parse         → 400 VALIDATION_FAILED (contract from packages/protocol, .strict())
 4. idempotency lookup→ completed key: replay stored response, STOP
                        in-flight key: 409 + retryAfterMs, STOP
 5. rate limit        → 429 RATE_LIMITED + Retry-After (new intents only — replays in
                        step 4 exit before this, so retries never burn tokens)
 6. gameTx {
      settle(origin)                     — takes THE village lock, fresh balances
      validate under the lock            — ownership re-check, units present, target legal,
                                           protection rules, caps (escalating locks per §3.4)
      deduct / reserve                   — spend resources, remove garrison units
      insert domain row                  — command / build_queue_item / train_batch /
                                           trade_shipment: the WHAT
      insert scheduled_event             — kind + ref_id + resolve_at (server-computed,
                                           rounded DOWN to the 100 ms slot, D4) + seq from
                                           the global sequence: the WHEN and the ORDER
      write idempotency record           — same tx: response stored iff work committed
    } → commit
 7. respond           → authoritative times/slots/seq from the transaction, never echoes
                        of client input
 8. drain effects     → socket invalidation signals, push enqueue (outside the tx, after
                        commit — an emit for a rolled-back row must be impossible)
```

Step-6 atomicity is the load-bearing fact: the domain row, its `scheduled_event` row, the
resource deduction, and the idempotency record commit together or not at all. There is no
v1-style "commit then schedule" window and no reconciliation sweep to close it — the
schedule *is* a table in the same database (D3). Concurrent duplicates that both reach
step 6 are broken by the unique `(user_id, key)` constraint: the loser's transaction aborts,
and its retry finds the winner's stored response at step 4.

### 3.7 Write paths, per command family

Each subsection specifies validation (beyond the pipeline), locks, domain rows, and the
scheduled event. Formulas live in [05-rules-engine.md](05-rules-engine.md); the service
layer loads state, asks `rules`, and stores results — it decides nothing itself.

**Build** — `POST /villages/:id/build`
- Slots: 2 free, 4 premium (v1's `getQueueSlots`); queue is sequential per village — item N starts when N−1
  completes; `completes_at = max(now, last.completes_at) + duration`.
- Target level accounts for already-queued upgrades of the same building; max level and
  building requirements checked from DB state under the lock.
- Rows: `build_queue_item` + `scheduled_event('build.complete', item_id, slot(completes_at), seq)`.
- **Cancel** (`DELETE /build-queue/:itemId`): village lock FIRST (§3.4 row 1), then re-read
  the item under it. Refund 90% of the canceled item; later queued upgrades of the same
  building shift down one level with the price delta refunded **in full** (repricing, not
  cancellation); later items' times recompute forward from the gap. v1's arithmetic was
  audited exploit-free (a canceled item always nets a 10% loss) — keep the numbers, keep
  the property, keep the test.

**Train** — `POST /villages/:id/train`
- Population check **at queue time**: garrisoned own troops + own troops abroad + queued
  batches + the new batch must fit the farm. Queue-time enforcement means a player can
  never queue an army they cannot house — completion never fails a check.
- Barracks level gates unit types; nobles additionally require an academy and the living-
  noble cap — which spans all the player's villages, so: **village lock, then player lock**
  (§3.4 row 3), then count nobles (living + queued + marching) against coins minted.
- Rows: `train_batch` + `scheduled_event('train.complete', batch_id, …)`.
- **Cancel** (`DELETE /train-batches/:itemId`, new in v2): village lock, refund 90% of the
  *untrained remainder* only; a partially-trained batch keeps its trained units.

**Immediate send** — `POST /commands`
- Under the origin lock: ownership, per-stack garrison sufficiency (own troops only —
  support is never yours to send), target exists in the same world, not the origin itself,
  **and not any village you own when kind=ATTACK** — v2 forbids self-attack outright,
  closing v1's resource-shuttle HOLE (anticheat §3.1); `reason: SELF_ATTACK_FORBIDDEN`.
- Protection symmetry kept from v1: protected players neither attack nor are attacked;
  v2 also gates SCOUT and SUPPORT on protection (anticheat §11). Scout missions carry only
  scouts; nobles only in attacks.
- Deduct units from garrison stacks; insert `command` (denormalized `owner_player_id` at
  creation — the origin may change hands while the army marches) with
  `arrive_slot = slot(depart + travel(slowest_unit, distance, world_speed))`, plus
  `scheduled_event('command.arrive', command_id, arrive_slot, seq)`. `seq` is the launch-
  order tiebreak within a slot (R3).
- Response: `departAt`, `arriveSlot`, `seq` — the client renders these and nothing local.

**Scheduled send** — `POST /commands/schedule` (D8, the genre divergence)
- Player names a desired landing slot. Validation: `landAtSlot` on the grid, and within
  `[now + travel + SCHEDULE_MIN_LEAD (60 s), now + SCHEDULE_MAX_HORIZON (7 days)]`;
  `reason: SCHEDULE_HORIZON` otherwise. Cap: 20 scheduled commands per origin village
  (config; `reason: SCHEDULE_CAP`).
- **Reservation = deduction.** Troops leave the garrison at *schedule* time, held on the
  command row (`status SCHEDULED`), so they cannot be double-promised to a second schedule
  or an immediate send — the same single-serialization-point logic as spending. They count
  against the origin's population exactly as marching troops do.
- Server computes `launch_at = landAtSlot − travel`; rows: `command(status SCHEDULED)` +
  `scheduled_event('command.launch', command_id, slot(launch_at), seq)`. At launch the
  *resolver* flips it to MARCHING and inserts the arrival event ([08-timing-engine.md](08-timing-engine.md)).
- **Cancel before launch:** village lock, atomic status claim `SCHEDULED → CANCELED`,
  units return to the garrison instantly (they never left), reservation and event cleared.
  After launch it is an ordinary marching command — recall rules apply.

**Recall and return** — `DELETE /commands/:id`, `POST /commands/recall-support`
- Recall within the cancel window (60 s from launch): atomic claim `MARCHING → RESOLVED` on
  the outbound leg, create the RETURN command with the same units, arrival = elapsed travel
  mirrored. Recall-support: origin-village lock + host stack check (stacks are keyed by
  `support_from_village_id`, so the withdrawer can only touch their own), RETURN created.
- RETURN commands belong to the *destination* (they are heading home); a return to a
  village lost in the meantime is destroyed on arrival — resolver's rule, but the API's
  denormalized ownership is what makes it decidable.

**Mint coin** — `POST /villages/:id/mint-coin`
- Village lock (settle + spend the coin cost), then player lock to increment
  `coins_minted` — cross-village invariant, same escalation as the noble cap.

**Market** — send/offers/accept: full economics in [14-market-events-economy.md](14-market-events-economy.md).
API-side obligations: escrow at offer creation (goods leave the warehouse in the creating
transaction — un-double-spendable by construction); merchant availability counts open
offers as reserved (closing v1's over-commit GAP); direct sends and accepted offers both
write the anti-pushing transfer ledger and enforce the receiver-points cap; accept locks
both villages in sorted-id order (§3.4). Shipments are `trade_shipment` rows +
`scheduled_event('trade.arrive' | 'trade.return', …)`.

**Alliance ops** — membership, roles, ops planner: [13-alliances-and-social.md](13-alliances-and-social.md).
API-side obligations: alliance-row lock for any member-count- or role-invariant mutation;
kick/leave triggers support expulsion (sorted village-id locks); every planner mutation is
alliance-scoped and role-gated.

### 3.8 The read path

**No locks, no writes, ever** (03 §8). Reads use `peek`, return floors of fractional
resources, and carry the world watermark ([06 §3.8](06-protocol-and-contracts.md)).

**The batched village view — killing v1's named N+1.** v1's `GET /villages` looped a
per-village view of ~11 queries; a 20-village player cost ~200 queries per poll
(readme §14.4, anticheat §8.3 — the same bug from the performance and abuse sides). The v2
design is normative:

```
Query 1: villages          WHERE player_id = ?                      (ids + anchors + coords)
Query 2: buildings         WHERE village_id IN (...)
Query 3: build_queue_item  WHERE village_id IN (...)
Query 4: train_batch       WHERE village_id IN (...)
Query 5: village_unit      WHERE village_id IN (...) OR support_from_village_id IN (...)
Query 6: command           WHERE (origin_village_id IN (...) OR target_village_id IN (...))
                             AND status IN ('MARCHING','SCHEDULED')
Query 7: world config      WHERE id = ?                              (speed, grid)
```

Seven queries for one village or fifty — assembly, population math, and `peek` run in
memory over the fetched rows. `GET /villages/:id` is the same code with a one-element list.
Any endpoint that loops a per-entity query set over a player-controlled collection is this
bug again; the review question is "what is your query count when N=50?"

Incoming-attack rows expose kind, arrival, and origin — never composition (v1's
report-asymmetry principle applied to live commands).

### 3.9 Rate limiting: token buckets in Redis

**The pattern, named:** a *token bucket* holds `capacity` tokens, refilled at `rate`
tokens/second; a request costs one token; an empty bucket ⇒ 429. Capacity sets the
tolerated *burst*, rate sets the *sustained* ceiling — which is exactly the shape human play
has (bursts of taps, bounded totals) and bots do not.

Implementation: one Redis hash per bucket (`tokens`, `updated_at_ms`), one atomic Lua
script per check (refill-by-elapsed-time, then take-or-reject). Redis makes it
instance-count-invariant — the R0 fix for v1's per-process `Map` limiters, which silently
multiplied every limit by N instances (anticheat §8.1). Keys:

```
rl:{class}:acct:{userId}         rl:{class}:vil:{villageId}         rl:auth:ip:{ip}
```

| Class | Bucket (burst) | Refill | Keyed by |
|---|---|---|---|
| `auth-ip` | per-route (5, 15, 60 /min) | per-route | IP |
| `command` | 10 | 0.5/s (30/min sustained — v1's number, kept) | account **and** origin village |
| `build` | 5 | 0.2/s | village |
| `market` | 5 | 0.1/s | account |
| `chat` | 5 | 0.5/s (v1's 5/10 s, kept) | account |
| `social` | 10 | 0.2/s | account |
| `read-heavy` (map, villages, rankings, war-room) | 30 | 2/s | account |
| `read-light` | 60 | 10/s | account |

Additionally: a **daily command budget** of 2,000/account (premium multiplier config) —
generous beyond any human cadence, a hard ceiling on 24/7 scripting (anticheat P2-17).
Responses carry the [06 §3.11](06-protocol-and-contracts.md) headers; 429 bodies carry
`retryAfterMs`.

**Failure policy:** Redis unreachable ⇒ **fail open + alarm**. Limits are protection, not
truth (03 §9); an attacker who can down Redis must not thereby down the game, and the alarm
converts the open window into an operator page. The alarm is mandatory, not optional — fail-
open without it is just "off."

### 3.10 Admin surface

- Admin routes live under `/admin`, `auth: "admin"`; role read from the DB per request
  (§3.2). A second role `MODERATOR` MAY gate the chat/flag subset.
- **Every admin mutation writes its audit row inside the same transaction** (D11):
  `admin_audit(actor_user_id, actor_ip, action, target_kind, target_id, payload jsonb,
  created_at)` — DDL in [07-data-model.md](07-data-model.md). Sensitive *reads* (player and
  village inspection) are audited too — v1 did this and it is worth keeping. The table is
  append-only at the grant level: the application role has no UPDATE/DELETE on it.
- Sanctions are rows (`sanction` table), not a mutable column: kind (BAN/MUTE), scope
  (account/device/IP), reason, expiry, issuing admin — auditable and appealable, and the
  widened scopes are what make ban evasion cost something
  ([15-security-and-anticheat.md](15-security-and-anticheat.md)).
- Admin request bodies pass through `.strict()` schemas like everything else; no raw body
  ever reaches a Prisma `data:` argument (anticheat §2's near-miss, closed by construction).

## 4. Design notes

**Why READ COMMITTED + explicit locks, not SERIALIZABLE.** SERIALIZABLE turns every
concurrent-write pattern into a retry storm exactly when the game is most interesting (a
wave landing). Explicit locks encode *which* conflicts matter — village balances, player
caps, alliance counts — and let everything else proceed. The cost is the lock canon must be
maintained by discipline and tests; §3.4 is that discipline written down.

**Why the idempotency store is Postgres, not Redis.** The record guards money-equivalent
state, so it must commit *atomically with* the state change — only the database can do
that. Redis idempotency records can be lost (R0's own test: "if this key vanished, could a
game outcome change?" — yes ⇒ never Redis). TTL cleanup is a sweep, not an expiry.

**Why the API never resolves events.** v1's single process blurred intake and resolution;
timers, sweeps, and HTTP shared a failure domain and an in-process scheduler boolean. v2's
API inserts schedule rows and answers reads — the resolver owns time (D5). The seam is the
`scheduled_event` table itself; there is no RPC between the two apps, ever.

**Why reservation-by-deduction for scheduled sends.** The alternative — a separate
`reserved_units` ledger checked at launch — reintroduces the exact class of
check-then-race bug the garrison lock exists to prevent, and adds a launch-time failure
mode (insufficient units) that D8's product promise forbids. Deduction makes the reserve
unstealable by construction and launch infallible; the price (troops invisible in the
garrison UI) is handled by rendering the scheduled command, which the player wants to see
anyway.

**Why fail-open rate limiting.** Fail-closed converts a Redis blip into a full game outage —
a denial-of-service the operator inflicts on themselves. The bounded downside (limits off
for minutes, alarmed) is strictly better. Auth endpoints are the debatable case; they stay
fail-open because argon2 cost is the real bottleneck there and the alarm page is fast.

**v1 scorecard for this document:** kept — buildApp/test-constructibility, gameTx constants,
lock canon, settle/peek, dummy-hash login, DB-loaded authz, audited admin. Fixed —
idempotency (none → D9), refresh revocation (GAP → jti allowlist + family reuse detection),
rate limits (in-memory → Redis buckets + daily budget), `GET /villages` (N+1 → 7 fixed
queries), self-attack (HOLE → forbidden), commit-then-schedule window (gone by D3).

## 5. Common mistakes

- **Settling without the lock in a mutation** (calling peek where settle is required): two
  concurrent spends both see the same balance. The dupe race, reborn. Its mirror — locking
  in a read — recreates v1's grief-lock.
- **Checking before locking, deciding after.** Any check made before the row lock is a
  *hint*. Ownership, affordability, caps: re-verify under the lock or you have a TOCTOU bug
  with a marching army in it.
- **Locking in ad hoc order.** (A,B) here and (B,A) there deadlocks under load and never in
  dev. The canon plus sorted ids is not style — it is the deadlock proof.
- **Side effects inside the transaction.** A socket emit for a rolled-back command, a push
  for a battle that retried — drain effects after commit, always.
- **Trusting token claims for authorization.** A 15-minute access token outlives a ban by
  up to 15 minutes unless the DB is consulted per request. v1 got this right; do not
  regress it for a latency win.
- **Nesting gameTx** (a service calling another service that opens its own). Prisma
  serializes them into surprises; pass `tx` down, open at the route-service boundary only.
- **Retry-unsafe transaction callbacks.** Anything mutated in process memory inside the
  callback (arrays pushed to, counters incremented) double-applies on a 40P01 retry. The
  callback's only outputs are its return value and the database.
- **Per-entity queries inside a loop over player-owned collections.** The N+1 in its
  natural habitat (§3.8). Ask the N=50 question in review.
- **Forgetting the daily budget interacts with the bucket.** 30/min sustained for 24 h is
  43,200 commands; the budget, not the bucket, is the anti-bot ceiling (v1 had only the
  bucket, and the audit called it out).

## 6. Exercises

1. Reproduce v1's cancel-repricing race against a v2 build with §3.4 row 1 deliberately
   inverted (read queue before lock): two clients, one canceling while one queues. Observe
   the level skip; restore the order; observe it gone. Write the regression test.
2. Implement the token-bucket Lua script (refill + take, atomic). Prove instance-safety by
   hammering one bucket from three processes and asserting the aggregate admitted rate.
3. Walk `POST /commands/schedule` for a landing slot 8 days out, a slot in the past, a slot
   off the 100 ms grid, and a 21st scheduled command. Write the four expected
   `(code, reason)` pairs from [06 §3.7](06-protocol-and-contracts.md) before running them.
4. Simulate the stolen-refresh-token timeline: victim refreshes (rotation), thief presents
   the old token 5 minutes later. Trace §3.2's steps to family revocation. Then present the
   old token 5 *seconds* later and explain why the grace window returns the successor pair
   instead — and why that is not a security hole (hint: what does the thief already hold in
   that window?).
5. Take the seven-query batch of §3.8 and write the actual SQL (or Prisma calls) against
   [07-data-model.md](07-data-model.md)'s schema. Measure query count and latency at 1, 10,
   50 villages; graph it against a deliberate per-village-loop implementation.
6. Kill Redis mid-load-test. Verify: requests still succeed, the fail-open alarm fires
   within 60 s, and buckets resume enforcing after Redis returns without manual reset.

## 7. Definition of done

- [ ] Every mutating route walks the §3.6 pipeline in order; a middleware test proves a
      too-old protocol version is rejected before any DB read, and a replayed idempotency
      key before any rate-limit debit.
- [ ] The step-6 atomicity holds under crash injection: kill the process between any two
      statements of the transaction; on restart, either all of (domain row, event row,
      deduction, idempotency record) exist or none do. No sweep exists to fix drift,
      because no drift is possible.
- [ ] The §3.4 table is fully regression-tested, including descendants of PARALLEL-SPEND
      RACE and TROOP-DUPE RACE, the noble-cap two-village race, the alliance 39/40 race,
      and the sorted-id offer-accept deadlock (asserted gone via zero 40P01 retries in the
      test run).
- [ ] Refresh rotation: reuse outside grace revokes the family (test with a captured
      token); `logout-all` and `change-password` kill every live session; ban disconnects
      and invalidates within one request.
- [ ] `GET /villages` executes exactly 7 queries at N=50 (asserted via query logging), and
      the loyalty fractional-anchor regression test ("regen survives frequent settles")
      passes.
- [ ] Rate limits verified multi-instance: two API processes, one Redis, aggregate limits
      match the table; 429s carry `Retry-After`; the daily budget trips at 2,000.
- [ ] Admin mutations each produce their audit row in the same transaction (crash test as
      above); the application role cannot UPDATE or DELETE on `admin_audit`.
- [ ] Self-attack, protection-gated SCOUT/SUPPORT, and scheduled-send horizon/cap
      rejections all return their contract `(code, reason)` pairs from
      [06-protocol-and-contracts.md](06-protocol-and-contracts.md).
