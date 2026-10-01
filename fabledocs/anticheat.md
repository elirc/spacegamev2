# Warband — Anti-Cheat & Game Integrity Review

An audit of how a determined player could gain unfair advantage, what the code
already prevents, and what still has to be written. Architecture context lives in
[readme.md](readme.md).

Verdicts used throughout:

| | meaning |
|---|---|
| **SOLID** | Already defended. No work needed. |
| **GAP** | Exploitable, bounded damage. Should be fixed. |
| **HOLE** | Exploitable, world-ruining or trivially automatable. Fix before any real launch. |

**Summary of findings** *(updated 2026-08 after three hardening waves)*: the
server-authoritative core is genuinely sound — no way was found for a modified
client to fabricate resources, troops, timers, or battle outcomes, and the two
classic dupe races are closed and regression-tested. Every finding below is in
the *rules and social* layer instead: economy transfer rules, automation, alt
accounts, leaderboard farming, and forensics. That is the normal shape of this
genre's cheating, and it is where all remaining work is.

Status after the waves (the **Closed holes ledger** in §14 maps each fix to
its regression test):

- **CLOSED since the original audit**: self-attack resource shuttle (§3.1,
  including the mid-flight-capture variant), unrestricted resource pushing
  (§3.2 — direct-send cap, its race, and the lopsided-offer channel),
  merchant over-commit (§3.3), refresh-token irrevocability (§7.2),
  case-variant name impersonation (§9.1), world-chat moderation tooling
  (§9.2, partially), cross-world event standings (§10.1, partially), the
  per-process `@fastify/rate-limit` store and the X-Forwarded-For spoof
  (§8.1, partially).
- **2 HOLEs remain**: event-score farming via BARB_HUNT (§6.1 — the LOOT_RACE
  self-shuttle leg is closed) and unrestricted botting (§4.1).
- **GAPs remaining**: predictable RNG, no email verification / ban evasion,
  in-memory custom rate limiters, map scraping, unmoderated player and village
  names (denylist quality), socket re-auth, cross-world reads on
  `/players/:id` and `/alliances/:id`, push-token hijack.
- **Near-zero forensic capability**: no IP, no device id, no session log, no
  action log — and retention now *prunes* reports after 30 days and shipments
  after ~25h (§15). Detection of most abuse is still impossible after the
  fact — the action log remains the highest-leverage single fix.

---

## 1. Threat model

**Assume the client is fully compromised.** The Expo bundle can be extracted,
patched, and re-signed; more simply, an attacker skips it entirely and drives the
REST API with `curl`. There is no anti-tamper, no attestation, no obfuscation,
and there should not be — the design does not depend on any.

Attacker capabilities to assume:

1. Arbitrary, hand-crafted HTTP requests with a valid JWT, at any rate.
2. Full knowledge of game formulas — `packages/shared` ships to the client, so
   costs, combat math, and travel times are public. **This is fine by design.**
3. Many accounts (registration is free and unverified).
4. Scripted play, 24/7, with millisecond timing precision.
5. Ability to read every byte the server sends them, including report internals.

Out of scope: server/infrastructure compromise, physical access, and
vulnerabilities in Postgres/Redis/Node themselves.

---

## 2. What is already airtight

Worth stating explicitly, both because it is the majority of the surface and
because these are the properties that must not regress.

**Resource and troop state cannot be forged.** Every mutation funnels through
`settleResources()` → `spendResources()` inside `gameTx()` while holding
`SELECT … FOR UPDATE` on the village row
([services/economy.ts](../apps/server/src/services/economy.ts)). There is exactly
one place a balance changes. The client never sends a balance, a cost, or a
duration — only intent (`{type: "TIMBER"}`, `{unitType, count}`, `{units: {...}}`)
— and the cost is looked up server-side from `packages/shared`.

**Timers cannot be shortened.** `completesAt` / `arrivesAt` are computed on the
server from `buildTimeSecFor()` / `travelTimeMs()` using DB-stored building
levels, village coordinates, and world speed. No request field touches them.
Client clock skew is irrelevant — the client renders server timestamps, and
`msUntil()` is evaluated server-side.

**Combat cannot be influenced.** `resolveBattle()` runs in the worker from DB
state. Luck is rolled server-side. The client's only input is which of its own
units to send, and `removeOwnUnits()` verifies each stack exists in sufficient
quantity before the command is created
([services/commands.ts:17](../apps/server/src/services/commands.ts#L17)).

**The two dupe races are closed.** Concurrent spends cannot double-spend
resources; concurrent sends cannot march one garrison twice. Both are pinned by
integration tests (*"PARALLEL-SPEND RACE"*, *"TROOP-DUPE RACE"*). Cross-village
invariants that a single row lock cannot cover (noble cap, player point totals,
alliance member cap, the 24h transfer cap) escalate to a `Player`/`Alliance`
row lock in a fixed village → player → alliance order.

**Support dies with regime change.** Ownership of a stationed support stack is
*derived* (`supportFromVillage.playerId`), never stored — so any code path
that changes a village's owner must clean up the stacks that derivation
covers, or the new owner inherits (i.e. can steal) them. Both such paths now
do: conquest deletes the captured village's support stationed elsewhere and
cancels its in-flight SUPPORT commands
([workers/handlers.ts](../apps/server/src/workers/handlers.ts)); account
deletion does the same *before* barbarianizing the villages
([routes/misc.ts](../apps/server/src/routes/misc.ts)) — afterwards the filter
matches nothing and the stacks would persist as unrecallable ghost defense.
Any future owner-changing feature (village gifting, admin transfer) must
preserve this invariant.

**Optional sub-work cannot abort a game mutation.** Tutorial rewards and the
rim respawn run inside Postgres `SAVEPOINT`s: an attacker who engineered a
failure in the optional step (e.g. a tutorial edge case) used to be able to
abort the caller's whole transaction — a griefing primitive against battle
resolution. Now the savepoint rolls back alone and the main mutation commits.

**Case-variant impersonation is blocked at the DB.** Player names and alliance
tags are unique per world on `lower(name)` / `lower(tag)` (functional unique
indexes, migration `ci_unique_names`) — "Bob" and "bob" cannot coexist, and
the app-level insensitive pre-checks are advisory rather than load-bearing.
Admin renames are validated against the same `playerNameSchema` as
registration, so support staff cannot accidentally create a name the rules
forbid.

**Replays and double-resolution are impossible.** Every worker handler begins
with an atomic claim (`updateMany … where status = 'MARCHING'`, or `deleteMany`),
so re-delivered jobs, the reconcile sweep, and concurrent workers all no-op
safely.

**Authorization is not derived from the token.** `authenticate()` reads `role`,
`bannedAt`, and `premiumUntil` from the database on every request — now in a
single user+players query
([plugins/auth.ts:38-56](../apps/server/src/plugins/auth.ts#L38-L56)). A forged `role:
"ADMIN"` claim is worthless: even if the signature were valid, `req.userRole`
comes from the DB row. Premium queue slots likewise.

**Mass-assignment is blocked.** A few routes pass a request body straight
into Prisma (`tx.world.create({data: body})`, `tx.newsCard.create({data:
body})`, `tx.alliance.update({data: body})`), which is safe only because Zod 3
objects strip unknown keys by default. It works, but it is one dependency
default away from a privilege bug — see remediation P2-22.

**The socket is not an attack surface.** The server registers zero inbound
handlers ([lib/socket.ts](../apps/server/src/lib/socket.ts)); a client cannot
emit anything that is read. Handshake verifies the JWT and rejects banned users.

**Cross-world isolation holds.** Ownership checks compare against `req.playerId`,
which is derived from `User.lastWorldId`, and `sendCommand()` rejects targets in
another world. A user with characters in five worlds cannot make one act for
another.

---

## 3. Economy exploits

### 3.1 Self-attack resource shuttle — **CLOSED** *(was HOLE)*

**How it worked.** `sendCommand()` blocked only
`originVillageId === targetVillageId`. Nothing stopped attacking *another
village you own*. The battle resolved normally, and since `computeLoot()` ran
whenever `attackerWon && survivors > 0`, the attacker looted their own village
and the RETURN command carried the goods home. Against an empty village with
no wall, `defPower <= 0` → **win with zero losses**: a free, merchant-free,
cap-free resource shuttle that bypassed the Market entirely — and the cheapest
possible LOOT_RACE score generator (§6.1).

**The fix, both halves shipped.** The rule chosen was the simple one — forbid
it outright:

- **Send time**: `sendCommand()` rejects `kind === "ATTACK"` where
  `target.playerId === playerId` with `BAD_TARGET`
  ([services/commands.ts](../apps/server/src/services/commands.ts)).
  Regression test: *"attacking your own village is rejected (lossless
  self-farming exploit)"*.
- **Arrival time** — the half a send-time check cannot see: an attack landing
  on a village the attacker captured **mid-flight** (wave 2 of a noble train)
  would still have been a self-attack at resolution. `resolveArrival()` now
  bounces it: the army turns around without a battle, no loot, no event
  progress, and the attacker gets a SYSTEM report of kind `"attack-bounced"`
  ([workers/handlers.ts](../apps/server/src/workers/handlers.ts)). Regression
  test: *"mid-flight self-capture: an attack landing on a village you now own
  bounces home without a battle"*. The bounce also protects allied support
  rushed into the freshly captured village from being killed by its new
  owner's own follow-up wave.

`decideCapture()` retains its own guard (no loyalty drop on your own village),
so the rule is enforced independently at three layers.

### 3.2 Unrestricted resource pushing — **CLOSED** *(was HOLE)*

**How it worked.** `sendResources()` required only: a Market, enough
merchants, same world, and a target village with an owner. **No ratio cap, no
relationship requirement, no volume cap** — the classic pushing attack in
full: register alt accounts, farm or feed them, funnel everything into one
main. `createOffer()` enforced `tradeRatioOk()` at 3:1, but direct send simply
skipped the rule.

**What shipped** (the original proposal here — a `ResourceTransfer` ledger
with a points-relative receiver budget — is superseded; the shipped design
derives the same accounting from `TradeShipment` rows instead of a new table):

1. **Direct-send cap.** Sends to another player count against
   `DIRECT_SEND_DAILY_CAP` (100,000 resources,
   [config/market.ts](../packages/shared/src/config/market.ts)) per
   sender→receiver pair per rolling 24h, aggregated from `TradeShipment`
   history across both players' villages. Your own villages are exempt.
   Error code: `PUSHING_CAP`. Test: *"caps direct sends to another player per
   rolling 24h; own villages exempt"*.
2. **The cap check is atomic per player.** The aggregate is guarded by the
   sender's `Player` row lock (taken after the village lock, in the canonical
   order) — without it, two sends from two *different* villages of the same
   player serialize on different village locks and could both pass at
   90k/100k. Test: *"PUSHING-CAP RACE: concurrent sends from two villages
   cannot both slip under the cap"*.
3. **The offer channel counts too.** Exactly as the original audit predicted,
   lopsided offers became the workaround: post 3000-for-1000 all day, have the
   accomplice snipe each one — 2000 net per round-trip inside the 3:1 ratio,
   no ceiling. `acceptOffer()` now computes the **net imbalance** between the
   two players (sends plus offer-flow one way, minus offer-flow back) and
   charges it against the same 24h cap, under the same player-row lock so it
   serializes with `sendResources()`. Balanced trades net ~0 and are
   unaffected; own villages exempt. A supporting index —
   `TradeShipment(fromVillageId, kind, departedAt)` — keeps the aggregate
   cheap as history grows.

**What deliberately did not ship**: a points-relative receiver budget (the
flat pair-cap is simpler and closes the funnel; revisit if 100k/day/pair ×
many alts proves farmable in practice), and the ledger-as-detection-dataset.
The detection queries in §13 now have to aggregate `TradeShipment` — which
retention prunes ~25h after completion (§15) — so "top receiver/sender pairs
by 7-day volume" is **not currently answerable**. That is a real forensics
regression to weigh against the storage win.

### 3.3 Trade offers over-commit merchants — **CLOSED** *(was GAP)*

**How it worked.** `availableMerchants()` counted merchants tied up in
`TradeShipment` rows only; open offers reserved nothing. Ten offers each sized
to full merchant capacity all passed the check, and when accepted the goods
leg shipped regardless, driving availability negative. Impact was bounded
(goods were escrowed, so no dupe) but a village could exceed its stated
throughput.

**Fix shipped**, essentially as proposed: `availableMerchants()`
([services/market.ts](../apps/server/src/services/market.ts)) subtracts
merchants reserved by OPEN offers, and offers are additionally capped at
`MAX_OPEN_OFFERS_PER_VILLAGE` (10) so the reservation query stays bounded.
Tests: *"open offers reserve merchants — capacity cannot be oversubscribed"*
and *"caps open offers per village"* in `hardening.integration.test.ts`.

### 3.4 Build-queue cancel refund — **SOLID**

Worth recording because it looks exploitable and is not. Cancelling refunds 90%
of the cancelled item plus the *full* price delta of repricing later same-building
upgrades down a level. Working the arithmetic for a two-item queue (levels L2, L3
at costs C2, C3): cancelling L2 refunds `0.9·C2 + (C3 − C2)`, leaving the player
having paid `1.1·C2` for a queued L2 that costs `C2` — a 10% loss. Cancelling L3
refunds `0.9·C3`, a `0.1·C3` loss. No profitable loop exists, and the
lock-before-read fix at
[construction.ts:80-91](../apps/server/src/services/construction.ts#L80-L91)
closes the race that would have allowed skipping a level for a 90% refund.

---

## 4. Automation and botting

### 4.1 Unrestricted scripted play — **HOLE**

This is the #1 real-world cheat in this genre and the game currently has no
answer to it. A ~100-line script can raid barbarians on a perfect loop 24/7,
returning every army the millisecond it lands, and beat every human player in the
world on economy alone.

**What exists.** One limiter: 30 commands per rolling minute per player
([routes/commands.ts:12-29](../apps/server/src/routes/commands.ts#L12-L29)). The
comment calls 30/min "far beyond any human farm cadence", which is true — and
that is the problem, because it is also far beyond what a bot needs. 30/min is
43,200 commands/day.

**What does not exist.**
- No rate limit at all on `POST /villages/:id/build`, `/train`, `/mint-coin`,
  market endpoints, `/map`, `/rankings`, `/reports`, or `/villages`.
- No behavioural detection of any kind: no inter-request timing analysis, no
  round-the-clock activity detection, no "returned army re-sent within 200ms"
  signal.
- No CAPTCHA / challenge mechanism, and no data with which to build one.
- The limiter is per-process memory, so it multiplies by instance count (§8.1).

**Fix, in order of value.**

1. **Record the signal first.** Nothing can be detected without data. A
   lightweight action log is the prerequisite for everything else:

```prisma
model ActionLog {
  id        String   @id @default(uuid())
  playerId  String
  userId    String
  action    String   // "command.send" | "build.queue" | "train.queue" | ...
  ip        String?
  createdAt DateTime @default(now())
  @@index([playerId, createdAt])
  @@index([ip, createdAt])
}
```
   Write it from a Fastify `onResponse` hook for mutating routes only, and
   partition or prune on a schedule (30 days is plenty).

2. **Bot-signal queries** over that log, run nightly into a review table:
   - **Timing regularity** — standard deviation of inter-command gaps. Humans are
     noisy; scripts are not. σ < ~2s over 100+ commands is damning.
     `stddev_samp(EXTRACT(EPOCH FROM createdAt - lag(createdAt) OVER …))`
   - **Instant re-dispatch** — commands sent within 1s of a RETURN resolving at
     the same village, as a fraction of all commands. Join `ActionLog` against
     `Command.arrivesAt` where `kind = 'RETURN'`.
   - **24-hour coverage** — count of distinct UTC hours with activity over 7
     days. A human sleeps; 24/24 for a week does not happen.
   - **Sub-second reaction** — actions responding to an incoming attack faster
     than a human can read a push notification.

3. **Tighten and redistribute the limits.** 30/min is a DoS guard, not an
   anti-bot measure. Add a per-player daily command budget (generous, e.g. 2000
   with a premium multiplier) so 24/7 scripting hits a ceiling a human never
   touches, and add modest per-route limits to build/train/market.

4. **Then** a challenge flow: when a player's bot score crosses a threshold,
   require solving a challenge before the next command. This is the only measure
   here that must not ship before the detection data exists, because a
   false-positive challenge on a legitimate player is worse than a missed bot.

Automation cannot be *eliminated* — the API is public and stateless by design.
The goal is to make it detectable and to cap its ceiling.

### 4.2 Free perfect intel — **GAP** (balance/integrity)

Scouts always succeed, always survive, and return complete intel: exact resource
amounts, every building level, loyalty, and the full garrison
([handlers.ts:217-259](../apps/server/src/workers/handlers.ts#L217-L259)). There
is no counter-espionage (annotated as a spec gap). A scripted player can maintain
a live, perfect map of every neighbour's defences for 50/50/20 per scout.

Combined with §4.1 this is what makes botting decisive rather than merely
efficient: perfect information plus perfect timing.

**Fix.** Implement the defender side of scouting: defending scouts in the
garrison give a chance to kill incoming scouts (and deny the report), and a
successful interception generates a defender report. Alternatively gate intel
depth on the scout-count ratio.

---

## 5. Multi-accounting and ban evasion

### 5.1 No email verification — **GAP** (enabler for §3.2 and §5.2)

`POST /auth/register` accepts any RFC-valid email string and immediately creates a
playable account with a spawned village and 72h protection. There is no
verification, no disposable-domain filter, and only a 5/min per-IP limit
([routes/auth.ts:22-24](../apps/server/src/routes/auth.ts#L22-L24)) — which is
7,200 accounts/day from a single IP, and IPs are cheap.

Alt accounts are the delivery vehicle for pushing (§3.2), for sitting as free
farms, and for vote/score manipulation.

**Fix.** Require email confirmation before the account can act: add
`User.emailVerifiedAt`, issue a signed one-time token, and make `authenticate()`
reject unverified users from mutating routes (reads can stay open so the player
sees a "confirm your email" state). Add a disposable-domain denylist. This is
routine work and it removes the cheapest path to a hundred alts.

### 5.2 Ban evasion is trivial — **GAP**

`POST /admin/ban` sets `User.bannedAt`, which is checked on login, on refresh, in
`authenticate()`, and in the socket handshake — the ban itself is **correctly and
completely enforced** for that account. But the ban is bound to nothing except
that one row. No IP, no device id, no email domain, no payment identity. The
banned player registers again in 30 seconds.

**Fix.** Persist identity signals so a ban can widen:
- Store `lastIp` / `registrationIp` on `User`, and IPs in the `ActionLog` of
  §4.1.
- Store a client-generated install id (`expo-application`'s
  `getAndroidId()` / `getIosIdForVendorAsync()`) on a `Device` table joined to
  `User`. It is spoofable, but it raises the cost and clusters the lazy cases.
- Add `/admin/ban` options: ban by device, ban by IP/subnet, and "ban all
  accounts sharing this device/IP".
- Add a `Sanction` table so bans are auditable and appealable, rather than a
  single mutable column.

### 5.3 No multi-account detection — **GAP**

`@@unique([userId, worldId])` prevents one *account* holding two characters in one
world, which is good. But nothing detects one *person* holding ten accounts. With
no IP or device data recorded, detection is not merely absent — it is impossible
even retroactively. Once §4.1's `ActionLog` and §5.2's device table exist, the
detection queries are straightforward: accounts sharing an IP or device, accounts
that never attack each other, accounts whose resource flow is one-directional
(the §3.2 ledger).

---

## 6. Leaderboard and event manipulation

### 6.1 Event-score farming — **HOLE** *(narrowed: self-attack leg closed)*

`recordEventProgress()` is called from the battle worker whenever
`attackerPlayerId && battle.attackerWon`
([handlers.ts:392-404](../apps/server/src/workers/handlers.ts#L392)).

**LOOT_RACE via self-attack — CLOSED.** The pure round-trip that cost nothing
(§3.1's shuttle) no longer exists: self-attacks are rejected at send time and
bounce without a battle at arrival, so no loot and no event progress. Looting
*other* players and barbarians remains the intended way to score. (But see
§15 residual risks — a *consenting* accomplice is still lootable.)

**BARB_HUNT — STILL OPEN.** It awards `+1` for *any* won battle against a
barbarian village. Barbarian villages are created from `STARTING_BUILDINGS`,
which contains no `WALL`
([config/buildings.ts](../packages/shared/src/config/buildings.ts)), and only
~50% get a garrison ([worldgen.ts](../apps/server/src/services/worldgen.ts)).
Against an empty, wall-less barbarian, `defPower <= 0` → win with **one
spearman and zero losses**. Send one spear at a nearby empty barbarian, over
and over: score is limited only by travel time and the 30/min command cap —
potentially tens of thousands of points for no resource cost, for a prize of
20,000 of each resource.

POINTS_SPRINT is fine: it scores a building-points delta, which cannot be
farmed — and since the hardening waves its start (baseline snapshot) is
transactional and mid-sprint joiners get baselines, so it cannot be *broken*
either.

**Remaining fix (BARB_HUNT).**
1. Only score battles that were *contested*: require `battle.defPower > 0`, or a
   minimum attacker loss, or scale the award by defender power.
2. Score BARB_HUNT per *distinct* village per window rather than per battle, or
   award points proportional to the barbarian's points.
3. Add a per-player-per-event daily score ceiling as a blunt backstop.

```ts
// handlers.ts, replacing the current block (self-attack is already impossible
// here — resolveArrival bounces before this point)
const contested = battle.defPower > 0;
if (attackerPlayerId && battle.attackerWon && contested) {
  await recordEventProgress(target.worldId, attackerPlayerId, "LOOT",
    loot.wood + loot.clay + loot.iron, tx);
  if (target.playerId === null) {
    await recordEventProgress(target.worldId, attackerPlayerId, "BARB_WIN", 1, tx);
  }
}
```

### 6.2 Prizes and badges are permanent — **GAP** (consequence of 6.1)

`handleEventEnd()` deposits prizes and writes a `PlayerBadge` with no reversal
path. A farmed win is therefore permanent, and there is no admin endpoint to
revoke a badge or claw back a prize. Add `DELETE /admin/badges/:id` and an
audited resource-clawback (the existing `/admin/adjust-resources` covers the
latter).

### 6.3 Rankings — **SOLID**

Player points derive only from building levels via `recomputePoints()`, which is
serialized on the player row. There is no self-reported score anywhere. Alliance
points are summed from members at read time.

---

## 7. Cryptographic and session issues

### 7.1 Combat RNG is predictable — **GAP** (exotic but real)

Battle luck and the loyalty hit both come from `Math.random()`:

```ts
const luck = (Math.random() * 2 - 1) * LUCK_RANGE;    // handlers.ts:326
const loyaltyHit = rollLoyaltyHit(Math.random());     // handlers.ts:408
```

V8's `Math.random()` is xorshift128+ — fast, and **not** cryptographically
secure. Its internal state is recoverable from a modest number of consecutive
outputs (V8 generates a cache of 64 values and returns them in reverse order,
which makes recovery more tractable, not less). And Warband **publishes the
outputs**: `battle.luck` is written verbatim into both battle reports, and the
loyalty hit is written into the attacker's report
([handlers.ts:566-570](../apps/server/src/workers/handlers.ts#L566-L570)).

An attacker who fires a burst of attacks and reads back the luck values has a
sequence of raw RNG outputs and could attempt state recovery to predict future
rolls. Knowing the next loyalty hit is a direct competitive advantage — it tells
you exactly how many nobles a capture needs. In practice the shared generator is
interleaved with other consumers (world generation, other players' battles),
which adds noise, but "hard because of incidental interleaving" is not a security
property.

**Fix.** Trivial, so there is no reason not to:

```ts
import { randomInt } from "node:crypto";

// luck in [-0.15, 0.15] at 0.0001 resolution
const luck = (randomInt(-1500, 1501) / 10_000);
// uniform 20–35 inclusive
const loyaltyHit = randomInt(LOYALTY_HIT_MIN, LOYALTY_HIT_MAX + 1);
```

`rollLoyaltyHit(rand)` keeps its pure-function signature for testing; just feed
it `randomInt(0, 1e9) / 1e9`. Worldgen's `Math.random()` calls are harmless and
can stay.

### 7.2 Refresh tokens cannot be revoked — **CLOSED** *(was GAP)*

The original finding: stateless 30-day JWTs, no rotation, no `jti`, no
denylist — a stolen refresh token granted 30 days of access with no recourse.

**What shipped.** Refresh tokens now carry a `jti` that must match a live
`RefreshToken` row ([lib/tokens.ts](../apps/server/src/lib/tokens.ts),
`schema.prisma`). `POST /auth/refresh` deletes the row on use — each token is
redeemable **exactly once** — so a replayed (stolen-and-already-used) token
simply fails. `POST /auth/logout` revokes the presented session;
logout-everywhere deletes all of a user's rows; bans and account deletion do
the same server-side; expired rows are purged hourly by the reconcile sweep.
Legacy pre-rotation tokens (no `jti`) are rejected outright. Tests: *"rotates:
a refresh token can be redeemed exactly once"*, *"logout revokes the session;
everywhere revokes all sessions"*.

**Still worth doing** (deliberately deferred): family/reuse *detection* — the
current model fails the replay but does not treat it as a theft signal that
revokes the sibling chain — and `POST /auth/change-password`, which still does
not exist.

### 7.3 Sockets are authenticated once, forever — **GAP**

`io.use()` runs at handshake only. A connected socket is never re-validated, so
it survives access-token expiry indefinitely. `disconnectPlayerSockets()` handles
ban and deletion — but only for sockets on the process that calls it, since there
is no Redis adapter (§8.1). On a multi-instance deployment a banned player's live
socket on another instance keeps receiving events.

**Fix.** Add the Redis adapter so `disconnectSockets` fans out, and add a
periodic (5-minute) re-verification in the socket layer that re-checks
`bannedAt` and token validity and disconnects on failure.

### 7.4 Push-token hijacking — **GAP**

`POST /me/push-token` stores whatever string the client sends
([routes/villages.ts](../apps/server/src/routes/villages.ts),
`pushTokenSchema` is length-validation only) with no ownership proof. Set it
to a *victim's* Expo push token and your own game notifications get delivered
to their phone — an unlimited, hard-to-trace harassment channel that also
burns Expo quota. Expo push tokens are not secret; they leak through logs and
support requests.

Since the hardening waves, `DeviceNotRegistered` tickets from Expo prune the
dead token server-side ([lib/push.ts](../apps/server/src/lib/push.ts),
`push.unit.test.ts`) — good hygiene, but it does nothing against a *valid*
hijacked token.

**Fix.** Validate the shape at write time with `Expo.isExpoPushToken()`, and
enforce uniqueness — a token registered to one user must be cleared from any
other user on re-registration (Expo tokens are per-install, so a collision means
either device transfer or abuse). Rate-limit the endpoint and log changes.

---

## 8. Rate limiting, DoS, and scraping

### 8.1 Rate limiting: partly Redis-backed, partly per-process — **GAP** *(narrowed)*

Current state of the four limiters:

| Limiter | Location | Scope |
|---|---|---|
| `@fastify/rate-limit`, global 300/min + auth overrides | [app.ts](../apps/server/src/app.ts) | per-IP, **Redis-backed** — holds across instances |
| Command limiter, 30/min | [routes/commands.ts:14](../apps/server/src/routes/commands.ts#L14) | per-player, per-process |
| Chat limiters, 5/10s | [lib/moderation.ts](../apps/server/src/lib/moderation.ts) | per-player, per-process |
| Socket handshake limiter, 20/10s | [lib/socket.ts](../apps/server/src/lib/socket.ts) | per-IP, per-process |

**Fixed since the audit.** The HTTP limiter got its Redis store — on a
*dedicated fail-fast connection* with `skipOnError: true`, because sharing
BullMQ's `maxRetriesPerRequest: null` connection made a Redis outage hang
every HTTP request including `/health` (see readme §15). Fail open was the
deliberate choice: an outage serves unthrottled rather than not at all.

Also fixed: **the handshake limiter's IP key can no longer be spoofed.**
Behind a proxy (`TRUST_PROXY=true`) it keys on the **rightmost**
`X-Forwarded-For` hop — the one appended by the trusted proxy. The leftmost
value is attacker-controlled behind appending proxies: a client could present
a fresh fake IP per connect (bypassing the limit entirely) or a victim's IP
(consuming their bucket). Without `TRUST_PROXY` the raw TCP peer address is
used, which behind a proxy would collapse all players into one bucket — set
the var in any proxied deployment.

**Remaining.** The command, chat, and handshake limiters are still per-process
`Map`s: N instances multiply those limits by N, automatically under
round-robin load balancing. Reimplement on Redis (`INCR` + `EXPIRE`, or a
sorted set for a true sliding window) *before* the second instance. Note
`skipOnError` is also a policy choice worth revisiting for the *auth* routes
specifically — fail-open registration during a Redis outage re-opens the
cheap-DoS window while it lasts.

### 8.2 Map and API scraping — **GAP**

`GET /map` returns up to a 31×31 tile block (`radius` max 15) = 961 villages per
request, with owner names, alliance tags, and points. A 500×500 world is
therefore fully enumerable in ~260 cheap requests. The global 300/min per-IP
limit now applies (so full enumeration takes about a minute rather than
seconds, and coordinates are schema-bounded to the 1000 max world size), but
there is still no map-specific limit. Same for `/rankings` (100 rows/page) and
`/market/offers`.

This is what feeds external "map tools" — which is not catastrophic (the map is
public in-game) but it is a competitive asymmetry, and full enumeration in
seconds is a load concern as worlds grow.

**Fix.** Rate-limit `/map` per player (a human pans a few chunks a minute, not
hundreds), and consider requiring the requested chunk to be within some distance
of the player's own villages or previously-scouted area.

### 8.3 Expensive endpoints — **largely CLOSED** *(was GAP)*

The amplification is gone: `GET /villages` is now ~10 queries total regardless
of village count (`villageViews` + `peekVillages`, see readme §2),
`/build-options` is one query, `GET /me` runs without pinning a transaction,
`GET /events` runs its (≤4) bounded top-10 standings in parallel, and the
alliance war room is capped at its soonest 100 rows. The global 300/min per-IP
limit now covers every route, so even the cheap reads have a ceiling.

Remaining, mild: standings/rankings are computed live with no TTL cache (a
deliberate product decision — exactness over caching), so `/rankings` remains
the most attractive endpoint to hammer within the 300/min budget. Revisit if
it shows up in load profiles.

### 8.4 Fake-attack griefing — **GAP**

Incoming attacks are always visible with exact arrival times, and there is no cap
on concurrent outgoing commands beyond 30/min. A griefer can keep thousands of
one-spearman "fake" attacks in flight against a single player, drowning the real
attack in noise. The push throttle (30s per `(player, title)` pair) blunts the
notification-spam half, and the war room's 100-row cap bounds the alliance-view
half — but the defender's own village screen still lists every fake.

**Fix.** Cap concurrent outgoing ATTACK commands per attacker→defender pair (a
handful is enough for real tactics), and/or require a minimum army value to
register as an incoming attack in the defender's UI.

---

## 9. Moderation and content

### 9.1 Player and village names bypass the profanity filter — **GAP** *(narrowed)*

`isClean()` is now called on alliance tags and names, world-chat messages,
**and alliance chat** (the alliance-chat gap from the original audit is closed
and pinned by *"alliance chat rejects profanity (parity with world chat)"* in
`hardening.integration.test.ts`; whitespace-only messages are rejected too).
Still not filtered:

- `registerSchema.playerName` — regex-validated for characters, **not filtered**.
- `renameVillageSchema` (`PATCH /villages/:id`) — length only, **not filtered**.
- `joinWorldSchema.playerName` — **not filtered**.

Player and village names appear on the public map and in every ranking, which
makes them the highest-visibility text in the game and the obvious place to put
a slur. A related but distinct vector — registering `bob` to impersonate
`Bob` — is closed at the DB by the case-insensitive unique indexes (§2).

**Fix.** Call `isClean()` on the three name paths. Also note the filter itself
is a 5-word substring denylist
([lib/moderation.ts](../apps/server/src/lib/moderation.ts)) with no
normalization, so `f u c k`, `fvck`, and `𝐟𝐮𝐜𝐤` all pass while "Scunthorpe"
fails. Replace with a maintained library plus Unicode confusable normalization,
and — more importantly — add player reporting, because no denylist survives
contact with players.

### 9.2 World-chat moderation — **partially CLOSED** *(was GAP)*

**Fixed**: `DELETE /admin/world-messages/:id`
([routes/admin.ts](../apps/server/src/routes/admin.ts)) soft-deletes via
`deletedAt`, 404s if already deleted, and writes its audit row in the same
transaction. Test: *"admins can delete world-chat messages (audited)"*.
Alliance chat retains officer soft-delete.

**Still missing**: a mute mechanism (`Player.mutedUntil`, checked in both chat
POSTs) and a player-report flow (`POST /reports/player` + a `Flag` table) so
abuse can be escalated by players instead of found by admins.

### 9.3 Admin actions are audited — **SOLID** *(strengthened)*

Every `/admin/*` route writes an `AdminAuditLog` row including inspections —
and since the hardening waves the audit row commits **in the same transaction
as the action** ([routes/admin.ts](../apps/server/src/routes/admin.ts)): a
crash between action and audit can no longer produce an applied-but-unaudited
admin action, and a failed action writes no audit row (test: *"ban sets
bannedAt, revokes every session, and audits; a failed rename writes no audit
row"*). The one exception is `create-event`, which schedules Redis jobs inside
its own commit and is audited immediately after — annotated at the call site.
Two additions still worth making: log the acting admin's IP, and make audit
rows append-only at the DB level (revoke `UPDATE`/`DELETE` from the
application role).

---

## 10. Information disclosure

### 10.1 Cross-world reads are unscoped — **GAP** (minor, narrowed)

- `GET /events/:id/standings` — **fixed**: the event's `worldId` is checked
  against `req.worldId` and mismatches 404 (test: *"standings are world-scoped
  — cross-world event IDs 404"*).
- `GET /players/:id` — still any player in any world (name, points, villages,
  alliance, `rimmedCount`, badges).
- `GET /alliances/:id` — still the full member roster of any alliance in any
  world.

Everything exposed is public *within* its world, so the leak is scope, not
secrecy — but it lets an alt in world A enumerate world B without joining it, and
it defeats the isolation the rest of the code maintains carefully.

**Fix.** Add the same `worldId === req.worldId` check to the two remaining
lookups.

### 10.2 Report contents — **SOLID**

The asymmetry is deliberate and correctly implemented: the defender's battle
report includes what was sent at them but omits attacker survivors *and* losses,
specifically because losses would reveal survivors by subtraction
([handlers.ts:590-604](../apps/server/src/workers/handlers.ts#L590-L604)) —
and since the hardening waves the defender receives that full report **even
when the village is captured** (previously only the CONQUEST notice fired,
which hid the battle math for exactly the battles that mattered most).
Incoming-attack notifications carry arrival time and attacker name but never
composition, including in the alliance war-room fan-out.

The one caveat is §7.1: publishing the exact `luck` float is the input to the RNG
prediction attack. Rounding it for display (e.g. to whole percent) would preserve
the player-facing value while destroying most of the attack surface — worth doing
alongside the `crypto` switch.

### 10.3 `GET /admin/villages/:id` returns `player.userId` — **note**

Admin-only and audited, so not a vulnerability. Flagging only because leaking
account ids into a support UI tends to spread; prefer returning a display handle.

---

## 11. Beginner protection edge cases

`isProtected(player)` requires `protectionUntil > now` **and** `points < 500`
([worldgen.ts:162](../apps/server/src/services/worldgen.ts#L162)), and
`sendCommand()` blocks protected players from attacking as well as from being
attacked — the symmetry is right, and it is integration-tested.

Two things it does not block:

- **Scouting while immune.** `SCOUT` is not gated by protection, so a protected
  player can map every neighbour's defences with no possibility of retaliation.
- **Supporting while immune.** A protected player can stack defence into a
  war target's village. The troops are at risk in the host village, so the abuse
  is limited, but the protected player themselves cannot be punished for it.

**Verdict: GAP (minor).** If protection is meant to be "you are out of the war",
gate `SCOUT` and `SUPPORT` on it too — or make sending either forfeit protection,
which is the more elegant rule:

```ts
if (isProtected(attacker) && (kind === "ATTACK" || kind === "SCOUT")) {
  throw new GameError("YOU_ARE_PROTECTED", "Aggressive actions are disabled during beginner protection");
}
```

---

## 12. Remediation plan

Status legend: ✅ shipped · ◐ partially shipped · ☐ open.

### P0 — before any competitive world runs

| # | | Fix | Files |
|---|---|---|---|
| 1 | ✅ | Block self-attack looting, incl. the mid-flight-capture variant (§3.1) | `services/commands.ts`, `workers/handlers.ts` |
| 2 | ◐ | Gate event scoring on contested battles (§6.1) — self-attack leg shipped via #1; the `defPower > 0` gate is still open | `workers/handlers.ts` |
| 3 | ✅ | Push limits on `sendResources` + accepted offers (§3.2) — shipped as the `DIRECT_SEND_DAILY_CAP` pair-cap over `TradeShipment`, not the proposed ledger | `services/market.ts`, `config/market.ts` |
| 4 | ☐ | `ActionLog` with IP, written from an `onResponse` hook (§4.1) — the prerequisite for all detection | `app.ts`, `schema.prisma` |
| 5 | ☐ | `crypto.randomInt` for luck and loyalty rolls; round `luck` in reports (§7.1) | `workers/handlers.ts` |
| 6 | ◐ | Redis-backed rate limiting (§8.1) — HTTP limiter shipped (dedicated fail-fast connection); command/chat/handshake limiters still in-memory | `lib/moderation.ts`, `routes/commands.ts`, `lib/socket.ts` |

### P1 — before open registration

| # | | Fix | Files |
|---|---|---|---|
| 7 | ☐ | Email verification + disposable-domain denylist (§5.1) | `routes/auth.ts`, `plugins/auth.ts`, `schema.prisma` |
| 8 | ◐ | Refresh-token rotation (§7.2) — rotation, logout, logout-everywhere shipped; family reuse-detection and `change-password` still open | `lib/tokens.ts`, `routes/auth.ts`, `schema.prisma` |
| 9 | ◐ | `isClean()` on names and chat (§9.1) — alliance chat shipped; player/village names still open | `routes/auth.ts`, `routes/villages.ts`, `routes/community.ts` |
| 10 | ◐ | World-chat moderation (§9.2) — audited admin delete shipped; mute + player reporting still open | `routes/community.ts`, `schema.prisma` |
| 11 | ☐ | Device/IP recording; ban-by-device and ban-by-IP (§5.2) | `schema.prisma`, `routes/admin.ts`, mobile install-id |
| 12 | ◐ | Limits on heavy endpoints (§8.2, §8.3) — global 300/min shipped, `/villages` batched; per-route `/map` limit still open | `routes/misc.ts` |
| 13 | ☐ | Socket Redis adapter + periodic re-auth (§7.3) | `lib/socket.ts` |
| 14 | ☐ | Push-token validation and uniqueness (§7.4) — dead-token pruning shipped, ownership proof still open | `routes/villages.ts` |
| 15 | ◐ | Scope cross-world reads by `worldId` (§10.1) — standings shipped; `/players/:id`, `/alliances/:id` still open | `routes/community.ts`, `routes/alliances.ts` |

### P2 — hardening and long game

| # | | Fix |
|---|---|---|
| 16 | ☐ | Bot-detection queries + nightly review table + `BotScore` (§4.1) |
| 17 | ☐ | Daily command budget per player (§4.1) |
| 18 | ☐ | Counter-espionage: defending scouts intercept (§4.2) |
| 19 | ✅ | Reserve merchants for open offers (§3.3) — plus a 10-open-offer cap per village |
| 20 | ☐ | Concurrent-attack cap per attacker→defender pair (§8.4) |
| 21 | ☐ | Badge revocation and prize clawback endpoints (§6.2) |
| 22 | ☐ | `.strict()` on every Zod schema; stop passing raw bodies to Prisma `data` (§2) |
| 23 | ☐ | Gate `SCOUT`/`SUPPORT` on beginner protection, or forfeit-on-use (§11) |
| 24 | ☐ | Replace the profanity denylist with a normalized, maintained filter (§9.1) |
| 25 | ☐ | Append-only `AdminAuditLog` at the DB grant level; log admin IPs (§9.3) — same-tx audit atomicity already shipped |
| 26 | ☐ | Challenge/CAPTCHA flow gated on bot score (§4.1) |

---

## 13. Detection queries to build

Once §4.1's `ActionLog` exists (and with transfer history retained longer than
the current ~25h shipment window — see §15), these are the reports that turn
an integrity policy into something enforceable. Run nightly.

1. **Timing regularity** — per player, `stddev_samp` of inter-command gaps over
   the last 500 commands. Low σ with high volume ⇒ script.
2. **Sleep detection** — distinct UTC hours active per 7 days. 24/24 ⇒ script or
   account sharing.
3. **Instant re-dispatch rate** — fraction of commands issued within 1s of a
   RETURN resolving at the same village.
4. **One-directional resource flow** — pairs where >90% of transfer volume runs
   one way over 7 days ⇒ pushing / alt farm.
5. **Shared-identity clusters** — accounts grouped by IP prefix and device id;
   flag clusters that also never attack each other.
6. **Event-score outliers** — score per resource spent, per event. A BARB_HUNT
   leader with near-zero troop losses is farming.
7. **Impossible reaction time** — actions taken <2s after an incoming attack was
   created, repeatedly.
8. **Login-geography jumps** — same account, distant IPs, minutes apart ⇒ account
   sharing or compromise.

None of these should auto-ban. Feed a `BotScore` / review queue, act with a human
in the loop, and keep the evidence. One caveat that changed since the original
audit: battle reports are no longer permanent — retention prunes them after 30
days (§15) — so "keep the evidence" now means copying flagged players'
relevant rows into a review table before the window closes. The audit log
remains permanent.

---

## 14. Closed holes ledger

Every economic/integrity exploit closed across the 2026-07/08 hardening waves,
with the code that closes it and the regression test that keeps it closed.
Tests live in `apps/server/tests/` unless noted.

| Exploit | Fix | Regression test |
|---|---|---|
| Self-attack resource shuttle (§3.1): lossless merchant-free transfers + free LOOT_RACE score | `BAD_TARGET` on own-village ATTACK in `sendCommand()` ([services/commands.ts](../apps/server/src/services/commands.ts)) | *"attacking your own village is rejected (lossless self-farming exploit)"* (`integration.test.ts`) |
| Mid-flight-capture self-attack (§3.1): wave 2 of a noble train loots your own new village, kills allied support | Attack bounces home without battle; SYSTEM report `"attack-bounced"` ([workers/handlers.ts](../apps/server/src/workers/handlers.ts)) | *"mid-flight self-capture: an attack landing on a village you now own bounces home without a battle"* (`integration.test.ts`) |
| Unrestricted direct-send pushing (§3.2) | `DIRECT_SEND_DAILY_CAP` 100k/24h per sender→receiver pair; error `PUSHING_CAP` ([services/market.ts](../apps/server/src/services/market.ts)) | *"caps direct sends to another player per rolling 24h; own villages exempt"* (`hardening.integration.test.ts`) |
| Send-cap race (§3.2): two villages of one sender both slip under the cap | Sender's `Player` row locked before the aggregate | *"PUSHING-CAP RACE: concurrent sends from two villages cannot both slip under the cap"* (`hardening.integration.test.ts`) |
| Lopsided-offer pushing (§3.2): 3:1-legal offer chains as an uncapped transfer channel | `acceptOffer()` charges the pair's **net** 24h imbalance against the same cap, same lock | code-reviewed + live smoke test; no dedicated regression test yet — worth adding |
| Merchant over-commit via open offers (§3.3) | `availableMerchants()` reserves OPEN offers; `MAX_OPEN_OFFERS_PER_VILLAGE` = 10 | *"open offers reserve merchants…"*, *"caps open offers per village"* (`hardening.integration.test.ts`) |
| Conquest support theft (§2): conqueror recalls the old owner's troops stationed elsewhere | Capture deletes stationed-away support, cancels in-flight SUPPORT; loser's points re-summed (`recomputePlayerPoints`) | *"capture detaches the old owner's outbound support (no unit theft) and re-sums their points"* (`integration.test.ts`) |
| Deletion ghost support: deleted player's stacks persist as unrecallable defense in allies' villages | Deletion removes stationed support + cancels marching SUPPORT **before** barbarianizing ([routes/misc.ts](../apps/server/src/routes/misc.ts)) | *"removes stationed support, cancels marching SUPPORT, and leaves the host's own garrison alone"* (`hardening.integration.test.ts`) |
| Case-variant name/tag impersonation (§9.1) | DB functional unique indexes on `lower(name)`/`lower(tag)` (migration `ci_unique_names`); admin renames obey `playerNameSchema` | *"registration rejects case-variant duplicates"* (`hardening.integration.test.ts`) |
| Refresh-token replay / irrevocable sessions (§7.2) | `jti` + `RefreshToken` row deleted on use; logout / logout-everywhere / ban / deletion revoke | *"rotates: a refresh token can be redeemed exactly once"*, *"logout revokes the session; everywhere revokes all sessions"* (`hardening.integration.test.ts`) |
| Socket handshake rate-limit spoof via `X-Forwarded-For` (§8.1) | Key on the **rightmost** XFF hop, only under `TRUST_PROXY` ([lib/socket.ts](../apps/server/src/lib/socket.ts)) | code-reviewed; no automated test (needs a proxy harness) |
| Admin action without audit trail (§9.3) | Audit row commits in the same transaction as the action | *"ban sets bannedAt, revokes every session, and audits; a failed rename writes no audit row"* (`hardening.integration.test.ts`) |
| Build-queue cancel refund arithmetic (§3.4) | already SOLID pre-waves; lock-before-read closes the repricing race | cancel-queue repricing test (`integration.test.ts`) |
| Griefing battle resolution via a throwing optional step | SAVEPOINT isolation for tutorial rewards and rim respawn | rim/tutorial paths covered by `integration.test.ts`; sweep isolation by *"a throwing command handler does not stop later commands…"* (`reconcile.unit.test.ts`) |

---

## 15. Residual risks

What a determined player can still do, judged from the current code — ranked
roughly by expected impact.

**Botting is untouched.** Everything in §4 stands: 30 commands/min is a bot's
budget, not a human's ceiling, and there is still zero behavioural data
(`ActionLog` remains unbuilt). The hardening waves closed *rule* exploits;
scripted perfect play remains the dominant unfair advantage available.

**Ally-farming loot — the combat channel around the trade caps.** The send
cap and offer cap close the *market* transfer channels, but combat looting is
uncapped by design: attack a **consenting accomplice** whose village holds
resources and no garrison, and the loot comes home merchant-free — the same
net transfer §3.2 forbids, at the cost of travel time and the attacker's
carry capacity. This is open PvP working as intended (farming unwilling
victims is the genre's core loop), so a hard block is wrong; the answer is
detection: repeated wins against the same player with near-zero defender
losses and no retaliation is exactly the *"one-directional resource flow"* /
*"event-score outlier"* signature of §13 — which currently cannot be run for
lack of data. Note the anti-pushing cap's own doc-comment calls the
`TradeShipment` aggregate authoritative for trades only; nothing accounts for
loot.

**BARB_HUNT farming** (§6.1) — the remaining event HOLE. One spear against an
empty barbarian still scores +1 per win with zero losses.

**Forensics now have an expiry date.** Reports are pruned at 30 days,
resolved commands at 7 days, DONE shipments at ~25h (readme §16). The 24h
caps still work — they only look back 24h — but any *investigation* (pushing
patterns over a week, a farmed event three weeks ago) loses its evidence on a
timer. The 30-day report window is flagged for product sign-off; if the
detection program of §13 ever ships, it must snapshot into its own tables
rather than assume history exists.

**Standings and rankings are computed live** with no TTL cache (deliberate).
Integrity-wise this is *good* — nothing cached to poison, nothing stale to
arbitrage — but it leaves `/rankings` as the cheapest way to spend the
300/min request budget, and a future caching fix must not introduce a
window where a conquered village still counts for the old owner (the
`recomputePlayerPoints` capture fix keeps the underlying totals exact).

**The custom rate limiters still multiply by instance count** (§8.1), the RNG
is still `Math.random()` (§7.1), registration is still unverified (§5.1), ban
evasion still costs 30 seconds (§5.2), push tokens still lack ownership proof
(§7.4), and `/players/:id` / `/alliances/:id` still leak across worlds
(§10.1). None of these got worse; none are closed.

**Deadlock-retry dependence.** The known ABBA lock-order quirk between
queue-item handlers and capture paths is *neutralized* — not removed — by the
now-working `gameTx` deadlock retry (readme §15: the P2010 unwrap). That is a
deliberate trade: the retry is regression-tested and deadlock victims are
rare, but anyone adding a new lock path should still follow the canonical
village → player → alliance order rather than lean on the retry.
