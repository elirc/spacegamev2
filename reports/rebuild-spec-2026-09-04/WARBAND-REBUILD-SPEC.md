# Warband: complete rebuild specification and implementation prompt

**Prepared:** September 4, 2026

**Document type:** Product specification, technical design, acceptance contract, and reusable AI implementation prompt.

**Current task:** Documentation only. This document does not implement or migrate the application.

**Baseline:** The reviewed local Warband working tree, including the September review upgrades, on top of commit `11522fe`.

## How to use this document

Give the **entire document** to the engineer or coding agent rebuilding the game. Section 20 contains a copyable starting prompt, but that prompt depends on the detailed requirements in the rest of this document. The gameplay tables, formulas, edge cases and target architecture are included here so that the original repository is not required to begin. Repository references at the end are provenance and optional comparison material.

The objective is a faithful, recognizable recreation of this game's implemented loop, with a more reliable simulation and production foundation. It is not a space reskin, an unrelated strategy game, or a collection of mock screens.

Use these labels throughout:

- **BASELINE:** Observed behavior or values in the current implementation.
- **REBUILD REQUIREMENT:** An explicit engineering or product correction selected for this new specification.
- **OPTIONAL:** A future expansion; excluded from the initial clone unless separately selected.
- **TARGET:** A measurable engineering target to validate, not an existing benchmark or guarantee.

When this document specifies a rebuild requirement that differs from baseline behavior, the rebuild requirement wins. Do not silently import features from older proposal documents. Do not silently rebalance the game. Record every further change in a decision log and a rules-version changelog.

## Contents

1. [Product definition and scope](#1-product-definition-and-scope)
2. [Existing project assessment and design decisions](#2-existing-project-assessment-and-design-decisions)
3. [Exact baseline rules and balance tables](#3-exact-baseline-rules-and-balance-tables)
4. [Gameplay systems and edge cases](#4-gameplay-systems-and-edge-cases)
5. [Screens, interactions and visual specification](#5-screens-interactions-and-visual-specification)
6. [Recommended technology stack](#6-recommended-technology-stack)
7. [System architecture and module boundaries](#7-system-architecture-and-module-boundaries)
8. [Authoritative time, ordering and durable execution](#8-authoritative-time-ordering-and-durable-execution)
9. [Data model, constraints and accounting](#9-data-model-constraints-and-accounting)
10. [API and operation contracts](#10-api-and-operation-contracts)
11. [Authentication, authorization and abuse resistance](#11-authentication-authorization-and-abuse-resistance)
12. [Realtime, notifications and client state](#12-realtime-notifications-and-client-state)
13. [Operations, observability and deployment](#13-operations-observability-and-deployment)
14. [Test specification and acceptance scenarios](#14-test-specification-and-acceptance-scenarios)
15. [Delivery phases and completion gates](#15-delivery-phases-and-completion-gates)
16. [Optional future systems](#16-optional-future-systems)
17. [Explicit departures and decisions](#17-explicit-departures-and-decisions)
18. [Definition of complete](#18-definition-of-complete)
19. [Source map and technical references](#19-source-map-and-technical-references)
20. [Master implementation prompt](#20-master-implementation-prompt)

---

## 1. Product definition and scope

### 1.1 The game in one paragraph

Warband is a persistent, asynchronous multiplayer medieval strategy game. Each account can enter multiple independent worlds. In each world the player starts with one village, produces wood/clay/iron, upgrades buildings, recruits armies, scouts and raids barbarian settlements, trades using merchants, joins an alliance, coordinates defense, and conquers more villages using nobles and loyalty damage. Actions continue while the app is closed. The server decides every resource movement, timing result, battle and ownership change. The client presents plans, receipts, countdowns and social coordination.

### 1.2 Core experience

The recurring loop is:

> Inspect village → spend resources on growth → recruit → inspect the map → scout → raid → read a report → reinvest loot → coordinate with allies → unlock nobles → conquer → manage a larger network of villages.

The short session should be useful in roughly 1–5 minutes: check incoming attacks, fill queues, send an army, reply in alliance chat, inspect a report, or collect information for the next session. Large operations may require longer planning. Do not require keeping a phone awake for timers to run.

Player motivations are growth, tactical timing, territorial expansion, social belonging, competition and mastery of logistics. Preserve legible costs and consequences. Avoid interfaces that encourage accidental attacks, resource transfers, or spending twice after a connection problem.

### 1.3 Required platforms and assumed team

- Responsive browser application, installable as a PWA where supported.
- Native Android and iOS applications using Expo/React Native.
- Browser-based operator/admin console.
- One small product team; assume approximately 2–5 developers and a managed PostgreSQL service for planning purposes. These are design assumptions, not user-supplied staffing facts.
- Deliver a complete browser vertical slice first; native parity is still part of completion, not a permanently deferred promise.
- No dependency on a game engine, real-time 3D simulation, physics server, blockchain, or client-trusted economy.

### 1.4 Required clone scope

Accounts and recovery; explicit world selection; village switching and naming; lazy resource production; ten building types; construction queues and cancellation; six unit types; training; map and village inspection; attack/support/scout/return movements; march cancellation; support recall; deterministic battle calculation; reports; beginner protection; nobles, coins, loyalty and conquest; last-village respawn; alliances, invitations, applications, roles and chat; shared incoming-attack war room; market offers and direct shipments; merchant reservations; anti-pushing limits; rankings; three public event types; winner badges; news; onboarding quests; field guide; native notifications; account deletion; administrative operations; metrics and operational controls.

### 1.5 Explicit initial exclusions

There is no existing production purchase system to reproduce. Preserve the premium entitlement hook and its queue-slot behavior for compatibility testing, but leave purchases disabled. Scheduled launches, morale, night defense, watchtowers, siege engines, research trees, seasons, victory conditions, sitting, vacation, farm automation, achievements, daily orders and advanced diplomacy are proposals in older documents, not current clone requirements. Section 16 records them separately.

---

## 2. Existing project assessment and design decisions

### 2.1 What exists now

The current monorepo contains an Expo client, Fastify API, Prisma schema, PostgreSQL state, BullMQ/Redis timers, Socket.IO updates and a shared TypeScript rules/configuration package. It already has a substantial playable loop and tests. The September upgrade verification recorded 83 server tests, 26 mobile tests, 44 shared tests, three Chrome flows, and Android/iOS/web JavaScript exports passing. Those are **historical verification results**, not tests executed for this documentation task and not evidence of signed native builds or production capacity.

The source tree contains several generations of documentation. Some older files describe scheduled sends and a redesigned timing engine as mandatory v2 features even though the running implementation does not contain them. Some descriptions also predate the new sessions, password recovery, outbox and browser support. The new build must use the scope and decisions here rather than combining contradictory generations.

### 2.2 Preserve these strengths

- Server ownership of economic and battle outcomes.
- Small, understandable balance tables and pure battle calculations.
- Lazy production rather than a resource tick per village per second.
- Independent worlds and separate account/player identities.
- Immutable report content and explicit support ownership semantics.
- SQL transactions and constraints for economic mutations.
- A real integration-test culture, especially races and conquest edge cases.
- Read-only village projections and batched reads.
- Reconnect by fetching authoritative state.

### 2.3 Replace these sources of complexity

| Current concern | New design |
| --- | --- |
| PostgreSQL state plus a separately scheduled BullMQ copy of every timer | One durable PostgreSQL timeline for scheduled events and accepted commands |
| Some delayed handlers use processing wall time | Scheduled logical time determines effects; worker lag changes delivery latency, not game results |
| Different mutation paths acquire different sets/orders of locks | One logical world writer, fenced in PostgreSQL, is the initial authoritative execution model |
| Network retry can resemble a new intent | Durable operation IDs and idempotency keys on every mutation |
| Troop and transfer attribution inferred through currently owned villages | Explicit immutable owner/origin snapshots on armies, support, shipments and ledger entries |
| Floating resource balances and implicit rounding | Fixed-point balances, explicit remainder handling and versioned numerical rules |
| Random draws made while executing a retryable transaction | Per-event secret-derived randomness with persisted replay evidence |
| A hand-shared TypeScript rules package encourages client logic to appear authoritative | One Go rules engine; generated language-neutral contracts and optional tested preview helpers |
| A universal mobile layout has awkward desktop and browser details | A semantic DOM web UI and a native UI sharing contracts, client state logic and design tokens |
| Best-effort transient updates without a replay contract | Durable change feed, outbox, cursor-based reconnect and explicit snapshot resync |

These are architectural choices for this rebuild. Go itself does not prevent duplication, SQL races, cheating, or bad time semantics. The guarantees come from the execution model, constraints, tests and operational discipline.

---

## 3. Exact baseline rules and balance tables

### 3.1 Units, coordinates and clocks

- Resources are always ordered **wood / clay / iron** in this document.
- Coordinates are integer `(x, y)` tiles within `0 <= x,y < world.size`.
- Distance is Euclidean: `sqrt((x2-x1)^2 + (y2-y1)^2)`.
- Unit movement speed means **minutes per tile**; a larger number is slower.
- World speed multiplies production and loyalty regeneration and divides construction, training and travel durations.
- Default world: size **500**, speed **1.0**.
- Admin creation bounds: size **100–1000**; speed **0.1–10**.
- All persisted times are UTC. All game-time calculations use an explicit time argument.
- BASELINE has millisecond timestamps. Preserve millisecond timing in the initial clone. The older proposal's 100 ms timing grid is not adopted silently.
- REBUILD REQUIREMENT: minimum future duration is 1 ms after rounding; no new event may be inserted behind the world's finalized timeline. Larger minimum durations must be a rules change.

### 3.2 Fresh player village

| Property | Starting value |
| --- | --- |
| Resources | 500 wood, 500 clay, 400 iron |
| Buildings at level 1 | HQ, Timber, Clay, Iron, Farm, Warehouse |
| Other building levels | 0 |
| Points | 26 |
| Loyalty | 100 |
| Own troops | None |
| Farm capacity | 240 |
| Warehouse capacity | 1,000 per resource |
| Production at speed 1 | 30/hour for each resource |
| Coins minted | 0 |
| Construction slots | 2, or 4 with an active premium entitlement |
| Beginner protection | 72 real hours, ending earlier when player points reach 500 |

Protection is active only while both `time < protectionUntil` and `playerPoints < 500`. Reaching 500 ends protection even if time remains. A protected player cannot launch an ATTACK against another player, and another player cannot launch an ATTACK against a protected target. Barbarians remain attackable. In baseline, this restriction is specific to ATTACK; scout and support missions are not blocked by that protection rule. Check protection when the dispatch intent executes; accepting an intent with 202 has not passed that check. Preserve the baseline rule that an already dispatched attack is not cancelled by a later protection or ownership change, except for the explicit own-village bounce in §4.5. A last-village-loss respawn receives **24 real hours** of protection, rather than the initial join's 72 hours; the same 500-point cutoff applies.

### 3.3 Building catalogue

Base costs and times are for level 1 before HQ/world-speed modifiers. A requirement refers to an **already completed** building, not a queued one.

| ID / display name | Max level | Base cost W/C/I | Base seconds | Base points | Requirements |
| --- | ---: | --- | ---: | ---: | --- |
| HQ / Headquarters | 20 | 90 / 80 / 70 | 900 | 10 | None |
| TIMBER / Timber Camp | 25 | 50 / 60 / 40 | 600 | 3 | None |
| CLAY / Clay Pit | 25 | 65 / 50 / 40 | 600 | 3 | None |
| IRON / Iron Mine | 25 | 75 / 65 / 70 | 720 | 3 | None |
| FARM / Farm | 25 | 45 / 40 / 30 | 1,200 | 4 | None |
| WAREHOUSE / Warehouse | 25 | 60 / 50 / 40 | 900 | 3 | None |
| BARRACKS / Barracks | 20 | 200 / 170 / 90 | 1,800 | 4 | HQ 3 |
| WALL / Wall | 20 | 50 / 100 / 20 | 3,600 | 4 | Barracks 1 |
| MARKET / Market | 15 | 100 / 100 / 100 | 2,700 | 5 | HQ 3, Warehouse 2 |
| ACADEMY / Academy | 1 | 15,000 / 25,000 / 10,000 | 21,600 | 50 | HQ 20, Barracks 15 |

Effects: HQ accelerates construction; the three production buildings raise their matching resource output; Farm raises troop population capacity; Warehouse raises each resource cap; Barracks unlocks units and accelerates training; Wall raises defense; Market supplies merchants; Academy permits coin minting and nobles.

### 3.4 Building and economy formulas

For level `L`, world speed `S`, completed HQ level `H`, base resource cost `B`, and base construction time `T`:

```text
productionPerHour(L,S) = 5*S                                  if L = 0
                       = 30 * 1.163^(L-1) * S                 otherwise

warehouseCapacity(L)   = 500                                  if L <= 0
                       = floor(1000 * 1.2294^(L-1))           otherwise

farmCapacity(L)        = 240 * L
buildCost(B,L)         = floor(B * 1.26^(L-1))                 independently per resource
buildSeconds(T,L,H,S)  = floor(T * 1.18^(L-1) * 0.96^H / S)
pointsForLevel(B,L)    = 0                                    if L <= 0
                       = round(B * 1.2^(L-1))                 otherwise
buildingPoints(B,L)    = sum(pointsForLevel(B,k), k=1..L)
villagePoints         = sum(buildingPoints for all buildings)
playerPoints          = sum(points of villages currently owned)
```

For positive values, `round(x)` means `floor(x+0.5)`. Store these formulas and tables in a versioned rules manifest, not editable database cells mixed with player state. The server determines outcomes. Freeze rules version and relevant cost/duration inputs for already accepted actions.

REBUILD REQUIREMENT: settle resources piecewise at every production/capacity change. If Timber finishes at 12:00 and its worker runs at 12:10, production from 12:00 to 12:10 uses the upgraded rate. Do not apply the old rate until the worker happens to run. Section 8 defines the ordering that makes this possible.

Warehouse capacity applies independently to all three resources. Excess production or incoming deposits are discarded and recorded as capacity-loss sinks. Resource reads must not write new anchors. Frequent reads must not create extra production or lose fractional accrual.

### 3.5 Unit catalogue

| ID / name | Class | Attack | Def vs infantry | Def vs cavalry | Min/tile | Carry | Population | Cost W/C/I | Base train seconds | Barracks |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: |
| SPEAR / Spearman | Infantry | 10 | 15 | 45 | 18 | 25 | 1 | 50 / 30 / 10 | 600 | 1 |
| SWORD / Swordsman | Infantry | 25 | 50 | 15 | 22 | 15 | 1 | 30 / 30 / 70 | 900 | 3 |
| AXE / Axeman | Infantry | 40 | 10 | 5 | 18 | 10 | 1 | 60 / 30 / 40 | 780 | 5 |
| SCOUT / Scout | Cavalry | 0 | 2 | 1 | 9 | 0 | 2 | 50 / 50 / 20 | 450 | 7 |
| LIGHT_CAV / Light Cavalry | Cavalry | 130 | 30 | 40 | 10 | 80 | 4 | 125 / 100 / 250 | 1,200 | 10 |
| NOBLE / Nobleman | Infantry | 30 | 100 | 50 | 35 | 0 | 100 | 40,000 / 50,000 / 60,000 | 10,800 | 15 + Academy 1 |

```text
trainSeconds(base,count,barracks,S) = floor(base * count * 0.97^barracks / S)
armySpeed                          = max(minutesPerTile for positive unit counts)
travelMs                           = round(distance * armySpeed * 60,000 / S)
carry                              = sum(unitCount * carryPerUnit)
population                         = sum(unitCount * populationPerUnit)
```

Training requests contain 1–10,000 units per batch. Unit counts in a movement are nonnegative integers, each no greater than 1,000,000; at least one must be positive. Missing unit types mean zero. Reject unknown types and fractional, infinite or negative values.

### 3.6 Population accounting

A village pays population for its own troops at home, troops it has sent as stationed support, outgoing marching troops, returning troops whose home is that village, and paid training batches. A foreign support stack does not consume the host village's Farm capacity. Count each soldier exactly once as it changes location. Nobles additionally consume an account's per-world noble allowance.

Maximum training is the minimum of: resource affordability for every nonzero cost component; remaining population divided by unit population; request limit 10,000; and remaining noble allowance when applicable. The UI must show the binding constraint. Sending troops away must not release their population reservation.

### 3.7 Combat algorithm

The initial clone preserves these mechanics; it does not add morale, siege, counter-scout combat or night defense.

1. Sum attacker infantry and cavalry attack separately: `I` and `C`.
2. Set `rawAttack = I+C`. Infantry share is `I/rawAttack`, or 1 if raw attack is zero. Cavalry share is the remainder.
3. Attacker power is `rawAttack * (1+luck)`, with luck uniformly distributed between -0.15 and +0.15.
4. Defender base power is the sum, across all defending own/support units, of `count * (defInf*infantryShare + defCav*cavalryShare)`.
5. Defender power is `baseDefense * (1+0.05*wallLevel) + 20*wallLevel`.
6. With no attackers: no attack victory, no casualties, defenders unchanged. With positive attackers and defense <= 0: attack victory with no attacker losses.
7. Otherwise set `r = attackPower/defensePower`.
8. If `r >= 1`, the attacker wins: every defender dies; attacker loss fraction is `(1/r)^1.5`.
9. If `r < 1`, the defender wins: every attacker dies; defender loss fraction is `r^1.5`.
10. Per unit type, round `count * lossFraction` to the nearest integer using the positive rounding rule above. Clamp to `[0,count]`. Survivors equal starting count minus losses.

At exactly `r=1`, baseline labels this an attacker victory even though both armies can be eliminated. Preserve that result classification; zero surviving carriers means no loot, and zero surviving nobles means no loyalty hit.

Compute aggregate defender losses once, then apportion each unit type's losses across owner/support stacks by largest remainder: floor proportional shares, then distribute remaining losses by descending fractional remainder with a stable stack-ID tie break. Never round each stack independently and allow the report total to disagree with the actual casualties.

The rules engine receives explicit luck and loyalty rolls. It never calls a clock, RNG, database or network. Section 8 specifies how replayable secret-derived rolls are assigned.

### 3.8 Loot

Only a winning army's surviving units supply carry capacity. Total loot cannot exceed that capacity or the target's nonnegative available resources. Divide the candidate total into equal thirds; take up to that share of each resource. Redistribute remaining capacity in **wood, clay, iron** order into resources still available, then floor each result to a whole resource. This order is observable and must be preserved. Rounding can leave less than three capacity units unused; do not silently redistribute after flooring.

Deduct loot from the target at battle time. It becomes cargo attached to the return movement and is deposited only on arrival home. Warehouse overflow on return is a recorded loss. A return to a home that no longer belongs to the army's original player disbands the troops and loses its cargo under baseline rules.

### 3.9 Conquest constants

| Rule | Value |
| --- | --- |
| Coin mint cost | 28,000 wood / 30,000 clay / 25,000 iron |
| Mint duration | Instant at the accepted action's logical execution time |
| Living noble cap | Coins minted by that player in that world |
| Loyalty | 0–100 |
| Loyalty regeneration | 1 point/hour × world speed |
| Loyalty loss per qualifying victorious attack | Uniform integer 20–35 inclusive |
| Condition | Attacker victory and at least one surviving noble |
| Number of loyalty rolls | One per qualifying attack, not one per noble |
| Capture threshold | Loyalty after hit <= 0 |
| Loyalty after capture | 25 |
| Noble consumed | One surviving noble becomes governor and leaves the army |

Coins are a permanent capacity unlock, not a currency decremented each time a noble is recruited. Count garrisoned, marching and queued nobles against the cap. A consumed or dead noble frees living capacity. Coin count is per player/world, across all of that player's villages.

To retain baseline loyalty boundaries, credit only whole regenerated loyalty before a hit while preserving the fractional-time remainder between ordinary settlements. A hit resets the loyalty anchor to its effective time. Do not switch to fractional loyalty combat thresholds without a rules-version change.

### 3.10 Market, alliance and event constants

| System | Constant |
| --- | --- |
| Merchant capacity | 1,000 total resources per merchant |
| Merchant count | 2 × completed Market level |
| Merchant speed | 6 minutes/tile, divided by world speed |
| Merchants needed | `ceil(totalResources/1000)` for a positive shipment |
| Offer ratio | Offered total / requested total between 1/3 and 3 inclusive |
| Open offers | Maximum 10 per village |
| Transfer allowance | 100,000 per ordered player pair over a rolling 24 real hours; semantics in §4.7 |
| Alliance size | 40 players |
| Alliance creation cooldown | 7 real days per player/world |
| Leave/kick rejoin cooldown | 24 real hours |
| Invite/application expiry | 72 real hours |
| Alliance/world chat | Maximum 500 characters; default 5 messages per 10 seconds per player/channel policy |
| Movement send rate | Baseline 30 per rolling minute per player; distribute enforcement across replicas |
| Event cadence | Loot Race → Barbarian Hunt → Points Sprint, repeating |
| Automatic event lead time | 60 minutes |
| Automatic event duration | 48 hours |
| Default prize pool | 20,000 of each resource |
| Prize distribution | First/second/third: 50% / 30% / 20%, floor each resource independently |
| Event winner | Permanent badge, only when winner score is positive |
| Report retention | 30 days |

---

## 4. Gameplay systems and edge cases

### 4.1 Worlds, identity and spawning

Separate global **Account** from per-world **Player**. One account has at most one player per world. Player names are unique ignoring case within a world. Names: 3–20 characters, ASCII letters/digits/underscore with optional single internal spaces; no leading/trailing/repeated spaces. Email is normalized consistently and unique. Village names are 2–30 characters. World names are 3–40 characters.

Show open worlds before joining; never silently select an unrelated world because another device changed an account preference. A world has independent map, speed, rules version, player standings, alliances, competitions and treasury/accounting scope. No cross-world resources, troops, friendships-as-membership, or gameplay foreign keys.

Normal spawn baseline: choose a random angle around map center, at radius `12 + 3*floor(playerCount/12) + randomInteger(0,2)`, then find a nearby free in-bounds tile. A respawn uses an edge ring near `floor(size/2)-15-randomInteger(0,9)`. The current randomized search can miss free tiles; REBUILD REQUIREMENT is a bounded deterministic fallback over candidate tiles before reporting world full. Unique `(worldId,x,y)` prevents collisions; retries must not create extra players.

Generate nearby barbarians lazily in a radius-4 square around a new spawn, targeting approximately 30% occupied tiles. Baseline counts all occupied tiles when filling that target. Barbarian villages have the same six starting building types: HQ 1, others random levels 1–6. Half have 5–24 spearmen; others have none. They produce resources and defend but do not initiate attacks. Use persisted world-generation randomness so retries do not reroll existing settlements.

Lifecycle: OPEN permits joins and play; CLOSED prevents joins but existing players continue; ARCHIVED is a read-only frozen world. Archiving is a scheduled, audited transition that drains all earlier effects and preserves pending-state history. This is an explicit lifecycle clarification; baseline enum/status handling alone is not a complete end-of-world system. Operational incident pause is separate from these product statuses.

### 4.2 Construction

One sequential queue per village. Free players may hold two unfinished entries; an active premium entitlement permits four. Queue slots do not mean parallel construction. Expiring premium does not cancel paid entries; it prevents adding more until below the free limit.

Queue admission checks current ownership, world lifecycle, prerequisites, maximum level, resources and slots. Target level includes earlier queued upgrades of the same type. Costs are paid immediately on successful execution. Start time is max(action time, preceding completion). Duration uses completed HQ and frozen world/rules inputs at admission. A later HQ upgrade does not retroactively accelerate already queued work.

Cancellation preserves baseline 90% refund of the cancelled entry, subject to warehouse capacity. Later entries of the same type reduce their target level by one and refund the full price difference. Shift later work forward; do not restart an entry already in progress when cancelling something behind it. Store original paid cost and duration basis so repricing cannot use a changed rules manifest. Finish every event earlier than the cancellation before deciding whether the entry still exists.

Completion settles production up to completion time, increases the building, updates rate/capacity and point projections, updates the queue, and writes notifications in one transaction. Cancelling and completing the same entry cannot both succeed.

### 4.3 Training

One sequential batch queue per village, independent from construction. All units in a batch arrive at its completion; there is no per-unit drip delivery in baseline. Costs and population are reserved at admission. Batch size is limited, but baseline has no explicit training-entry count limit. REBUILD REQUIREMENT: cap pending batches at 100 per village to bound storage/UI and make the limit visible.

Training requires current ownership, the completed Barracks unlock, resources, population and any noble prerequisites/cap. Academy permits nobles but does not create a second training queue. Snapshot duration inputs when admitted. Existing baseline has no normal player training-cancellation control; do not invent a refund rule. Capture terminates remaining training without refund, as described below.

Tutorial bonus units must not circumvent population accounting. If its one-time reward would exceed capacity, retain an explicit pending reward and deliver when capacity permits, rather than silently overfilling or discarding it. This is a rebuild correction.

### 4.4 Movements and support

Player commands are ATTACK, SUPPORT or SCOUT. RETURN is server-created. Reject origin=target and cross-world destinations. Reject ATTACK against the player's own village. SUPPORT to another own village is allowed. SUPPORT is not alliance-exclusive in baseline. Nobles are permitted only in ATTACK. SCOUT contains only scouts. A normal ATTACK may include scouts with zero attack/carry; do not reinterpret them as a scout mission.

Remove available own troops atomically at dispatch; never allow a player to dispatch foreign support as if it were their own. Persist original owner player, population home, origin/destination, unit composition, departure, arrival, rules version and relation/ownership snapshots needed for audit. Current ownership is rechecked wherever the mechanic requires it.

ATTACK is visible to the defender immediately after dispatch, with arrival time and attacker/origin identity but not composition. If the defender opted in, expose the same restricted notice to their alliance war room. Preserve a warning before attacking an ally; the server preview returns current relation, and the UI re-confirms if the target's owner/relation changes.

Cancellation is permitted through the first 60 seconds of departure and only while outbound. A return takes the elapsed travel time, with a 1-second baseline minimum for a cancelled march. The refund is troops traveling back, not instant garrison restoration. At a cancellation timestamp that ties arrival, the arrival event wins under §8 ordering; the army is already resolved.

On SUPPORT arrival, move the same army ownership into a stationed stack. Show owner, original home, host, types and counts. Recall all or selected positive counts; requested counts above the available amount must be rejected with the current availability rather than silently changed. Recall creates a return using the slowest recalled unit. This stricter count validation is a rebuild correction to baseline clamping.

Provide a host-side expel action as an explicit usability extension: the host can send foreign support home, never steal or destroy it through that control. Record expulsion and notify both parties. Leaving/kicking an alliance automatically returns the departing player's support stationed in that former alliance's villages, matching baseline behavior.

### 4.5 Scouting, battle receipts and conquest

Baseline scouts always succeed and survive. The attacker receives a snapshot of target resources, buildings, loyalty and aggregate garrison. The defender receives a notice of who scouted them and the origin. Scouts then return. Counter-scout combat is optional, not a hidden requirement.

Battle uses the target's state at scheduled arrival, after earlier timeline effects. If the target became the attacker's own village while the army traveled, bounce the army home without battle, loot, loyalty damage or friendly casualties. If target ownership changed to another player, resolve against the new defender and record both dispatch and arrival ownership.

On capture, atomically:

1. Apply battle losses, loot and the single loyalty roll.
2. Consume one surviving noble; set loyalty to 25 and change ownership.
3. Preserve buildings and queued construction for the new owner.
4. Terminate remaining training without refund.
5. Destroy the previous owner's own garrison remaining at the captured village; return surviving foreign support to its original homes.
6. Remove support that this captured village had stationed elsewhere, and terminate its in-flight SUPPORT, preserving the baseline disband policy. Explicit ownership prevents it ever becoming the conqueror's troops.
7. Keep already outbound ATTACK/SCOUT ownership attached to the original player. Their returns disband if the original home is still lost.
8. Recompute both players' point totals and relevant ranking/event deltas.
9. Write attacker, defender and support-owner receipts plus conquest notifications. A conquest notice must not replace the defender's full authorized battle receipt.
10. If the defender has no villages left, schedule an idempotent edge respawn with fresh village resources and 24 real hours of protection. Anchor that protection to successful respawn's logical effective time. Keep the player/world identity, alliance and history. A failed spawn creates a visible `respawn_pending` condition and retry; it must not reroll or undo the victorious battle.

Reports are immutable snapshots of the event, not joins that change when players rename or villages change owner. Store an unrestricted internal battle result separately from recipient views. Attacker view contains their full composition/losses/survivors, enemy garrison at impact, power/luck, loot and loyalty/capture result. Baseline defender views hide attacker losses and survivors; enforce omission at serialization, not CSS. Supporters receive their own losses and the defended location/result without extra enemy intelligence. Scout intel is timestamped history, never a live private-state API.

### 4.6 Alliances and social play

An alliance has tag, name, description, members, roles, invites/applications, chat and a shared incoming view. Tags are 2–5 alphanumeric characters, case-insensitive unique per world. Names are 3–30 characters; description max 1,000. A player belongs to zero or one alliance per world.

| Capability | Member | Officer | Leader |
| --- | --- | --- | --- |
| Read alliance, member list, chat and opt-in war room | Yes | Yes | Yes |
| Send chat and share own incoming attacks | Yes | Yes | Yes |
| Invite/accept applications | No | Yes | Yes |
| Edit alliance name/description | No | Yes | Yes |
| Kick ordinary members | No | Yes | Yes |
| Kick officers | No | No | Yes |
| Kick leader | No | No | No |
| Promote/demote officers; transfer leadership | No | No | Yes |
| Leave | Yes | Yes | Only after transfer if others remain |

Do not let a normal leave create a leaderless alliance. The final member leaving disbands it. Account deletion of a leader promotes an officer first, then highest points, then stable player ID; if nobody remains, disband. A transfer demotes the former leader to MEMBER. Recheck authority when an operation executes, not only when an officer clicked the button.

Invitations and applications are distinct kinds with 72-hour expiry. Invite acceptance is by the invited player; application acceptance is by an officer/leader. Joining consumes the relevant request and clears conflicting requests. Enforce the 40-player cap, cooldowns and exactly-one-leader invariant transactionally, including competing requests.

Chat is plain text with newlines permitted, whitespace-only/control-character abuse rejected, and no raw HTML. Do not copy the source's small substring denylist as a complete moderation system. Provide configurable filtering, report/mute tools, operator review and audited deletion. The current server supports moderation actions; the rebuild includes a usable operator interface.

War room: show the earliest 100 known incoming attacks against members who opted into sharing, with target village, owner, coordinates, attacker identity and arrival time. Do not expose army composition. Leaving/kicking revokes live subscriptions and cached private alliance data immediately.

### 4.7 Trading, escrow and anti-pushing

The Market requires HQ 3 and Warehouse 2. Only the origin needs a Market for a direct shipment; a receiving player village does not. Direct sends may go to other players, including non-allies, or another own village. Reject a barbarian recipient and same-village sends.

Merchant availability equals completed-Market capacity minus merchants on outbound/return legs minus the sum of per-offer reservations. Each open offer reserves its own `ceil(offeredTotal/1000)` merchants; do not ceil a combined total. Posting an offer escrows offered resources immediately. Cancellation releases the merchant reservation and returns escrow, recording any overflow.

Acceptance is all-or-nothing: reserve the offered leg's already committed merchants, validate the accepting village's resources/merchants, consume the offer exactly once, and create two opposite shipments. The request is not partial acceptance. An account cannot accept an offer from the same village; baseline permits another own village with the normal logistical rules. Preserve this distinction. If capture changed the offerer's village, escrow follows that village's current ownership under baseline rules; snapshot those parties on acceptance.

Shipments deliver to the destination village's owner at delivery time, including a new conqueror. The original transfer participants used for anti-abuse accounting never change. Merchants remain attached to their home village until the empty return completes. Their return leg duration equals the outward leg; it starts at logical delivery time, not the worker's later wall time.

**Exact baseline cap interpretation:** for an ordered pair A→B over the last 24 hours, usage is `directSends(A→B) + max(0, offerLegs(A→B) - offerLegs(B→A))`. Opposite direct sends do not cancel one another. Balanced offers add zero. Own-player transfers are exempt. The current source sometimes calls this a generic net cap, but the direct-send term is not netted. Preserve this arithmetic and present it accurately.

A new direct send checks resulting usage. A lopsided offer checks the direction receiving its net imbalance against that same budget. Example: A has sent B 90,000 directly and 6,000 of positive offer imbalance; only 4,000 additional imbalance/send capacity remains. Resource types are summed at face value; there is no market-price oracle.

REBUILD REQUIREMENT: use immutable player-pair transfer ledger entries at dispatch/acceptance. Do not recalculate past transfers by joining shipment villages to their current owners. This prevents conquest, deletion or village transfers from rewriting history. Serialize conflicting pair checks through the world writer. Index the 24-hour lookup and retain its source history for longer than the enforcement window.

### 4.8 Events, rankings and rewards

Three event types:

- **Loot Race:** score actual whole resources removed as raid loot during the event. This is plundered cargo, not the amount eventually deposited at home.
- **Barbarian Hunt:** one point for each qualifying victory against a village that was barbarian at battle time.
- **Points Sprint:** nonnegative net player-point gain from the event start baseline, including current baseline conquest-related point movement; do not describe it as construction-only in UI.

The scoring interval is `[startsAt, endsAt)`. In the rebuild, eligibility uses the effect's logical scheduled time, so a delayed worker cannot change who wins. This deliberately replaces the upgraded baseline's server-applied-time sprint policy.

For players joining mid-sprint, their initial points become the baseline so the starting village grants no free score. Positive incremental scores and net sprint deltas have unique source-event IDs, preventing duplicate awards. Equal scores sort by stable player ID. Finalize once: persist score, rank, display-name snapshot, result status, prizes and badge/receipt intents. Later play, deletion, rename or a rules change cannot rewrite finished results.

Deposit prizes into a deterministically selected owned village: oldest acquired village, then village ID. This removes an unspecified database-first choice. If no village exists because respawn is pending, hold an explicit pending prize until the player owns one. State capacity losses in the receipt. Players with zero score receive no prize or badge.

Only one automatically managed scheduled/active event per world. Admin-created overlaps are allowed only when explicitly marked and tested; automatic cadence cannot create duplicates on two replicas. Show current/scheduled events and the latest three finished events, each with top ten plus the current player's rank/score; paginated standings extend that view.

Player rankings sort points descending, then stable ID. Alliance ranking is the aggregate points of current members, with deterministic ties. Paginate and define snapshot/cursor behavior when ranks change. Public profiles contain player name, points, villages, alliance and badges, never account email/session metadata.

### 4.9 Onboarding and guide

Preserve the sequential five-step reward flow, with accurate labels reflecting baseline **queue/dispatch-time** triggers:

| Step | Trigger | Reward |
| --- | --- | --- |
| 1 | Queue Timber upgrade | +200 clay |
| 2 | Queue Warehouse upgrade | +100 iron |
| 3 | Queue at least 5 spearmen in one batch | +5 spearmen, pending if population is full |
| 4 | Dispatch a scout mission to a barbarian | Report pointing to up to 3 high-point nearby barbarians |
| 5 | Dispatch an attack at a barbarian | Beginner-protection explainer report |

Each step/reward is granted at most once per player/world. Cancelling a qualifying queue does not repeat or reset the reward. Prior actions taken out of step order do not auto-complete later steps in parity mode. The guide must explain production, capacity, queues, training, march cancellation, support recall, scouting information, combat, coins versus nobles, loyalty, merchants, event timing and account recovery. Do not leave essential conquest knowledge in developer documents only.

### 4.10 Account deletion and admin behavior

Deletion requires recent authentication and an explicit consequence confirmation. Revoke account access immediately. World cleanup is a durable, idempotent operation per world: barbarianize villages, remove that player's stationed support, terminate in-flight support, anonymize public identity, clear alliance memberships/invites with succession/disband rules, and remove credentials/device registrations. Already dispatched attacks/scouts retain historical owner identity for resolution; their returns disband at a lost home. Do not delete shared reports or erase another player's battle evidence.

Because worlds are independent writers, the global deletion coordinator tracks each world's completion rather than holding a distributed transaction. A partially completed cleanup is observable and retryable while the account remains disabled.

Admins can inspect villages and timelines, ban/unban with reason, moderate names/chat, adjust resources with explicit accounting entries, create/close/archive worlds, schedule events, publish news, view queue/economy/session metrics, and inspect/retry failed operations. Every privileged mutation requires an immutable audit record in the same transaction as the mutation or its durable intent. No direct editable database grid that bypasses game invariants.

---

## 5. Screens, interactions and visual specification

### 5.1 Navigation and shared shell

Preserve six main destinations: **Village, Map, Reports, Alliance, Compete, Profile**. On phones use a bottom tab bar with complete labels and safe-area padding. On wide web screens use a persistent navigation rail and a content workspace. Village-specific subpages are Buildings, Barracks, Rally and Market. The field guide is reachable from Village and Profile. Public player/alliance views, report detail and event standings support deep links.

Always show current world and selected village where an action could depend on them. The village selector includes name, coordinates, points and incoming-attack indicator. Switching a village must clear village-specific drafts that would become unsafe, or explicitly ask to retain a draft bound to its original village. Switching worlds never silently applies the old draft to the new world.

### 5.2 Screen contract

| Screen | Required information | Required actions and states |
| --- | --- | --- |
| Login/register | Game identity, email, password, commander name, selectable open world | Validation, password visibility, submit progress, error recovery, reset link; correct keyboard/autofill behavior |
| Recovery | Generic request result, reset-code input, new password | Resend limit/expiry explanation, success, expired/used code, unavailable mail service |
| World chooser | Name, status, speed, size, start date, joined identity | Join chosen world; switch joined world; clear closed/full errors |
| Village overview | Resources/caps/rates, population, buildings, queues, garrison, movements, stationed support, onboarding | Village switch/rename, queue navigation, march/build cancellation, partial/full recall, guide |
| Buildings | Current/next level, price, construction time, prerequisites, queue occupancy | Queue once; show exact limiting reason; max-level state; cancelled-entry receipt |
| Barracks | Unit role/stats/cost, unlock, own count, population, training queue | Integer quantity, maximum feasible quantity, disabled reason, pending batch receipt |
| Map | Visible tile grid, coordinates, self/ally/enemy/barbarian identity, selected village summary | Pan, zoom, center home, coordinate jump, inspect, attack/support/scout, open public profile |
| Rally | Origin, target/relation, mission kind, own available units, travel/arrival/carry/population | Validate composition, preview, explicit ally confirmation, dispatch with durable pending state |
| Reports | Type, date, summary, read state, outcome; history retention notice | Cursor pagination, filters, open, mark read; no fake empty state on failure |
| Battle detail | Recipient-authorized unit table, losses, power/luck, loot/capacity loss, loyalty, capture | Map links, share only allowed fields, repeat action only from an appropriate attacker perspective |
| Alliance outside | Directory, public summaries, invitations, pending applications | Create, apply, accept/decline invitation; cooldown/cap explanations |
| Alliance inside | Overview, members/roles, applications/invites for authorized roles, chat, war room | Invite, approve, role changes, leadership transfer, kick, leave; current-role gating |
| Market | Merchants total/free/reserved/traveling, offers, outgoing/incoming shipments, pair budget | Post/cancel/accept offer, send resources, preview capacity and arrival; explain escrow |
| Compete | Events, timing, score definition, prizes, own score/rank, frozen results; player/alliance ranks | Switch event/ranking view, paginate, open profile and standings |
| Profile | Account identity, current-world player, points/badges/villages, joined worlds, preferences | Switch/join world, incoming sharing, notifications, sessions, guide, logout, delete account |
| World chat/news | Moderated text, time, author/public profile, announcements | Send, report, mute; safe text rendering and bounded history |
| Admin | World health, operations, users, audit, queue lag, failed events, moderation | Privileged actions with reason, before/after preview and immutable receipt |

### 5.3 Visual direction

Use a restrained medieval strategy dashboard: dark slate surfaces, clear numbers, compact but readable cards, small illustrated building/unit assets and a parchment-tinted report surface. Keep the village and army data primary. Do not turn the project into a space game because of its folder name.

Baseline color references: background `#0F172A`; surface `#1E293B`; raised surface `#273449`; border `#334155`; primary text `#E2E8F0`; secondary text `#94A3B8`; self/action blue `#2563EB`; ally green `#16A34A`; hostile red `#DC2626`; capacity warning amber `#D97706`. These are starting tokens, not a guarantee of contrast in every combination. Adjust foreground/background combinations to meet the accessibility target without changing identity.

Use a consistent spacing scale of 4/8/12/16/24/32 px. Target 14–16 px body text on phones and tabular numerals for resources/countdowns. Use a maximum reading width for forms/reports, while map and large army tables may use the wider workspace. Replace emoji-only critical controls with labeled icons; emoji can remain decorative.

Require layouts at 360, 390, 768, 1,024 and 1,440 px widths. No page-wide horizontal scrolling except explicitly labeled data tables/map areas. At 200% text size, actions remain reachable and labels do not overlap. Use at least 44×44 logical-pixel touch targets and real focus states. Target WCAG 2.2 AA for web; validate with automated checks plus keyboard and screen-reader testing. This is a product acceptance target, not a claim about the old UI.

### 5.4 Map behavior

The map is a finite tile plane with no hidden terrain pathfinding. Start with a virtualized visible viewport, not one DOM/native component for every world tile. Fetch bounded rectangular chunks and cache them by world, bounds, rules/view version and relationship epoch. A selected village gets a details panel/bottom sheet. Hover is optional; every action must work on touch and keyboard.

For the initial web client, SVG or canvas rendering is acceptable after measuring visible density; provide a synchronized accessible list of visible villages, searchable coordinate input and keyboard panning. Native may use a measured canvas solution or a bounded grid. Do not add a Skia/Pixi dependency until it improves the measured viewport case. Never let the rendering engine become the source of village identity or ownership.

Server responses contain public map information only: ID, coordinates, display name, points, owner/alliance public identity, relationship and protection indicator where intended. No enemy resources, exact garrison, private queues or session data. Selection identity survives map refresh, but actions always revalidate target context.

### 5.5 Error, pending and offline behavior

Distinguish initial loading, valid empty result, background refresh, stale cached data, permission loss, network failure, server failure and operation-pending states. A reports request failing with 503 must never display “No reports yet.” A queue mutation failing must show a contextual message without disappearing into a console log.

Economic actions have three visible states: submitting, accepted/pending, and applied/rejected. On a request timeout, keep the original idempotency key and look up the operation. Do not show an unconditional “Try again” that creates a second army. On success, show server-confirmed cost, ID and timestamps. Optimistic chat/draft changes may be reversible; resources, soldiers, ownership, prizes and queue completion are never optimistically granted.

Offline mode permits reading clearly labeled cached data and editing local drafts. It does not accept gameplay mutations offline. On reconnect or app resume: validate session, refresh clock, verify world membership, reconcile pending operations, fetch current snapshots, resume the feed and invalidate stale views. Do not rely on a background JavaScript timer firing on iOS.

---

## 6. Recommended technology stack

### 6.1 Selected stack

| Layer | Selection | Purpose and tradeoff |
| --- | --- | --- |
| Authoritative server | Go, supported stable toolchain, standard `net/http` with explicit middleware/routing | A compiled service with explicit cancellation, transactions and modest runtime packaging; adds a second language |
| Database | Managed PostgreSQL, supported stable major; PostgreSQL 18 documentation is the reference at preparation time | Primary gameplay state, intent queue, timers, accounting, outbox and audit in one transactional system |
| SQL access | pgx plus sqlc-generated query bindings | Keep locking and constraints visible while generating typed Go calls from SQL |
| Schema migrations | Versioned SQL migrations through one pinned migration tool | Reviewable DDL; separate deployment migration role; no production auto-schema sync |
| API contract | OpenAPI 3.1-compatible specification; generated Go transport types and TypeScript SDK | Language-neutral contract, checked for breaking changes and generator reproducibility |
| Web client/admin | React, TypeScript, Vite, React Router, TanStack Query, CSS design tokens | Semantic web UI and independent desktop layout; static delivery, no unnecessary SSR framework |
| Native client | Current compatible Expo SDK, React Native, Expo Router, SecureStore, notifications | Native Android/iOS lifecycle and platform integrations; separate UI implementation from web |
| Shared client package | Generated SDK, session/world state machine, operation handling, clock, formatting, design tokens | Share behavior that benefits both clients, not incompatible DOM/native widgets |
| Realtime | Standard WebSocket protocol with a documented envelope and durable replay cursor | Avoid coupling clients to an undocumented custom event surface |
| Cache/distributed throttling | Optional Redis with bounded failure behavior | Acceleration and ephemeral coordination only; never owns game timers, currency or writer authority |
| Notifications | Provider adapter for Expo/APNs/FCM as appropriate; mail provider adapter | Durable delivery intent, independent retries, no provider dependency inside game transactions |
| Observability | OpenTelemetry instrumentation, structured JSON logs, Prometheus-compatible metrics and dashboards | Follow an operation from request to authoritative execution and notification |
| Tests | Go unit/fuzz/race tests; real-Postgres integration fixtures; Vitest; Playwright; native device/emulator tests; k6 or equivalent load harness | Check the actual failure modes and platforms rather than only compilation |
| Deployment | OCI containers, managed PostgreSQL with backups/PITR, HTTPS ingress, static CDN/object storage | Three service roles, one codebase; keep Kubernetes and microservices optional until scale requires them |

Versions must be resolved, tested and pinned when implementation begins. Do not copy old package versions from this repository into a new lockfile. Use stable releases supported by the chosen Expo/React and Go/PostgreSQL combinations, not prereleases chosen for novelty.

### 6.2 Why this stack is suitable

The key workload is durable economic state transitions and scheduled interactions, not rendering millions of moving objects at 60 Hz. PostgreSQL transactions are already a good fit. The proposed change removes a second authoritative scheduling representation, makes SQL behavior explicit, and separates CPU/domain work from HTTP and provider delivery.

sqlc generates typed Go methods from SQL and supports pgx integration; that is useful here because the critical behavior is visible in statements and constraints rather than hidden in generic CRUD calls. This is a tooling capability, not an automatic correctness guarantee. [sqlc documentation](https://docs.sqlc.dev/), [pgx integration](https://docs.sqlc.dev/en/latest/guides/using-go-and-pgx.html).

Go's database interfaces support transaction-scoped operations and cancellation. Keep a complete transaction on its transaction handle; mixing pool-level calls into it breaks the intended isolation. [Go transaction guidance](https://go.dev/doc/database/execute-transactions), [database cancellation guidance](https://go.dev/doc/database/).

Vite supports a client application build suitable for static hosting. Expo supports monorepo workspaces for the native app and shared packages. Separate web/native UI is an intentional maintenance cost in exchange for native semantics on each platform. [Vite guide](https://vite.dev/guide/), [Expo monorepo guide](https://docs.expo.dev/guides/monorepos/).

### 6.3 Alternatives considered

- **Remain all TypeScript:** Fastify plus explicit SQL/Kysely, the same durable timeline, and a pure shared rules package is a credible lower-learning-cost alternative. It reduces language duplication. Go is recommended for this greenfield brief, not because TypeScript caused the original bugs. A team with no Go expertise should explicitly choose this alternative before implementation and retain the architectural guarantees.
- **Temporal for each game timer:** a durable workflow platform is useful for orchestration, but it does not by itself define ordering of two armies and a wall upgrade against shared village state. Avoid introducing an extra workflow control plane for the initial game timer volume. Revisit for long-running business workflows or operational automation after measured need. [Temporal documentation](https://docs.temporal.io/).
- **Redis/BullMQ as the primary timer schedule:** rejected here because durable intents and scheduled effects already belong in the same database transaction as gameplay state.
- **Microservices, Kafka and cross-service economy transactions:** excluded initially. Module boundaries do not require distributed transactions or a separate deployment for every feature.
- **Unity/Godot/Unreal:** unnecessary for this screen/map-driven asynchronous game. A future animated map does not require moving the economy into a game engine.

---

## 7. System architecture and module boundaries

### 7.1 Deployable shape

One modular server codebase, three independently runnable roles:

1. **API/realtime:** authenticates, serves read models and previews, accepts durable intents, exposes operation status and WebSocket sessions.
2. **World executor:** owns fenced world lanes, validates/applies commands and scheduled effects, updates projections and creates durable receipts/outbox rows.
3. **Delivery/maintenance:** sends notifications/mail, builds optional analytics projections, prunes eligible history and runs integrity checks. It does not invent economic outcomes.

All three may run locally from one command. Production can deploy the same image with a role flag or separate binaries built from the same modules. PostgreSQL is required. Redis and external delivery providers are not required for authoritative game progression.

```mermaid
flowchart LR
  Web[React browser app] --> API[Go API and realtime]
  Native[Expo iOS and Android] --> API
  Admin[Admin web console] --> API
  API --> Read[(Read models)]
  API --> Intent[(PostgreSQL command intents)]
  Intent --> Exec[Go world executor]
  Timeline[(Scheduled timeline)] --> Exec
  Exec --> State[(Gameplay state and resource ledger)]
  Exec --> Timeline
  Exec --> Outbox[(Reports, feed and delivery outbox)]
  Outbox --> API
  Outbox --> Delivery[Delivery and maintenance]
  Delivery --> Providers[Push and mail providers]
```

The database nodes in the diagram are logical tables in the same PostgreSQL system, not independent databases requiring distributed commits.

### 7.2 Module ownership

| Module | Owns | Must not do |
| --- | --- | --- |
| Identity | Accounts, sessions, credentials, recovery, device ownership | Infer active world from global account state |
| Worlds | World lifecycle, join/spawn, rules version, writer metadata | Transfer gameplay state between worlds |
| Rules | Numeric calculations, battle decision, validation helpers | Perform I/O, access wall time or draw uncontrolled randomness |
| Economy | Balances, production settlement, costs, capacity and accounting | Accept client-computed costs or write unaudited adjustments |
| Construction/recruitment | Paid queues, completion, reservations | Schedule a non-durable timer after commit |
| Armies | Composition, ownership, movement, support, recall | Derive historical owner from a mutable village relationship |
| Combat/conquest | Resolution orchestration, capture, aftermath | Change a battle on retry or expose private recipient fields |
| Alliances/social | Membership, roles, requests, chat and war-room visibility | Authorize from stale client role claims |
| Trade | Escrow, shipments, merchants, transfer-pair budget | Reconstruct past transfer parties from current ownership |
| Competitions | Eligibility, score facts, standings, finalization and prizes | Read current points to rewrite a finished competition |
| Timeline | Order, claims/fences, retries, result uniqueness and logical clock | Treat `SKIP LOCKED` as a complete ordering guarantee |
| Delivery | Outbox consumption, provider retries and receipts | Block or roll back a committed battle on provider failure |
| Operations | Audit, metrics, migrations, incident tools | Allow unreviewed direct writes around the executor |

### 7.3 Suggested new repository layout

```text
apps/web/                    browser game
apps/mobile/                 Expo native app
apps/admin/                  operator UI, shares web design system
packages/api-client/         generated TypeScript SDK
packages/client-core/        session/world/operation/clock logic
packages/design-tokens/      colors, spacing, typography, icon identifiers
contracts/openapi.yaml       normative HTTP contract
contracts/realtime/          event envelopes and schemas
rules/manifest/              versioned building/unit/world settings
rules/golden/                language-neutral expected examples
server/cmd/api/
server/cmd/executor/
server/cmd/delivery/
server/internal/<module>/
server/internal/rules/       authoritative pure Go calculations
server/db/migrations/
server/db/queries/            source SQL used by sqlc
server/db/generated/          generated bindings; never hand edited
tests/scenarios/              full-system fixture descriptions
tests/load/
deploy/                      images, local compose, environment templates
docs/decisions/
docs/runbooks/
```

Dependency direction: transport → application services → domain/rules; infrastructure implements persistence/delivery interfaces. Do not create a generic repository abstraction that hides locking or joins. Generate transport types; map them deliberately to domain types. Never let ORM/database models become the public API by automatic serialization.

---

## 8. Authoritative time, ordering and durable execution

### 8.1 Non-negotiable invariants

**T1.** Every accepted mutation has one durable operation ID and exactly one terminal outcome.

**T2.** Every future effect is durably inserted with the state change that caused it.

**T3.** Effects use logical effective time, never the worker's current wall time.

**T4.** Each world has one serialized authoritative write order. Other worlds can progress independently.

**T5.** A result, its state mutations, ledger entries and follow-on events commit atomically.

**T6.** Retrying an event reuses its rules version, inputs and random material.

**T7.** Provider/network effects occur outside authoritative database transactions.

**T8.** Reads do not mutate simulation anchors.

**T9.** A stale worker cannot commit after losing authority.

**T10.** A world never accepts a new event behind its finalized logical timeline.

### 8.2 Why one world writer initially

Villages interact through attacks, returns, trade, support, player-wide noble limits, alliance changes and event deadlines. A per-village queue without a defined cross-village protocol can still produce contradictory order and deadlocks. Start with one **logical** writer per world. It is a PostgreSQL-fenced role, not a permanent machine or a process-local mutex.

Different worlds execute concurrently. Multiple worker processes may exist, but only one may mutate a particular world at a time. Keep transactions short and perform no provider calls while holding authority. This simplifies correctness at the cost of a finite per-world write throughput. Section 13 gives provisional capacity targets; prove them early. If a single world needs more throughput, redesign ordered subshards and cross-shard interactions with a separate specification. Do not simply increase same-world worker concurrency.

### 8.3 Intake without ambiguous retry

For a mutation:

1. Authenticate the session and validate syntax, world membership and input limits.
2. Require a fresh idempotency key for a new user intent. The same intent keeps that key across all retries.
3. In a short transaction, acquire the world's intake gate, which is the same world-runtime row governing execution. Assign `acceptedAt` from database time after acquiring the gate and ensure it is no earlier than the finalized logical time. Allocate a world sequence and insert the command intent plus idempotency record.
4. Commit. The API may wait briefly for completion but must not hold the intake transaction open while waiting.
5. Return the applied response if available, otherwise 202 with operation URL. A 202 reserves a queue position, not resources or a promised successful action.

Syntactically valid intents can be rejected by the executor if preceding operations consumed resources or changed ownership. This is normal and must be visible. Limit pending intents to 20 per player and initially 5,000 per world; return a retryable overload response when full. These limits are tuning defaults, not balance mechanics.

### 8.4 One ordered timeline

Use a common timeline index for player intents and game timers, even if their detailed payloads live in separate domain tables. Each entry contains world, immutable ID, effective time, category, stable tie-break fields, rules version, status and cause ID.

Order entries by:

```text
(effective_at, category_priority, tie_time, tie_id)
```

Selected same-millisecond category priorities:

| Priority | Category | Tie order |
| ---: | --- | --- |
| 0 | World lifecycle and competition boundaries | World creation sequence, then event ID |
| 10 | Construction completions | Queue/admission sequence, then event ID |
| 20 | Training completions | Queue/admission sequence, then event ID |
| 30 | Merchant delivery/return | Original shipment departure, then event ID |
| 40 | ATTACK, SUPPORT, SCOUT and RETURN army arrivals together | Movement departure timestamp, then movement ID |
| 50 | Player/admin gameplay intents | Accepted world sequence, then operation ID |

This preserves baseline ordering among army arrivals while explicitly resolving previously ambiguous cross-category ties. Wall upgrades at the same timestamp precede battles. Army arrivals precede same-time cancellation requests. Event end at `t` excludes scoring facts at `t`, while event start at `t` includes them. Publish these rules in the guide. Do not substitute database row order or worker completion order.

No handler may create a same-time event with a key earlier than the entry it is resolving. Immediate consequences belong in its transaction or use an explicitly later causally ordered continuation. Future returns/completions have positive duration. Competition score facts are written with the originating gameplay effect; they are not delayed behind a finalization boundary.

### 8.5 Worker acquisition and fencing

`world_runtime` contains world ID, owner worker ID, lease generation/fence, lease expiry, next wake time and finalized cursor. Claim eligible world rows using a bounded query with `FOR UPDATE SKIP LOCKED`, set/renew ownership and increment the fence on takeover. Use PostgreSQL for this authority even when Redis is enabled.

Before every execution transaction, lock that world's runtime row and verify worker ID, fence and lease validity. Then load the **earliest unresolved due timeline entry for the world**. Never skip a locked earlier event and resolve a later event from the same world. `SKIP LOCKED` is appropriate for claiming independent worlds or independent delivery jobs; it is not enough to prove game ordering. PostgreSQL explicitly describes skipped locked rows as an inconsistent view suitable for queue-like uses. [PostgreSQL SELECT locking](https://www.postgresql.org/docs/current/sql-select.html).

Use one authoritative event per transaction initially. A worker can process successive transactions for up to 50 ms or 25 events before yielding to another world. Suggested starting poll interval is 50 ms, with database notification as an optional wakeup hint and polling as the recovery path. No process-memory queue contains the only copy of accepted work.

Suggested lease: 10 seconds, renewed at least every 3 seconds; transaction timeout materially below lease duration. Values are operational defaults to validate. Acquiring the world row serializes a takeover with a transaction already in progress. Recheck the fence for each next transaction; a worker waking from a long pause cannot use its old lease to continue.

### 8.6 Execution transaction

```text
BEGIN
  lock and validate world authority/fence
  select earliest due unresolved timeline entry
  verify event has no terminal result
  revalidate actor/session/account policy for a player intent
  load affected domain state using this transaction
  settle continuous quantities to entry.effective_at
  call pure rules with explicit snapshot, rules version and fixed random inputs
  write domain mutations and accounting entries
  insert immutable event_result keyed uniquely by event_id
  insert follow-on timeline entries, reports, score facts and outbox records
  mark intent/event terminal and advance world cursor
COMMIT
```

The API database role may insert validated intents and maintain identity tables, but cannot directly mutate world economic state. The executor role owns those writes. Maintenance must use authorized system intents or a documented migration mode. Role boundaries make accidental bypass harder; tests still enforce them.

Use transaction-scoped connections only. Retry known serialization/deadlock errors with a bounded policy and the same event identity/random inputs. Business rejection is a terminal operation result, not a transient retry. A database outage is an infrastructure error, not invalid credentials. Consistent lock ordering remains necessary for global identity/deletion coordination and maintenance; follow database locking guidance. [PostgreSQL explicit locking](https://www.postgresql.org/docs/current/explicit-locking.html).

### 8.7 Logical-time examples

**Delayed building:** Timber finishes at 12:00. Executor resumes at 12:10. Settle old production to 12:00, upgrade, then later actions/read projection accrue at the new rate. Do not extend the build duration by ten minutes.

**Delayed return:** Battle at 12:00 creates a 30-minute return due at 12:30. If processed at 13:00, the return is also already due and follows in order. It is not newly due at 13:30.

**Noble train:** Attack A captures at 12:00:00.100. Attack B at 12:00:00.200 now targets its own village and bounces. Running B first because its worker woke first is forbidden.

**Event deadline:** A point gain at 11:59:59.999 counts for an event ending at 12:00; one at 12:00:00.000 does not. Processing both at 12:15 produces the same final standings as processing them on time.

**Read projection:** A resource snapshot exposes `asOf`, rates, capacity, next relevant rate/capacity change and `projectionValidUntil`. The UI may project only through that valid interval. If an overdue upgrade prevents a safe projection, show “Updating world” rather than applying an obsolete rate indefinitely.

### 8.8 Replayable randomness

Generate a secret world RNG key using a cryptographic RNG. Derive per-event random bytes with HMAC-SHA-256. For the initial rules version, encode the UTF-8 fields `warband-rng-v1`, canonical world ID, rules version, canonical event ID and purpose in that order, each preceded by its unsigned 32-bit big-endian byte length; append an unsigned 64-bit big-endian counter starting at zero. Separate purpose domains for combat luck, loyalty and each independent spawning decision. Record the RNG key version on durable work before execution; rotation must retain the old key needed by pending events and replay.

Pin these mappings in the initial manifest: read the first eight digest bytes as an unsigned big-endian integer, discard its lowest 11 bits, and divide the remaining 53-bit integer by `2^53` to obtain `u` in `[0,1)`. Combat luck is `(2*u-1)*0.15`, evaluated in that order. For loyalty, use a separate purpose digest and return `20 + (firstByte & 15)`, an unbiased integer in 20–35 because there are exactly 16 outcomes. Other integer ranges use rejection sampling, with counter advancement specified in their manifest. Include encoding/digest/mapping golden vectors, not only final battle examples.

Persist the resulting per-event roll material in the internal event result; public receipts can reveal the resolved event's rolls, not the world key or future rolls. A pure replay accepts recorded rolls. Do not publish a world seed that permits prediction of future battles. Store RNG keys encrypted with a separate deployment-managed key and include key recovery in backup drills.

The distribution stays compatible with baseline, but a transaction retry can no longer redraw luck. Never use global `Math.random`, `rand()` or current time inside battle resolution.

### 8.9 Failure behavior

| Failure | Required behavior |
| --- | --- |
| API dies before intake commit | No operation accepted; retry same key safely |
| API dies after intake commit | Operation remains durable; client resolves by key/ID |
| Executor dies before commit | Transaction rolls back; another worker retries the same event |
| Executor dies after commit | Unique result prevents a second effect; outbox remains deliverable |
| Stale lease holder resumes | Fence validation rejects its next transaction |
| Redis/provider outage | Authoritative PostgreSQL progression continues; cache/throttle fallback and deliveries degrade visibly |
| PostgreSQL outage | Mutations unavailable; sessions retained; cached reads labeled stale; readiness fails |
| Poisoned economic event | Pause that world at the failing entry, alert, preserve evidence; other worlds continue |
| Poisoned notification | Retry/dead-letter that delivery; never pause simulation |
| Large backlog | Drain chronological events with admission backpressure; never fast-forward past battles |

A poison event cannot be silently skipped while claiming strict chronological simulation. Operators must repair the cause and retry, or apply an explicitly audited rules-consistent compensation/termination. This is a deliberate difference from treating every failed timer as independently skippable.

---

## 9. Data model, constraints and accounting

### 9.1 Common conventions

Use UUID identifiers or an equally collision-resistant server-generated format. Use BIGINT sequences internally and decimal strings across JSON where values could exceed JavaScript's safe-integer range. PostgreSQL timestamps are `timestamptz`; APIs use RFC 3339 UTC strings with millisecond precision. Gameplay rows carry `world_id`, including join tables and audit facts.

Use check constraints for valid ranges/statuses and foreign keys that include world where possible, e.g. `(world_id,village_id)` → `villages(world_id,id)`. A globally unique UUID alone does not prove world ownership. A resource or soldier count cannot be negative. Explicitly bound storage arithmetic. Avoid nullable-owner uniqueness traps: use a dedicated own-garrison table or an appropriate unique constraint treating nulls consistently.

### 9.2 Required logical tables

Names below are recommended logical boundaries; the implementation may combine physically equivalent tables only if constraints and acceptance tests remain explicit.

| Table/group | Required fields and purpose |
| --- | --- |
| accounts | ID, normalized email, password hash, status, timestamps, deletion state; no global active-world authority |
| sessions | ID, account, platform/device label, created/last-used/expiry/revocation, session generation |
| access_credentials / refresh_credentials | Token hashes, session, expiry, rotation family/counter, consumed/revoked state |
| recovery_requests | Account, hashed code, expiry, consumed state, mail delivery reference |
| push_devices | Unique provider token hash/encrypted token, owning session, platform, last verified timestamp |
| worlds | ID, name, size, immutable speed, lifecycle, rules version/hash, start/archive times, RNG key reference |
| world_runtime | World, writer/fence/lease, next wake, finalized ordering cursor, pause reason |
| players | Account/world unique pair, case-normalized display name, points projection, coins, protection, onboarding, respawn status |
| villages | World, unique tile, current player, acquired timestamp, name, points, resource/loyalty anchors, revision |
| buildings | World/village/type unique, completed level |
| construction_entries | Village, type, target level, paid cost, frozen duration basis, start/end, status, cause/event ID |
| training_batches | Village/player, unit/count, reserved population/cost, start/end, status, cause/event ID |
| troop_stacks | World, explicit owner player, immutable population home/origin, current host, unit/count, own/support classification |
| movements / movement_units | Kind/state, immutable owner/home, origin/target, departure/arrival, rules version, composition, cargo, result |
| alliances / alliance_memberships | World, normalized tag, name/description; player unique membership and role |
| alliance_requests | Invitation/application kind, parties, issuer, expiry and terminal state |
| chat_messages | World/channel/alliance, author snapshot, body, moderation status, created/deleted metadata |
| trade_offers | Village/current escrow owner, offered/requested amounts, merchant reservation, status and parties at acceptance |
| shipments | Immutable dispatch participants, fixed home and destination, merchant count, cargo, outbound/return timestamps/status |
| transfer_facts | Ordered player pair, world, direct-send or offer-leg kind, immutable amounts and effective dispatch time |
| competitions | World/type/interval/rules, lifecycle, prize pool, cadence identity |
| score_facts / standings | Unique source fact, competitor, delta/kind/effective time; live projection and immutable final rank/name/score |
| prize_awards / badges | Unique competition/player/place, amounts, pending/delivered state, badge grant identity |
| timeline_entries | Unified ordered index for player intents and timed events, terminal status, cause and rules version |
| operation_requests | Account/session/world, idempotency key/hash, normalized request hash, response/status and expiry |
| event_results | Unique event ID, ordering key, rules version, input/result hashes, RNG material and replay snapshot/reference |
| resource_accounts / ledger_entries | Balanced resource moves between village, escrow, cargo, production/reward sources and loss/spend sinks |
| reports / report_recipients | Immutable typed payload/view version; recipient world/player, read state and retention time |
| realtime_feed | World revision/event ID, audience scope, minimal invalidation payload, durable ordering cursor |
| delivery_outbox / attempts | Cause ID, channel/recipient, payload reference, availability, claim fence, attempts, delivery/dead-letter outcome |
| admin_audit / security_events | Actor/session, action, reason, target, before/after references, request/operation ID and timestamp |
| news / entitlements | Published content; server-controlled premium expiry with purchases initially disabled |
| account_cleanup_jobs | Account deletion coordination and per-world cleanup outcomes |

### 9.3 Essential database constraints

- Unique account email normalization; unique `(account_id,world_id)` player; unique `(world_id,normalized_player_name)`.
- Unique village tile per world; unique building type per village; bounded building/unit quantities.
- Unique membership per player/world; at most one leader per alliance via partial unique constraint. An active alliance must also have at least one member/leader, enforced at the transaction boundary with a deferred constraint trigger or equivalent validated invariant.
- Unique operation key per account/world/operation family; same key with a different normalized request hash is a conflict.
- Unique event result per timeline entry; unique competition/player prize and badge award identities.
- Unique active device-token ownership; credential hashes never serialized to clients.
- Monetary ledger facts reference immutable operation/event IDs. Resource transfers cannot cross worlds or mutate prior attribution.
- Checks for valid time intervals, positive duration, nonnegative merchant/population reservations and bounded resource amounts.
- Terminal reports/results cannot be edited through normal application roles. Retention deletion is a separately audited maintenance privilege.

### 9.4 Numeric representation and conservation

Represent resources as signed 64-bit **micro-resources**, where one displayed unit is 1,000,000 internal units. Paid costs and loot are whole resources unless the documented cancellation refund creates a fraction. Expose decimal strings in the API, never binary floats as economic truth.

Precompute each supported level/speed's rate in micro-resources per hour with an explicitly versioned rounding policy. When settling an interval, carry the division remainder so splitting one elapsed interval into many mutations produces the same final balance. Clamp at warehouse capacity and record overflow. Use checked wide intermediates or arbitrary-precision integer arithmetic for `rate * elapsed` to prevent overflow before division.

Preserve baseline whole-number cost/point/time tables through checked golden outputs. Mathematical curve generation should use a consistent decimal/rational implementation; if it differs from a legacy floating-point boundary, retain the checked baseline table entry or document a rules-version change. Never let Go and TypeScript independently guess rounding.

Every resource movement is balanced per resource between explicit accounts: production source → village, village → construction/training sink, village → offer escrow, escrow/village → shipment cargo, defeated village → army loot cargo, cargo → destination village, and excess → overflow sink. Admin grants and tutorial/event rewards have named sources. No unexplained negative or positive delta is acceptable.

Troops use a corresponding conservation model: recruitment/reward source → home → movement → support/return → home, with explicit battle/destruction/governor sinks. A full double-entry troop ledger is optional if immutable transition facts and invariant queries prove the same conservation, but “the count looks right” is insufficient.

### 9.5 Index and query requirements

Index timeline due work by `(world_id,status,effective_at,priority,tie_time,tie_id)` with an appropriate pending partial index. Index operation lookup by actor/world/key and operation ID. Index movements by target/time/status, owner/status and home/status. Index reports by recipient/time/ID, chat by channel/time/ID, map by world/coordinates, player/alliance ranking sort keys, transfer facts by world/player pair/time, and outbox by status/available time.

Village list queries must batch resources/buildings/queues/army aggregates. Set a test budget of at most 12 database round trips for a player's list of up to 50 villages; avoid one query per village or stack. Paginate larger collections. Point/ranking projections update transactionally or use a visible projection watermark. A read replica must not be used for immediate post-mutation reads without a revision-aware consistency policy.

Introduce date partitioning for high-volume immutable results/feed/ledger only when measured volumes justify it. Partition cleanup must not remove inputs still needed by pending events, a live scoring window, transfer caps, unreconciled deliveries or an active incident hold.

---

## 10. API and operation contracts

### 10.1 Contract conventions

Write OpenAPI before implementing handlers. Specify request/response schemas, authentication, errors, examples, pagination, revision fields, idempotency behavior and limits. Use a supported OpenAPI 3.1 dialect compatible with the selected generators; validate both generators in phase 1 rather than assuming every JSON Schema feature works in every tool. OpenAPI provides a language-neutral HTTP interface description. [OpenAPI specification](https://spec.openapis.org/oas/v3.1.1.html).

Prefix endpoints with `/v1`. Every gameplay path includes `/worlds/{worldId}`. Never accept a player ID from the client as proof of the acting player: resolve it from authenticated account membership. IDs in the body must belong to the path world. Authorization errors may use 404 for private foreign entities to avoid disclosing them.

Successful snapshots include `serverTime`, `worldRevision`, `rulesVersion` and relevant entity revisions. Times are UTC RFC 3339 strings with milliseconds. Resource balances/rates use decimal strings. Public integer bounds that fit JavaScript exactly may use JSON integers. IDs and large sequences are strings. Do not serialize Infinity or NaN; an undefended battle ratio is null with an explicit `UNDEFENDED` reason.

Use explicit pagination: opaque cursor, page size default 25/max 100, stable sort plus ID, `nextCursor`, and a snapshot/version policy. Mutable rankings either retain a short-lived snapshot or clearly return a new snapshot token; avoid silently duplicating/skipping rows while claiming a fixed rank page.

### 10.2 Endpoint inventory

For compactness, `W` below means `/v1/worlds/{worldId}`. This inventory specifies capabilities; consistent minor naming refinements are acceptable if documented in OpenAPI.

| Method/path | Contract |
| --- | --- |
| POST `/v1/auth/register` | Create account; selected-world join is a tracked world operation; return onboarding/session state |
| POST `/v1/auth/login` | Authenticate and establish browser/native session, return joined-world identities |
| POST `/v1/auth/refresh` | Native credential rotation with retry-safe request identity |
| POST `/v1/auth/logout` | Revoke current session or all sessions; idempotent |
| POST `/v1/auth/recovery` | Generic recovery request, rate limits and provider-independent result |
| POST `/v1/auth/reset-password` | Consume reset credential once, change password and revoke sessions |
| GET `/v1/account` | Account-safe profile, sessions/preferences summary |
| GET/DELETE `/v1/account/sessions[/{sessionId}]` | List own devices/sessions; revoke selected session |
| DELETE `/v1/account` | Begin confirmed account cleanup with operation status |
| PUT/DELETE `/v1/account/push-devices/{installationId}` | Register/remove current session's provider token |
| GET `/v1/worlds` | Joined/open world summaries and lifecycle |
| POST `W/join` | Create exactly one player/village for the account in the selected world |
| GET `W/me` | Player identity, points, alliance role, protection, tutorial, entitlements |
| PATCH `W/me/preferences` | Incoming sharing and world-specific settings |
| GET `W/villages` | Batched own-village overview; bounded/pageable |
| GET/PATCH `W/villages/{id}` | Authorized detailed snapshot / rename intent |
| GET `W/villages/{id}/build-options` | Authoritative next levels, costs, times and disabled reasons |
| POST `W/villages/{id}/construction` | Queue building upgrade |
| DELETE `W/construction/{entryId}` | Cancel/reprice queue using confirmed operation |
| GET `W/villages/{id}/recruitment-options` | Unit unlocks, costs, max feasible count, queues |
| POST `W/villages/{id}/training` | Queue one unit batch |
| POST `W/villages/{id}/coins` | Mint one coin with exact cost and resulting cap |
| GET `W/map` | Bounded public viewport/coordinate search |
| POST `W/movement-previews` | Validate target/composition; return relation, timing, carry and warnings; no reservation |
| POST `W/movements` | Dispatch ATTACK/SUPPORT/SCOUT |
| POST `W/movements/{id}/cancel` | Cancel within deadline; return reversal movement identity |
| POST `W/support/recall` | Recall specified home/host stack counts or all |
| POST `W/support/expel` | Host-authorized return of foreign support |
| GET `W/reports` | Recipient-scoped receipt summaries, filters and cursor |
| GET `W/reports/{id}` | Recipient-authorized immutable payload |
| PATCH `W/reports/{id}/read` | Idempotent per-recipient read state |
| GET/POST `W/alliances` | Public directory / create alliance |
| GET/PATCH `W/alliances/{id}` | Public/private authorized detail / metadata update |
| POST `W/alliances/{id}/invitations` | Officer invite by player ID/name resolution |
| POST `W/alliances/{id}/applications` | Apply as eligible unaffiliated player |
| GET `W/alliance-requests` | Own invitations and authorized incoming applications |
| POST `W/alliance-requests/{id}/accept` or `/decline` | Role/kind/expiry-aware transition |
| PATCH/DELETE `W/alliances/{id}/members/{playerId}` | Role/leadership change or kick |
| POST `W/alliances/{id}/leave` | Enforce transfer/disband/cooldown/support rules |
| GET/POST `W/alliances/{id}/messages` | Cursor chat and rate-limited plain text |
| DELETE `W/alliances/{id}/messages/{messageId}` | Authorized moderation |
| GET `W/alliances/{id}/war-room` | Opt-in restricted incoming view |
| GET `W/villages/{id}/market` | Merchants, reservations, own offers and shipment states |
| GET/POST `W/market/offers` | Public offer list / escrowed offer creation with origin |
| POST `W/market/offers/{id}/accept` | Atomic two-leg exchange |
| DELETE `W/market/offers/{id}` | Release escrow/reservations |
| POST `W/shipments` | Direct resource send |
| GET `W/transfer-allowance?toPlayerId=...` | Current pair usage, remaining allowance and explanation |
| GET `W/competitions` | Scheduled/current/recent events and own standing |
| GET `W/competitions/{id}/standings` | Paginated live/final ranking snapshot |
| GET `W/rankings` | Player or alliance ranking with snapshot cursor |
| GET `W/players/{id}` | Public player profile |
| GET/POST `W/chat` | World chat |
| GET `/v1/news` | Published news cards; world filter if applicable |
| GET `/v1/operations/{id}` | Only the owning account or authorized operator can inspect an operation |
| POST `/v1/operation-lookups` | Resolve uncertain response by world, operation family and idempotency key |
| GET `/v1/time` | Millisecond server time for clock synchronization |
| POST `/v1/realtime/tickets` | Single-use short-lived authenticated connection ticket |
| GET `/health/live`, `/health/ready` | Process liveness and dependency/service readiness, without secret details |
| `/v1/admin/...` | Bans, inspection, adjustments, worlds, events, news, moderation, audits and failed-operation controls |

Browser world switching is a client context change plus a membership/snapshot fetch; it does not mutate a global active-world pointer. A preference may remember the last chosen world per installation without becoming authorization state.

### 10.3 Durable mutation response example

Illustrative contract, not implementation code:

```http
POST /v1/worlds/{worldId}/movements
Idempotency-Key: <random key retained for this intent>
Content-Type: application/json

{
  "originVillageId": "<id>",
  "targetVillageId": "<id>",
  "kind": "ATTACK",
  "units": {"SPEAR": 20, "AXE": 10},
  "previewRevision": "<optional revision>",
  "confirmedWarnings": ["ALLY_TARGET"]
}
```

```json
{
  "operationId": "<id>",
  "status": "PENDING",
  "acceptedAt": "2026-09-04T12:00:00.000Z",
  "worldId": "<id>",
  "statusUrl": "/v1/operations/<id>"
}
```

When applied, operation status includes `result.movementId`, authoritative `departedAt/arrivesAt`, relevant revisions and a compact receipt. When rejected, it contains the same operation ID plus the business error. Requests with the same key and same normalized payload return the original operation/outcome. A different payload under the same key returns `IDEMPOTENCY_CONFLICT`. Idempotency scope includes account, world and operation family so keys cannot cross-authorize another user.

Persist key records for at least 7 days; operation outcomes/history retain at least 30 days, subject to privacy policy. Clients must not blindly resubmit an unresolved old intent after the key's retention window. Show an explicit status reconciliation/help path instead.

Preview expiry or revision mismatch does not allow stale friendly-fire approval. The server returns `CONFIRMATION_REQUIRED` with current public warning details if the actual relationship/ownership differs materially. The UI refreshes the preview and asks again. Confirmation never bypasses protection or ownership rules.

### 10.4 Error taxonomy

Use a stable envelope:

```json
{
  "error": {
    "code": "INSUFFICIENT_RESOURCES",
    "message": "Not enough iron for this batch.",
    "retryable": false,
    "fieldErrors": {},
    "details": {"missingIron": "120.000000"}
  },
  "requestId": "<id>",
  "operationId": "<id or null>",
  "serverTime": "2026-09-04T12:00:00.000Z"
}
```

Required codes: validation failed; unauthorized; forbidden/not found; account disabled; world closed/full/paused; session/world changed; insufficient resources/units; farm full; noble cap; queue full; maximum level; unmet prerequisite; too late; already resolved; target/self/protection violation; confirmation required; no merchants; trade ratio invalid; pushing cap; alliance full/cooldown/transfer required; rate limited; idempotency conflict; service unavailable; operation pending; internal error.

Use 401 for invalid/revoked authentication, 403 for authority failures where disclosure is appropriate, 404 for absent/inaccessible resources, 409 for state/idempotency conflicts, 422 for semantically invalid input if chosen consistently, 429 for throttling, and 503 for infrastructure unavailability. Business rejection of an asynchronously accepted operation is represented in its terminal result. A bodyless request must not falsely declare a JSON body, and 204 responses must not be parsed as JSON.

---

## 11. Authentication, authorization and abuse resistance

### 11.1 Session design

REBUILD REQUIREMENT: use server-managed opaque sessions/credentials rather than requiring self-contained JWTs for this first-party application. The current server already consults PostgreSQL for authorization, so opaque credentials simplify revocation and remove a publicly guessable signing-secret failure mode. This is a selected alternative, not a claim that JWT is inherently unsafe.

Generate tokens with at least 256 bits of cryptographic randomness. Store a keyed or cryptographic hash, not the bearer value. Passwords use a maintained Argon2id implementation with deployment-benchmarked parameters and per-password salt. Do not invent cryptography. Use generic authentication/recovery responses and avoid logging secrets.

Browser session: Secure, HttpOnly, SameSite cookie over HTTPS, with an appropriate `__Host-` cookie configuration. Validate Origin and implement CSRF protection for state changes, including sensitive session endpoints. Keep browser refresh/bearer credentials out of JavaScript-readable persistent storage. Native: short-lived opaque access credential, rotating refresh credential and session identifier stored with platform-secure facilities; never ordinary unencrypted app preferences.

Session metadata exposes user-visible device label and last use. Logout removes that session's device registrations; logout everywhere/password reset/ban/deletion revoke all applicable sessions. Do not unlink another account's device registration because an old logout response arrived late. Unique token ownership transfers atomically to the current authorized session.

Cookie controls and explicit session expiry/renewal/revocation follow established session-management guidance. Exact product durations below are this specification's defaults, not a quotation from that guidance. [OWASP session management](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html).

Defaults: native access lifetime 15 minutes, refresh/session absolute lifetime 30 days, browser absolute lifetime 30 days and inactivity expiry 7 days. Require recent authentication for password/email changes, account deletion and session-management operations. Admin login additionally requires MFA before production operation.

### 11.2 Refresh and client isolation

Single-flight refresh is scoped to the current session generation. Only that generation can accept new credentials or react to its rejection. Logout and account replacement increment generation immediately and clear caches, drafts, sockets and device associations. Late results from account A cannot sign A back in, overwrite account B, or log B out. World switching does not invalidate a legitimate in-flight credential rotation for the same account/session.

Native refresh requests include a stable refresh-attempt ID reused after a transport failure. Rotation consumes the old credential once and can return the same encrypted, briefly retained result for the same attempt. A different attempt using a consumed token must not mint another family. Define a short replay-result retention window, e.g. 30 seconds, and test lost-response behavior. Do not implement unlimited reuse of an old refresh token. Expiry of the retry window may require sign-in if the client lost the replacement; display that honestly.

Database/service failures preserve credentials and produce an infrastructure error. Revoked/expired credentials produce an authentication error. Serialize native storage writes and guard hydration against login/logout races. Browser tabs retain independent world context while sharing the account cookie; changing accounts in one tab must broadcast session invalidation to the others without exposing credentials.

### 11.3 Recovery and credentials

Recovery code: at least 256 random bits, hashed at rest, expires after 30 minutes, single use, generic request response, per-account and per-network throttling. Reset atomically changes the password, consumes all outstanding codes and revokes sessions. Provider delivery is an outbox job with a deadline/retry policy. Unconfigured delivery must be explicit in development/staging; a production release gate verifies actual mail.

Email verification is an explicit rebuild addition before public competitive launch. Allow a bounded tutorial experience while unverified if desired, but gate player-to-player resource transfers, alliance chat and ranked PvP according to a published policy. The first implementation must choose and test one policy; default here is those competitive/social actions require verification, while barbarian/tutorial play is available. Existing verified status cannot be asserted by a client field.

### 11.4 Authority and abuse checks

Validate account status, world membership, entity world, current ownership, alliance role and action-specific constraints at authoritative execution. Realtime authentication does not grant permanent authorization to an alliance. Private read endpoints follow the same membership rules. Include cross-world guessed-ID tests for every route family.

Distributed limits cover account/IP login attempts, account creation, recovery, chat, movement sending, viewport scanning, WebSocket connections and pending-intent counts. Respect trusted proxy configuration rather than blindly trusting forwarded headers. Set maximum request size, query radius, page size and unit/resource amounts. Database-backed limits or bounded local fallback must prevent Redis loss from turning password guessing into an unlimited endpoint.

Anti-abuse facts include unusual transfer patterns, repeated beneficiary pairs, account creation bursts, identical automation cadence, high-volume map scraping and suspicious score farming. Generate reviewable signals; do not automatically ban solely because several players share a household IP. More sophisticated detection is a future tuning task, not an excuse to omit hard economic constraints.

Never expose unrevealed enemy composition, raw session/device tokens, recovery codes, internal RNG keys, admin audit secrets or complete internal battle inputs through an accidental serializer. Redact authorization/cookies/credential bodies in logs and traces. Apply a restrictive content policy to the web client and serve user-generated content as text.

---

## 12. Realtime, notifications and client state

### 12.1 Realtime contract

Realtime transports **change notices**, not authoritative commands. A player action still uses the durable HTTP operation pipeline. Connect over WSS with a single-use ticket obtained through authenticated HTTPS. Send the ticket in the first authenticated protocol frame, not a query parameter likely to be logged. Close unauthenticated connections after a short deadline. Tickets expire after 60 seconds and are consumed once. Validate browser Origin.

Envelope fields: `eventId`, `worldId`, `worldRevision`, `type`, `occurredAt`, `entityIds`, `resyncRequired`, and a small versioned payload. Required notices cover operation completion, village/queue/resource changes, incoming/resolved/returned armies, support, reports, market/merchant state, alliance membership/role/application/chat changes, competitions, world lifecycle and session revocation.

Use a durable world change feed written in the authoritative transaction. The gateway filters authorized player/alliance/world audiences. A global world cursor may have gaps after filtering; send an explicit cursor checkpoint without exposing hidden event payloads. A membership change revokes private subscriptions and issues a cache-reset notice. Old alliance messages may not be replayed to a currently unauthorized member.

On reconnect, send the last acknowledged world cursor. Replay retained authorized notices or reply `RESYNC_REQUIRED` with a snapshot revision. Retain the feed at least 24 hours by default. Database NOTIFY or Redis pub/sub may wake gateway processes, but loss of either is repaired by reading the durable feed. Every gateway instance must have a catch-up path; a delivery job consumed by only one instance is not broadcast fanout by itself.

### 12.2 Client cache and clock

Cache keys include authenticated session generation, world, entity and query arguments. Drafts are bound to their account/world/origin. Never carry another account's private query cache through a re-login. Maintain one operation registry per session for pending/uncertain mutations.

A millisecond `/v1/time` response supports several low-RTT samples. Anchor the best recent estimate to a monotonic client timer; wall-clock changes do not jump countdowns. Estimate uncertainty and resample on resume/network changes. Server timestamps remain authoritative. Reaching zero changes the label to “Resolving…” until a confirmed event/snapshot arrives; it does not grant units or resources locally.

Use targeted invalidation for normal updates, plus a complete current-world refresh after feed gaps or long suspension. Reconnect must refresh market merchants, standings, invites/applications and current role, not only villages. Query failure preserves visible stale data with a clear timestamp/banner; it never converts an unavailable collection into a valid empty array.

### 12.3 Push and mail delivery

Write delivery intent transactionally with the event/report. Delivery workers claim independent jobs with their own lease, attempt count, deadline and next-attempt time. Network calls occur outside the game transaction and outside a long database lock. Mark the delivery outcome only if the claim/fence still matches. Reclaims may duplicate provider submissions, so use provider idempotency/deduplication where available and avoid claiming exactly-once human notification.

Group repeated incoming-attack notices per player/world/notification class, with a baseline 30-second quiet window and a useful count/next-arrival summary. Store grouping state durably or in a shared store, not an instance-only map. Report creation is never suppressed by push throttling. Include world ID and authorized navigation IDs; resolve identity and current membership before opening a notification target.

Process provider tickets/receipts, remove invalid device registrations, retry transient failures with backoff, and dead-letter permanent failures for inspection. Test multi-device accounts and shared devices. Push and email are not guaranteed to arrive at an exact time and cannot be game mechanics. In-app reports are the durable player receipt.

---

## 13. Operations, observability and deployment

### 13.1 Initial deployment and capacity assumptions

Start in one region with PostgreSQL primary and managed backups/PITR. API and delivery roles may have multiple replicas. Executor replicas distribute distinct world lanes with database fencing. Serve static web/admin assets over a CDN or equivalent HTTPS host. Keep production, staging and local/test databases separate. Avoid an orchestration platform that is more complicated than the game at this stage.

Provisional **load-test profile**, to validate early on a documented reference environment (for example 4 vCPU API/executor capacity and 8 vCPU PostgreSQL, with memory/storage/network recorded):

- 10,000 registered players in a world; up to 1,000 simultaneously connected/read-active players.
- 50 authoritative mutations/effects per second sustained in a world, with a mixed workload rather than only empty operations.
- A burst of 1,000 due events across villages and a separate same-target battle-wave fixture.
- At least three worlds active concurrently to prove a stuck/busy world does not starve others.
- At least 1,000,000 historical event/ledger rows and representative live queue depth for index/retention tests.

These are acceptance targets to measure, not claims that one world lane or a specific cloud plan already meets them. If they fail, optimize measured SQL/projection costs, revise explicit world population/admission limits, or design a proven subshard protocol before advertising greater capacity.

### 13.2 Service objectives

Suggested initial targets under the agreed normal load profile:

| Indicator | Target |
| --- | --- |
| Read API latency excluding network | p95 < 250 ms; p99 < 750 ms |
| Durable operation acceptance | p95 < 200 ms; returns pending cleanly when application takes longer |
| Operation completion excluding intentionally future timers | p95 < 500 ms; p99 < 2 seconds |
| Scheduling lag under normal load | p95 < 250 ms; p99 < 1 second |
| 1,000-event burst | Drain within 10 seconds without order/outcome violations; measure hot-target case separately |
| Worker failover after kill | Resume within 15 seconds; no duplicate committed outcome |
| Read availability | Initial monthly target 99.9%, measured with a defined exclusion policy |
| Backup objectives | Target RPO <= 5 minutes, RTO <= 60 minutes, proven by restore drill |
| Map interaction | Smooth on a documented midrange phone; measure frame/render time with representative visible density |

Availability is not the same as timeline health. A process can return health 200 while a world is paused. `/health/ready` distinguishes required PostgreSQL connectivity from optional provider/cache degradation. Operator dashboards expose per-world executor lag and pause state.

### 13.3 Telemetry and audit

Correlate request ID → operation ID → timeline event ID → result → outbox delivery. Log structured events with duration and error classification. Instrument HTTP, database, executor and delivery paths using supported OpenTelemetry components. [OpenTelemetry Go documentation](https://opentelemetry.io/docs/languages/go/).

Required metrics: request rates/latencies/statuses; pending intents; oldest pending age; per-world scheduling lag and backlog; executor ownership/fence changes; duplicate-result prevention; retries and transaction aborts; query/pool wait; ledger imbalance count; negative/over-cap reservation anomalies; orphan support; inconsistent player points; leader/member-count violations; transfer-budget failures; outbox lag/attempts/dead letters; reset-mail failures; push invalidations; authentication/recovery throttles; active sockets and resync rates.

Alerts distinguish action from information: stalled world or conservation violation pages an operator; temporary provider delivery retries create a lower-urgency alert unless age/error volume exceeds a threshold. Do not put player IDs as unbounded metric labels. Keep detailed identities in access-controlled traces/logs.

Minimal product analytics: registration → world join → first build → first train → first scout → first raid → first report read → alliance join → first support/trade → first conquest; day-1/day-7 return, session frequency, queue idle time, churn after village loss, economy source/sink totals and event participation. Collect only data needed for defined analysis; no credentials, chat bodies or private battle payloads in a third-party analytics event.

### 13.4 Retention and recovery

Default player reports: 30 days. Resolved movement history: at least 7 days. Transfer facts: at least 7 days, always longer than the 24-hour cap window. Chat and privileged audit: 90 days initially. Realtime feed: 24 hours. Operation outcome: 30 days; idempotency record: at least 7 days. Raw detailed replay/ledger retention: 90 days initially, with aggregate economy history retained longer as storage policy permits. Security/privacy retention is an explicit product/operations policy to review before launch, not an assumed legal entitlement.

No cleanup removes active queues, unfinished competitions' facts, pending rewards, unresolved account cleanup, necessary replay data under incident hold, or undelivered outbox work. Run bounded batches or partition removal based on measured table sizes, with a dry-run/visibility mode.

Back up database, rules manifests, migration history and RNG/decryption key material according to separate access controls. Restore into an isolated environment with delivery disabled, compare world cursors and integrity checks, then enable execution and finally notifications. A replay drill must not send duplicate real emails or pushes.

### 13.5 Release process

Build pinned dependencies and reproducible generated code. Run migrations as a separate release job with backup/preflight and expand/contract compatibility. Deploy API compatible with current and previous client contract versions; native app-store rollout is not instantaneous. Existing events retain their original rules version and executable rules implementation until complete and beyond replay retention.

Stop claiming new work on shutdown, finish or roll back the current transaction within a bounded drain window, then release authority/close connections. A new executor cannot overlap authoritative writes under an old fence. Rollback plans must cover schema compatibility, not just a previous image tag.

Required runbooks: database outage; executor lost/stalled; poison event; rollback; corrupted/imbalanced economy fact; cache outage; notification backlog; leaked credential; failed migration; full world/spawn failure; stuck account cleanup; event finalization failure; restore drill; incident pause/resume. Operational pause stops gameplay progression with a visible notice; accepting new intents while paused must be explicitly disabled or bounded according to the incident policy.

---

## 14. Test specification and acceptance scenarios

### 14.1 Test layers

1. Pure rule unit tests and golden fixtures, independent of any server or database.
2. Property/fuzz tests for resource, troop, casualty, timing and serialization invariants.
3. SQL integration tests against real PostgreSQL, exercising constraints, transactions and retries.
4. Executor scenario tests with an injected logical clock and fixed random material.
5. API contract/security tests against the normal transport and operation pipeline.
6. Web end-to-end tests against exported/production-mode assets and real test services.
7. Android emulator and iOS simulator/device flows, plus physical device notification/lifecycle checks.
8. Load, failure injection, worker takeover and backup/recovery tests.

No required integration suite silently skips when its service is unavailable. CI must fail with an infrastructure error. Test fixtures may directly seed a disposable database, but assertions must exercise actual application paths; production must not expose seed/admin-bypass endpoints. Record deterministic seeds and failing operations for reproducibility.

### 14.2 Small golden examples

These examples supplement, not replace, complete level and battle fixtures. Use world speed 1 unless stated.

| ID | Inputs | Expected |
| --- | --- | --- |
| G01 | Six starting level-1 buildings | 26 village points |
| G02 | Timber target level 2 | Cost 63 wood / 75 clay / 50 iron |
| G03 | Timber level 2, HQ 1 | `floor(600*1.18*0.96)=679` seconds |
| G04 | Production level 0 / level 1 | 5/hour / 30/hour |
| G05 | Warehouse level 0 / 1 / 2 | 500 / 1,000 / 1,229 per resource |
| G06 | Farm 3 | 720 population |
| G07 | Five spearmen, Barracks 1 | Cost 250/150/50; population 5; training 2,910 seconds |
| G08 | Distance from (0,0) to (3,4), spear speed | 5 tiles; 5,400,000 ms at speed 1; 2,700,000 ms at speed 2 |
| G09 | 100 axes vs 100 spears, wall 0, luck 0 | Power 4,000 vs 1,500; attacker wins; 23 axes lost, 77 survive; all 100 spears lost |
| G10 | 100 spears vs 100 swords, wall 0, luck 0 | Power 1,000 vs 5,000; defender wins; all attackers lost; 9 swords lost, 91 survive |
| G11 | 10 spears vs 10 axes, wall 0, luck 0 | Ratio 1; attacker-win flag true; both sides eliminated; no loot/conquest |
| G12 | Carry 300, resources 5/1,000/1,000 | Loot 5/195/100 after W→C→I redistribution |
| G13 | Loyalty 25, hit 25, victorious army with 1 surviving noble | Capture; loyalty 25; one noble consumed |
| G14 | Loyalty 25, hit 25, zero surviving nobles | No loyalty hit or capture |
| G15 | Market 3; open offer totals 1,001 and 1 | 6 total merchants; 3 reserved; 3 otherwise available |
| G16 | Prize pool 20,000 of each resource | Positive-score top three receive 10,000 / 6,000 / 4,000 of each respectively, before capacity losses |

Freeze examples for every supported building level, unit type, world-speed boundary, queue repricing case, mixed army composition and rounding boundary. A reviewed rules change updates a rules version and its expected fixtures; tests must not regenerate and approve their own expected values during a normal run.

### 14.3 Required scenario catalogue

| ID | Scenario | Acceptance condition |
| --- | --- | --- |
| A01 | Register/join concurrent retries | One account/player/village per intended identity; no duplicate spawn/reward |
| A02 | World full/colliding spawn | Clear failure or bounded retry; no partial player without a visible pending spawn state |
| A03 | Account A refresh finishes after logout | A remains logged out |
| A04 | A refresh succeeds/fails after login as B | B's tokens, player, world and cache remain intact |
| A05 | Hydration and queued storage writes race logout | Persisted and in-memory state both end logged out |
| A06 | Two devices select different worlds | Each continues accessing its chosen world independently |
| A07 | PostgreSQL unavailable during auth/refresh | 503/service error; credential state retained |
| A08 | Old refresh retry after response loss | Same attempt recovers the same rotation result within the defined window; no second family |
| A09 | Reset code replay/expiry | Exactly one successful reset; all sessions revoked; no raw code stored/logged |
| A10 | Device token moves A→B, then old A logs out | B's registration remains; A receives no new device delivery |
| E01 | Simultaneous competing resource spends | Only affordable operations succeed; ledger conserved |
| E02 | Thousands of repeated resource reads | No writes, no changed accrual or loyalty regeneration |
| E03 | Frequent settlement with fractional production | Same result as one interval settlement, subject to identical intervening events |
| E04 | Queue cancel races admission/completion | Valid contiguous levels; exactly one cancel/complete result; correct refund |
| E05 | Cancel behind an active build | Active build's progress unchanged |
| E06 | Cancel an earlier same-type entry | Later levels decrease and full price difference is refunded |
| E07 | HQ completes while another upgrade is queued | Already admitted duration stays frozen |
| E08 | Training from two villages near noble cap | Total living+queued nobles cannot exceed coins |
| E09 | Foreign support and outgoing troops | Population charged once to original home; never to foreign host |
| E10 | Capacity overflow on production/refund/prize/return | No over-cap balance; exact overflow sink and receipt |
| E11 | Tutorial reward races two qualifying actions | Step and reward advance once; bonus population rule respected |
| M01 | Two dispatches compete for one garrison | No duplicated soldiers |
| M02 | Cancel before/at/after 60-second boundary | Documented boundary and timeline tie policy applied |
| M03 | Cancel races arrival | Arrival wins at the same timestamp; no double return |
| M04 | Ally chosen on map, relation changes before send | Fresh preview/confirmation required; stale approval cannot bypass safety |
| M05 | Self attack and cross-world attack | Rejected without troop/resource changes |
| M06 | Protected player attack both directions | Rejected; barbarian attack remains allowed |
| M07 | Scouts-only mission | Intel snapshot and return, defender notice, no invented counter-scout casualties |
| M08 | Battle losses distributed across many support stacks | Sum of applied losses exactly equals per-type report losses |
| M09 | Partial recall then full recall | Correct quantities and return times; no double reservation |
| M10 | Request recall greater than available | Clear conflict with current counts; no silent clamp |
| M11 | Protection or defender changes after dispatch | Dispatch-time protection policy preserved; own-village bounce still applies; arrival owner is recorded |
| C01 | Noble victory without surviving noble | No loyalty hit |
| C02 | Multiple surviving nobles | One hit; one noble consumed only on capture |
| C03 | Target captured by attacker before a later wave | Later attack bounces with no friendly losses/loot |
| C04 | Capture with queued build and training | Build preserved; training terminated; both owners' points correct |
| C05 | Captured origin has support stationed elsewhere | Explicit baseline disband policy; conqueror cannot recall old troops |
| C06 | Lost-home return with units/cargo | Disband/loss receipt; no transfer to conqueror |
| C07 | Last-village loss plus spawn failure | Battle stays committed; one pending/retried respawn, not zero or two permanent homes |
| C08 | Successful last-village-loss respawn | Fresh village and 24-hour protection from logical respawn time; ordinary first join still receives 72 hours |
| S01 | Concurrent alliance create/create | One membership/alliance; no orphan tag |
| S02 | Concurrent leader transfer/transfer | One leader; old leader cannot transfer again after losing role |
| S03 | Two accepted requests at 39 members | At most 40 members |
| S04 | Join/join and leave/join interleavings | One alliance membership, correct cooldown and leadership |
| S05 | Kicked user keeps socket/tab open | Role/private access revoked and UI reset |
| S06 | War-room opt-in disabled | No private attack composition; non-opted member attacks absent |
| S07 | Officer/leader self-target and deletion succession | Permission matrix and deterministic succession hold |
| T01 | Two accepts on one trade offer | One exchange with two shipments, no double escrow spend |
| T02 | Offers reserve merchants independently | No overcommit through fractional merchant reservations |
| T03 | Two direct sends from different villages near pair cap | One succeeds if combined amount would exceed budget |
| T04 | Direct sends plus lopsided offers | One shared budget with the exact directional formula |
| T05 | Balanced offer / own-village transfer | Correct exemption or zero imbalance; merchants still required |
| T06 | Shipment parties' villages are conquered/deleted | Historical cap attribution remains original; delivery follows destination ownership rule |
| T07 | Delayed delivery/return worker | Logical return time unchanged; merchant availability correct |
| P01 | Sprint starts/ends with worker delayed | Same score/rank/prize as an on-time run |
| P02 | Gain exactly on event end timestamp | Excluded; gain exactly on start included |
| P03 | New player joins an active sprint | Starting points do not produce free gain |
| P04 | Replay scoring and prize events | No duplicate score, prize or badge |
| P05 | Player grows/renames after event end | Final standings and receipts unchanged |
| P06 | Two replicas create the next automatic event | One cadence event |
| R01 | Kill worker before/after each transaction boundary | One committed result and correct follow-on timers |
| R02 | Expire lease, resume old worker after takeover | Old fence cannot commit new work |
| R03 | One due item locked while another is ready in same world | No chronological overtaking |
| R04 | 1,000 mixed arrivals/builds/training/trades | Same final hash under every worker schedule and restart pattern |
| R05 | Delay processing ten minutes | Same game-state/receipt outcome hash excluding operational processing timestamps |
| R06 | Lose all Redis/cache state | PostgreSQL timers and authority continue correctly |
| R07 | Poison one economic event | Affected world pauses; other worlds continue; operator can repair/retry |
| R08 | Provider timeout/outbox reclaim | Game result stays committed; delivery retried/deduped as supported |
| U01 | Reports request fails then retries | Error and retry UI; no fake empty inbox; recovery succeeds |
| U02 | Bodyless cancellation and 204 response | Correct headers/parsing; successful operation |
| U03 | Network drops after accepted attack | Original operation reconciled; no second army on retry |
| U04 | Logout/world switch while requests and sockets are active | No stale private data or wrong-world mutations |
| U05 | App sleeps past build/battle/event deadline | Resume shows server outcome, not client-generated completion |
| U06 | Keyboard, screen reader, 200% text, narrow viewport | All actions usable; no clipped navigation/errors |
| U07 | Native push from another world | Authorized context switch and correct destination; no old-account navigation |
| O01 | Restore database/rules/keys in isolated environment | Integrity and replay checks pass with delivery disabled |
| O02 | Account deletion fails halfway across worlds | Access revoked, cleanup progress durable, retries finish without repeating rewards/destruction |
| O03 | Unauthorized admin/read/entity-ID tampering | Consistent denial, no private response fields or economic changes |
| O04 | Cleanup during live event and transfer window | Required facts remain; bounded cleanup makes progress |

### 14.4 Property tests

Check conservation per resource and soldier type; no negative quantities; capacity/reservation bounds; output counts never exceed inputs plus explicit sources; no cross-world references; exactly-one terminal result; casualty sums match reports; identical inputs/rolls/rules yield identical results; worker schedule does not change game state; splitting an accrual interval does not change its value; API serialization is finite and schema-valid; no unauthorized report field appears in any recipient variant.

Use Go fuzzing and the race detector for supported components, but recognize that a clean language race detector does not prove SQL transaction correctness. Include vulnerability scanning appropriate to both ecosystems; Go's tooling includes `govulncheck`, and dependency scanning must assess reachable vulnerabilities and remediation. [Go security tooling](https://go.dev/doc/security/).

### 14.5 CI and evidence

Every PR: formatting, lint, compile/typecheck, generated-contract diff, SQL migration validation, rules goldens, unit tests, real-database integration, timeline ordering/lag tests and browser smoke. Every executor change includes the wave and takeover tests. Scheduled runs add longer fuzz/chaos/load and backup-restore exercises. Release candidates require Android/iOS native build and lifecycle validation, not just a JavaScript export.

Store JUnit/JSON results, logs, fixture seeds, browser traces, relevant screenshots, native test output and measured load profiles as artifacts. Do not claim a platform or provider passed if it was skipped, mocked or not configured. A test result summary lists actual counts, failures/skips and environment.

---

## 15. Delivery phases and completion gates

Do not build every screen before proving the simulation. Each phase ends in a concrete, reviewable artifact and passing acceptance tests. Milestones describe dependencies, not promised calendar dates.

| Phase | Deliverable | Gate |
| --- | --- | --- |
| 0 — Contract and decisions | Architecture decisions, scope matrix, rules manifest, API draft, source/golden inventory | Resolve version/rounding/timing/ownership decisions; no conflicting rules |
| 1 — Foundations | Repository, generated API/SQL types, pure Go rules, local PostgreSQL, migration pipeline, CI | Golden numerical examples, schema constraints, generator reproducibility |
| 2 — Identity and read slice | Accounts, opaque sessions, recovery adapter, worlds/player/spawn, read models, web auth/village shell | Session/world isolation and actual disposable-database integration |
| 3 — Timeline and economy | Intake/idempotency, world fencing, logical clock, construction/training, ledger, outbox | Duplicate/retry/lease/lag invariance and initial per-world throughput target |
| 4 — Army and battle loop | Dispatch/preview, map, scout, battle, support/recall, reports, native core shell | Full build→train→scout→raid→report→return flow and conservation tests |
| 5 — Conquest and social logistics | Coins/nobles/capture/respawn, alliances/war room/chat, market/merchant cap | Conquest/support ownership, role races and transfer budget scenarios |
| 6 — Competitions and complete clients | Event rotation/standings/prizes, rankings/news/guide, native parity, admin UI | Frozen results, boundary tests, all required screens/actions operational |
| 7 — Production hardening | Provider delivery, security/moderation, telemetry, load/chaos, restore, release pipeline | Device/provider evidence, runbooks and measured capacity; no critical invariant failure |
| 8 — Closed beta | Limited world population, observed funnels, economy balance and incident drills | Stable operation at selected capacity and documented remaining noncritical issues |

At each phase provide: final behavior, changed modules, migrations/contracts, exact checks run, evidence locations, known gaps and next dependent step. Maintain one feature-status matrix that distinguishes implemented, tested, device-verified and production-enabled.

When a provider credential or signing account is missing, complete the adapter, local fake, configuration contract and test harness. Leave actual provider/device validation explicitly pending. Do not fake successful email, push, payment or deployment calls.

---

## 16. Optional future systems

These features are deliberately excluded from the parity definition. Keep extension points where cheap, but do not build unused infrastructure for all of them.

| Feature | Why it may help | Additional design required |
| --- | --- | --- |
| Server-scheduled launches / time on target | Mobile players need not keep the app awake to coordinate waves | Durable troop reservations, launch-time revalidation, cancellation, caps, clock-grid policy, abuse limits |
| Morale and night defense | Reduce extreme size imbalance and clock fatigue | Published formulas/window changes, arrival-time evaluation, anti-switch abuse, golden balance changes |
| Contested scouting | Remove free perfect intelligence | Scout-vs-scout formula, visibility tiers, survivor/return rules and clear reports |
| Watchtower / fake-attack information | More strategic incoming-attack interpretation | Information-reveal tiers, unit additions if any, no hidden composition leaks |
| World victory, seasons, Hall of Fame | Give endless worlds a meaningful conclusion | Victory definition, anti-collusion, freeze/reward policy, new-season identity and retention |
| Diplomacy and operation planner | Alliance coordination | Relationship states, permissions, scheduled operation semantics and audited intel sharing |
| Research and siege | Deeper strategic progression | New costs/unit tables, building damage, queue consequences and economic simulation |
| Achievements/daily orders | Additional progression and onboarding | Idempotent progress, reward budget, anti-farming and notification policy |
| Premium/cosmetics | Business model | Provider receipt validation, entitlement ledger, restore/refund/revocation, fairness review |
| Farm lists / bounded automation | Convenience | Server quotas, public rules, command reservations and bot-equity decisions |
| Sitting/vacation | Reduce account-sharing pressure | Delegated session scopes, prohibited actions, cooldowns and audit trails |

The older v2 documents specify some of these as locked decisions. For this new **clone-first** specification they remain optional. In particular, do not add a 100 ms rounding grid, launch automation, morale or siege while claiming baseline combat/timing parity.

---

## 17. Explicit departures and decisions

This table prevents an implementation agent from accidentally choosing a different game or architecture.

| Decision | Selected default |
| --- | --- |
| Product/theme | Warband, medieval villages; preserve the current gameplay identity |
| Engine/platform | Web application + native mobile UI; no 3D game engine |
| Backend language | Go; all-TypeScript alternative requires an explicit architecture revision before starting |
| Database authority | PostgreSQL owns gameplay state, accepted intents, timers, writer fencing and durable effects |
| Execution granularity | One logical writer per world initially; scale across worlds, validate per-world limit |
| Timeline clock | Logical scheduled effective time, replacing processing-time-sensitive outcomes |
| Timing grid | Milliseconds; no automatic 100 ms grid from the old proposal |
| Same-time category order | Boundaries, builds, training, merchant legs, all army arrivals, player/admin intents |
| Battle luck | Same range, secret-derived replayable per-event rolls rather than runtime rerolls |
| Numeric truth | Fixed-point resource balances and explicitly checked curve/rounding tables |
| Auth | Opaque server-managed credentials, secure browser cookies, native rotation; no required JWT |
| Account verification | Email verification before public competitive/social actions, as specified in §11 |
| Browser/native UI | Dedicated React DOM and Expo native screens sharing client logic/contracts/tokens |
| Mutation API | Idempotent durable operations; 202 pending is distinct from success |
| Queue duration | Freeze cost/rules/duration basis on admission; cancellation does not opportunistically adopt later HQ speed |
| Training queue bound | 100 pending batches per village, new explicit safety limit |
| Support owner | Explicit immutable player/home attribution, preserving baseline disband behavior on lost home |
| Recall excess | Reject over-request with updated counts, rather than baseline silent clamp |
| Host support expulsion | Add a visible authorized return control |
| Trade cap | Direct-send sum plus positive offer-leg imbalance, 100k/24h per direction; immutable parties |
| Tutorial label/reward | Accurate queue-time wording; one-time reward pending if population full |
| Event window | `[start,end)` using logical effect time; frozen historical names/scores/ranks |
| Prize destination | Oldest acquired owned village, then ID; defer if respawn pending |
| World archive | Explicit scheduled freeze; closed-to-joins is separate from archived |
| Account deletion | Immediate access revocation, durable per-world cleanup coordination |
| Poison event | Pause the affected world; never silently reorder or skip an economic effect |
| Retention/monetization | 30-day player reports; purchases disabled; new policies documented before release |

The most significant tradeoff is the single world lane. It is a correctness-oriented initial design, not a claim of unlimited scale. A sophisticated subshard design can outperform it, but must preserve ordering across ownership, player caps, trades and event deadlines. A per-village mutex alone is not that design.

---

## 18. Definition of complete

The clone is complete only when all required gameplay systems, screens and operational paths are connected to real authoritative persistence, and the relevant acceptance catalogue passes. A polished map with mocked data, a CRUD API without real timers, or a successful native JavaScript bundle is not a complete game.

Required handoff:

- Fresh setup instructions and one-command local development with disposable services.
- Versioned game rules manifest, deterministic engine and reviewed golden fixtures.
- Complete migrations, database constraints, seed fixtures and a tested migration/rollback process.
- OpenAPI/realtime schemas and generated clients with reproducible generation checks.
- Browser, Android, iOS and admin interfaces covering the required screen matrix.
- Durable operation/timeline/outbox implementation with fault, replay and conservation evidence.
- Session, recovery, device ownership and cross-world authorization tests.
- Actual email/push test evidence when configured; clear pending status otherwise.
- Load profile/results and explicit supported world/admission limits.
- Dashboards, alerts, retention rules, backup/restore evidence and incident runbooks.
- Threat/abuse model, moderator workflow and privileged audit.
- No known duplication, wrong-account access, cross-world mutation, replay-dependent battle, or mutable finished-standing defect.
- A final limitations document that accurately separates tested behavior from assumptions and unrun platforms.

---

## 19. Source map and technical references

### 19.1 Project evidence used

Reviewed areas include the shared configuration/formulas/combat/schema definitions; server route groups, economy/construction/training/movement/conquest/trading/events/tutorial/world-generation services; workers, reconciliation, authentication/session/device/recovery and outbox layers; Prisma schema and migrations; mobile routes, API hooks, stores, clock, socket and notification behavior; tests and CI; the README and documentation generations in `fabledocs`, `fabledocs2`, `fabledocs3`, `fabledocs4`; and the latest review/upgrade artifacts.

The following are the most useful exact sources. They are optional provenance links; the specification above includes the required gameplay values and rules.

| Source | Used for |
| --- | --- |
| [Building configuration](../../packages/shared/src/config/buildings.ts) | Building table, prerequisites, starting buildings, unlock levels |
| [Unit configuration](../../packages/shared/src/config/units.ts) | Combat/movement/carry/population/cost/training values |
| [Formulas](../../packages/shared/src/formulas.ts) and [combat](../../packages/shared/src/combat.ts) | Curves, rounding, battle and loot algorithm |
| [Conquest constants](../../packages/shared/src/config/conquest.ts), [market constants](../../packages/shared/src/config/market.ts), [premium hook](../../packages/shared/src/config/premium.ts) | Loyalty, coins, merchants, cap, slots |
| [Input schemas](../../packages/shared/src/schemas/index.ts) | Name, count, coordinate and request bounds |
| [Schema](../../apps/server/prisma/schema.prisma) | Current entities, relationships and defaults |
| [Construction](../../apps/server/src/services/construction.ts), [training](../../apps/server/src/services/training.ts), [economy](../../apps/server/src/services/economy.ts) | Queue, settlement, refund and population semantics |
| [Movements](../../apps/server/src/services/commands.ts), [conquest](../../apps/server/src/services/conquest.ts), [handlers](../../apps/server/src/workers/handlers.ts) | Support, travel, capture, receipts, merchant arrival and return edges |
| [Market service](../../apps/server/src/services/market.ts) | Escrow and exact directional cap arithmetic |
| [Alliances](../../apps/server/src/routes/alliances.ts), [misc routes](../../apps/server/src/routes/misc.ts), [community routes](../../apps/server/src/routes/community.ts) | Permissions, deletion, worlds, public views and events |
| [Tutorial](../../apps/server/src/services/tutorial.ts), [world generation](../../apps/server/src/services/worldgen.ts) | Actual trigger timing, rewards, spawn/barbarian rules |
| [Event service](../../apps/server/src/services/events.ts) | Current sprint ledger, finalized standings and cadence |
| [Mobile routes](../../apps/mobile/app), [theme](../../apps/mobile/src/theme.ts), [client](../../apps/mobile/src/api/client.ts) | Screen contract, visuals, mutation/session behavior |
| [Original review](../review-2026-09-04/APP-REVIEW.md), [upgrade report](../review-2026-09-04/UPGRADE-REPORT.md), [verification](../review-2026-09-04/upgrade-verification-results.json) | Reproduced defects, latest implemented fixes and historical test limits |
| [Prior rebuild decision register](../../fabledocs2/00-START-HERE.md), [timing proposal](../../fabledocs2/08-timing-engine.md), [test proposal](../../fabledocs2/16-testing-strategy.md) | Existing design work, explicitly distinguished from running behavior |
| [Roadmap proposals](../../fabledocs3/roadmap-proposals.md), [operations guide](../../fabledocs4/04-upgrade-and-operations.md) | Optional systems and current operational decisions |

The existing original review remains the historical issue report. This document is a new synthesis and target design, not evidence that every prior proposal was implemented, benchmarked or product-approved. No new application tests or deployment were needed for this documentation-only task; the reported old test counts are explicitly historical.

### 19.2 External reference policy

Technology recommendations were checked against official/project-maintained documentation linked alongside the relevant claims in §§6–14. Those references support capabilities and constraints; the world-writer design, product targets and selected defaults are the author's architectural recommendations. Recheck supported versions and generator/platform compatibility when starting the rebuild.

---

## 20. Master implementation prompt

**Copy the block below together with this entire specification into the new project conversation.** The block authorizes implementation only in that future conversation; the task that produced this document was documentation-only.

```text
You are the lead engineer rebuilding Warband from scratch. Treat the attached
“Warband: complete rebuild specification and implementation prompt” as the
product contract and acceptance specification.

Build a faithful medieval persistent-world strategy game with the existing
Warband gameplay loop, exact baseline balance tables, and the explicit rebuild
corrections in the document. Do not turn it into a space game, a generic idle
game, a 3D prototype, or mock screens. Do not import optional features from the
old v2 proposals as if they already exist. Do not silently change balance.

Use the selected architecture:
- Go authoritative backend, supported stable toolchain.
- PostgreSQL as the durable source for state, operation intents, timers,
  writer fencing, resource accounting, immutable results and outbox.
- pgx and sqlc with explicit reviewed SQL/migrations.
- OpenAPI contracts and generated TypeScript SDK/Go transport types.
- React/TypeScript/Vite browser and admin applications.
- Expo/React Native iOS and Android client.
- Shared client-core logic, contracts, clock and design tokens, with separate
  semantic DOM and native UI components.
- Redis only for optional acceleration/throttling/fanout hints; never as the
  sole schedule or authority for gameplay.

Do not substitute a different stack without a concrete decision explaining
the tradeoff and preserving every timing, security and economic guarantee.
Resolve exact stable versions and generator compatibility before pinning them.

Keep one modular server codebase with independently runnable API/realtime,
world-executor and delivery/maintenance roles. Begin with one logical world
writer fenced in PostgreSQL. Multiple worlds execute concurrently. Validate
the stated per-world capacity target early. Never “scale” by allowing unordered
concurrent writes inside a world. If measured limits require ordered subshards,
produce and validate that design before making the change.

Every mutation must carry an idempotency key and produce one durable operation
ID. A timeout does not authorize creating a second intent. Accepted/pending
does not mean economically applied. Persist the original outcome and expose
operation reconciliation to clients. Retain session and world isolation across
refresh, logout, account replacement, storage hydration and reconnect.

The timing engine is the foundation:
1. PostgreSQL stores every future effect transactionally with its cause.
2. Resolve the unified world timeline in the exact specified total order.
3. Use scheduled logical time for settlement and effects, not worker wall time.
4. Reuse event identity, rules version and secret-derived random material on retry.
5. Commit state, ledger, unique event result, receipts, scoring facts, follow-on
   events and outbox together.
6. Never perform provider/network calls inside that authoritative transaction.
7. Prove lease takeover, crash recovery, chronological order and lag invariance.
8. Pause a world on an unrecoverable economic event; never silently skip it and
   claim deterministic outcomes. Other worlds must continue.

Keep the rules engine pure and versioned. Include the complete building/unit
tables, queue/cost/time/points formulas, battle/loot rounding, loyalty/coin rules,
merchant/transfer-cap rules, protection, support ownership and capture effects.
Use explicit immutable owner/home/transfer attribution and fixed-point economic
values. Reports are recipient-authorized immutable snapshots. Finished standings
must not change when players grow, rename, lose villages or delete accounts.

Implement every required product surface in the screen matrix, including the
often-missed controls: build cancellation, the march cancellation deadline,
partial/full support recall, explicit world joining, role transfer, applications,
merchant reservations, error/retry states, pending-operation recovery, account
recovery/deletion and operator tools. The full clone includes native parity;
a web-only vertical slice is an intermediate milestone.

First produce a concise implementation plan, decision log and phase/status
matrix based on this document. Then execute the phases in order. Prove the pure
rules, schema, durable operation pipeline and timeline before spending most of
the effort on presentation. Deliver working vertical slices, not disconnected
layers or placeholder handlers. Keep generated code reproducible and public
contracts separate from database models.

Use the acceptance catalogue as a minimum test programme, not a list to mark
green without execution. Required integration tests run against real disposable
PostgreSQL and fail if infrastructure is missing. Add race, conservation, wave,
lag, takeover, auth-isolation, replay and provider-failure tests. Browser tests
use the normal API/executor. Native claims require compiled/device evidence,
not merely successful JavaScript export. Never regenerate golden expected
outputs automatically to hide a rules regression.

Follow the operational requirements: structured redacted logs, correlated
request/operation/event IDs, per-world lag and ledger metrics, auditable admin
actions, explicit retention, backups and a restore drill. Keep secrets and
unrevealed enemy information out of client bundles, logs and public receipts.
Never claim exactly-once email or push delivery.

Work in a new project/workspace. Preserve any user-owned source or data provided
for reference. Implement locally and prepare concrete reviewable artifacts.
Do not deploy, purchase services, contact real users, migrate production data
or enable real paid transactions without authorization. If provider credentials
or signing accounts are unavailable, complete adapters, local fakes and tests,
then label the real validation pending. Never simulate a successful deployment,
payment, email or push and present it as real.

At each phase report: completed user behavior, relevant contracts/migrations,
actual checks and evidence, limitations, and the next dependency. Do not call
the clone complete until §18 is satisfied and required platform/integration
gaps are either completed or explicitly accepted by the project owner.
```

### 20.1 Prompt for a first bounded implementation session

If the coding agent has limited context or execution time, append this instruction to the master prompt:

```text
For this session, complete phases 0 and 1 only: decisions, repository structure,
rules manifest and pure engine, checked golden fixtures, OpenAPI skeleton,
PostgreSQL schema/migrations, generated SQL/API types and executable CI/local
checks. Do not build mock gameplay screens to imply later phases are complete.
Leave a precise continuation note tied to the phase/status matrix.
```

### 20.2 Prompt for reviewing the rebuilt game

```text
Review this implementation against the attached Warband rebuild specification.
Produce a requirement-by-requirement status matrix with code/test evidence.
Prioritize violations of authority, chronology, conservation, session/world
isolation, ownership attribution and replay determinism. Attempt the listed
races and failure scenarios on disposable infrastructure. Distinguish verified
behavior from source inference, skipped tests and unavailable native/provider
checks. Do not approve a release because the UI looks complete or unit tests
pass while the timeline, migrations or native lifecycle remain unvalidated.
```
