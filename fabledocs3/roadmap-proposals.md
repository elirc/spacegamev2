# Roadmap Proposals — Nine Designed Features

**Status: designed proposals, not commitments.** This is the follow-up the
brainstorm (`feature-ideas-research.md`) asked for: the highest-leverage
ideas taken from "named" to "designed" — mechanics with numbers on the same
scale as `packages/shared` config, the server surfaces each one needs, and
an honest anti-abuse section per feature. The August 2026 fix waves raised
the bar here: the economy's pushing channels are now *closed* (direct-send
cap + offer net-imbalance cap + self-attack ban), and nothing below is
allowed to quietly reopen one. Read `pm-onboarding.md` first for what
exists; `live-ops-calendar.md` covers the event side.

**T-shirt legend** — S: days, one surface. M: 1–2 weeks, a migration and a
couple of routes. L: 3–6 weeks, a new system with its own failure modes.

| # | Proposal | Research thread | Size |
|---|---|---|---|
| 1 | Morale + Night Watch (PvP fairness pack) | Part 1-B ⭐ | M |
| 2 | Watchtower + the fake-attack meta | Part 1-C | M |
| 3 | Achievements + Daily Orders | Part 1-C ⭐ | M |
| 4 | World victory conditions + Hall of Fame | Part 1-A ⭐ | L |
| 5 | Alliance diplomacy + war ledger | Part 1-D ⭐ | M |
| 6 | Commander's License (premium) | Part 3 ⭐ | L |
| 7 | Farm List (licensed automation, bounded) | Part 3, Q2 | M |
| 8 | Academy research + siege tier | Part 1-C | L |
| 9 | Alliance intel pins + shared scouting | Part 1-D | S–M |

Sequencing note, restated from the research doc: **analytics first.** Every
"why now" below claims a retention effect nobody can currently measure.
The August waves shipped CI and a real test culture; instrumentation is
the remaining prerequisite and it gates the *evaluation* of everything
here, not the building.

---

## 1. Morale + Night Watch — the PvP fairness pack — **M**

**What.** Two combat modifiers that protect the mid-size population from
the two classic griefs: being farmed by someone 10× your size, and being
deleted at 4 a.m. Genre-standard (Tribal Wars has shipped both for two
decades); we have neither.

**Why now.** Research Part 0 §3: mega-account snowballing and clock
fatigue are two of the genre's three structural killers, and both bite
hardest in the mid-game population — exactly the cohort retention lives
or dies on. This is the cheapest of the nine proposals per unit of
protection, because the combat engine is one deterministic shared
function with snapshot tests: both modifiers are inputs, not systems.

**Mechanics.**
- *Morale*: when attacking a **player** village (never barbarians),
  attacker combat power is multiplied by
  `morale = clamp((defenderPoints / attackerPoints) ^ 0.3, 0.5, 1.0)`.
  Equal or bigger defender → 1.0 (no effect). A 4,000-point account
  hitting a 500-point account fights at ~0.54. Floor at 0.5 so cleanup
  of dead accounts stays possible. Constants (`MORALE_EXPONENT`,
  `MORALE_FLOOR`) live beside `LUCK_RANGE` in
  `packages/shared/src/combat.ts`, snapshot-tested like everything else.
- *Night Watch*: per-world flag (admin-set at world creation, like
  speed). Each player picks one fixed 8-hour window; during it, their
  villages defend at **×1.5**. The window is evaluated against the
  command's `arrivesAt` — server-authoritative, no client clock involved
  (the mobile app's skew-corrected clock renders it honestly).

**Server surfaces.**
- Shared: two config blocks + `combat.ts` engine parameters + snapshot
  test updates (the engine takes positional args today — this is the shared
  per-side-modifiers refactor proposal 8 also needs; build it once).
- DB: `Player.nightWatchStartHour Int?` and a `World.nightWatchEnabled`
  flag; one migration.
- Routes: `PATCH /me/night-watch` (set/change window).
- Battle worker: pass both modifiers where the engine is invoked in
  `apps/server/src/workers/handlers.ts`; include them in the BATTLE
  report payload so players can see *why* the numbers moved (the mobile
  report renderer already handles per-field payloads).

**Risks / anti-abuse.**
- *Morale farming*: staying deliberately tiny to attack with impunity
  doesn't work — morale only penalizes the **attacker**, never buffs one.
- *Window flipping*: changing your Night Watch window when you see the
  incoming banner. Rule: a window change takes effect **24h after** the
  change (store `nightWatchPendingAt`); the war room and incoming views
  always show the window actually in force.
- *Points hiding*: points can't be shed in this game (no demolish), so
  the TW-style "point dumping" exploit doesn't exist here. Note this in
  the code the day someone proposes a demolish feature.

---

## 2. Watchtower + the fake-attack meta — **M**

**What.** A new building that upgrades incoming-attack intel, which
deliberately *creates* the fake-attack mind game: since v1 never reveals
incoming composition (Doc 01 §6.4, enforced in
`apps/server/src/routes/villages.ts` — incoming hostiles show only
origin, kind, and `arrivesAt`), a 1-spear "attack" is indistinguishable
from a full noble train. Fakes are the genre's beloved bluffing layer;
the Watchtower is the counter-play that makes it a *game* instead of
pure noise.

**Why now.** The war room is our flagship coordination feature and it
currently treats all incomings as equal. Alliances that face a real
player war have no tooling to triage 40 incoming red rows. Watchtower +
fakes deepens exactly the alliance-warfare loop the research doc says is
our thesis (slow-async coordination), using only data the server already
has.

**Mechanics.**
- New building `WATCHTOWER`, max level 15, requires `HQ 5`, cost curve
  between MARKET and WALL (base ~150/150/100, `baseTimeSec` 2700,
  `basePoints` 5 — same shape as the other mid buildings).
- Effect: incoming ATTACK commands targeting any village within
  **radius = 2 × level tiles** of the Watchtower village get a **size
  bucket** attached: `tiny` (<10 pop), `small` (<100), `medium`
  (<1,000), `large` (≥1,000). Population is computed from the command's
  units server-side; exact composition is *never* revealed — buckets
  keep fakes viable (a 9-pop fake still reads `tiny`, but a smart faker
  sends 100 pop and costs themselves real troops).
- War room rows and the incoming banner show the bucket when any
  alliance member's Watchtower covers the target.

**Server surfaces.**
- Shared: `BUILDINGS.WATCHTOWER` entry + bucket thresholds in config.
- Server: bucket computation where incoming commands are serialized
  (`villageViews` in `routes/villages.ts` and the war-room feed) — a
  coverage check against the alliance's Watchtower villages; add
  `Village` index on `(worldId, playerId)` usage is already covered by
  existing indexes, but the coverage query should be precomputed per
  request, not per row.
- No new tables; one migration for nothing — Building rows already
  handle new types (`Building.type` is a string).

**Risks / anti-abuse.**
- *War-room spam*: fake waves flood the feed. Already partially handled:
  the war room is capped at 100 rows and pushes are throttled 30s per
  player+title. Add sort-by-bucket so `large` incomings float.
- *Perf*: the bucket join must not reintroduce the N-queries-per-village
  pattern the August waves just killed (GET /villages is ~10 queries
  total now — keep it batched).
- *No min-pop rule for attacks* — deliberately. A fake costs travel time
  and units-at-risk; that's its price. Revisit only if telemetry shows
  fake volume drowning small players (then a TW-style "attacks must
  carry ≥1% of attacker pop" world setting is the known fix).

---

## 3. Achievements + Daily Orders — **M**

**What.** A tiered achievement system (permanent, profile-visible) plus a
rotating 3-task daily quest board. Together they extend the tutorial's
auto-claim mechanics into a permanent progression and session hook.

**Why now.** Research Part 1-C calls achievements "genre staple, pure
retention, cheap" — and the August waves made it cheaper: the event
progress hooks (`recordEventProgress` call sites in the battle worker)
are exactly the interception points achievements need, and the tutorial
reward path (`services/tutorial.ts`) already runs deposits inside a
SAVEPOINT so a reward bug can't break the triggering action. The 5-step
tutorial is currently the *entire* FTUE; Daily Orders is its natural
day-2+ continuation.

**Mechanics.**
- *Achievements*: per-kind tier ladders, e.g. **Plunderer** (loot 10k /
  100k / 1M / 10M), **Barb Slayer** (barb wins 10 / 100 / 1,000),
  **Architect** (building levels 25 / 100 / 500), **Defender**
  (defensive kills, pop-weighted, 100 / 1k / 10k), **Conqueror**
  (captures 1 / 5 / 25), **Trader** (offer volume 50k / 500k / 5M).
  Reward per tier: a permanent badge (reuses `PlayerBadge`) plus a small
  resource packet scaled to tier (1k / 2.5k / 10k / 20k of each — top
  tier matches the event-prize scale, and deposits clamp to warehouse
  like all deposits do).
- *Daily Orders*: 3 tasks/day drawn from a pool (raid barbarians ×3,
  complete 2 building levels, train 20 units, move 5k resources, scout
  2 targets), each worth ~1k×3 resources; all three done → +2k bonus.
  Resets at a fixed UTC hour; no streak mechanic in v1 (streaks are a
  guilt machine — see the fatigue killer in research Part 0 §3).
- Progress counters live on a per-player stats row, incremented at the
  same worker call sites as event progress, using the same race-free
  `ON CONFLICT` upsert pattern `recordEventProgress` uses.

**Server surfaces.**
- DB: `PlayerStat` (playerId, kind, value — the lifetime counters, one
  row per kind, upserted), `PlayerAchievement` (playerId, kind, tier,
  awardedAt, `@@unique([playerId, kind, tier])`), `DailyOrder`
  (playerId, date, taskKind, target, progress, claimedAt).
- Workers: increment calls next to the existing `recordEventProgress`
  calls in `workers/handlers.ts` (battle, build.complete,
  train.complete) and the shipment-delivery handler.
- Routes: `GET /me/achievements`, `GET /me/daily-orders` (claim is
  automatic on completion, tutorial-style — no claim button, no claim
  race).
- Retention: DailyOrder rows join the reconcile sweep's pruning family
  (>7 days, bounded per sweep, like resolved commands).

**Risks / anti-abuse.**
- Rewards are small and mostly barb/self-directed, so the collusion
  surface is thin. The one to watch: **Defender** tiers reward being
  attacked — same risk profile as the Defense Day event, so apply the
  same rule (`live-ops-calendar.md` §anti-collusion): kills from a
  single attacking player count toward at most 25% of a tier's
  requirement.
- Do not reward PvP loot above barb-loot rates anywhere in the ladder —
  that would put a bounty on consenting-account feeding, the one
  economy hole still open by design.

---

## 4. World victory conditions + Hall of Fame — **L**

**What.** Worlds end. A dominance condition finishes the world, winners
are recorded permanently, the world goes `ARCHIVED` (state exists,
unused), and a fresh world spawns on the season calendar.

**Why now.** Research Part 0 §4 calls the missing endgame "our single
biggest structural gap," and everything else in this doc compounds on
it: seasons fix late-joiner doom at the calendar level, endings produce
happy churners and re-rollers, and the archive is free prestige content.
The rankings machinery, `WorldStatus` lifecycle, and badges all exist;
this is mostly one honest job and one new table.

**Mechanics.**
- *Victory condition* (per-world config, admin-set at creation):
  **Dominance** — one alliance controls ≥ **60%** of all *player-owned*
  villages, held for **7 consecutive days**. Checked daily; a day the
  condition fails resets the streak. Grace period: no world can end
  before day 60 (× 1/speed — fast worlds end faster, matching their
  compressed timers).
- On victory: world flips to `CLOSED` with a **48h twilight** (attacks
  disabled, chat open — the victory lap), then `ARCHIVED`. Every member
  of the winning alliance gets a permanent badge (`kind:
  "world:winner"`); the top-10 player and top-5 alliance leaderboards
  are snapshotted into the archive record.
- *Hall of Fame*: public, cross-world screen listing archived worlds —
  winner alliance, final leaderboards, world stats (days run, villages
  conquered, biggest battle). Pure read of the snapshot.

**Server surfaces.**
- DB: `World.victoryConfig` (JSON: threshold, holdDays, minAgeDays),
  `World.victoryStreakDays`, `WorldResult` (worldId unique,
  winnerAllianceId, winnerAllianceName/tag copied — the alliance row
  may later vanish, snapshot JSON of leaderboards + stats, endedAt).
- Jobs: `world.victory-check` folded into the hourly reconcile sweep
  (cheap: one grouped count per open world — `Village` group-by
  `allianceId` via the player join; the new `Player.allianceId` index
  from the August perf wave is exactly the index this needs).
- Routes: `GET /worlds/:id/result`, `GET /hall-of-fame` (paginated).
- Twilight enforcement: one check in `sendCommand` (commands.ts) — the
  same place beginner protection is enforced.

**Risks / anti-abuse.**
- *Endgame stalling*: the losing side feeds villages to a third alliance
  to break the 60%. That's… diplomacy, i.e. the game working. No rule.
- *Winner-alliance stuffing*: mass-inviting freeloaders the day before
  victory to farm winner badges. Rule: winner badges go to members with
  ≥ **14 days** tenure at world end — needs a new `Player.allianceJoinedAt`
  timestamp (one migration): invites are deleted on accept today, so tenure
  is not currently derivable from any existing row.
- *Prisoner worlds*: a world that never converges runs forever — exactly
  today's status quo, so no regression; add an admin "end by decree"
  path (audited, like all admin actions) as the escape hatch.

---

## 5. Alliance diplomacy + war ledger — **M**

**What.** Declared inter-alliance stances — **ALLY / NAP / ENEMY** — that
annotate the map, war room, and reports, plus a per-pair *war ledger*
(villages taken and lost against each declared enemy) that turns wars
into legible, narratable arcs.

**Why now.** Research Part 0 §5 and 1-D: diplomacy is our
demographic-thesis feature and nearly free — Neptune's Pride proves
*unenforced* pacts are the game, so v1 ships purely declarative stances,
no mechanical enforcement, and still transforms world politics. The war
ledger became trustworthy in August: conquest now re-sums the loser's
points and its side-effects are airtight, so "villages taken" is a
clean, unfakeable-without-real-cost metric.

**Mechanics.**
- A Leader/Officer declares a stance toward another alliance. Stances
  are **one-sided** (you can consider someone an enemy who considers
  you nothing); mutual ENEMY renders as **WAR** everywhere. Declaring
  or dropping a stance posts an announcement into alliance chat.
- Map tiles, war-room rows, and battle reports get a stance chip
  (ally-green / nap-blue / enemy-red). The mobile map already colors by
  ownership; this is one more lookup in the same pass.
- *War ledger*: for each mutual-WAR pair, count villages captured in
  each direction since the war began; show as a scoreboard on both
  alliance screens. Wars "end" when either side drops ENEMY; the ledger
  freezes into alliance history.

**Server surfaces.**
- DB: `AllianceRelation` (allianceId, targetAllianceId, stance,
  declaredAt, declaredById, `@@unique([allianceId, targetAllianceId])`),
  `AllianceWarRecord` (pair, startedAt, endedAt?, capturesA, capturesB).
- Routes: `PUT /alliances/:id/relations/:targetId`, `GET
  /alliances/:id/relations`, ledger read.
- Worker: one increment in the conquest path of `workers/handlers.ts`
  (the capture transaction is already the atomic home for point
  re-summing — the ledger increment joins it).
- Socket: `alliance:relation-changed` to the alliance room, following
  the `alliance:kicked` / `alliance:role-changed` naming convention.

**Risks / anti-abuse.**
- *Ledger padding* between consenting alliances (trade captures back and
  forth): each capture costs the "loser" real points (recomputed
  immediately since August) and loyalty-resets the village to 25 — the
  cost is real, and pad-trades show as symmetrical ledgers, which are
  self-discrediting. Accept and monitor rather than pre-block.
- *Stance spam / declaration harassment*: rate-limit declarations (1
  change per pair per 24h) and cap total ENEMY declarations (10) so
  "declare war on everyone" isn't a UI grief.

---

## 6. Commander's License — premium, convenience-only — **L**

**What.** The subscription from research Part 3 Layer 1, finally wired:
`User.premiumUntil` set by a real purchase flow. Contents (all
convenience, per the research doc's own conclusion): 4 build-queue slots
(`getQueueSlots` in `packages/shared/src/config/premium.ts` already pays
out the moment the flag is real), Farm List (proposal 7), build
templates, advanced report filters, player notes, a profile frame.

**Why now.** It's the only revenue proposal, it's the genre's proven
lane, and every sprint that ships before pricing exists makes the
eventual "what's premium?" conversation harder. The regulatory argument
from research Part 0 §6 also rewards building the clean version early —
single transparent price, no currency layers, no power.

**Mechanics.**
- Monthly auto-renewing subscription via App Store / Play Billing,
  **per-account** (not per-world — per-world would punish our own
  multi-world feature; research open question 1, resolved here).
- Price point placeholder **$4.99/mo** (genre anchor: TW Premium);
  regional pricing at launch. A season-length option can wait.
- Entitlement flow: client completes the store purchase → posts the
  receipt/purchase token to the server → server verifies with the store
  API → sets `premiumUntil` to the period end. Renewal webhooks
  (App Store Server Notifications / Play RTDN) extend it; lapse simply
  lets `premiumUntil` expire — `isPremium()` already handles that, and
  queue slots degrade gracefully (existing queued items finish; you
  just can't queue past 2 again).

**Server surfaces.**
- DB: `Purchase` (userId, platform, productId, transactionId unique,
  purchasedAt, expiresAt, rawReceipt) — the audit trail; `premiumUntil`
  stays the single runtime source of truth.
- Routes: `POST /premium/verify` (receipt in, entitlement out),
  `POST /premium/webhook/appstore`, `POST /premium/webhook/play`
  (signature-verified, idempotent by transactionId).
- Mobile: purchase screen + restore-purchases; entitlement state rides
  the existing `/me` payload.
- **Not** in scope: any gameplay stat, any resource, any timer skip —
  the "explicitly rejected" list from research Part 3 goes in the store
  description as the fairness charter.

**Risks / anti-abuse.**
- Receipt replay / fabrication: server-side store verification only,
  idempotent on transactionId; never trust the client's word.
- Webhook outage → paying users lapse: nightly reconcile job re-verifies
  subscriptions expiring within 48h (the reconcile sweep is the natural
  home; it's already the recover-from-anything layer).
- Refund abuse (buy, use farm list all month, refund): accept — store
  refund policy is outside our control and the contents are convenience,
  so leakage is bounded.

---

## 7. Farm List — licensed automation with an explicit anti-bot line — **M**

**What.** The genre's #1 premium seller (TW's Farm Assistant): a
bookmarked list of barbarian targets with a saved unit preset, and a
"run" button that queues one raid per bookmark, using entirely normal
command validation. Sold inside the License (proposal 6) but designed —
and documented — as the *official ceiling of allowed automation*.

**Why now.** Barb farming is the core mid-game economy loop and it's
currently ~8 taps per raid × 20 barbs × several times a day — the single
most bot-tempting surface in the game. Research open question 2 asked
whether auto-farm crosses the anticheat line; the answer this proposal
commits to: **selling it bounds it**. Whatever the Farm List can do
defines the botting baseline; anything a third-party tool does beyond it
is bannable by bright-line rule, which is a *better* enforcement
position than today's unwritten one.

**Mechanics.**
- Bookmarks: up to **60** targets/player, each = target village +
  preset units. Only **barbarian** villages can be bookmarked (checked
  at run time too — a bookmarked barb that gets captured by a player is
  skipped, not attacked; no "accidental" PvP and no protection-piercing
  ever).
- Run: one tap sends one ATTACK per bookmark through the standard
  `sendCommand` path (all existing checks apply: unit availability,
  BAD_TARGET, world bounds). Per-village cooldown **5 min** between
  runs; commands stagger 500ms apart server-side so a run is one queue
  burst, not a thundering herd.
- Free players see the feature with 3 slots (taste it); License unlocks
  the full list. (Generosity-on-the-free-track principle from the
  season-pass research.)

**Server surfaces.**
- DB: `FarmBookmark` (playerId, targetVillageId, units JSON, order,
  `@@unique([playerId, targetVillageId])`).
- Routes: CRUD + `POST /farm-list/run` (validates cooldown, iterates
  bookmarks inside normal command creation; returns per-target results
  so the app can show skips).
- Rate limiting: the run endpoint joins the Redis-backed global limiter
  family (it's a fan-out endpoint — the expensive kind).

**Risks / anti-abuse.**
- *The line itself*: publish it. "Automation beyond the Farm List
  (scripted clients, schedulers, multi-account drivers) is botting."
  This is the enforcement doctrine, in-app and in TOS.
- *Economy inflation*: 60 near-effortless raids/run raises barb-loot
  velocity. Barb resource regeneration is the throttle — tune it with
  the feature, and instrument loot/player/day *before* launch (the
  analytics ask again).
- It cannot touch player targets, ever, so it adds zero pushing or
  griefing surface.

---

## 8. Academy research + siege tier — **L**

**What.** A second layer of military depth: the Academy (currently a
one-level conquest gate) gains **research**, and the roster gains a
siege unit (**Ram**) and a heavy defensive cavalry (**Guard Cavalry**).

**Why now.** Research Part 1-C: the 6-unit roster reads clean but the
mid-game plateaus — once Barracks 10 unlocks Light Cav, military choice
is solved until Nobles. A research layer gives the 2-week-old account
meaningful decisions, and Rams finally interact with the Wall multiplier
that's been sitting in the combat engine since v1.

**Mechanics.**
- *Units* (config-scale-consistent with `UNITS` in
  `packages/shared/src/config/units.ts`):
  - `RAM`: attack 2, defInf 20, defCav 10, speed 30 min/tile, carry 0,
    pop 5, class infantry, cost 300/200/200, train 1,600s, unlock
    Barracks 12. Effect: before the power calc, effective Wall level =
    `wallLevel − min(floor(rams / (4 × wallLevel)), floor(wallLevel/2))`
    — rams can never remove more than half the wall, so turtles stay
    viable. Wall damage is *battle-scoped* in v1 (no permanent
    demolition — permanent demolition would create the point-dumping
    exploit proposal 1 notes we don't have).
  - `GUARD_CAV`: attack 40, defInf 70, defCav 80, speed 12 min/tile,
    carry 40, pop 6, class cavalry, cost 250/200/300, train 1,500s,
    unlock Barracks 14. Role: the mobile defense TW players call "heavy
    cav" — lets alliances *reposition* defense fast, which deepens the
    support/war-room loop.
- *Research*: Academy levels extend 1 → 10 (level 1 keeps its exact
  current cost and conquest meaning — no early-game change and no
  migration of existing rows). Levels 2–10 each grant one research
  slot; research picks are per-player-per-world, e.g. "+10% Spear
  defense," "+10% Axe attack," "+5% carry," costing resources on the
  coin-mint scale (10k–40k each) and real time (12–48h × 1/speed).
- Combat engine change: a per-side modifiers object (research + morale
  + night watch — proposals 1 and 8 share this refactor; build it
  once).

**Server surfaces.**
- Shared: 2 `UNITS` entries, `UNIT_UNLOCK_BARRACKS` entries, Academy
  maxLevel + level-cost curve, research catalog config; snapshot tests
  regenerate.
- DB: `PlayerResearch` (playerId, kind, completedAt) + a research queue
  reusing the delayed-job pattern (job `research.complete` — identical
  shape to `build.complete`).
- Routes: `GET/POST /research`.
- Combat: engine signature change, spec tests extended (the 18 combat
  spec tests are the contract here — this is the proposal that touches
  the crown jewels, hence the L).

**Risks / anti-abuse.**
- Balance risk dwarfs abuse risk. Research is flat-% and capped (9
  slots), so the veteran-vs-newbie gap is bounded and morale (proposal
  1) covers the rest; ship morale first.
- Rams die like everything else (loot-free, carry 0), so they add no
  economy surface. Guard Cav's carry 40 is below Light Cav's 80 — it
  can't become the better raider by accident.

---

## 9. Alliance intel pins + shared scouting — **S–M**

**What.** Two small features that productize the spreadsheet-and-Discord
workflow: **map pins** (shared alliance markers with a short note) and a
**share-scouts toggle** (your scout reports auto-post a summary to the
war room, opt-in, mirroring the existing share-attacks toggle exactly).

**Why now.** Cheapest item on the list and pure alliance-loop
compounding — the war room becomes the alliance's shared map memory, and
every other proposal (diplomacy chips, watchtower buckets, coordinated
ops someday) renders onto it. Research Part 1-D lists shared intel as a
first-wave pick.

**Mechanics.**
- Pins: any member creates; officers can delete any, members their own.
  Cap **200 pins/alliance** (bounded rows, bounded map clutter), label
  ≤ 40 chars, 6 colors, kinds: `target`, `defend`, `note`. Rendered as
  map overlays; tapping opens the note + the tile inspect.
- Shared scouts: toggle on the profile screen next to share-attacks.
  When on, a successful scout posts a war-room card (target, resources
  seen, troop total — the summary, not the full report) and a
  `warroom:scout` socket event.

**Server surfaces.**
- DB: `AllianceMapPin` (allianceId, x, y, kind, color, label,
  createdById, createdAt, index on allianceId).
- Routes: `GET/POST/DELETE /alliances/:id/pins`; `shareScouts` boolean
  beside the existing share-attacks flag.
- Socket: `alliance:pin-changed`, `warroom:scout` (existing naming
  convention).
- Mobile: overlay layer on the existing map grid (which since August
  clamps and error-handles properly — the overlay inherits that).

**Risks / anti-abuse.**
- Pins are alliance-private; a kicked member loses access with the room
  (the August `alliance:kicked` flow already handles room eviction
  ordering). Notes are user text → run them through the same profanity
  filter as chat, and cap create rate (10/min) so pins can't become a
  spam channel.
- Shared scout cards leak exactly what the scouting player already
  saw — no new information surface, just a new audience, and opt-in.

---

## What I would cut first

If the slate must shrink: cut 8 (research/siege — biggest engine risk,
latest payoff), then 2 (watchtower — meta-deepening, not
retention-critical). Never cut 4 (world end) — every structural argument
in the research doc runs through it — and 1 (morale/night watch) is the
cheapest insurance on the mid-game population we will ever buy.
