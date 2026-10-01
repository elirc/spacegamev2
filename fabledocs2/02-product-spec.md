# 02 — Product Spec

**Governs:** what the game *is* — every mechanic, number, and boundary of scope.
**Governed by:** [D4, D8, D10, D15](00-START-HERE.md#4-decision-register).
**Read first:** [01-v1-postmortem.md](01-v1-postmortem.md). **Read next:** [03-architecture-overview.md](03-architecture-overview.md).

---

## 1. What you will learn

- How to write a product spec precise enough that engineers can derive tests from sentences
  and testers can derive exploits from tables.
- **Requirements thinking:** every mechanic below creates an engineering obligation somewhere
  in docs 05–17; learn to read a game rule and ask "what does this cost the system?"
- Why the deliberate divergence from the browser genre — **scheduled sends** (D8) — exists,
  and how a single product decision (phones sleep) reshapes an entire real-time design.
- The vocabulary of the genre: waves, snipes, noble trains, rimming, ToT, morale, night
  bonus, beginner protection. These terms are used unglossed in every later doc.

## 2. Context

Warband is a Tribal-Wars-style mobile MMORTS: a persistent shared 2D grid world where
players grow village economies, raid neighbors, and conquer villages with noblemen over days
and weeks — with the phone mostly closed. v1 shipped this game and it plays well. v2 keeps
the game design almost verbatim and rebuilds the machine under it.

This doc is the **contract between game design and engineering**. Numbers here are normative
defaults; per-world overrides live in world config (D10). Where v1 chose a number (its
`SPEC-GAP` annotations), v2 adopts that number as spec — continuity with live players beats
theoretical elegance. Every unit, building, and event name below is the real v1 name from
`packages/shared` and MUST be reused in v2's `packages/rules`.

Curriculum: module M0 ([18-build-order-and-curriculum.md](18-build-order-and-curriculum.md)).
You build nothing here; you learn what everything else is for.

## 3. The spec

### 3.1 Player fantasy and core loop

The fantasy: *you are the chief of one small village in a hostile world, and everything you
build can be taken from you.* No instances, no resets, no PvE campaign. The map is the game.

The core loop, at three time scales:

| Scale | Loop |
|---|---|
| Minutes | Check village → queue a build → queue training → send farm raids at barbarians → read reports |
| Days | Grow economy → scout neighbors → trade surplus → join an alliance → defend or dodge incoming attacks |
| Weeks | Mint coins → train nobles → conquer villages → coordinate alliance operations → domination endgame |

The emotional spine is **consequence**: battles destroy real troops, conquest is permanent,
and a lost war means starting over on the rim. Everything in §3.9 (protection) exists to
make that spine survivable for new players without removing it.

### 3.2 World lifecycle

A world is a shard (D10): its own map, players, config, seed, and lifecycle.

| Phase | Entry | Player capabilities | Exit |
|---|---|---|---|
| `OPEN` | Operator creates world | Register/join, spawn on the growth ring, full play | Operator closes registration, or auto-close at player cap / configured age |
| `ACTIVE` | Registration closed | Full play; no new characters | Domination trigger |
| `ENDGAME` | One alliance's members own ≥ 50% of all player-owned villages at the daily 12:00 UTC census | Full play; domination counter published to all | Win condition met, or share drops below 40% (returns to `ACTIVE`) |
| `ARCHIVED` | Winner declared + 7-day victory lap elapsed | Read-only: map, rankings, reports, profiles browsable forever | — |

**Domination win condition:** an alliance wins when its members own **≥ 60% of all
player-owned villages for 14 consecutive daily censuses**. Barbarian villages are excluded
from both numerator and denominator. The census runs as a `world_event`-kind scheduled event
([08-timing-engine.md](08-timing-engine.md)), so it is lag-invariant and replayable like
everything else.

**World settings** (the config row, D10). Defaults are v1's; ranges are validation bounds:

| Setting | Default | Range | Meaning |
|---|---|---|---|
| `speed` | 1.0 | 0.5–5.0 | Multiplies production, build/train speed, loyalty regen. Applied at scheduling time, never retroactively. |
| `unit_speed` | 1.0 | 0.5–2.0 | Extra multiplier on all travel (armies and merchants). |
| `size` | 500 | 100–1000 | Map is `size × size`; players spawn on an expanding ring from center. Coordinate validation is bounded by the max (0–1000), everywhere, including map queries. |
| `night_bonus_window` | 00:00–08:00 UTC | any window, or off | Defender power × 2 while `resolve_at` falls in the window (§3.7). |
| `protection_hours` | 72 | 24–168 | Beginner protection full-immunity phase (§3.9). |
| `protection_points` | 500 | — | Points ceiling that ends protection early. |
| `scheduled_send_cap` | 5 | 1–10 | Max concurrently `SCHEDULED` commands per origin village (§3.6). |
| `scheduled_horizon_hours` | 48 | 12–96 | How far ahead a landing slot may be booked. |
| `domination_share` / `domination_days` | 60% / 14 | — | Win condition parameters. |
| `seed` | random at creation | — | Root of all deterministic randomness (D7). |

### 3.3 Villages: buildings, resources, population

Three resources: **wood, clay, iron**. Stored per village as lazy-settlement anchors
(03 §6); the player-visible value is always `min(warehouseCapacity, stored + rate × elapsed)`.

**The v1 building list, kept verbatim** (`packages/shared/src/config/buildings.ts`):

| Building | Max | Requires | Effect | Base cost (w/c/i) | Base time | Base points |
|---|---|---|---|---|---|---|
| `HQ` | 20 | — | Unlocks construction; build time × 0.96^level | 90/80/70 | 15 m | 10 |
| `TIMBER` | 25 | — | Produces wood: `30 × 1.163^(L−1) × speed` per hour (level 0 = `5 × speed`/h) | 50/60/40 | 10 m | 3 |
| `CLAY` | 25 | — | Produces clay, same curve | 65/50/40 | 10 m | 3 |
| `IRON` | 25 | — | Produces iron, same curve | 75/65/70 | 12 m | 3 |
| `FARM` | 25 | — | Population capacity `240 × L` | 45/40/30 | 20 m | 4 |
| `WAREHOUSE` | 25 | — | Resource cap `⌊1000 × 1.2294^(L−1)⌋` per resource; level 0 = flat **500** | 60/50/40 | 15 m | 3 |
| `BARRACKS` | 20 | HQ 3 | Unlocks units by level; train time × 0.97^level | 200/170/90 | 30 m | 4 |
| `WALL` | 20 | BARRACKS 1 | Defense × (1 + 0.05·L) plus flat +20 defense per level | 50/100/20 | 60 m | 4 |
| `MARKET` | 15 | HQ 3, WAREHOUSE 2 | +2 merchants per level ([14](14-market-events-economy.md)) | 100/100/100 | 45 m | 5 |
| `ACADEMY` | 1 | HQ 20, BARRACKS 15 | Mint gold coins; train `NOBLE` | 15000/25000/10000 | 6 h | 50 |

Scaling formulas (kept verbatim from v1, full spec in [05-rules-engine.md](05-rules-engine.md)):
cost `⌊base × 1.26^(L−1)⌋`; build time `⌊base × 1.18^(L−1) × 0.96^HQ / speed⌋`; points per
level `round(basePoints × 1.2^(L−1))`, village points = Σ over all built levels. A fresh
village (HQ/TIMBER/CLAY/IRON/FARM/WAREHOUSE at 1) is exactly **26 points**.

Build queue: 2 slots free, 4 with premium (§3.13). Cancel refunds 90% of the canceled item
and repricing of dependent queued levels — v1's arithmetic, audited as unexploitable
(`../fabledocs/anticheat.md` §3.4), is kept exactly.

**Population:** each unit costs `pop` (§3.4). A village's used population counts its own
troops at home, its own troops abroad (marching or supporting), and everything in its
training queue. Support *received* counts against the **sender's** farm, not the host's.
Buildings consume no population (v1 decision, kept — FARM gates army size only). Farm
capacity is checked at queue time: you MUST NOT be able to queue an army you cannot house.

### 3.4 Units

The v1 roster, kept verbatim (`packages/shared/src/config/units.ts`):

| Unit | Role | Atk | Def inf | Def cav | Speed (min/tile) | Carry | Pop | Cost (w/c/i) | Base train | Barracks |
|---|---|---|---|---|---|---|---|---|---|---|
| `SPEAR` | Cheap line, anti-cavalry defense | 10 | 15 | 45 | 18 | 25 | 1 | 50/30/10 | 10 m | 1 |
| `SWORD` | Anti-infantry defense | 25 | 50 | 15 | 22 | 15 | 1 | 30/30/70 | 15 m | 3 |
| `AXE` | Offense core | 40 | 10 | 5 | 18 | 10 | 1 | 60/30/40 | 13 m | 5 |
| `SCOUT` | Intel; contested espionage (§3.5) | 0 | 2 | 1 | 9 | 0 | 2 | 50/50/20 | 7.5 m | 7 |
| `LIGHT_CAV` | Fast raider | 130 | 30 | 40 | 10 | 80 | 4 | 125/100/250 | 20 m | 10 |
| `NOBLE` | Conquest (§3.8) | 30 | 100 | 50 | 35 | 0 | 100 | 40000/50000/60000 | 3 h | 15 + ACADEMY 1 |

Classes: `SCOUT` and `LIGHT_CAV` are cavalry; the rest infantry. Class drives the combat
weighting (§3.7). An army travels at its **slowest** unit's speed; travel time is
`dist × slowestMinPerTile / (speed × unit_speed)`, Euclidean distance, computed by the
server only (R1).

### 3.5 The command set

| Command | Who creates | What it does |
|---|---|---|
| `ATTACK` | Player | March, battle on arrival, loot, maybe conquer. Survivors auto-`RETURN`. |
| `SUPPORT` | Player | March, join the target garrison as a foreign stack keyed by origin village. Defends with the host. |
| `SCOUT` | Player | March, contest espionage, return an intel report. |
| `RECALL` | Player | Withdraw your own support stacks from a host village → system creates `RETURN`. The host MAY also expel any foreign stack home. |
| `RETURN` | System only | Survivors, loot, expelled support, recalled armies. Not directly creatable. |

Rules (each phrased to be testable):

- The server MUST reject `ATTACK`/`SUPPORT`/`SCOUT` where origin and target are the same
  village, and any command whose target is in another world.
- The server MUST reject `ATTACK` against **any village the sending player owns**, at
  send time, with error `BAD_TARGET`. A self-attack is not a null-op: it is a
  lossless, merchant-free resource transfer (the "battle" against your own empty garrison
  costs nothing and the survivors carry loot home), which bypasses every anti-pushing
  control in [14](14-market-events-economy.md). v1 shipped this hole and closed it in the
  August 2026 hardening waves; v2 rejects it by design.
- **Mid-flight ownership flip → bounce.** If an `ATTACK` arrives at a village the attacker
  *now* owns — captured by another of their commands while this one was marching — it MUST
  bounce: the army turns around and travels home, no battle, no loot, no loyalty effect.
  The attacker receives a `SYSTEM` report of kind `attack-bounced`. Resolving the battle
  instead would loot the attacker's own village through the same-economy hole above.
  (`SUPPORT` arriving at a newly-owned village simply garrisons as own-adjacent support;
  it has no loot channel.)
- Units sent MUST exist in the origin garrison as *own* stacks at creation time; foreign
  support in your village is not yours to send.
- `ATTACK` against a village owned by another character of the same **user**, or inside
  the same active sitter link, is legal but loots nothing and scores nothing — the
  same-economy rule, specified in
  [14-market-events-economy.md](14-market-events-economy.md).
- Concurrent in-flight `ATTACK` commands per attacker→defender **player pair** are capped at
  **8** (anti fake-flood; v1 gap `../fabledocs/anticheat.md` §8.4).
- An immediate send MAY be recalled within **90 s** of launch: the army turns around,
  travels home for the same time it traveled out, and the defender's incoming row disappears.
- Scouting is **contested** in v2 (fixes v1's free-perfect-intel gap): defending `SCOUT`s
  give a chance to kill incoming scouts and deny the report; interception generates a
  defender report. Math in [05-rules-engine.md](05-rules-engine.md).

### 3.6 Scheduled sends (D8) — the flagship divergence

**The problem.** The browser genre's endgame is alarm-clock play: set an alarm for 03:00,
wake up, click within a second. On mobile this is not merely unpleasant — it is
*impossible*: iOS suspends backgrounded apps, JS timers do not fire, and push notifications
are delivered best-effort with multi-second (sometimes multi-minute) latency. A mobile game
whose skill ceiling requires second-accurate presence is a broken product. D8 is the answer:
move the precision from the player's alarm clock to the server's schedule.

**The mechanic.** A player composing a send MAY either send now or pick a **desired landing
slot** — a 100 ms grid cell (D4) — via a slot picker in the send screen.

Normative rules:

1. **Slot semantics.** The chosen landing slot `L` MUST satisfy
   `L ≥ slot(now + travel_time)` and `L ≤ now + scheduled_horizon_hours` (default 48 h).
   The server computes `launch_at = L − travel_time` and stores both. The client never
   computes either authoritatively (R1).
2. **Storage shape.** The command row (domain table: WHAT) is created immediately with
   `status = SCHEDULED`; the launch is a row in `scheduled_event` (WHEN + ORDER,
   `(kind, ref_id)` → the command), per [08-timing-engine.md](08-timing-engine.md). At
   launch the command flips to `MARCHING` and its arrival event is inserted at `resolve_at = L`.
3. **Troop reservation.** The named units are **reserved at schedule time**: they remain
   physically in the garrison and defend the village until launch, but are excluded from
   availability for any other send, recall, or scheduled send. Two scheduled sends MUST NOT
   reserve the same soldier.
4. **Reservation under fire.** If the garrison takes losses before launch, losses apply
   across reserved and unreserved stacks alike (proportional, as in battle). At launch the
   system dispatches `min(reserved, surviving)` per unit type. If nothing survives, the
   scheduled send auto-cancels and writes a `SYSTEM` report.
5. **Cap.** At most `scheduled_send_cap` (default **5**) commands in `SCHEDULED` status per
   origin village. Immediate sends are not counted against this cap.
6. **Cancellation.** A scheduled send MAY be canceled at any time before launch, free of
   cost: the reservation releases instantly, nothing marches, nothing refunds because
   nothing was spent. The defender MUST NOT ever learn it existed.
7. **Defender visibility.** A command becomes visible to the defender (village screen, war
   room, push) only at **launch**, exactly as if it had been an immediate send. Scheduling
   MUST NOT leak intent earlier, and the incoming row MUST NOT be distinguishable from an
   immediate send.
8. **Ordering.** `seq` — the within-slot tiebreak (R3) — is assigned when the command row
   is **created**: at send time for immediate sends, at schedule time for scheduled sends.
   Committing to a plan earlier wins slot ties. This is deliberate: it rewards planning,
   makes a scheduled noble train's internal order guaranteed at schedule time, and cannot
   be gamed by connection speed at either scheduling or landing.

**Why this preserves the skill game.** Wave tightness, snipes, and trains all still exist —
ten meaningful slots per second — but the contest is *who planned better*, not *who was
awake*. A defender snipes by scheduling a `SUPPORT` to land in the gap between waves; an
attacker defends the train by tightening it. The alliance ops planner
([13-alliances-and-social.md](13-alliances-and-social.md)) builds Time-on-Target directly
on this primitive.

### 3.7 Combat (summary — full spec in [05-rules-engine.md](05-rules-engine.md))

v1's battle math is kept verbatim; only the RNG source changes (D7: seeded PRNG from
`(world_seed, event_id)`, replacing predictable `Math.random()` — v1 audit §7.1).

- Attacker power splits by class; **luck**, uniform ±15%, multiplies attacker power and is
  recorded in reports (displayed rounded to whole percent).
- Defender power = Σ per-unit `(defInf × infShare + defCav × cavShare)`, × wall multiplier
  `(1 + 0.05 × wallLevel)`, + flat `20 × wallLevel`.
- **Night bonus:** if `resolve_at` falls inside the world's `night_bonus_window`, defender
  power × 2. Evaluated on the event's `resolve_at` (R6), never wall clock, so lag cannot
  move a battle across the boundary.
- **Morale** (new in v2 — the bash handicap): against a *player-owned* village, attacker
  power is multiplied by `morale = clamp(3 × defenderPoints / attackerPoints + 0.3, 0.3, 1.0)`.
  Full-strength vs peers and up; heavily damped vs far smaller players. Barbarians exempt.
- `r = atkPower / defPower`: `r ≥ 1` → attacker wins, defender loses all, attacker loses
  `(1/r)^1.5`; else attacker loses all, defender loses `r^1.5`. Zero defense → lossless win.
- Loot: `min(totalCarry, available)`, split evenly across wood/clay/iron with single-pass
  spillover; subject to the same-economy rule (§3.5).

### 3.8 Conquest

The chain, kept from v1: **ACADEMY** (HQ 20 + BARRACKS 15) → mint **gold coins**
(28000 wood / 30000 clay / 25000 iron each, instant) → each coin raises the account-wide
living-noble cap by one (`maxLivingNobles = coinsMinted`) → train `NOBLE` → attack.

- A noble surviving a **won** attack against a village the attacker does not own applies a
  uniform **20–35** loyalty hit (seeded roll, D7).
- Loyalty regenerates +1/h × speed toward 100, lazily settled.
- At loyalty **≤ 0** the village flips: loyalty resets to **25**, one surviving noble is
  consumed as governor, the previous owner's garrison is destroyed, foreign support is
  expelled home as `RETURN`s, the training queue cancels (the build queue keeps running for
  the new owner), points recompute for both players, reports fire — all in the battle's
  transaction.
- **The flipped village's own support dies with it.** Any support the captured village had
  stationed in *other* villages is destroyed in the same transaction, and its in-flight
  `SUPPORT` commands are canceled. Support ownership is derived from the origin village,
  so leaving those stacks alive would hand the conqueror recall rights over the old
  owner's troops — a theft channel v1 shipped and closed in August 2026. Troops follow
  the *player*, villages follow the conqueror; support from a lost village is lost.
- **Both sides get full receipts.** The defender MUST receive the complete `BATTLE` report
  for the capturing attack (their §3.10 asymmetric view) *in addition to* the `CONQUEST`
  notice — losing the village never costs the player the record of how. Exactly one push
  notification fires for the pair, not two.
- **Points stay truthful.** The loser's total points are re-summed from their remaining
  villages at capture time — never decremented incrementally, which drifts under
  concurrent capture and rimming.
- **Noble trains** — 2–4 noble attacks in adjacent 100 ms slots — resolve deterministically
  under R3/R4. The edge case is spec: if a second train lands after the first captures, it
  attacks a fresh 25-loyalty village its owner now owns, and does nothing.
- **Rimming:** a player losing their last village respawns near the world edge with 24 h
  protection and `rimmed_count` incremented. Losing everything is survivable; it is not
  reversible.

### 3.9 Protection systems

Three mechanisms keep the consequence spine from crushing new and small players:

**Beginner protection, with decay.**

| Phase | Duration | Rules |
|---|---|---|
| Full | `protection_hours` (72 h) or until `protection_points` (500), whichever first | Cannot be attacked or scouted; cannot attack, scout, or support **players** (barbarians fine). Closes v1's protected-scout/support gap (audit §11). |
| Decay | The following 72 h | Player acts freely. Incoming attacks on them suffer attacker power × 0.5, fading linearly to × 1.0 across the phase. |

Any `ATTACK`, `SCOUT`, or `SUPPORT` aimed at a player ends protection immediately, in
either phase — aggression forfeits the shield.

**Morale** (§3.7) is permanent structural protection for small players. **Night bonus**
(§3.2) protects sleep itself: attacking into the window costs double defense, and because
landing times are player-chosen (D8), everyone can see and plan around it. Together with
scheduled sends, these three MUST make "I slept" a survivable event — that is the design
test for all of them.

### 3.10 Reports are receipts

Every consequential resolution writes a report: `BATTLE`, `SCOUT`, `SUPPORT`, `TRADE`,
`CONQUEST`, `SYSTEM`. The principle, named for the junior reader: **reports as receipts** —
an immutable, self-contained record of what happened, written at resolution time, never
recomputed.

- Reports MUST be immutable JSON snapshots (units sent, losses, survivors, luck, wall,
  loyalty delta, loot, morale, night-bonus flag). A balance patch tomorrow MUST NOT rewrite
  yesterday's history.
- Report **asymmetry** is kept: the attacker sees everything; the defender sees what was
  sent at them but neither attacker losses nor survivors (losses reveal survivors by
  subtraction).
- Reports MUST be **shareable**: a report owner can mint an opaque share token; anyone with
  the link sees exactly the owner's view. This replaces screenshot-into-Discord and feeds
  the ops planner.
- Reports MUST be **replayable** (constraint 5): each stores its `event_id`; admin tooling
  recomputes the battle bit-for-bit from `(world_seed, event_id)` and the event log. This is
  the difference between "the game feels wrong" and an answerable support ticket.
- Reports are retained **30 days** for free accounts, then pruned by a bounded background
  sweep (retention is a product number, owned here; the sweep mechanics belong to
  [17-observability-and-operations.md](17-observability-and-operations.md)). "Report
  tooling" in §3.13 extends the archive for subscribers. Immutability holds for the full
  retention window — pruning deletes whole reports, never edits them.

### 3.11 Social, market, events

Alliances (cap 40, LEADER/OFFICER/MEMBER), chat, war room, the ops planner, moderation,
sitting, and vacation are specified in [13-alliances-and-social.md](13-alliances-and-social.md).
The market (merchants, escrowed offers, anti-pushing), world events
(`LOOT_RACE` / `BARB_HUNT` / `POINTS_SPRINT`), badges, and the macro-economy are specified
in [14-market-events-economy.md](14-market-events-economy.md). Both are product features of
this game, not add-ons: the domination endgame is an alliance mechanic, and the economy's
integrity rules are game rules. Two of those rules are important enough to state here:

- **The pushing cap covers the market too.** Direct sends between two players are capped
  per rolling 24 h (`DIRECT_SEND_DAILY_CAP`, 100,000 resources), and an accepted market
  offer counts its **net imbalance** — `|offered − asked|`, charged to the net giver →
  net receiver pair — against the *same* cap. Balanced trades cost nothing against it;
  transfers between one player's own villages are exempt. Without the offer rule, a
  lopsided 3:1 offer accepted repeatedly is an uncapped pushing channel that makes the
  send cap decorative (v1 closed exactly this in August 2026).
- **Mid-event joiners get baselines.** A player who registers or joins a world during a
  `POINTS_SPRINT` MUST get a baseline row seeded at join time, so the sprint scores their
  growth *since joining* — never their absolute points, and never a zero baseline that
  awards their whole existing account as "progress." Event start itself is transactional:
  either the event and every participant baseline exist, or none do.

### 3.12 Player-facing timing rules — published, not hidden

The timing model is a *game rule*, so it ships in-game, in help text, verbatim:

> **Time in Warband moves in 0.1-second steps.** Every arrival lands exactly on a step —
> you can pick which one when you schedule a send. When two armies land on the same step,
> **the one whose orders were given first strikes first.** Being closer to the server or
> having faster internet never changes an outcome.

The send screen MUST display the landing slot it computed; the incoming view MUST display
arrival timestamps at 0.1 s precision. Publishing the grid is what makes wave play a fair
skill (everyone knows the resolution) instead of a latency lottery. The client renders these
times against the synced server clock (D13), never the device wall clock.

### 3.13 Monetization (D15)

Convenience and cosmetics only. Server-validated store receipts; entitlements live in the
database and are re-read per request (v1's discipline, kept). No paid randomized rewards of
any kind.

**Sellable — "Warband Plus" subscription (convenience):**

| Item | What it does |
|---|---|
| Build queue ×2 | 2 → 4 build-queue slots (v1's premium hook, kept) |
| Farm lists | Saved raid templates per target, one tap per send. Each send is still one explicit tap — no loops, no auto-repeat. |
| Map filters | Overlays: alliance coloring, inactive players, distance rings, note pins |
| Report tooling | Filters, full-text search, archive beyond the free 30-day window |
| Account overview | All villages on one dashboard with queues and incomings |

**Sellable — cosmetics:** map skins, avatar frames, village banner styles. Zero gameplay
effect, testably: a cosmetic-only account and a free account MUST produce identical
outcomes from identical inputs.

**Never sellable:** resources, troops, or anything that becomes them; build/train/travel
speed-ups or instant-finish; extra `scheduled_send_cap` slots (timing power is competitive
power); protection extension; luck, loot, morale, or any combat modifier; loot boxes or
randomized bundles; world transfers. The test: *if two equally skilled players fight, money
must not pick the winner.*

### 3.14 Explicit cut list

What v2 will **not** do, and why. Cuts are decisions, not omissions.

| Cut | Why |
|---|---|
| Siege units (ram/catapult) | Not in v1 either. Building destruction adds a griefing surface and a moderation load disproportionate to launch value. Revisit post-launch with its own doc. |
| Private player-to-player messages | Every DM system is a moderation system ([13](13-alliances-and-social.md) §3.6 costs are real). Alliance chat + world chat + shareable reports cover the need at launch. |
| Player-created worlds | v1 experimented here. World settings are a balance surface and shards cost money; worlds are operator-created only. |
| Web/desktop client | One client, one input model, one perf budget (D13). The protocol (D9) keeps the door open. |
| Premium↔resource exchange (Travian-style) | Violates D15 directly. |
| In-game auto-play of any kind | No built-in farm loops or attack repeaters; conflicts with the anti-automation stance in [15-security-and-anticheat.md](15-security-and-anticheat.md). |
| Hero/paladin units, churches, watchtowers | Genre features that multiply rules-engine and balance scope; the six-unit roster is the game. |
| Account trading / transfers | Identity is an integrity anchor (D11); transfers destroy it. |

### 3.15 Non-functional requirements

Each is a named SLO with an owner doc; [17-observability-and-operations.md](17-observability-and-operations.md)
defines measurement.

| NFR | Target | Where enforced |
|---|---|---|
| Scheduling lag (`resolved_at − resolve_at`), the #1 SLI | p99 ≤ 500 ms steady state; p99.9 ≤ 2 s during operation spikes | [08](08-timing-engine.md), [17](17-observability-and-operations.md) |
| Ordering correctness | Zero out-of-order resolutions per R3/R4 — invariant-checked continuously, not sampled | [08](08-timing-engine.md), [16](16-testing-strategy.md) |
| Lag invariance | Resolver 10 min behind produces bit-identical outcomes (R6) — tested, not aspired to | [16](16-testing-strategy.md) |
| API latency | reads p95 ≤ 150 ms, mutations p95 ≤ 300 ms at 20k concurrent | [09](09-api-and-command-pipeline.md) |
| Crash-free sessions | ≥ 99.8% | [11](11-mobile-client.md) |
| Cold start | ≤ 2.5 s to interactive village screen on mid-tier Android | [11](11-mobile-client.md) |
| Reconnect resync | ≤ 2 s from socket reconnect to consistent state, via watermark | [10](10-realtime-and-notifications.md) |
| Offline behavior | App opens read-only on cached state with an explicit staleness banner; countdowns keep ticking off the monotonic clock (D13); mutations disabled — **no offline queueing of time-critical intents**, ever | [11](11-mobile-client.md) |
| Push latency | Attack warnings p95 ≤ 30 s. Push is best-effort by platform design — which is exactly why D8 exists; no mechanic may *require* timely push. | [10](10-realtime-and-notifications.md) |

## 4. Design notes

**Why keep v1's numbers wholesale.** v1's constants were themselves marked `SPEC-GAP:
chosen` — but they have since been played against. A rebuild that also rebalances is two
experiments in one codebase; when something feels wrong you cannot tell which change did it.
v2 changes the machine and freezes the game, then rebalances later through the golden-file
review gate (D14). The one deliberate rules change — contested scouting — closes an audit
finding, not a taste disagreement.

**Scheduled sends vs the rejected alternatives.** (a) *Do nothing* (v1): immediate sends
only — on mobile this hands every war to whoever tolerates alarm clocks; it also drives the
cheating market, because a bot is the only reliable 03:00 player. (b) *Coarsen time* (whole
seconds or minutes): kills wave/snipe play, which is the genre's skill expression. (c)
*Client-side scheduling* (local notifications that fire a send): fails R1, fails when iOS
suspends the app, and is indistinguishable from botting on the wire. D8 is the only option
that keeps precision *and* sleep. Its costs are real and priced in: reservation bookkeeping
in the command pipeline ([09](09-api-and-command-pipeline.md)) and a second event kind in
the timing engine ([08](08-timing-engine.md)).

**Why the tiebreak is commitment order.** Within-slot resolution by `seq` at *creation* time
means the counter to a scheduled attack is not a faster finger but a better plan. The
rejected alternative — random within-slot order — is fair but unexplainable in a report,
and violates the determinism constraint in spirit: luck should come from the luck roll,
labeled as such, not from scheduler internals.

**Why protection decays instead of cliffing.** v1's binary protection produced a cliff:
hour 71 untouchable, hour 73 farmed flat. The decay phase makes the transition a slope, and
forfeit-on-aggression removes the "immune scout/support" abuse without a special-case matrix.

**Why the cut list is in the spec.** Scope creep in this genre arrives as "small" features
(one more unit, DMs, catapults) whose real cost lands in moderation, balance, and anti-cheat.
Writing the cut and its reason makes reversal a decision with an owner, not a drift.

**v1 comparison.** The game is v1's game. Changes: scheduled sends (new), morale (new),
night bonus (new), protection decay + forfeit (new), contested scouting (changed), published
grid (new), same-economy loot rule ([14](14-market-events-economy.md), closes a HOLE),
monetization formalized under D15. Everything else in §3.3–§3.8 is v1 verbatim — including
the rules v1 itself adopted in its August 2026 hardening waves, which v2 inherits as
*live-tested* rather than new: the self-attack ban and mid-flight bounce (§3.5), the
support-dies-on-capture and defender-report-on-capture rules (§3.8), the offer
net-imbalance pushing cap and mid-sprint baselines (§3.11), and 30-day report retention
(§3.10). See [01 §5](01-v1-postmortem.md) for the full list of what those waves changed.

## 5. Common mistakes

- **Speccing behavior without numbers.** "Protection ends early if the player grows" is a
  conversation; "at 500 points" is a test. Every MUST above carries its constant.
- **Letting the client compute a time.** The send screen previews travel with shared rules,
  but the authoritative `launch_at`/`resolve_at` come back from the server. Preview and
  authority: same code, never the same call site (03 §17).
- **Treating monetization as out of scope for engineering.** "No paid speed-ups" is an
  architectural property: if entitlements can influence the rules engine, D7 purity is
  already broken. The wall is the guarantee.
- **Designing mechanics that require timely push.** Push is a courtesy, never a mechanic.
  If a design only works when the notification arrives in 5 s, it fails §3.15 and D8's
  entire premise.
- **Forgetting the defender when speccing an attacker feature.** Every send-side rule above
  has a visibility clause (§3.6.6–7). If a spec doesn't say what the other player sees, it
  isn't finished.
- **Rebalancing during the rebuild.** The golden files (D14) pin v1 behavior. A "quick
  tweak" to a constant during M1 invalidates every downstream comparison.

## 6. Exercises

1. Compute, by hand from §3.3–§3.4: the cost and duration of TIMBER 1→10 at speed 1 with
   HQ 5, and the travel time of a SPEAR+LIGHT_CAV army across 20 tiles at
   `unit_speed 1.0`. Check against `packages/shared` in the v1 repo.
2. Write the validation rule set for "schedule a send" as a list of `(condition, error code)`
   pairs from §3.6 alone. Compare with the command pipeline's intake table in
   [09-api-and-command-pipeline.md](09-api-and-command-pipeline.md) once you reach M3.
3. A defender at 900 points is attacked by a 90,000-point player at 03:30 inside the night
   window, in protection decay hour 20. Compute the total attacker-power multiplier from
   §3.7 + §3.9. State which of the three factors the attacker could have avoided and how.
4. Design the noble-train UI flow for scheduling 4 nobles into consecutive slots using only
   §3.6's rules. What guarantees their landing order? What happens if wave 2's nobles die
   defending before launch?
5. Argue for adding catapults. Then write the moderation, balance, and rules-engine work
   items it implies, and check your list against §3.14's reasoning.

## 7. Definition of done

- [ ] Every constant in §3.2–§3.9 exists in `packages/rules` config under its real name,
      with the snapshot tests of [16-testing-strategy.md](16-testing-strategy.md) pinning it.
- [ ] The v1-parity golden battles (same inputs → same outputs as v1's `resolveBattle`)
      pass, with documented waivers for morale, night bonus, and contested scouting.
- [ ] The scheduled-send rule set (§3.6.1–8) is reproduced as executable acceptance tests,
      red until M3.
- [ ] The in-game timing help text (§3.12) exists in the client copy deck.
- [ ] The cut list and never-sellable list are acknowledged in writing by whoever owns
      product — scope changes reopen this doc first (00 §4 discipline).
