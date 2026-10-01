# 14 — Market, World Events, and the Macro-Economy

**Governs:** trading, resource transfers, world events, badges, and the world's resource
flow as a whole.
**Governed by:** [D3, D4, D5, D7, D10, D11](00-START-HERE.md#4-decision-register).
**Read first:** [02-product-spec.md](02-product-spec.md),
[08-timing-engine.md](08-timing-engine.md). **Companion:** [15-security-and-anticheat.md](15-security-and-anticheat.md),
[16-testing-strategy.md](16-testing-strategy.md).

---

## 1. What you will learn

- The **escrow pattern**: reserving value at commitment time so no later step can spend it
  twice — the single most reusable idea in this doc, and the standard answer to
  double-spend races in any system that moves money-equivalent state.
- **Sinks and faucets**: modeling an economy as flows in and out, and why every faucet
  needs a named sink or the world inflates.
- **Pushing** and the **Sybil problem**: why free accounts + free transfers = one player
  with ten economies, and how a **net-flow ledger** with scaled caps bounds it.
- **Diminishing returns** as an anti-farming tool for competitions.
- Why trade systems are historically the most-exploited feature in this genre, and what
  that fact obligates the test plan to do.

## 2. Context

The market was v1's post-launch addition and, structurally, its best subsystem: escrowed
offers, atomic accept claims, sorted-id locking. The v1 integrity audit
(`../fabledocs/anticheat.md`) confirmed the *mechanism* was sound and the *rules* were not:
unrestricted direct sends made pushing free (HOLE §3.2), self-attacks made troops a second,
unregulated freight system (HOLE §3.1), and events were farmable to absurdity (HOLE §6.1).
v2 keeps v1's mechanics nearly verbatim and closes every rule hole at the rules level —
not with detection heuristics (that layer exists too, in
[15-security-and-anticheat.md](15-security-and-anticheat.md)), but with caps and
eligibility rules a bot cannot argue with.

Shipments and event boundaries are discrete events: domain rows (`trade_shipment`,
`world_event`) hold WHAT; the `scheduled_event` table holds WHEN + ORDER via
`(kind, ref_id)` ([08-timing-engine.md](08-timing-engine.md)). Arrivals land on the 100 ms
grid like everything else (D4). Curriculum: module M5
([18-build-order-and-curriculum.md](18-build-order-and-curriculum.md)).

## 3. The spec

### 3.1 Merchants: the scarce resource

Trading throughput is gated by **merchants**, not by clicks. Constants kept from v1:

| Constant | Value |
|---|---|
| Merchants per MARKET level | **2** (MARKET max 15 → 30 merchants) |
| Carry per merchant | **1000** resources (any mix) |
| Speed | **6 min/tile** ÷ (`speed` × `unit_speed`) — slower than cavalry, faster than nobles |
| Round trip | Merchants travel out, deliver, and travel home; they are unavailable until home |

`availableMerchants(village) = merchantsForLevel(marketLevel) − Σ merchants on any
non-DONE shipment leg − Σ merchants implied by the village's OPEN offers`.

That last term was a v2 fix that has since shipped to live v1 (August 2026 waves):
v1 as audited reserved merchants for shipments only, so ten full-capacity offers could
all be accepted and drive availability negative (audit GAP §3.3 — bounded, but wrong;
measured in reproduction: a 6-merchant village with 30 merchants in flight). Now an
open offer reserves its merchants the same way it escrows its goods — see
`availableMerchants` in `apps/server/src/services/market.ts`, and §8 for the as-built
record. **Commitment reserves capacity**: one rule, both resources.

### 3.2 The three flows, and the escrow pattern

**Concept — escrow.** When a commitment is made (an offer posted), the committed value
moves *immediately* out of the spendable balance into a held state that only two paths can
exit: fulfillment or cancellation. The alternative — checking the balance at fulfillment
time — is a TOCTOU (time-of-check/time-of-use) race: between check and use, the same goods
can be promised twice. Escrow kills the double-spend *by construction*: the goods exist in
exactly one place at every instant, so there is nothing to race. This is how real payment
systems, app stores, and (v2's) markets all work. v1 got this exactly right; keep it verbatim.

| Flow | Mechanics |
|---|---|
| **Direct send** | Sender picks target village + amounts. Requires MARKET ≥ 1, free merchants, same world, non-barbarian target. Resources leave the warehouse in the sending transaction; a `trade_shipment` arrives at the target on the grid; merchants walk home. Subject to §3.3 caps. |
| **Public offer** | Offerer posts `offer{wood,clay,iron}` for `ask{wood,clay,iron}`. The offered goods are **escrowed at creation** (leave the warehouse now) and the carrying merchants are reserved (§3.1). Offers are anonymousless — village, owner, and ratio visible world-wide. |
| **Accept** | Acceptor pays the ask from their own village. Produces **two shipments**: the acceptor's payment to the offerer, and the offerer's escrowed goods to the acceptor — each carried by its own village's merchants. Subject to §3.3 caps on both legs. |

Normative rules:

1. **Ratio cap.** `max(offer,ask)/min(offer,ask) ≤ 3` by total value (v1's `tradeRatioOk`,
   kept). A lopsided "trade" is a gift wearing a trench coat; the cap forces gifts through
   the direct-send path where §3.3's caps see them.
2. **Atomic accept.** Accepting claims the offer first —
   `UPDATE … SET status='ACCEPTED' WHERE id=? AND status='OPEN'`, proceed only if a row
   changed — before any goods move. Two simultaneous accepts MUST produce exactly one
   winner and one `ALREADY_RESOLVED` error (D9 taxonomy). This is the same atomic-claim
   idempotency shape as event resolution (R5): a conditional write only one caller can win.
3. **Cancel.** Cancelling an OPEN offer (same atomic claim, → `CANCELLED`) returns the
   escrowed goods to the warehouse **instantly** — they never traveled, so there is nothing
   to ship back — and releases the reserved merchants.
4. **Locking.** The accept path settles both villages under locks in **sorted village-id
   order** (two players accepting each other's offers must not deadlock AB-BA) — v1's
   discipline, kept, spec'd in [09-api-and-command-pipeline.md](09-api-and-command-pipeline.md).
5. **Delivery.** A shipment arrival deposits into the target (warehouse cap applies —
   overflow is lost; senders are warned in-UI) and schedules the merchants' return leg.
   Both legs are `scheduled_event` rows; a crashed resolver retries idempotently (R5).

### 3.3 Anti-pushing: the net-flow ledger and scaled caps

**Concept — pushing.** "Pushing" is the genre's term for illegitimate resource transfer
into one account — from alt accounts (a **Sybil attack**: one human, many identities), from
quitting friends, or from bought accounts. Left unchecked it decides worlds: the pushed
player fields armies their economy never earned. v1 *as audited* capped offers at 3:1 and
direct sends not at all — the audit called it a HOLE (§3.2) because the standard attack
worked in full. (The August 2026 fix waves closed both channels in the live v1 codebase
with a flat pair cap — §8; v2's scaled-cap design below supersedes it, but the flat cap
is the working reference for the enforcement mechanics.)

v2's answer has two layers: **hard caps** here (rules a bot cannot argue with) and
**detection** in [15-security-and-anticheat.md](15-security-and-anticheat.md) (queries over
the same ledger that catch what caps allow).

**The ledger.** Every inter-player value movement writes a `resource_transfer` row:
`(world_id, from_player_id, to_player_id, wood, clay, iron, source, created_at)` with
`source ∈ {SEND, TRADE, LOOT}`. `TRADE` rows record each accepted offer's two legs netted
as one row per direction. `LOOT` rows record attack plunder between players.
**Net flow** for a pair over a window = Σ(A→B) − Σ(B→A): fair back-and-forth trading nets
near zero and never brushes a cap; one-directional feeding accumulates.

**The caps** (enforced on `SEND` and `TRADE` at commit time, inside the transaction;
`LOOT` feeds detection only — see §3.4 for why):

| Cap | Rule | Default |
|---|---|---|
| Receiver daily net inflow | Net `SEND`+`TRADE` inflow to a player per rolling 24 h ≤ `max(NET_INFLOW_BASE, NET_INFLOW_PER_POINT × points) × speed` | base 20 000; 100 × points |
| Uphill pair cap | If receiver points > `PUSH_RATIO` × sender points ("uphill" — small feeding big), net flow sender→receiver per rolling **7 days** ≤ `UPHILL_CAP_PER_POINT × senderPoints × speed` | ratio 1.25; 10 × sender points |
| Own villages | Transfers between one player's own villages are exempt from both caps (that is logistics, not pushing) but MUST still ride merchants — capacity and travel time are the cost |

A blocked transfer fails with a `PUSH_LIMIT` error naming the window and remaining
allowance — transparent, because honest alliance mates hit these caps occasionally and
MUST be able to understand why. Constants live in rules config
([05-rules-engine.md](05-rules-engine.md)) with the other tunables; sitter-linked accounts
(13 §3.7) count as one economy for every cap in this table.

**Why scaled, not flat:** a flat cap throttles late-game alliances (where a 500k-point
player legitimately receives megatons of defense funding) or fails to stop early-game
pushing (where 20k resources is a decisive head start). Scaling by the *receiver's* points
sizes the allowance to what an economy that size could plausibly absorb legitimately;
the uphill rule additionally pins the classic alt-farm direction by the *sender's* size.

### 3.4 The self-attack shuttle, closed at the rules level

The v1 HOLE (§3.1): attack your own undefended village, win losslessly, loot it, and the
`RETURN` hauls the goods home — troops as unlimited merchants, bypassing MARKET capacity,
ratio caps, and (in v2) §3.3 entirely. Worse, it was the cheapest `LOOT_RACE` score printer.
(Closed in live v1 by the August 2026 waves for the literal own-village case: rejected at
send time as `BAD_TARGET`, and bounced without battle at resolution when ownership changed
mid-flight — §8. The generalized same-economy rule below is still v2 net-new.)

**The v2 rule — the same-economy rule:** loot is **zero** whenever attacker and defender
belong to the same economy: same user (any two characters' villages), or accounts linked
by an active sitter grant in either direction. The battle otherwise resolves normally
(players genuinely test walls this way — keep that), but: no loot, no `resource_transfer`
row, no event progress (§3.6), and the report states "own-economy attack: no plunder."

Enforced in the rules engine at resolution time (not just at send time), so no creative
path — scheduled sends, ownership changing mid-flight, a sitter granted after launch —
reopens it: the check runs against the economy linkage *as of `resolve_at`* (R6).
Same-economy `LOOT` also never enters the ledger, so it cannot poison detection baselines.

### 3.5 World events

Kept from v1: one event always scheduled or active per open world, rotating
`LOOT_RACE → BARB_HUNT → POINTS_SPRINT`, created by a singleton scheduler role behind a
Redis lease (D12 — v1's in-process boolean guard is exactly what R0 forbids).

| Parameter | Value |
|---|---|
| Cadence | Next event scheduled 60 min after the previous ends; runs **48 h** |
| Prize pool | 20 000 wood / 20 000 clay / 20 000 iron (world-config) |
| Prize split | **50% / 30% / 20%** to the top three, deposited into each winner's first village (warehouse cap applies) |
| Badge | Rank 1 earns a permanent `player_badge` (`kind = "event:<TYPE>"`); badges show on profiles |
| Reports | Every ranked participant gets a `SYSTEM` report with final score and place |
| Reversal | Admin tooling MUST be able to revoke a badge and claw back a prize (audited, D11) — v1 had no reversal path (audit GAP §6.2) |

Event boundaries (`event.start`, `event.end`) are scheduled events; standings freeze in the
end handler's transaction, idempotently (atomic status claim, R5).

**The three types:**

| Type | Scores | Baseline |
|---|---|---|
| `LOOT_RACE` | Resources plundered in eligible attacks (§3.6) during the window | none — incremental via `ON CONFLICT` accumulation (v1's race-free upsert, kept) |
| `BARB_HUNT` | Eligible won attacks against barbarian villages | none — incremental |
| `POINTS_SPRINT` | Building-points gained during the window | Snapshot every player's points at `event.start`; live score = `max(0, current − baseline)` |

`POINTS_SPRINT` was v1's only unfarmable event (points come from audited building levels).
The other two were HOLEs (§6.1): an empty, wall-less barbarian falls to one SPEAR with zero
losses, so both loot and wins could be printed at command-cap speed. Hence:

### 3.6 Event eligibility — the farming fix

An attack contributes event score only if **all** of the following hold. Each rule is a
pure predicate in the rules engine, unit-testable in isolation:

1. **Contested.** Defender power > 0 at resolution (a garrison or a wall actually fought).
   Uncontested wins score nothing — they risk nothing.
2. **Not same-economy.** No credit for attacks within a user's or sitter-link's own
   economy (§3.4). This also removes alt-feeding: an alt's village that *defends* is
   contested, but see rule 4.
3. **Diminishing returns per target.** Per attacker, per target village, per rolling 24 h:
   full credit for the first **3** eligible wins, zero after. Rotating a farm circle still
   pays; hammering one pet target does not. (Named for the learner: **diminishing
   returns** — the standard tool when you cannot distinguish honest repetition from
   farming, so you price repetition down instead of banning it.)
4. **Daily ceiling.** Per player per event per UTC day: `LOOT_RACE` ≤ 500 000 × speed
   score; `BARB_HUNT` ≤ 100 wins. A blunt backstop for whatever rules 1–3 miss; world
   config, alarmed in [17-observability-and-operations.md](17-observability-and-operations.md)
   when anyone hits it (hitting the ceiling is itself a detection signal for
   [15](15-security-and-anticheat.md)).

`POINTS_SPRINT` needs no eligibility rules — its input is already integrity-protected.

### 3.7 The macro-economy: sinks and faucets

**Concept — sinks and faucets.** Every persistent-world economy is a bathtub: faucets pour
value in, sinks drain it out. If faucets outrun sinks, resources stop being scarce,
raiding stops mattering, and the game's core loop ([02 §3.1](02-product-spec.md)) dies of
abundance. You cannot tune what you have not enumerated, so the enumeration is spec:

| Faucets (create resources) | Sinks (destroy resources) |
|---|---|
| Mine production (`30 × 1.163^(L−1) × speed`/h per mine — the dominant faucet) | Building costs (dominant early sink) |
| New-village starting stock | Troop training costs — **destroyed on the unit's death**, the genre's master sink: war burns economies |
| Barbarian loot (barb mines produce outside player economies; looting imports it) | Coin minting (83 000/coin) + NOBLE training (150 000 each) — the late-game sink |
| Event prizes (≤ 60 000/48 h/world — deliberately trivial at scale) | Build-cancel haircut (10%) |
| Admin adjustments (audited, D11) | Warehouse overflow (production beyond cap, and deliveries into full warehouses, evaporate) |

Player-to-player loot and all trading are **transfers**, not faucets — they move the
bathtub's water around. That is exactly why §3.3 meters them: transfers change *who* is
rich, which is the whole competitive game.

**The conservation invariant** (testable, and tested in [16](16-testing-strategy.md)):
over any window, for any world,
`Σ player resources(end) − Σ player resources(start) = Σ faucets − Σ sinks`, with every
term attributable to logged causes. A discrepancy is a dupe or a leak, full stop. This
invariant is the economy's equivalent of R5's exactly-once guarantee, and it is cheap to
check continuously because every mutation already flows through one settlement choke point
([09-api-and-command-pipeline.md](09-api-and-command-pipeline.md)).

**Inflation controls**, each a named lever: warehouse caps (idle wealth self-limits), farm
caps (armies — the store of value — are bounded per village), troop attrition (war is the
economy's furnace), noble/coin costs (endgame demands burning millions), and §3.3's caps
(wealth cannot teleport). v2 deliberately adds **no trade tax** — rejected below (§4).

### 3.8 Why trade is the most-exploited system in the genre — and what that costs the test plan

Two decades of Tribal Wars, Travian, and their kin have a consistent record: the
battle engine gets attacked by the clever few, but the *economy* gets attacked by
everyone — pushing rings, self-farming, quit-gifting, real-money resource selling, and
every one of them uses only *legal moves in illegal patterns*. The reason is structural:
combat has one counterparty and public receipts; trade has consenting counterparties and,
without a ledger, no receipts at all. Assume from day one that the market will face more
adversarial creativity than combat.

Consequences, binding on [16-testing-strategy.md](16-testing-strategy.md):

- Every §3.3 cap and §3.6 eligibility rule ships **with an attack test** — a test that
  performs the exploit the rule closes (shuttle runs, alt-feed chains, 3:1 offer ladders,
  offer-merchant overcommit) and asserts the rule holds. The audit's HOLE list is the
  seed corpus.
- The conservation invariant (§3.7) runs in every integration suite and continuously in
  staging chaos runs.
- Concurrency races on market paths (double-accept, cancel-vs-accept, accept during
  conquest of either village) are named tests, same status as v1's dupe-race pair.

### 3.9 Balance-simulation hooks

The economy MUST be provable not just correct but *sane*, before real players arrive.
[16-testing-strategy.md](16-testing-strategy.md) defines a **bot-archetype harness**:
scripted players with fixed strategies run against an accelerated test world (production
code, 100× world speed — worlds-as-shards makes this free, D10). This doc owns the
archetypes and the assertions; 16 owns the harness mechanics.

| Archetype | Strategy | Economy assertions it must satisfy |
|---|---|---|
| `TURTLE` | Builds optimally, never fights | Reaches ACADEMY within the expected day range at speed 1 (pins the baseline curve) |
| `RAIDER` | Farms barbarians on optimal rotation | Total economy ≤ **2.5×** `TURTLE` at day 14 — raiding must beat turtling, but boundedly |
| `TRADER` | Plays the market at best legal ratios | Net worth within ±10% of `TURTLE` — trading redistributes, it MUST NOT create |
| `PUSHER_PAIR` | Alt feeds main at every legal cap, every window | Main's economy ≤ **1.15×** solo `RAIDER` baseline — the §3.3 caps' effectiveness, measured |
| `SHUTTLE` | Attempts self-attack logistics (§3.4) | Gains exactly **0** net resources and 0 event score |
| `EVENT_FARMER` | Optimizes each event type under §3.6 rules | Never out-scores an honest `RAIDER` in `LOOT_RACE`/`BARB_HUNT` |

These assertions run in CI on every change to rules-config constants (D14): a balance
tweak that lets `PUSHER_PAIR` hit 1.3× fails the build before it fails the world.

## 4. Design notes

**Why escrow-at-creation rather than check-at-accept.** The alternative reads plausibly:
"verify the offerer still has the goods when someone accepts." It is a TOCTOU hole with
extra steps — between posting and accepting, the offerer spends the goods, and the accept
either fails (griefable: post offers you never fund) or double-spends. v1 chose escrow and
the audit found zero economy dupes in the market; that is not luck, it is the pattern.
The v2 change — extending the same commitment rule to merchants — closes the one
inconsistency the audit did find (§3.3 overcommit).

**Why caps at the rules level, not detection alone.** Detection ([15](15-security-and-anticheat.md))
is probabilistic, delayed, and needs humans; a rule is instant, exact, and free. The split:
rules bound the *ceiling* of abuse (a capped pusher gains ≤ 15%, per §3.9), detection
prunes the *persistence* of it (the ledger's top one-directional pairs get human review).
Neither replaces the other; v1 had neither, and the audit's P0 list said so.

**Why loot is detection-only, not capped.** A loot cap sounds symmetric but breaks the
game: farming a beaten enemy *is the game* — wars are won by exactly that one-directional
flow. The abusable subset (own alts) is closed exactly by §3.4's same-economy rule;
between genuinely distinct players, sustained one-directional loot is what
[15](15-security-and-anticheat.md)'s alt-cluster queries exist for.

**Why no trade tax.** A percentage burn on trades (rejected) is a real inflation lever,
but it punishes the healthiest behavior in the game (voluntary exchange), pushes trading
into direct sends, and — the killer — makes the `TRADER` archetype strictly worse than
`TURTLE`, deleting a play style. The sinks table shows war and conquest already burn
enough; if a live world proves otherwise, a tax is a one-constant change behind D14's
golden-file gate.

**Why events rotate instead of stack.** One event at a time keeps each one legible (one
leaderboard, one strategy question) and keeps the prize faucet bounded by construction.
Rejected: concurrent events and player-created events — both multiply eligibility surface,
and §3.6 is hard enough to defend once.

**v1 comparison.** Kept: merchant constants, three flows, escrow, atomic accept, sorted-id
locks, 3:1 ratio, event rotation and cadence, 50/30/20 prizes, badges, `ON CONFLICT`
score accumulation, `POINTS_SPRINT` baselines. Fixed: offer merchant reservation (GAP
§3.3), pushing caps + ledger (HOLE §3.2), same-economy rule (HOLE §3.1), event
eligibility (HOLE §6.1), badge/prize reversal (GAP §6.2), singleton event scheduler on a
lease (R0). New: conservation invariant as a running test, archetype assertions in CI.

## 5. Common mistakes

- **Check-then-ship without an atomic claim.** Any "verify status then update" on offers,
  shipments, or events is a race. Claim first with a conditional write; proceed only if
  you won. (Same shape as R5 — learn it once, apply it everywhere.)
- **Refund paths that mint.** Cancel/expire/clawback code is where dupes hide: refunding
  the *ask* instead of the *offer*, refunding on both cancel and expiry, or refunding an
  offer that already shipped. Every refund MUST be the exact inverse of a specific
  escrow, once — enforced by the conservation invariant.
- **Capping gross instead of net flow.** A gross cap punishes honest bilateral trade
  volume; pushing is directional. Meter the net.
- **Closing one transfer channel and forgetting the twin.** v1 ratio-capped offers and
  left direct sends open — the exact asymmetry the HOLE exploited. Any new value channel
  (future gifts, alliance banks, anything) MUST enter the same ledger and caps *by
  design review*, not by memory.
- **Scoring the uncontested.** Any competition scored on wins or volume will be farmed
  through zero-risk repetitions unless eligibility says otherwise. Contested-only + 
  diminishing returns + a ceiling — all three, every time.
- **Prisma-style upsert inside a game transaction.** Find-then-insert races abort the
  surrounding battle transaction; use `INSERT … ON CONFLICT` (v1 learned this in
  production; the comment survives in its `recordEventProgress`).
- **Letting warehouse overflow surprise players.** Overflow-as-sink is correct economics
  and terrible UX when silent; the send/accept UI MUST warn when a delivery will overflow
  the target.

## 6. Exercises

1. Write the escrow state machine for an offer (`OPEN → ACCEPTED | CANCELLED`, goods
   `warehouse → escrow → {shipment, warehouse}`) and prove — by enumerating every
   interleaving of two accepts and one cancel — that goods can never be in two states.
   Then map each interleaving to the conditional write that decides it.
2. Compute merchant logistics: MARKET 10 village, 14 tiles from its target, world speed 1.
   How many resources per hour can it sustain to that target? At what MARKET level does a
   second daily noble-cost transfer (83 000) become a single-trip send? (It cannot —
   show why, from the carry table.)
3. Simulate the §3.3 caps on paper: a 200-point alt feeding a 5 000-point main at speed 1.
   What is the alt's maximum legal contribution in week one? Compare against the main's
   own production from ten level-15 mines and conclude whether pushing is still worth the
   effort — that comparison *is* the design target.
4. Design the detection query (for [15](15-security-and-anticheat.md)) that finds pushing
   rings the caps allow: pairs and *chains* (A→B→C) with high one-directional 7-day net
   flow, excluding same-alliance defense funding bursts during active wars. State your
   false-positive story.
5. Add a hypothetical "alliance treasury" feature (members donate, leaders disburse).
   List every rule in this doc it must inherit (ledger, caps, escrow, conservation,
   archetype assertions) and what new eligibility questions it raises. This is the §3.8
   design-review muscle.

## 7. Definition of done

- [ ] Market integration suite green: three flows end-to-end, double-accept race,
      cancel-vs-accept race, accept-during-conquest, offer-merchant reservation, ratio
      cap, and instant cancel refund.
- [ ] `resource_transfer` ledger written on every SEND/TRADE/LOOT path; §3.3 caps
      enforced transactionally with `PUSH_LIMIT` errors carrying window and remaining
      allowance; sitter-linkage respected.
- [ ] Same-economy rule enforced at resolution time; the shuttle attack test gains 0
      resources and 0 score through every path (immediate send, scheduled send,
      mid-flight ownership change).
- [ ] Event rotation runs behind a Redis lease; start/end handlers idempotent under
      forced double-delivery; standings, prizes 50/30/20, badges, and reversal tooling
      exercised in a test world.
- [ ] All §3.6 eligibility predicates unit-tested in isolation and covered by the
      `EVENT_FARMER` archetype run.
- [ ] Conservation invariant implemented and green in the integration suite and the
      staging chaos run; the six §3.9 archetype assertions wired into CI on rules-config
      changes (D14).

## 8. As-built notes (August 2026): what the live v1 economy enforces today

The fix waves turned several of this doc's "v2 will" statements into "v1 does." The
mechanics below are verified against `apps/server/src/services/market.ts`,
`services/events.ts`, and the regression suite (the send cap, its two-village lock
race, and the shared send↔offer budget in both orders are covered in
`hardening.integration.test.ts`) — they are the reference implementations v2
generalizes, and the spec of record until v2 ships.

### 8.1 The direct-send cap, made atomic

Direct sends to **another** player are capped at `DIRECT_SEND_DAILY_CAP = 100 000`
resources per sender→receiver pair per rolling 24 h (own villages exempt — internal
logistics is core play). Two mechanics matter beyond the number:

- **The check locks the sender's `Player` row.** The 24 h aggregate spans all of the
  sender's villages, but each send transaction previously held only its *origin
  village's* row lock — two sends from two different villages serialized on different
  locks and could both read 90k/100k and both pass. `sendResources` now takes
  `SELECT … FOR UPDATE` on the sender's `Player` row (after the village lock — the
  codebase's canonical village→player lock order) so check-and-insert is atomic per
  player. This is the §5 lesson in miniature: *a cap over a set of rows needs a lock at
  the set's level, not the member's.*
- The aggregate reads `TradeShipment` rows (`kind = "SEND"`, `departedAt` in window),
  served by the `TradeShipment(fromVillageId, kind, departedAt)` index (migration
  `perf_indexes_alliance_shipment`); `DONE` shipments are retained 25 h — one hour past
  the cap's look-back — then pruned by the hourly sweep. Retention and rule windows are
  coupled on purpose; shortening one breaks the other.
- A blocked send fails closed with `PUSHING_CAP` and the remaining allowance, matching
  §3.3's transparency rule (the live code's name for what this doc calls `PUSH_LIMIT`).

### 8.2 The offer net-imbalance rule — the precise spec

Wave 3's game-rule change, and the exact behavior v2's ledger must reproduce. The hole:
with only sends capped, a pusher posts `3000-for-1000` offers all day, an accomplice
accepts each one, and every round trip moves 2000 net resources through a channel the
cap never saw — the 3:1 ratio bounds the *rate* of the laundering, not the total. The
rule, as implemented in `acceptOffer`:

1. Compute `net = (offerWood+offerClay+offerIron) − (askWood+askClay+askIron)`.
   `net > 0` flows offerer → acceptor; `net < 0` flows acceptor → offerer.
2. If `net === 0`, or the two villages belong to the same player, or the offering
   village is barbarian-owned (no player), **no cap check at all** — balanced trades
   and internal logistics stay free. This is why the real market is unaffected.
3. Otherwise identify the paying pair `(fromPlayerId → toPlayerId)` by the sign of
   `net`, lock the payer's `Player` row (same lock, same order as §8.1 — the two cap
   checks serialize against each other), and compute the pair's rolling-24 h
   **pushed total**:
   `Σ SEND(from→to) + max(0, Σ OFFER(from→to) − Σ OFFER(to→from))`
   — sends are gross (they are gifts by definition), offer legs are netted per
   direction (back-and-forth trading cancels out).
4. Reject with `PUSHING_CAP` if `pushedToday + |net| > DIRECT_SEND_DAILY_CAP` — the
   **same** 100k cap, and the same formula runs in **both** check sites:
   `sendResources` also counts `ΣSEND + max(0, netted OFFER legs)`, so the two
   channels genuinely share one budget regardless of which is used first and
   closing one cannot reopen the other (the exact "twin channel" mistake §5 lists —
   an earlier cut of this fix counted offers against sends but not sends against
   offers, leaving a one-way 2× hole; both directions are now enforced and
   regression-tested in both orders).

v2 inherits the *shape* — one budget, all channels, net-metered — and swaps the flat
constant for §3.3's scaled caps and the shipment aggregate for the `resource_transfer`
ledger.

### 8.3 Self-attack shuttle: closed twice

Send time: `createCommand` rejects `ATTACK` where `target.playerId === playerId` with
`BAD_TARGET` ("You cannot attack your own village"). Resolution time: an attack landing
on a village the attacker captured **mid-flight** (the standard noble-train pattern —
wave 1 captures, wave 2 lands seconds later) bounces home without a battle and files a
`SYSTEM` report, `kind: "attack-bounced"`; resolving it would have looted the
attacker's own resources into a cap-free `RETURN` and killed allied support rushed in.
Both paths are regression-tested. Note the divergence from §3.4's design: live v1
*rejects/bounces* rather than resolving lootlessly, and covers only literal same-owner —
the sitter/cluster linkage and the "resolve normally, loot zero" semantics remain v2
work. When v2 ships the lootless rule, the mid-flight bounce test is the seed case for
its linkage-at-resolution race test.

### 8.4 Events: transactional boundaries and the prize pipeline

- **`event.start` is one transaction** (`handleEventStart`): the
  `SCHEDULED → ACTIVE` claim and the `POINTS_SPRINT` baseline snapshot commit
  together. Pre-fix, a crash between them left the event `ACTIVE` with no baseline
  rows — a sprint with no participants — and the idempotency check *blocked the retry
  from repairing it*. The general lesson for R5: an atomic claim makes a handler
  idempotent only if everything the claim guards commits with it.
- **Mid-sprint joiners get baselines.** `seedSprintBaselines(tx, worldId, playerId)`
  runs inside the player-creation transaction on register and world-join; without a
  baseline row the standings join skips the player and they can never score. Any v2
  event with a baseline (`POINTS_SPRINT` here) must treat "player created mid-window"
  as a first-class path, not an edge case.
- **`event.end` is one transaction**: the `ACTIVE → FINISHED` claim, the 50/30/20
  prize deposits into each winner's first village (warehouse cap applies), the winner's
  `PlayerBadge` (`kind = "event:<TYPE>"`), and the per-winner `SYSTEM` reports all
  commit atomically; pushes and socket emits fire post-commit only. The pre-fix shape —
  claim outside, payouts after — lost the payouts permanently on a crash after the
  claim.
- Standings are computed DB-side (join + sort + `LIMIT` in SQL); the old
  load-everything-into-JS version made `GET /events` the cheapest DB-amplification
  DoS in the app. The cadence keeper (`ensureUpcomingEvents`) is still guarded by an
  in-process flag, not a Redis lease — R0's singleton requirement (§3.5) remains open
  v1 debt, deliberate until v2.
