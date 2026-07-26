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

**Summary of findings:** the server-authoritative core is genuinely sound — no
way was found for a modified client to fabricate resources, troops, timers, or
battle outcomes, and the two classic dupe races are closed and regression-tested.
Every finding below is in the *rules and social* layer instead: economy transfer
rules, automation, alt accounts, leaderboard farming, and forensics. That is the
normal shape of this genre's cheating, and it is where all remaining work is.

- **4 HOLEs**: self-attack resource shuttle, unrestricted resource pushing,
  event-score farming, unrestricted botting.
- **9 GAPs**: predictable RNG, no email verification / ban evasion, refresh-token
  irrevocability, in-memory rate limits, map scraping, unmoderated player and
  village names, no world-chat moderation tooling, cross-world info leaks,
  push-token hijack.
- **Zero forensic capability today**: no IP, no device id, no session log, no
  action log. Detection of everything above is currently impossible after the
  fact — this is the highest-leverage single fix.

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
alliance member cap) escalate to a `Player`/`Alliance` row lock in a fixed
village → player → alliance order.

**Replays and double-resolution are impossible.** Every worker handler begins
with an atomic claim (`updateMany … where status = 'MARCHING'`, or `deleteMany`),
so re-delivered jobs, the reconcile sweep, and concurrent workers all no-op
safely.

**Authorization is not derived from the token.** `authenticate()` reads `role`,
`bannedAt`, and `premiumUntil` from the database on every request
([plugins/auth.ts:28](../apps/server/src/plugins/auth.ts#L28)). A forged `role:
"ADMIN"` claim is worthless: even if the signature were valid, `req.userRole`
comes from the DB row. Premium queue slots likewise.

**Mass-assignment is blocked.** Two admin routes pass a request body straight
into Prisma (`prisma.world.create({data: body})`,
`tx.alliance.update({data: body})`), which is safe only because Zod 3 objects
strip unknown keys by default. It works, but it is one dependency default away
from a privilege bug — see remediation P2-4.

**The socket is not an attack surface.** The server registers zero inbound
handlers ([lib/socket.ts](../apps/server/src/lib/socket.ts)); a client cannot
emit anything that is read. Handshake verifies the JWT and rejects banned users.

**Cross-world isolation holds.** Ownership checks compare against `req.playerId`,
which is derived from `User.lastWorldId`, and `sendCommand()` rejects targets in
another world. A user with characters in five worlds cannot make one act for
another.

---

## 3. Economy exploits

### 3.1 Self-attack resource shuttle — **HOLE**

**How.** `sendCommand()` blocks only `originVillageId === targetVillageId`
([services/commands.ts:89](../apps/server/src/services/commands.ts#L89)). Nothing
stops attacking *another village you own*. The battle resolves normally, and
since `computeLoot()` runs whenever `attackerWon && survivors > 0`, the attacker
loots their own village and the RETURN command carries the goods home.

If the target village has no garrison and `WALL` at level 0, `defPower <= 0` and
`resolveBattle()` returns the "undefended village" branch — **attacker wins with
zero losses**. So a player can move resources between their own villages for free,
using troops as unlimited carriers, completely bypassing the Market, the merchant
cap, and the trade ratio rules.

Worse, this is the cheapest possible LOOT_RACE score generator (see §6.1).

**Current defence.** `decideCapture()` correctly refuses to drop loyalty on your
own village — but that is the only self-attack special case in the code.

**Fix.** Decide the intended rule and enforce it in `sendCommand()`. Simplest and
most defensible is to forbid it outright:

```ts
// services/commands.ts — inside sendCommand(), after loading target
if (kind === "ATTACK" && target.playerId === playerId) {
  throw new GameError("BAD_TARGET", "You cannot attack your own villages");
}
```

If self-attacks must stay (some players use them to test wall strength), then
zero the loot instead, in `resolveArrival()`:

```ts
const selfAttack = attackerPlayerId != null && target.playerId === attackerPlayerId;
if (battle.attackerWon && sumCounts(survivors) > 0 && !selfAttack) { /* loot */ }
```

…and skip `recordEventProgress()` for self-attacks either way.

### 3.2 Unrestricted resource pushing — **HOLE**

**How.** `sendResources()`
([services/market.ts:77](../apps/server/src/services/market.ts#L77)) requires
only: a Market, enough merchants, same world, and a target village with an owner.
There is **no ratio cap, no relationship requirement, and no volume cap**. So the
classic pushing attack works in full: register alt accounts, farm them or simply
feed them, and funnel everything into one main. Because merchants return, the
throughput limit is just Market level and distance.

Note the asymmetry: `createOffer()` *does* enforce `tradeRatioOk()` at 3:1
([config/market.ts:26](../packages/shared/src/config/market.ts#L26)). The
anti-pushing rule exists — direct send simply skips it.

**Current defence.** None on direct send.

**Fix.** This genre's standard answer is a points-relative transfer budget. Add a
`ResourceTransfer` ledger and enforce a rolling cap sized by the *receiver's*
points, so feeding a tiny alt into a giant main is impossible:

```prisma
model ResourceTransfer {
  id           String   @id @default(uuid())
  worldId      String
  fromPlayerId String
  toPlayerId   String
  total        Int
  createdAt    DateTime @default(now())
  @@index([toPlayerId, createdAt])
  @@index([fromPlayerId, createdAt])
}
```

```ts
// in sendResources(), after resolving the target's owner
if (target.playerId !== params.playerId) {
  const receiver = await tx.player.findUniqueOrThrow({
    where: { id: target.playerId }, select: { points: true },
  });
  const since = new Date(Date.now() - 24 * 3_600_000);
  const already = await tx.resourceTransfer.aggregate({
    where: { toPlayerId: target.playerId, createdAt: { gte: since } },
    _sum: { total: true },
  });
  const cap = PUSH_CAP_BASE + receiver.points * PUSH_CAP_PER_POINT;
  if ((already._sum.total ?? 0) + total > cap) {
    throw new GameError("PUSH_LIMIT", "That village cannot receive that much support today");
  }
  await tx.resourceTransfer.create({
    data: { worldId: origin.worldId, fromPlayerId: params.playerId, toPlayerId: target.playerId, total },
  });
}
```

Apply the same accounting to accepted offers (the escrowed-goods leg), otherwise
a 3:1 offer chain becomes the new pushing channel. Put `PUSH_CAP_BASE` and
`PUSH_CAP_PER_POINT` in `packages/shared/src/config/market.ts` with the other
tunables.

The ledger doubles as the detection dataset: a query for "top receiver/sender
pairs by 7-day volume" surfaces alt farms immediately.

### 3.3 Trade offers over-commit merchants — **GAP**

**How.** `availableMerchants()` counts merchants tied up in `TradeShipment` rows
only ([services/market.ts:21](../apps/server/src/services/market.ts#L21)). Open
offers reserve nothing. Ten offers each sized to a player's full merchant
capacity all pass the check; when all ten are accepted, the offerer's goods leg
ships regardless (deliberately — the comment at
[market.ts:245](../apps/server/src/services/market.ts#L245) explains why), so
`availableMerchants()` goes negative.

**Impact is bounded**: goods were escrowed at offer creation, so there is no
resource dupe. The player just over-serves shipments and blocks their own future
trades. It is still an inconsistency that lets one village exceed its stated
throughput.

**Fix.** Count open offers in the availability calculation:

```ts
const reserved = await tx.tradeOffer.aggregate({
  where: { villageId, status: "OPEN" },
  _sum: { offerWood: true, offerClay: true, offerIron: true },
});
const reservedMerchants = merchantsNeeded(
  (reserved._sum.offerWood ?? 0) + (reserved._sum.offerClay ?? 0) + (reserved._sum.offerIron ?? 0),
);
return merchantsForLevel(marketLevel) - (out._sum.merchantCount ?? 0) - reservedMerchants;
```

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

### 6.1 Event-score farming — **HOLE**

`recordEventProgress()` is called from the battle worker whenever
`attackerPlayerId && battle.attackerWon`
([handlers.ts:338-349](../apps/server/src/workers/handlers.ts#L338-L349)). Two
event types are farmable to absurdity:

**BARB_HUNT** awards `+1` for *any* won battle against a barbarian village.
Barbarian villages are created from `STARTING_BUILDINGS`, which contains no
`WALL` ([config/buildings.ts:88](../packages/shared/src/config/buildings.ts#L88)),
and only 50% of them get a garrison
([worldgen.ts:55](../apps/server/src/services/worldgen.ts#L55)). Against an
empty, wall-less barbarian, `defPower <= 0` → win with **one spearman and zero
losses**. Send one spear at a nearby empty barbarian, over and over: score is
limited only by travel time and the 30/min command cap. That is potentially tens
of thousands of points for no resource cost, and the prize is 20,000 of each
resource.

**LOOT_RACE** counts looted totals — including loot from the self-attack shuttle
of §3.1, which is a pure round-trip that costs nothing.

POINTS_SPRINT is fine: it scores a building-points delta, which cannot be farmed.

**Fix.**
1. Only score battles that were *contested*: require `battle.defPower > 0`, or a
   minimum attacker loss, or scale the award by defender power.
2. Skip `recordEventProgress()` entirely when `target.playerId === attackerPlayerId`.
3. Score BARB_HUNT per *distinct* village per window rather than per battle, or
   award points proportional to the barbarian's points.
4. Add a per-player-per-event daily score ceiling as a blunt backstop.

```ts
// handlers.ts, replacing the current block
const contested = battle.defPower > 0;
const selfAttack = attackerPlayerId != null && target.playerId === attackerPlayerId;
if (attackerPlayerId && battle.attackerWon && contested && !selfAttack) {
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
const luck = (Math.random() * 2 - 1) * 0.15;          // handlers.ts:295
const loyaltyHit = rollLoyaltyHit(Math.random());     // handlers.ts:353
```

V8's `Math.random()` is xorshift128+ — fast, and **not** cryptographically
secure. Its internal state is recoverable from a modest number of consecutive
outputs (V8 generates a cache of 64 values and returns them in reverse order,
which makes recovery more tractable, not less). And Warband **publishes the
outputs**: `battle.luck` is written verbatim into both battle reports, and the
loyalty hit is written into the conquest report
([handlers.ts:466-471](../apps/server/src/workers/handlers.ts#L466-L471)).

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

### 7.2 Refresh tokens cannot be revoked — **GAP**

Refresh tokens are stateless JWTs with a 30-day lifetime
([lib/tokens.ts:19](../apps/server/src/lib/tokens.ts#L19)). `POST /auth/refresh`
issues a fresh pair but the old refresh token stays valid until natural expiry —
there is no rotation, no reuse detection, no `jti`, and no denylist. A stolen
refresh token grants 30 days of access. There is also no password-change endpoint
and therefore no way for a player to invalidate stolen sessions.

The ban path *is* covered (every entry point re-checks `bannedAt`), so an
administrator can always cut off an account. The gap is player-controlled
revocation and theft response.

**Fix.** Add a `RefreshToken` table (`id`/`jti`, `userId`, `familyId`,
`expiresAt`, `revokedAt`, `replacedById`). On refresh: verify the `jti` is
current, rotate it, and mark the old one replaced. If a *replaced* token is
presented, revoke the whole family — that is the standard reuse-detection signal
for a stolen token. Add `POST /auth/change-password` and
`POST /auth/logout-all`, both revoking every family for the user.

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
([routes/villages.ts:238](../apps/server/src/routes/villages.ts#L238)) with no
ownership proof. Set it to a *victim's* Expo push token and your own game
notifications get delivered to their phone — an unlimited, hard-to-trace
harassment channel that also burns Expo quota. Expo push tokens are not secret;
they leak through logs and support requests.

**Fix.** Validate the shape at write time with `Expo.isExpoPushToken()`, and
enforce uniqueness — a token registered to one user must be cleared from any
other user on re-registration (Expo tokens are per-install, so a collision means
either device transfer or abuse). Rate-limit the endpoint and log changes.

---

## 8. Rate limiting, DoS, and scraping

### 8.1 All rate limiting is per-process — **GAP**

Three separate limiters, all in-memory:

| Limiter | Location | Scope |
|---|---|---|
| `@fastify/rate-limit` on auth routes | [app.ts:21](../apps/server/src/app.ts#L21) | per-IP, per-process (default store) |
| Command limiter, 30/min | [routes/commands.ts:14](../apps/server/src/routes/commands.ts#L14) | per-player, per-process |
| Chat limiters, 5/10s | [lib/moderation.ts:7](../apps/server/src/lib/moderation.ts#L7) | per-player, per-process |

On one instance these work. On N instances every limit becomes N× as generous,
and a load balancer distributing round-robin makes that automatic rather than
something the attacker has to engineer.

**Fix.** Give `@fastify/rate-limit` its Redis store, and reimplement
`makeRateLimiter` and `commandAllowed` on Redis (`INCR` + `EXPIRE`, or a sorted
set for a true sliding window). Both are small, contained changes — do them
*before* the second instance, not after.

### 8.2 Map and API scraping — **GAP**

`GET /map` returns up to a 31×31 tile block (`radius` max 15) = 961 villages per
request, with owner names, alliance tags, and points. A 500×500 world is
therefore fully enumerable in ~260 unauthenticated-in-cost requests, and there is
no rate limit on the route. Same for `/rankings` (100 rows/page) and
`/market/offers`.

This is what feeds external "map tools" — which is not catastrophic (the map is
public in-game) but it is a competitive asymmetry, and full enumeration in
seconds is a load concern as worlds grow.

**Fix.** Rate-limit `/map` per player (a human pans a few chunks a minute, not
hundreds), and consider requiring the requested chunk to be within some distance
of the player's own villages or previously-scouted area.

### 8.3 Expensive endpoints have no limits — **GAP**

`GET /villages` loops `villageView()` sequentially; each iteration is ~8 queries
plus a 3-query `usedPopulation()`. A 20-village player triggers ~200 queries per
call, and nothing stops calling it in a loop. Same shape for `GET /events`, which
loops `eventStandings()` per event.

**Fix.** Batch `GET /villages` into set-based queries, and add per-player limits
to the heavy read endpoints. (This is the same finding as readme §14.4, from the
abuse side rather than the performance side.)

### 8.4 Fake-attack griefing — **GAP**

Incoming attacks are always visible with exact arrival times, and there is no cap
on concurrent outgoing commands beyond 30/min. A griefer can keep thousands of
one-spearman "fake" attacks in flight against a single player, drowning the real
attack in noise and filling the war room. The push throttle (30s per
`(player, title)` pair) correctly blunts the notification-spam half of this.

**Fix.** Cap concurrent outgoing ATTACK commands per attacker→defender pair (a
handful is enough for real tactics), and/or require a minimum army value to
register as an incoming attack in the defender's UI.

---

## 9. Moderation and content

### 9.1 Player and village names bypass the profanity filter — **GAP**

`isClean()` is called on alliance tags and names and on world-chat messages —
and nowhere else (verified: three call sites, in
[routes/alliances.ts](../apps/server/src/routes/alliances.ts) at alliance create
and update, and [routes/community.ts](../apps/server/src/routes/community.ts) at
world-chat post).

- `registerSchema.playerName` — regex-validated for characters, **not filtered**.
- `renameVillageSchema` (`PATCH /villages/:id`) — length only, **not filtered**.
- `joinWorldSchema.playerName` — **not filtered**.
- `allianceMessageSchema` (alliance chat) — **not filtered**.

Player and village names appear on the public map and in every ranking, which
makes them the highest-visibility text in the game and the obvious place to put
a slur.

**Fix.** Call `isClean()` on all four. Also note the filter itself is a 5-word
substring denylist ([lib/moderation.ts:2](../apps/server/src/lib/moderation.ts#L2))
with no normalization, so `f u c k`, `fvck`, and `𝐟𝐮𝐜𝐤` all pass while "Scunthorpe"
fails. Replace with a maintained library plus Unicode confusable normalization,
and — more importantly — add player reporting, because no denylist survives
contact with players.

### 9.2 No moderation tooling for world chat — **GAP**

`WorldMessage` has a `deletedAt` column and the read path filters on it, but
**no endpoint ever sets it**. World chat is therefore unmoderatable through the
API. Alliance chat at least lets officers soft-delete. There is also no player
report flow anywhere, and the admin surface has no way to view or delete chat.

**Fix.** Add `DELETE /admin/world-chat/:messageId` (audited), a mute mechanism
(`Player.mutedUntil`, checked in both chat POSTs), and a `Report`/`Flag` table
plus `POST /reports/player` so players can escalate.

### 9.3 Admin actions are audited — **SOLID**

Every `/admin/*` route writes an `AdminAuditLog` row including inspections. Good
practice, and worth preserving as the admin surface grows. Two additions worth
making: log the acting admin's IP, and make audit rows append-only at the DB
level (revoke `UPDATE`/`DELETE` from the application role).

---

## 10. Information disclosure

### 10.1 Cross-world reads are unscoped — **GAP** (minor)

Several read endpoints resolve an entity by id without checking it belongs to the
caller's world:

- `GET /players/:id` — any player in any world (name, points, villages, alliance,
  `rimmedCount`, badges).
- `GET /alliances/:id` — full member roster of any alliance in any world.
- `GET /events/:id/standings` — standings for any event in any world.

Everything exposed is public *within* its world, so the leak is scope, not
secrecy — but it lets an alt in world A enumerate world B without joining it, and
it defeats the isolation the rest of the code maintains carefully.

**Fix.** Add `worldId: req.worldId` to each lookup's `where` clause.

### 10.2 Report contents — **SOLID**

The asymmetry is deliberate and correctly implemented: the defender's battle
report includes what was sent at them but omits attacker survivors *and* losses,
specifically because losses would reveal survivors by subtraction
([handlers.ts:491-501](../apps/server/src/workers/handlers.ts#L491-L501)).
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

### P0 — before any competitive world runs

| # | Fix | Files |
|---|---|---|
| 1 | Block self-attack looting (§3.1) | `services/commands.ts`, `workers/handlers.ts` |
| 2 | Gate event scoring on contested, non-self battles (§6.1) | `workers/handlers.ts` |
| 3 | Push limits on `sendResources` + accepted offers, with a `ResourceTransfer` ledger (§3.2) | `services/market.ts`, `schema.prisma`, `config/market.ts` |
| 4 | `ActionLog` with IP, written from an `onResponse` hook (§4.1) — the prerequisite for all detection | `app.ts`, `schema.prisma` |
| 5 | `crypto.randomInt` for luck and loyalty rolls; round `luck` in reports (§7.1) | `workers/handlers.ts` |
| 6 | Redis-backed rate limiting for all three limiters (§8.1) | `app.ts`, `lib/moderation.ts`, `routes/commands.ts` |

### P1 — before open registration

| # | Fix | Files |
|---|---|---|
| 7 | Email verification + disposable-domain denylist (§5.1) | `routes/auth.ts`, `plugins/auth.ts`, `schema.prisma` |
| 8 | Refresh-token rotation with reuse detection; `change-password`, `logout-all` (§7.2) | `lib/tokens.ts`, `routes/auth.ts`, `schema.prisma` |
| 9 | `isClean()` on player names, village names, alliance chat (§9.1) | `routes/auth.ts`, `routes/villages.ts`, `routes/community.ts`, `routes/alliances.ts` |
| 10 | World-chat moderation + mute + player reporting (§9.2) | `routes/admin.ts`, `routes/community.ts`, `schema.prisma` |
| 11 | Device/IP recording; ban-by-device and ban-by-IP (§5.2) | `schema.prisma`, `routes/admin.ts`, mobile install-id |
| 12 | Per-player limits on `/map`, `/villages`, `/events`, `/rankings` (§8.2, §8.3) | `routes/misc.ts`, `routes/villages.ts`, `routes/community.ts` |
| 13 | Socket Redis adapter + periodic re-auth (§7.3) | `lib/socket.ts` |
| 14 | Push-token validation and uniqueness (§7.4) | `routes/villages.ts` |
| 15 | Scope cross-world reads by `worldId` (§10.1) | `routes/community.ts`, `routes/alliances.ts` |

### P2 — hardening and long game

| # | Fix |
|---|---|
| 16 | Bot-detection queries + nightly review table + `BotScore` (§4.1) |
| 17 | Daily command budget per player (§4.1) |
| 18 | Counter-espionage: defending scouts intercept (§4.2) |
| 19 | Reserve merchants for open offers (§3.3) |
| 20 | Concurrent-attack cap per attacker→defender pair (§8.4) |
| 21 | Badge revocation and prize clawback endpoints (§6.2) |
| 22 | `.strict()` on every Zod schema; stop passing raw bodies to Prisma `data` (§2) |
| 23 | Gate `SCOUT`/`SUPPORT` on beginner protection, or forfeit-on-use (§11) |
| 24 | Replace the profanity denylist with a normalized, maintained filter (§9.1) |
| 25 | Append-only `AdminAuditLog` at the DB grant level; log admin IPs (§9.3) |
| 26 | Challenge/CAPTCHA flow gated on bot score (§4.1) |

---

## 13. Detection queries to build

Once §4.1's `ActionLog` and §3.2's `ResourceTransfer` exist, these are the
reports that turn an integrity policy into something enforceable. Run nightly.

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
in the loop, and keep the evidence — the reports and audit log already give
support staff a permanent, auditable record of every battle, which is the one
piece of forensic infrastructure this codebase already gets right.
