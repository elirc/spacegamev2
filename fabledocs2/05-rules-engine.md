# 05 — The Rules Engine (`packages/rules`)

**Governs:** every game number in v2. **Governed by:** [D4, D6, D7, D8, D14](00-START-HERE.md#4-decision-register) and constraint 5 (every outcome replayable).
**Read first:** [03-architecture-overview.md](03-architecture-overview.md). **Pairs with:** [08-timing-engine.md](08-timing-engine.md) (when rules run), [16-testing-strategy.md](16-testing-strategy.md) (how rules are proven).

---

## 1. What you will learn

- **Pure functions** as an architectural tool: a function whose output depends only on its
  arguments, enforced by the module graph and lint — not by good intentions.
- **Deterministic simulation**: treating time and randomness as *data* passed in, never as
  ambient facts read from the environment.
- **PRNG streams**: giving every event its own independent, seeded random sequence
  (splitmix64 seeding, xoshiro256\*\* generation), and why this beats both `Math.random()`
  and `crypto.randomInt()` for a game that must replay.
- **Rounding discipline**: why "bit-identical" is a design property you engineer with
  defined rounding points, not something floating point gives you for free.
- **Golden-file, property-based, and differential testing** — the three test styles that
  turn a formula catalog into an enforced spec.
- **Versioning an executable spec**: `RULES_VERSION`, golden-file review, and reports that
  remember which rules produced them.

## 2. Context

v1 split the game's brain in half: formulas and `resolveBattle()` lived in
`packages/shared`, but luck rolls, loyalty rolls, loot application, capture cascades, and
event scoring lived in the server's worker
([`apps/server/src/workers/handlers.ts`](../apps/server/src/workers/handlers.ts)). The
pure half was replayable; the stateful half called `Math.random()` at resolve time, which
made constraint 5 unsatisfiable and was flagged as a real vulnerability in
[`../fabledocs/anticheat.md`](../fabledocs/anticheat.md) §7.1.

v2 moves **every decision** into `packages/rules` (D7, R7). The api and resolver load
state, call rules, store results, and emit side effects — they never compute a game number.
The client imports the same package for previews (03 §5), so previews are exact by
construction.

The numbers in this document are **v1's live numbers**, verified against
[`packages/shared/tests/__snapshots__/formulas.test.ts.snap`](../packages/shared/tests/__snapshots__/formulas.test.ts.snap).
v2 is the same game on a sounder spine; a v1 player MUST NOT be able to tell the economy
changed. Where v1 left a `SPEC-GAP`, this document closes it and says so.

Governing decisions: D7 (purity), D4 (the 100 ms grid lives *outside* rules), D6 (rules
compute as-of `resolve_at`), D8 (scheduled sends need a launch computation), D14 (rules
changes gated by golden-file review).

## 3. The purity contract

Normative. The package:

- **MUST NOT** import anything: no npm dependencies, no `node:*` builtins, no other
  workspace package. `rules → (nothing)` is the bottom of the dependency wall (03 §5).
- **MUST NOT** read a clock. `Date.now()`, `new Date()`, `performance.now()` are banned.
  Rules functions take timestamps as `number` (ms since epoch, UTC). The `Date` type
  does not appear anywhere in the package — not even in signatures.
- **MUST NOT** call `Math.random()` or any ambient randomness. Randomness arrives as a
  `Prng` argument (§5).
- **MUST NOT** read `process.env`, config files, or any state outside its own `const`
  tables. World-variable inputs (speed, night window, morale mode) are parameters.
- **MUST NOT** mutate module-level state, log, or throw non-deterministically. Every
  export is referentially transparent: same arguments, same result, forever.
- **MAY** use only these numeric operations on the authoritative path: `+ − × ÷`,
  `Math.sqrt`, `Math.pow`, `Math.floor`, `Math.min/max`, `BigInt` arithmetic. `Math.hypot`
  is banned (§11.2 explains why).

Enforcement is mechanical, in three layers (a rule enforced by review alone decays):

1. **The dependency wall.** ESLint boundaries + `dependency-cruiser` in CI
   ([04-monorepo-and-tooling.md](04-monorepo-and-tooling.md)): any import edge out of
   `rules` fails the build. `package.json` has an empty `dependencies` block and a CI
   check asserts it stays empty.
2. **The lint ban-list**, scoped to `packages/rules/src`: `no-restricted-globals`
   (`Date`, `process`, `performance`, `fetch`, `setTimeout`, `setInterval`, `console`),
   `no-restricted-properties` (`Math.random`, `Math.hypot`), `no-restricted-imports`
   (`node:*` and every bare specifier).
3. **The purity test.** A Vitest suite that stubs `Date.now`, the `Date` constructor,
   `Math.random`, and `performance.now` with throwing traps *before* importing the
   package, imports every module, and runs the entire golden corpus (§13). Any trap
   firing fails the suite. A second pass runs the corpus twice and deep-equals the two
   result sets — the cheapest determinism check that exists.

## 4. Module map

```
packages/rules/src/
  config/
    buildings.ts     BUILDINGS table, STARTING_BUILDINGS, UNIT_UNLOCK_BARRACKS   (as const)
    units.ts         UNITS stat table                                            (as const)
    conquest.ts      COIN_COST, loyalty constants, maxLivingNobles               (as const)
    market.ts        merchant constants, MAX_TRADE_RATIO, tradeRatioOk           (as const)
    premium.ts       BASE_QUEUE_SLOTS=2, PREMIUM_QUEUE_SLOTS=4, isPremium
  formulas/
    economy.ts       productionPerHour, warehouseCapacity, farmCapacity,
                     settleResources, settleLoyalty
    construction.ts  buildCost(For), buildTimeSec(For)
    training.ts      trainTimeSec, unitCost, totalPop
    points.ts        pointsForLevel, buildingPoints, villagePoints
  combat/
    resolve.ts       resolveBattle — the full algorithm of §8
    loot.ts          totalCarry, computeLoot (spillover rule closed, §7.3)
    morale.ts        moraleFactor (§8.2)
    night.ts         isNightAt, nightFactor (§8.3)
  travel/
    travel.ts        distance, travelTimeMs, slowestSpeed
    launch.ts        planScheduledSend (§10)
  conquest/
    capture.ts       decideCapture, POST_CAPTURE_LOYALTY (§9)
  prng/
    prng.ts          splitmix64, xoshiro256**, streamFor, uniform helpers (§5)
  replay/
    replay.ts        replayEvent (§11)
  version.ts         export const RULES_VERSION = "2.0.0"
  index.ts           the public surface; nothing outside src/ imports deeper paths
```

All `config/` tables are `as const` object literals. Static game config lives only in
code, never in the database — balance changes are diffs, reviewable in git (kept from v1).

## 5. Randomness: seeded PRNG streams

### 5.1 Why v1's `Math.random()` was a real defect

Two independent problems, one call site (`handlers.ts:295`, `:353`):

1. **Predictability.** V8's `Math.random()` is xorshift128+ — fast and *not*
   cryptographically secure. Its 128-bit state is recoverable from a handful of raw
   outputs (V8 generates a cache of 64 values and hands them out in reverse, which makes
   recovery more tractable, not less), and v1 *published the outputs*: `battle.luck` was
   written verbatim as a float64 into both battle reports, and the loyalty hit into the
   conquest report. A player firing a burst of attacks and reading back luck values holds
   a sequence of raw generator outputs. In practice recovery was hard only because other
   consumers (worldgen, other battles) interleaved draws — but "hard because of
   incidental interleaving" is not a security property. Knowing the next loyalty roll
   tells you exactly how many nobles a capture needs.
2. **Unreplayability — the worse problem.** Even a never-exploited `Math.random()` makes
   constraint 5 unsatisfiable: no battle can ever be recomputed, no "this fight was
   rigged" ticket can ever be answered with evidence, and the wave test cannot assert
   bit-identical outcomes. v1's audit recommended `crypto.randomInt` as the tactical
   patch; that fixes prediction and *cements* unreplayability. v2 needs the stronger
   property: **deterministic given a secret seed**.

### 5.2 Stream derivation

Every event gets its own independent generator — a **stream** — derived deterministically
from `(world_seed, stream_id)`. Two events never share a stream; replaying one event
never requires knowing about any other. Think of it as dealing every battle its own
pre-shuffled deck, where the shuffle is a pure function of the world's secret and the
event's identity.

All arithmetic is 64-bit via `BigInt`, masked to 64 bits after every operation —
`BigInt` math is exact and identical on every JS engine.

**splitmix64** (the seeder — one 64-bit state, one output per step):

```
GAMMA = 0x9E3779B97F4A7C15
next(state):
  state = (state + GAMMA) mod 2^64
  z = state
  z = ((z XOR (z >> 30)) * 0xBF58476D1CE4E5B9) mod 2^64
  z = ((z XOR (z >> 27)) * 0x94D049BB133111EB) mod 2^64
  return (z XOR (z >> 31)), state
```

**Derivation** — `streamFor(worldSeed: bigint, streamId: string): Prng`:

```
h1 = fnv1a64(streamId, basis = 0xCBF29CE484222325)     // standard FNV-1a, 64-bit
h2 = fnv1a64(streamId, basis = 0x84222325CBF29CE4)     // second basis → second word
x  = worldSeed XOR h1
(o, x) = splitmix64.next(x)
x  = o XOR h2
s0..s3 = four successive splitmix64 outputs from state x
if s0|s1|s2|s3 == 0: s0 = GAMMA                        // all-zero xoshiro state is invalid
return xoshiro256** seeded with (s0, s1, s2, s3)
```

**xoshiro256\*\*** (the generator): the reference algorithm — output
`rotl(s1 × 5, 7) × 9`, then the standard xor/shift/rotl state update. 256-bit state,
period 2^256 − 1, excellent statistical quality, ~20 lines of `BigInt`.

`stream_id` conventions (normative):

| Consumer | `stream_id` |
|---|---|
| Event resolution | the `scheduled_event.id` uuid, lowercase, with dashes |
| World generation | `"spawn:<player_id>"`, `"barb:<x>:<y>"` |
| Anything new | a namespaced string, registered in the draw plan (§5.4) |

### 5.3 The `Prng` API

```ts
interface Prng {
  nextU64(): bigint;                       // raw 64-bit draw
  nextFloat53(): number;                   // Number(nextU64() >> 11n) / 2^53, in [0, 1)
  uniformInt(a: number, b: number): number; // a + Number(nextU64() % BigInt(b - a + 1)); inclusive
  luck(): number;                          // uniformInt(-1500, 1500) / 10_000  → ±0.15 at 1e-4 steps
  loyaltyHit(): number;                    // uniformInt(20, 35)
}
```

`luck()` is uniform in [−0.15, +0.15] by construction and **integer-derived**, so it is
exactly representable, exactly replayable, and safe to publish in reports at full
precision (stream isolation means one event's outputs predict nothing about another's).
`uniformInt` uses plain modulo: the bias is bounded by `range / 2^64` — under 2^−52 for
every range we use — and is accepted in exchange for a fixed one-draw-per-call contract
(design note §14).

### 5.4 The draw plan

The order and number of draws per event kind is **normative**. Consuming draws in a
different order is a rules change (version bump, §12).

| Event kind | Draw 1 | Draw 2 |
|---|---|---|
| `command.arrive` (ATTACK) | `luck()` | `loyaltyHit()` — **always drawn**, even when no noble survives; unused values are discarded so the stream's shape never depends on the outcome |
| `command.arrive` (SCOUT / SUPPORT), `command.return`, `build.complete`, `train.complete`, `trade.*`, `event.*` | none | — |
| worldgen streams | as documented in `prng/` per stream id | — |

### 5.5 Seed secrecy

`world.seed` is a server secret with the same handling class as a signing key
([15-security-and-anticheat.md](15-security-and-anticheat.md)). It MUST never appear in
any API response, socket payload, client bundle, or log line. The derivation above is
*not* cryptographic (splitmix64 steps are invertible); the defense is: secret seed +
per-event stream isolation + heavily truncated published outputs (a battle reveals ~11.5
bits of luck and ~4 bits of loyalty from *different* streams — not enough to reconstruct
any 256-bit state). If the seed ever leaks, the world's future rolls are predictable:
rotate by world (new worlds get new seeds); past replays are unaffected.

## 6. Economy formulas

Every signature below is the real exported name. `speed` is the world speed factor
(`worldSpeed ≥ 0.1`), applied exactly where shown and nowhere else.

### 6.1 Signatures

| Function | Definition | Rounding |
|---|---|---|
| `productionPerHour(level, speed)` | `level === 0 ? 5 × speed : 30 × 1.163^(level−1) × speed` | none (float; feeds anchors) |
| `warehouseCapacity(level)` | `level ≤ 0 ? 500 : floor(1000 × 1.2294^(level−1))` | floor (level-0 floor exact) |
| `farmCapacity(level)` | `240 × level` | exact |
| `buildCost(base, level)` | per resource: `floor(base × 1.26^(level−1))` | floor each |
| `buildTimeSec(baseSec, level, hqLevel, speed)` | `floor(baseSec × 1.18^(level−1) × 0.96^hqLevel / speed)` | floor |
| `trainTimeSec(baseSec, count, barracksLevel, speed)` | `floor(baseSec × count × 0.97^barracksLevel / speed)` | floor |
| `unitCost(units)` | Σ per-unit cost × count | exact (ints) |
| `pointsForLevel(type, L)` | `round(basePoints × 1.2^(L−1))` | half-up |
| `buildingPoints(type, L)` | `Σ pointsForLevel(type, l) for l = 1..L` | — |
| `villagePoints(buildings)` | Σ `buildingPoints` over the village | — |

A fresh village (HQ, TIMBER, CLAY, IRON, FARM, WAREHOUSE at level 1) is worth
**26 points** (10+3+3+3+4+3) — the schema default in [07-data-model.md](07-data-model.md).

### 6.2 Production, warehouse, farm — levels 1–25 (speed 1)

These values are golden. A diff here is a balance change and follows §12.

| Lv | prod/hr | warehouse | farm | Lv | prod/hr | warehouse | farm |
|---|---|---|---|---|---|---|---|
| 1 | 30.00 | 1,000 | 240 | 14 | 213.63 | 14,655 | 3,360 |
| 2 | 34.89 | 1,229 | 480 | 15 | 248.45 | 18,017 | 3,600 |
| 3 | 40.58 | 1,511 | 720 | 16 | 288.95 | 22,151 | 3,840 |
| 4 | 47.19 | 1,858 | 960 | 17 | 336.04 | 27,232 | 4,080 |
| 5 | 54.88 | 2,284 | 1,200 | 18 | 390.82 | 33,479 | 4,320 |
| 6 | 63.83 | 2,808 | 1,440 | 19 | 454.52 | 41,160 | 4,560 |
| 7 | 74.23 | 3,452 | 1,680 | 20 | 528.61 | 50,602 | 4,800 |
| 8 | 86.33 | 4,244 | 1,920 | 21 | 614.77 | 62,210 | 5,040 |
| 9 | 100.41 | 5,218 | 2,160 | 22 | 714.98 | 76,481 | 5,280 |
| 10 | 116.77 | 6,415 | 2,400 | 23 | 831.52 | 94,026 | 5,520 |
| 11 | 135.81 | 7,887 | 2,640 | 24 | 967.06 | 115,596 | 5,760 |
| 12 | 157.94 | 9,696 | 2,880 | 25 | 1,124.69 | 142,114 | 6,000 |
| 13 | 183.69 | 11,921 | 3,120 | | | | |

Two level-0 floors, both deliberate and both **× nothing but what the table says** (verified
against `packages/shared/src/formulas.ts`, which v1 hardened in August 2026):

- A level-0 resource field produces `5 × speed`/hr — the "never fully dead" floor. The
  world-speed factor applies at level 0 too; an implementation that special-cases level 0
  to a flat 5 breaks fast-world economies (v1 shipped exactly that and fixed it).
- A level-0 warehouse stores a flat **500** per resource. The curve's domain starts at
  level 1; evaluating `1000 × 1.2294^(−1)` would silently *under*-cap (≈ 813) — the
  explicit floor is the contract, not an approximation.

### 6.3 Buildings — base table and worked curve

| Building | Max | Base cost (w/c/i) | Base time s | Base pts | Requires |
|---|---|---|---|---|---|
| HQ | 20 | 90 / 80 / 70 | 900 | 10 | — |
| TIMBER | 25 | 50 / 60 / 40 | 600 | 3 | — |
| CLAY | 25 | 65 / 50 / 40 | 600 | 3 | — |
| IRON | 25 | 75 / 65 / 70 | 720 | 3 | — |
| FARM | 25 | 45 / 40 / 30 | 1,200 | 4 | — |
| WAREHOUSE | 25 | 60 / 50 / 40 | 900 | 3 | — |
| BARRACKS | 20 | 200 / 170 / 90 | 1,800 | 4 | HQ 3 |
| WALL | 20 | 50 / 100 / 20 | 3,600 | 4 | BARRACKS 1 |
| MARKET | 15 | 100 / 100 / 100 | 2,700 | 5 | HQ 3, WAREHOUSE 2 |
| ACADEMY | 1 | 15,000 / 25,000 / 10,000 | 21,600 | 50 | HQ 20, BARRACKS 15 |

Worked curve for HQ (verify your implementation against these before writing tests —
they come from the v1 snapshot and MUST match exactly):

| HQ level | Cost w/c/i | Time s (HQ 0) | Time s (HQ 10) |
|---|---|---|---|
| 1 | 90 / 80 / 70 | 900 | 598 |
| 5 | 226 / 201 / 176 | 1,744 | 1,160 |
| 10 | 720 / 640 / 560 | 3,991 | 2,653 |
| 15 | 2,287 / 2,033 / 1,779 | 9,132 | 6,071 |
| 20 | 7,265 / 6,458 / 5,651 | 20,892 | 13,890 |

`STARTING_BUILDINGS = [HQ, TIMBER, CLAY, IRON, FARM, WAREHOUSE]`, all level 1.

### 6.4 Training

`trainTimeSec` scales linearly with `count` and shrinks 3% per Barracks level. Worked
(count 1, speed 1): SPEAR 600 s at Barracks 0 → 442 at 10 → 326 at 20; NOBLE 10,800 →
7,964 → 5,872. Build-queue slots: 2 base, 4 premium (`config/premium.ts`); never
hardcode either number.

### 6.5 Points

`POINT_GROWTH = 1.2`. HQ contributes 10, 22, 36, 53, 74 … cumulative at levels 1–5;
resource fields 3, 7, 11, 16, 22 … (cumulative). Points are pure functions of building
levels — there is no self-reported score anywhere in the game (v1's audit marked this
SOLID; keep it that way).

### 6.6 The settlement contract (continuous state)

Rules own the *math* of lazy settlement; storage and locking belong to
[09-api-and-command-pipeline.md](09-api-and-command-pipeline.md) §4.

```ts
settleResources(
  anchor: { wood: number; clay: number; iron: number; updatedAtMs: number },
  ratesPerHour: { wood: number; clay: number; iron: number },
  capacity: number,
  asOfMs: number,
): { wood: number; clay: number; iron: number; updatedAtMs: number }
// per resource: min(capacity, stored + rate × hoursBetween(updatedAtMs, asOfMs))
// updatedAtMs' = asOfMs. Floats carry the fractional accrual; nothing is lost.

settleLoyalty(
  anchor: { loyalty: number /* int 0–100 */; updatedAtMs: number },
  regenPerHour: number,   // LOYALTY_REGEN_PER_HOUR × worldSpeed = 1 × speed
  asOfMs: number,
): { loyalty: number; updatedAtMs: number }
```

Loyalty is an integer column that regenerates fractionally, so the anchor advances **only
by the whole points actually credited**:

```
value' = min(100, floor(loyalty + hours × regenPerHour))
gained = value' − loyalty
updatedAtMs' = value' >= 100 ? asOfMs
             : updatedAtMs + (gained / regenPerHour) × 3_600_000
```

**Contract L1 (the anti-freeze law), stated as a rules-level property:** for any
`t1 ≤ t2`, `settle(settle(s, t1), t2)` MUST equal `settle(s, t2)`. Naively resetting the
anchor to `asOf` on every settle violates L1 and freezes regeneration on any village
settled more than once an hour — v1 shipped this bug, fixed it, and pinned it with the
regression test *"loyalty regen survives frequent settles"*. In v2, L1 is a named
property test (§13) and the implementation above satisfies it by construction. The same
law holds trivially for resources (float anchors compose exactly).

Settlement always computes **as of `resolve_at`**, never "now" (D6) — the caller passes
the event's slot time.

### 6.7 Other config constants

| Constant | Value | Lives in |
|---|---|---|
| `COIN_COST` | 28,000 w / 30,000 c / 25,000 i | `config/conquest.ts` |
| `maxLivingNobles(coins)` | `coins` | `config/conquest.ts` |
| `LOYALTY_HIT_MIN..MAX` | 20–35 | `config/conquest.ts` |
| `POST_CAPTURE_LOYALTY` | 25 | `config/conquest.ts` |
| `LOYALTY_REGEN_PER_HOUR` | 1 (× speed) | `config/conquest.ts` |
| `MERCHANT_CARRY` | 1,000 | `config/market.ts` |
| `MERCHANTS_PER_LEVEL` | 2 | `config/market.ts` |
| `MERCHANT_SPEED_MIN_PER_TILE` | 6 | `config/market.ts` |
| `MAX_TRADE_RATIO` | 3 (both directions) | `config/market.ts` |
| `MAX_OPEN_OFFERS_PER_VILLAGE` | 10 | `config/market.ts` |
| `DIRECT_SEND_DAILY_CAP` | 100,000 per sender→receiver direction per rolling 24 h (v1 reference — superseded by 14 §3.3's scaled caps) | `config/market.ts` |

`DIRECT_SEND_DAILY_CAP` is **live v1's** anti-pushing ceiling: direct sends count in
full, and an *accepted market offer* counts its **net imbalance** against the same cap
(balanced trades cost nothing; transfers between one player's own villages are exempt).
Enforcement is directional — each sender→receiver direction carries its own 100,000;
B→A is a separate budget. v2 supersedes the flat cap with the scaled design in
[14 §3.3](14-market-events-economy.md) (`NET_INFLOW_BASE`, `NET_INFLOW_PER_POINT`,
`PUSH_RATIO`, and the 7-day uphill cap — those constants are rules-owned and live
here once v2 lands). The cap is a game rule with rules-owned constants; the
enforcement mechanics (sender-row locking, the 24 h shipment window) belong to
[14-market-events-economy.md](14-market-events-economy.md) and [09](09-api-and-command-pipeline.md).

## 7. Units and travel

### 7.1 The roster (v1 verbatim)

| Unit | Atk | DefInf | DefCav | Speed min/tile | Carry | Pop | Class | Cost w/c/i | Train s | Barracks |
|---|---|---|---|---|---|---|---|---|---|---|
| SPEAR | 10 | 15 | 45 | 18 | 25 | 1 | infantry | 50/30/10 | 600 | 1 |
| SWORD | 25 | 50 | 15 | 22 | 15 | 1 | infantry | 30/30/70 | 900 | 3 |
| AXE | 40 | 10 | 5 | 18 | 10 | 1 | infantry | 60/30/40 | 780 | 5 |
| SCOUT | 0 | 2 | 1 | 9 | 0 | 2 | cavalry | 50/50/20 | 450 | 7 |
| LIGHT_CAV | 130 | 30 | 40 | 10 | 80 | 4 | cavalry | 125/100/250 | 1,200 | 10 |
| NOBLE | 30 | 100 | 50 | 35 | 0 | 100 | infantry | 40,000/50,000/60,000 | 10,800 | 15 + Academy |

`class` matters only on offense (§8.1 step 1); a defender's own class is never consulted.
The NOBLE is the slowest unit in the game — it paces every conquest train.

### 7.2 Travel time

```ts
distance(from, to) = Math.sqrt(dx*dx + dy*dy)          // Euclidean; sqrt, NOT hypot (§11.2)
slowestSpeed(units) = max over sent unit types of speedMinPerTile
travelTimeMs(from, to, slowestMinPerTile, speed) =
  round(distance × slowestMinPerTile × 60_000 / speed)
```

Worked: (0,0) → (3,4) is distance 5; an army containing a NOBLE (35 min/tile) at speed 1
travels `5 × 35 × 60,000 = 10,500,000 ms` = 2 h 55 m 00.000 s.

**Quantization happens OUTSIDE rules.** `travelTimeMs` returns exact milliseconds. The
scheduler (08, per R2/D4) computes `raw_arrival = departure + travel` and floors it to
the 100 ms grid: `slot = floor(raw_arrival / 100) × 100`. Rules never see the grid;
they see the slot time as `resolve_at` data. Travel symmetry (`travel(a,b) =
travel(b,a)`) is a named property test.

### 7.3 Carry capacity and loot — spillover rule (SPEC-GAP closed)

`totalCarry(units) = Σ carry × count` over survivors.

```ts
computeLoot(carryCapacity: number, available: {wood, clay, iron}): {wood, clay, iron}
```

Normative algorithm (v1 left "what happens when one resource runs short" as a SPEC-GAP;
this closes it):

1. `total = min(carryCapacity, max(0,wood) + max(0,clay) + max(0,iron))`; if
   `total ≤ 0`, loot is zero.
2. Even split: `share = total / 3`; per resource take `min(share, available)`.
3. **Single spillover pass in fixed order wood → clay → iron**: the shortfall
   (`total − taken so far`) is poured into each resource in that order, limited by that
   resource's remaining room (`available − already taken`), until the remainder is zero.
4. `floor` each resource. The floors may drop ≤ 2 total units of loot versus `total`;
   this is deterministic and accepted.

The fixed order is arbitrary but MUST be fixed — an "even second pass" or
availability-proportional split would also work, but this one is a one-liner, is what v1
shipped, and any change now is a balance diff. Worked example inside §8.5.

Properties (tested): `Σ loot ≤ carryCapacity`; per resource `loot ≤ max(0, available)`;
loot is never negative.

## 8. Combat resolution

### 8.1 Algorithm

```ts
resolveBattle(input: {
  attackers: UnitCounts;                 // sparse { SPEAR?: n, ... }
  defenders: UnitCounts;                 // aggregate of all defender stacks
  wallLevel: number;
  luck: number;                          // draw 1, from the event's stream
  morale: number;                        // §8.2; 1.0 when disabled
  nightFactor: number;                   // §8.3; 1.0 outside the window
}): BattleResult
```

Steps, in normative order:

1. **Class split.** `infAtk = Σ attack × count` over infantry attackers;
   `cavAtk` likewise over cavalry. `rawAtk = infAtk + cavAtk`.
2. **Attacker power.** `atkPower = rawAtk × (1 + clamp(luck, −0.15, +0.15)) × morale`.
3. **Defender weighting by attacker class mix.** `infShare = rawAtk > 0 ? infAtk /
   rawAtk : 1`, `cavShare = 1 − infShare`. Each defending unit contributes
   `(defInf × infShare + defCav × cavShare) × count`. Sum = `baseDef`.
4. **Wall.** `defPower = baseDef × (1 + 0.05 × wallLevel) + 20 × wallLevel`. The
   multiplier scales the garrison; the flat bonus (`WALL_FLAT_DEF_PER_LEVEL = 20`) means
   an *empty* walled village still resists — 1 spear cannot take a wall-20 village
   (10 atk vs 400 flat def).
5. **Night.** `defPower ×= nightFactor`.
6. **Degenerate cases**, checked in this order: no attacking units → nothing happens
   (result records `defPower`, no losses). `defPower ≤ 0` → attacker wins losslessly
   (`ratio = Infinity`), the "undefended barbarian" branch.
7. **Ratio.** `r = atkPower / defPower`. Note `rawAtk = 0` with live defenders gives
   `r = 0`: an "attack" of scouts alone dies to the last unit and scratches nobody.
8. **Loss fractions — the power curve.** If `r ≥ 1`: attacker wins; defender loss
   fraction is `1`; attacker loss fraction is `(1/r)^1.5`. Else: defender wins; attacker
   loss fraction is `1`; defender loss fraction is `r^1.5`. Exactly `r = 1` is an
   attacker win with 100% attacker losses — pyrrhic by design. The 1.5 exponent is the
   genre's "decisive victories are cheap, close victories are ruinous" curve.
9. **Per-stack proportional losses.** The loss fraction applies to **each stack
   independently**: `lost = roundHalfUp(count × fraction)`, `survivors = count − lost`.
   Defender stacks are the `(unitType, origin)` support stacks — the same fraction hits
   every stack, and each stack's losses are attributed to the stack's owning player
   (that attribution is why support stacks are keyed by origin,
   [07-data-model.md](07-data-model.md) §6.3). Because rounding is per stack, the
   defender aggregate may differ from `roundHalfUp(total × fraction)` by a few units;
   the per-stack numbers are the truth.
10. **Conservation.** For every unit type and every stack:
    `losses + survivors = sent`. Property P1, tested exhaustively.

Scout commands (`kind = SCOUT`) do not fight in v2.0: they always succeed and always
survive, exactly as v1 (counter-espionage is a flagged future mechanic,
[15](15-security-and-anticheat.md)). Scouting consumes no draws (§5.4).

### 8.2 Morale (new in v2 — points-ratio handicap)

The genre's anti-bullying handicap: a giant farming a newborn fights at reduced power.

```
moraleFactor(attackerPoints, defenderPoints):
  if defender is barbarian, or attackerPoints == 0, or world config morale == "off" → 1.0
  else → clamp(0.3 + 0.7 × (defenderPoints / attackerPoints), 0.3, 1.0)
```

Points are the *player totals* as of `resolve_at`, passed in by the resolver. A 40,000-pt
attacker hitting an 8,000-pt defender fights at `0.3 + 0.7 × 0.2 = 0.44`. Equal or
larger defenders give 1.0 — morale never boosts. Applied in step 2. Enabled per world
via `world.config.morale` ([02-product-spec.md](02-product-spec.md) owns the tunable).

### 8.3 Night bonus (new in v2 — defense window)

```
isNightAt(resolveAtMs, cfg): floor(resolveAtMs / 3_600_000) % 24 ∈ [cfg.startHour, cfg.endHour)
nightFactor = isNightAt ? cfg.defenseFactor : 1.0     // default {startHour: 0, endHour: 8, defenseFactor: 2.0} UTC
```

The window test uses **`resolve_at`, never the wall clock** (D6): a resolver draining a
backlog at 09:00 still applies the night bonus to a 07:59 slot. Pure integer arithmetic
on UTC ms — no time zones, no DST, no `Date`. Published to players in-game like the grid.

### 8.4 Rounding points

The **only** places a combat number becomes an integer: per-stack losses
(`roundHalfUp`), loot (`floor` per resource). `roundHalfUp(x) = Math.floor(x + 0.5)` for
`x ≥ 0` — identical to `Math.round` for non-negative inputs, named to make the contract
explicit. Every intermediate value (`atkPower`, `baseDef`, `defPower`, `r`, fractions)
stays float64 and is stored in the report at full precision. See §11.2 for why this
discipline is what makes replay bit-identical.

### 8.5 Worked example A — attacker win

Inputs: attacker sends **200 AXE + 50 LIGHT_CAV**; defender garrison **100 SPEAR +
80 SWORD** (all one owner, no support); wall **5**; draw 1 = `uniformInt(−1500,1500)` →
**+800** → luck **+0.08**; morale 1.0 (equal-sized players); day slot (night 1.0).

| Step | Computation | Value |
|---|---|---|
| 1 | infAtk = 200×40; cavAtk = 50×130 | 8,000; 6,500; rawAtk 14,500 |
| 2 | atkPower = 14,500 × 1.08 | **15,660** |
| 3 | infShare = 8000/14500 | 0.551724 (cavShare 0.448276) |
| 3 | SPEAR eff def = 15×0.551724 + 45×0.448276 = 28.448276 × 100 | 2,844.8276 |
| 3 | SWORD eff def = 50×0.551724 + 15×0.448276 = 34.310345 × 80 | 2,744.8276 |
| 3 | baseDef | 5,589.6552 |
| 4 | defPower = 5,589.6552 × 1.25 + 100 | **7,087.0690** |
| 7 | r = 15,660 / 7,087.0690 | 2.209658 |
| 8 | attacker loss fraction = (1/r)^1.5 | 0.304449 |
| 9 | AXE lost = roundHalfUp(200 × 0.304449) = roundHalfUp(60.890) | **61** (139 survive) |
| 9 | LIGHT_CAV lost = roundHalfUp(15.222) | **15** (35 survive) |
| 9 | defender loses 100% | 100 SPEAR, 80 SWORD dead |

Loot: carry = 139×10 + 35×80 = **4,190**. Village holds (1,200 w, 2,600 c, 900 i),
total 4,700. `total = min(4190, 4700) = 4190`; even share 1,396.67 → wood capped at
1,200, iron capped at 900, clay 1,396.67; remainder 693.33 spills (wood has no room) into
clay → clay 2,090. Floor → loot = **(1,200 w, 2,090 c, 900 i)**, sum 4,190 = carry.
Draw 2 (loyaltyHit) = 27, drawn and discarded — no noble was sent, so `decideCapture`
reports no effect. Survivors return home carrying the loot.

### 8.6 Worked example B — defended repel with a snipe

The timeline is the point (glossary: *wave*, *snipe*). All times are slots (D4):

| Slot | Event | seq |
|---|---|---|
| 12:00:00.000 | Attacker's clearing wave lands — wipes the garrison (as in example A) | 8_812_401 |
| 12:00:00.100 | **Defender's snipe**: ally support of 400 SPEAR + 200 SWORD from village S (player P) arrives in the 100 ms gap | 8_812_907 |
| 12:00:00.200 | Attacker's noble train lands: **50 AXE + 1 NOBLE**, luck draw −600 → **−0.06** | 8_812_530 |

Note the snipe's `seq` is *higher* than the noble wave's — it was launched later — but it
resolves first because it is in an earlier slot. Within a slot, `seq` decides (R3);
across slots, `resolve_at` decides. The noble wave now hits a full village:

| Step | Computation | Value |
|---|---|---|
| 1 | infAtk = 50×40 + 1×30 | 2,030 (cavAtk 0) |
| 2 | atkPower = 2,030 × 0.94 | **1,908.2** |
| 3 | infShare = 1 → SPEAR at defInf 15, SWORD at defInf 50 | 400×15 + 200×50 = 16,000 |
| 4 | defPower = 16,000 × 1.6 + 240 (wall 12) | **25,840** |
| 7 | r = 1,908.2 / 25,840 | 0.073847 |
| 8 | defender loss fraction = r^1.5 | 0.020068 |
| 9 | SPEAR lost = roundHalfUp(400 × 0.020068) = roundHalfUp(8.027) | **8** |
| 9 | SWORD lost = roundHalfUp(4.014) | **4** |
| 9 | attacker loses 100% | 50 AXE + 1 NOBLE dead |

Draw 2 = 28, drawn and discarded (`attackerWon = false` → `decideCapture` is a no-op;
the stream advances identically either way). No survivors → no RETURN command. The 8
SPEAR + 4 SWORD losses belong to the support stacks from village S, so player P receives
a support-losses report — attribution flows from stack origin, not from where the troops
died. The noble train is blunted for the cost of twelve defenders: that is what the 1.5
exponent does when `r ≈ 0.07`, and it is why snipes are the defining defensive skill.

## 9. Loyalty and conquest

Constants in §6.7. The capture decision is a pure function (kept from v1, where its
edge-case table was directly unit-testable):

```ts
decideCapture(params: {
  attackerWon: boolean;
  survivingNobles: number;
  targetIsOwnVillage: boolean;
  currentLoyalty: number;      // settled as-of resolve_at, BEFORE the hit
  loyaltyHit: number;          // draw 2
}): { loyaltyHit: number; loyaltyAfter: number; captured: boolean; newLoyalty: number }
```

Decision table (normative; each row is a unit test):

| # | Won | Nobles alive | Target | Loyalty | Hit | Result |
|---|---|---|---|---|---|---|
| 1 | no | any | any | 40 | 27 | no effect (hit 0, loyalty 40) |
| 2 | yes | 0 | enemy | 40 | 27 | no effect — the noble must *survive* |
| 3 | yes | 2 | own village | 40 | 27 | no effect — never self-hit |
| 4 | yes | 1 | enemy | 60 | 25 | loyalty 35, no capture |
| 5 | yes | 1 | enemy | 20 | 20 | after = 0 → **captured** (≤ 0 flips), newLoyalty 25 |
| 6 | yes | 3 | enemy | 10 | 35 | after = −25 → captured, newLoyalty 25, **one** noble consumed as governor |
| 7 | yes | 1 | barbarian | 30 | 30 | captured — barbarians flip like anyone |

**Two noble trains in the same slot** (the case that makes ordering matter): both target
a loyalty-10 village. They resolve in `seq` order (R3). Train 1 hits, `after ≤ 0`,
captures, loyalty resets to 25, owner becomes attacker 1. Train 2 then resolves against
the *new* state: if it belongs to the same attacker it is now `targetIsOwnVillage` →
row 3, no effect; if it belongs to a rival, it hits a fresh 25-loyalty village owned by
attacker 1 (hit 20–35 → possibly an immediate re-capture). Same table, no special case —
that is the payoff of a pure decision function plus deterministic ordering.

Capture side effects (garrison destroyed, support expelled home, train queue canceled,
points recomputed, rimming on last village) are resolution logic owned by
[08](08-timing-engine.md)/[09](09-api-and-command-pipeline.md); rules only decide.

Loyalty regeneration follows the settlement contract of §6.6 — including the
fractional-anchor law L1, which is restated here because conquest is where it bites:
during a noble war a village is settled on every arrival, sometimes hundreds of times an
hour, and a naive implementation silently freezes its recovery at the worst possible
moment.

## 10. Scheduled sends: launch computation (D8)

The player names a desired **landing slot**; the server computes the departure. Rules own
the arithmetic and validation; [09](09-api-and-command-pipeline.md) owns reservation and
the per-village cap; [08](08-timing-engine.md) owns the `command.launch` event.

```ts
planScheduledSend(params: {
  desiredSlotMs: number;    // requested landing time
  travelMs: number;         // travelTimeMs(...) for the selected army
  nowMs: number;            // server time, passed in (time is data)
  minLeadMs: number;        // world config; default 5_000
  maxHorizonMs: number;     // world config; default 48 h
}): { ok: true; departureMs: number } | { ok: false; code: LaunchError }
```

Rules, in check order:

1. `desiredSlotMs % 100 === 0`, else `SLOT_OFF_GRID` — the client picks from the
   published grid (D4), the server re-validates.
2. `departureMs = desiredSlotMs − travelMs` — exact milliseconds; the *departure* need
   not be on the grid, only the landing is.
3. `departureMs ≥ nowMs + minLeadMs`, else `TOO_SOON` — the landing is unreachable.
4. `desiredSlotMs ≤ nowMs + maxHorizonMs`, else `HORIZON_EXCEEDED`.

Worked: desired landing `14:00:00.000`, army paced by a NOBLE over distance 5 → travel
10,500,000 ms → departure `11:05:00.000.` Error codes come from the closed taxonomy in
[06-protocol-and-contracts.md](06-protocol-and-contracts.md). Immediate sends never call
this function: they compute arrival forward (`departure + travel`, floored to the slot)
at the scheduler, per §7.2.

## 11. Replay

### 11.1 API

```ts
replayEvent(worldSeed: bigint, snapshot: EventSnapshot): ResolutionOutcome
```

`EventSnapshot` is the exact input set the resolver assembled at resolution time: event
id + kind + `resolve_at`, attacker units, defender stacks *with origins*, wall level,
target loyalty and points, morale inputs, the world-config subset (speed, night window,
morale mode), and `RULES_VERSION`. The resolver MUST persist this snapshot inside the
report payload ([07](07-data-model.md) §6.7) — a report is not a summary, it is a
*witness*. Replay is then a pure call: derive the stream from `(worldSeed, event.id)`,
run the same resolution path, and compare outcomes under canonical JSON (sorted keys,
`JSON.stringify` number serialization, which is shortest-round-trip and deterministic for
a given float64 on every engine). The admin panel's battle-replay screen (03 §4) is a UI
over this function. Production resolution and replay MUST be the same function — replay
is not a re-implementation, it is a re-invocation.

### 11.2 What "bit-identical" requires

- **No ambient inputs** — the purity contract (§3). This is 90% of it.
- **Defined rounding points only** (§8.4, §6.1). All intermediates are float64; integers
  appear exactly where the tables above say `floor` or `half-up`, and nowhere else.
  Because every player-visible number passes through a rounding point, a last-ulp float
  difference almost never changes an outcome — and the differential gate exists to
  scream if it ever does.
- **Correctly rounded primitives.** IEEE-754 guarantees `+ − × ÷ sqrt` are bit-exact on
  every conforming engine. `Math.hypot` has **no** such guarantee — hence banned; use
  `sqrt(dx² + dy²)` (coordinates are validated to 0…1,000 — the max world `size` and the
  shared map-query bound — so overflow is impossible).
  `Math.pow` with non-integer exponents is also not guaranteed identical across engines;
  within one engine it is deterministic.
- **Engine pinning.** Authoritative resolution and replay run on the same pinned Node
  (V8) version — this closes the `Math.pow` gap for anything that matters. The client's
  Hermes engine may differ in the last ulp on previews; the differential suite (§13)
  runs the golden corpus on both engines and fails the release if any *rounded* output
  ever diverges.
- **`BigInt` PRNG** — exact 64-bit integer math everywhere randomness flows (§5.2).

## 12. `RULES_VERSION` and the migration policy

`version.ts` exports `RULES_VERSION` (semver, starts `"2.0.0"`). Policy, per D14:

- Every report and every `event_result` row stores the `RULES_VERSION` that produced it
  ([07](07-data-model.md)).
- **Any change to an observable output** — a table value, a formula, a rounding point, a
  draw-plan entry — is a **minor** bump, MUST regenerate the golden files, and MUST pass
  golden-file review: the CI diff of `packages/rules/golden/` is a mandatory,
  human-approved artifact of the PR. A rules PR with a dirty golden diff and no version
  bump fails CI mechanically.
- A pure refactor whose goldens are byte-identical is a **patch** bump.
- A change to snapshot shape or the replay API is a **major** bump.
- Each release is tagged `rules-v<version>`. Replaying an old report checks the stored
  version and refuses to run under a mismatched engine, printing the tag to check out.
  We do not maintain multi-version dispatch in-process — old rules live in git, which is
  the point of keeping config in code.

## 13. Test hooks

Owned in full by [16-testing-strategy.md](16-testing-strategy.md); the rules package
ships the hooks:

- **Golden corpus** at `packages/rules/golden/*.json`: `{ name, rulesVersion, input,
  expected }`. Includes: every table in this doc (the §6.2 economy table and §6.3 curves
  MUST match the v1 snapshot values for continuity), both worked examples of §8 *with
  these exact integers*, the §9 decision table, and ≥ 200 randomized-but-frozen battles.
  `pnpm -F rules golden:regen` rewrites; CI fails on dirty regen without a version bump.
- **Property tests** (fast-check), named: P1 conservation (losses + survivors = sent,
  per type per stack); P2 loot bounds (Σ ≤ carry, each ≤ available); P3 determinism
  (same seed + input → deep-equal, twice); P4 stream independence (an event's outcome is
  unchanged by other events existing); P5 monotonicity (defPower non-decreasing in
  defender counts and wall level; morale never > 1); P6 travel symmetry; P7 settlement
  composition (law L1); P8 luck bounds (|luck| ≤ 0.15, 1e-4 grid).
- **Differential runner**: executes the golden corpus under Node/V8 and under Hermes (the
  mobile CI lane runs the same JSON through the bundled rules). Any mismatch in a rounded
  output is a release blocker. This is the "same inputs through client and server builds
  must agree" gate — it is what lets previews and authority share code safely.
- **Purity sandbox** (§3, layer 3).

## 14. Design notes

- **Why not `crypto.randomInt`?** It was v1's recommended patch and it is the wrong v2
  answer: cryptographic randomness is unpredictable *and unreplayable* — it trades away
  constraint 5. The seeded-stream design gets unpredictability from seed secrecy and
  replayability from determinism. Know which property you actually need.
- **Why xoshiro256\*\* and not a cipher-based PRNG (ChaCha)?** ChaCha-based streams would
  make seed-recovery cryptographically hard even with full outputs, but need a real
  implementation dependency or ~200 lines of hot-path code. xoshiro is 20 lines, fast in
  `BigInt`, statistically excellent, and our published outputs are too truncated to
  attack (§5.5). Revisit only if world seeds ever leak.
- **Why modulo instead of rejection sampling in `uniformInt`?** Rejection sampling draws
  a variable number of u64s, so the draw plan (§5.4) would depend on the values drawn —
  a replay hazard for a bias under 2^−52. Fixed cost won.
- **Why per-stack rounding instead of rounding the aggregate?** Attribution. Support
  losses must land on the right owner (v1's best social mechanic depends on it), and any
  scheme that rounds the total then distributes it needs a tie-break rule that is just
  per-stack rounding with more steps.
- **Why is the grid outside rules?** Quantization is a *scheduling* policy (R2, D4):
  it exists so connection quality is not destiny and so ordering is defensible. Rules
  compute physics (exact travel); the timing engine decides when physics is sampled.
  Keeping the grid out of rules means a grid change (100 ms → 250 ms) is not a rules
  version bump and does not touch a single formula.
- **Why floats at all — why not fixed-point integers throughout?** We keep money-like
  *stored* state effectively integral (loot, costs floor to ints; anchors are floats but
  only rules ever move them), while intermediates stay float64 because the alternative —
  scaled-integer pow/exp — means reimplementing `pow` in fixed point, a far larger
  correctness surface than the rounding-point discipline of §11.2. v1 ran floats plus
  defined roundings for a year of simulated worlds without a single conservation bug;
  the property suite is what guarantees that, not the number type.
- **Kept from v1 deliberately:** the formula constants (§6), the class-weighting design,
  the 1.5 loss exponent, the wall multiplier + flat bonus, `decideCapture` as a pure
  function with a testable table, loot spillover, the settle/peek split (math here,
  locking in 09).

## 15. Common mistakes

- **"It's deterministic, I tested it twice."** Twice on one machine, one engine, one
  timezone. Determinism is a property you *enforce* (purity wall, injected time, golden
  corpus on two engines), not one you observe.
- **Passing `Date` objects into rules.** A `Date` drags a clock and a timezone into
  scope and invites `.getHours()` (local time!) bugs — the night-bonus window computed in
  the player's timezone is a classic. Numbers only; UTC only.
- **Resetting the loyalty anchor on every settle.** The L1 violation. v1 shipped it;
  you will too if you don't test the composition law.
- **Drawing randomness conditionally.** `if (nobleSurvived) hit = prng.loyaltyHit()`
  changes the stream shape based on outcome; the next refactor that reads the stream
  after it silently changes every subsequent draw. Fixed draw plan, always.
- **Rounding early.** Rounding `atkPower` "to keep numbers tidy" before the ratio
  changes battle outcomes at the margin and diverges from this spec. Round only at the
  §8.4 points.
- **Letting one more `Math.random()` in "just for a cosmetic shuffle."** The lint wall
  exists because the first exception becomes the tenth. Cosmetic randomness belongs in
  the client, not in rules.
- **Editing a table and hand-editing the golden file to match.** The golden regen script
  exists so the diff is *generated* and reviewed. Hand-edited goldens are how a wrong
  formula gets a passing test.

## 16. Exercises

1. **Implement the PRNG from §5.2 alone** (splitmix64, FNV-1a 64, xoshiro256\*\*, the
   derivation). Have a teammate implement it independently from the same text. Expected:
   for `worldSeed = 1n`, `streamId = "test"`, your first ten `nextU64()` values agree
   bit-for-bit. If they do not, the spec text or your reading of "mod 2^64 after every
   operation" is at fault — find which.
2. **Write P1–P8** as fast-check properties. Then mutate the engine (flip the wall
   multiplier's sign; make `uniformInt` exclusive of `b`) and confirm P5 and P8 catch
   the mutants. Expected: each seeded mutation is killed by a named property, and you
   can say which property owns which invariant.
3. **Hand-compute a battle**, then verify: 300 AXE + 40 LIGHT_CAV vs 150 SPEAR +
   60 SWORD, wall 8, luck −0.03, morale 1.0, day. Work every step of §8.1 on paper.
   Answer key: `r ≈ 1.95688`; attacker loses 110 AXE and 15 LIGHT_CAV; defenders are
   wiped. Your engine must produce those integers exactly.
4. **Replay drill.** Take a stored report fixture, run `replayEvent`, confirm equality.
   Then perturb one defender count in the snapshot by 1 and rerun. Expected: a mismatch
   report that pinpoints the first diverging field — this is the workflow of a support
   engineer answering "this battle was wrong."
5. **Short essay** (half a page): why does `crypto.randomInt` satisfy §5.1's problem 1
   but not problem 2, and which of the five constraints (00 §3) does each problem map
   to? Expected: problem 1 → constraint 1 (hostile client, prediction); problem 2 →
   constraint 5 (replayability), and the observation that only determinism serves both.

## 17. Definition of done

- [ ] `packages/rules` builds with zero runtime dependencies; the dependency wall and
      ban-list lint are green in CI and fail on a seeded violation.
- [ ] Purity sandbox test green: full corpus under throwing clock/random traps.
- [ ] Golden corpus committed; the §6.2/§6.3 values match the v1 snapshot byte-for-byte
      (continuity proven), and both §8 worked examples exist as unit tests asserting
      these exact integers.
- [ ] Property suite P1–P8 green; each property kills its designated mutant.
- [ ] Differential runner executes the corpus on V8 and Hermes; green.
- [ ] `RULES_VERSION` exported; the report pipeline stores it; a rules PR with changed
      outputs and no version bump fails CI.
- [ ] A teammate can replay a production battle from its report snapshot alone, on a
      clean checkout, and get byte-identical output.

---

*Next: [06-protocol-and-contracts.md](06-protocol-and-contracts.md) — the contracts that
carry these numbers to the client.*
