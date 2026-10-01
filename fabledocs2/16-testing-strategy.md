# 16 — Testing Strategy

**Governs:** every test in the repository; the CI gates that enforce the rest of the pack.
**Governed by:** [D4–D7, D8, D9, D14](00-START-HERE.md#4-decision-register); enforces R1–R7 from [03-architecture-overview.md](03-architecture-overview.md).
**Read first:** [05-rules-engine.md](05-rules-engine.md), [08-timing-engine.md](08-timing-engine.md). Companion: [15-security-and-anticheat.md](15-security-and-anticheat.md) (the exploit rules §11 pins), [17-observability-and-operations.md](17-observability-and-operations.md) (the SLIs §8 asserts).

---

## 1. What you will learn

- **Property-based testing**: stating invariants ("troops are conserved") instead of
  examples, and letting a generator hunt the counterexample you did not think of.
- **Golden-file testing**: pinning complex outputs as reviewed artifacts, and running a
  human review gate (D14) so behavior changes are deliberate diffs, never drift.
- **Determinism testing**: proving "same inputs, same outputs" under concurrency, retries,
  lag, and randomized interleavings — the hardest property to retrofit and the cheapest
  to build in.
- **Chaos engineering**: killing your own processes on purpose, at the worst possible
  moments, until crashes are boring.
- **Simulation testing**: running the whole economy at 1000× to answer balance questions
  before players do.
- **Load modeling and SLI/SLO thinking**: turning "it should be fast" into numbered
  assertions that fail a build.

## 2. Context

The governing principle, which decides every priority call in this document:

> **A wrong number is worse than a crash.** A crashed server comes back and players shrug.
> A mistimed wave — a snipe that resolved on the wrong side of a noble train — costs a
> player weeks of production and permanently costs their trust in the game's fairness.
> Constraint 4 and constraint 5 exist for the same reason this test program does.

Consequences of the principle:

- Correctness suites (rules, timing, determinism) run on **every commit**; performance
  and balance suites run nightly. A slow answer is a bug; a wrong answer is a crisis.
- The most valuable tests assert *exact* state, not "no error was thrown."
- Determinism (D5–D7) is what makes exactness affordable: because outcomes are
  reproducible, expected values can be hand-computed once and pinned forever.

D14 makes CI the spec's enforcement arm: golden review for rules changes, the wave and
lag-invariance tests on every resolver commit, chaos weekly, red gates blocking the
phase. Each section below is written to be turned into a CI epic: a named suite, its
fixtures, its assertions, and where it runs (§13 wires them together).

## 3. The strategy table

| Layer | What it proves | Runs where | Speed |
|---|---|---|---|
| Unit | Every formula's boundary behavior | `packages/rules`, pure | ms |
| Property | Invariants over generated inputs (fast-check) | `packages/rules`, pure | seconds |
| Golden | ~200 reviewed battle scenarios, byte-pinned | `packages/rules`, pure | seconds |
| Integration | API routes + DB + locking discipline | `apps/api` against docker Postgres/Redis | minutes |
| Determinism/timing | R2–R6 under concurrency and lag | `apps/resolver` against docker stack | minutes |
| Simulation | 30-day economy at 1000×, 10k bots | dedicated harness, nightly | ~1 h |
| Load | Numbered throughput/latency targets | staging-shaped env, nightly/weekly | hours |
| Chaos | Crash/partition/skew safety | staging-shaped env, weekly | hours |
| Security/exploit | The [15](15-security-and-anticheat.md) rules + races + tampering | integration env | minutes |
| Device | Push, IAP, Live Activities, lifecycle | real hardware, pre-release | manual+scripted |
| Human | Golden review gate, playtests | PR review / staging world | — |

The pyramid is deliberate: the pure layers at the top of the table are where *game
correctness* lives, because D7 made the rules pure and therefore cheaply testable. The
expensive lower layers exist to prove the pure results survive infrastructure.

## 4. Rules-engine tests

All of §4 lives in `packages/rules`, imports nothing, and runs in milliseconds — which is
what lets it run on literally every commit (D7 pays for itself here first).

### 4.1 Unit boundary matrix

Every exported formula **MUST** have example tests at its boundaries. The matrix rows are
formulas; the columns are the boundary classes each must cover:

| Boundary class | Examples |
|---|---|
| Zero/identity | level 0, empty army, zero distance, zero resources |
| One | level 1, single unit, adjacent tile |
| Max | max level, farm-cap army, map-diagonal distance |
| Just-below / just-above thresholds | loyalty 1 and 0; warehouse cap ± 1; r = 1 ± ε |
| World-speed extremes | speed 0.5, 1, 5, 100 (the accelerated-test-world speed) |
| Degenerate combat | no attackers; zero defense with and without wall; both zero |

v1's snapshot suite (`packages/shared/tests/formulas.test.ts`, levels 1–25 pinned so
rebalancing must be a deliberate diff) is the model; keep the technique, regenerate the
numbers from [05-rules-engine.md](05-rules-engine.md).

### 4.2 Property tests

Written with **fast-check**, minimum 1,000 generated cases per property in CI, seed
logged on failure so every counterexample is reproducible. The normative property list —
each phrased as the assertion to implement:

| # | Property | Assertion |
|---|---|---|
| P1 | **Conservation of troops** | For every unit type and every stack (attacker and each defender support stack): `losses + survivors === sent`. No battle creates or destroys a unit. |
| P2 | **Non-negativity** | No output field — survivors, losses, loot, loyalty, resources — is ever negative or `NaN`. |
| P3 | **Attacker monotonicity** | With defense, wall, and PRNG seed held fixed: adding units to the attacking army never decreases any attacker survivor count and never flips a won battle to lost. |
| P4 | **Determinism** | `resolve(input)` deep-equals `resolve(input)` — same object, twice, including PRNG-derived fields. |
| P5 | **Support-order commutativity (where expected)** | Permuting the *input order* of defender support stacks changes nothing: aggregate outcome identical, per-stack loss attribution identical per stack identity. |
| P6 | **Sequence NON-commutativity (where expected)** | Two attacks A and B resolved A-then-B vs B-then-A against the same village **MAY** differ — and for generated cases where A kills the garrison, **MUST** differ. This is R3 by design: order is meaningful, which is exactly why `seq` exists. The test documents intent; do not "fix" it. |
| P7 | **Travel symmetry** | `travelTime(a, b, army, speed) === travelTime(b, a, army, speed)` for all coordinates and armies. |
| P8 | **Loot bound** | `lootTotal ≤ min(carry capacity of survivors, resources available at resolution)`, per resource after redistribution. |
| P9 | **Serialize roundtrip** | `deserialize(serialize(x))` deep-equals `x` for battle inputs, outputs, and reports; and a report's stored replay input re-resolves to the report's stored outcome (constraint 5 in miniature). |
| P10 | **PRNG stream stability** | The stream for `(world_seed, event_id)` is identical across calls and across process restarts; distinct `event_id`s produce streams passing basic independence checks. |

### 4.3 The golden fixture program

~**200 hand-authored scenarios** as committed JSON: input (armies, buildings, wall,
loyalty, morale, seed) and expected output (full battle result and report), organized by
family. Goldens answer the question properties cannot: *is this exact outcome the game we
designed?*

| Family | Scenarios cover |
|---|---|
| Clean clear | Standard nuke vs standard defense across the tech spread |
| Exact tie | `r = 1` and the ± ε neighbors — the branch players will argue about |
| Morale extremes | Big-vs-small and small-vs-big at the morale clamps |
| Luck extremes | Seeds chosen to produce min/max luck; luck flipping a close battle |
| Wall levels | 0, 1, mid, max; wall with empty garrison (flat bonus only) |
| Noble trains | 1, 2, 3, 4-noble trains; loyalty crossing 0 mid-train; second train hitting the fresh 25 |
| Snipe between waves | Defense landing in the 100 ms slot between clear and train — the scenario the wave test (§5.2) runs live |
| Dodge | Garrison out at landing, returns next slot; attacker hits air |
| Support timing | Identical support arriving one slot before vs one slot after the nuke — two goldens, different outcomes, both correct |
| Loot redistribution | One resource short; carry-limited; empty village |
| Conquest cascade | Capture with support expulsion, queue cancellation, rim respawn |
| Scheduled sends | D8 launch-time computation at grid edges and cap boundaries |

Fixture rules: hand-authored means *hand-derived* — each family's README shows the
arithmetic for at least one scenario, because a golden nobody can recompute is a
tautology. Scenario ids are stable forever; new mechanics add families, never repurpose
ids.

### 4.4 The golden review gate (D14)

Mechanics of the gate, exactly:

1. CI resolves all fixtures on every PR. Byte-identical output → green, no ceremony.
2. Any diff → the build fails **unless** the PR carries the `rules-change` label, and the
   gate job renders a human-readable diff report per changed scenario: before/after
   survivors, loot, loyalty, and the delta in plain numbers.
3. A `rules-change` PR **MUST** have a second approver on the diff report itself and a
   changelog entry stating the intended balance effect.
4. Goldens are regenerated only by the dedicated `regen-goldens` command, which refuses
   to run with a dirty working tree. Hand-editing expected output is forbidden and
   detectable (the regen output is canonical-formatted).

The gate's purpose is cultural as much as technical: after it exists, "the combat math
changed" is always a *decision* with a reviewer's name on it, never a surprise.

## 5. The timing suite

The heart of the program, because it tests the heart of the system
([08-timing-engine.md](08-timing-engine.md)). Everything here runs against real Postgres
and a real resolver — determinism claims about concurrency are worthless in mocks.

### 5.1 Ordering-determinism test

Proves R2–R4 mechanically:

- Insert **500 events targeting one village, all in the same 100 ms slot**, from **20
  parallel connections in randomized insertion order**, with `seq` values assigned at
  creation per D4.
- Run the resolver to drain.
- Assert: resolution order is **strictly `seq`-ascending** (from resolver logs/audit
  rows); final village state and every report are **byte-identical across 100 repeated
  runs** of the whole test with fresh randomized insertion orders.
- Any nondeterminism is a released-game dispute waiting to happen; the test names the
  first divergent event id on failure.

### 5.2 THE WAVE TEST — the flagship

One scenario, specced completely, run on **every resolver commit** (D14). It encodes the
game's hardest promise (constraint 4) as a single repeatable assertion.

**Fixture.**

- One defender village D: known garrison, wall level 10, loyalty 100, support from two
  allied villages already present (distinct stacks, per-origin attribution matters).
- **20 attackers × 4 waves each = 80 armies**, landing inside a **2-second window**
  (20 slots on the 100 ms grid). Wave composition per attacker: wave 1 clear (offense),
  wave 2 noble train (4 nobles + escort), waves 3–4 loot sweeps.
- Landing plan (prescribed, committed as JSON like a golden): attackers interleaved
  across slots so most slots hold 4 armies; `seq` order within each slot prescribed.
- **The snipe**: one defender-allied support command scheduled to land in the **100 ms
  slot between attacker 1's wave 1 (clear) and wave 2 (noble train)** — timed defense
  that must kill the train. This is the play the whole timing engine exists to honor.

**Execution.** All 80 + 1 commands are created through the real API intake path (D9
idempotency keys and all), then the resolver drains the window.

**Assertions.**

1. All 80 armies resolve **exactly once** — no double resolution, none lost
   (count of resolution rows = 80, unique on event id).
2. Resolution order across the window is exactly the prescribed `(resolve_at, seq)`
   order.
3. The snipe resolves **after** attacker 1's clear and **before** the noble train; the
   train hits reinforced defense and the nobles die; D is **not** captured.
4. Final state — garrison, per-stack support losses, resources, loyalty, all 81+ reports
   — **matches the hand-computed expectation** committed with the fixture (derived like
   a §4.3 golden, seeds fixed by D7).
5. Repeat the full test **50 times**: byte-identical every time.
6. Repeat under **10× background load** (a script hammering unrelated villages on the
   same worker set): still byte-identical. Load may change *when*, never *what* (D6).

**Failure policy.** Red wave test blocks merge, no override label exists. If the wave
test is flaky, the *resolver* is flaky — that is the finding, not the test's.

### 5.3 Lag-invariance test

Proves R6/D6 directly:

1. Run the §5.2 wave normally; snapshot final state + all reports.
2. Reset. Re-create the identical fixture. **Pause the resolver for 10 minutes
   straddling the landing window** (events fall due while nothing runs). Resume; drain
   the backlog.
3. Assert the snapshot is **bit-identical** to run 1 — same losses, same loot (resource
   settlement as-of `resolve_at`, not catch-up time), same reports, same follow-on event
   times.

If this fails, something in the resolution path read `now()` — the exact bug class R6
names, invisible in healthy dev environments and catastrophic in the first slow deploy.
The test failure message says so, verbatim, to save the next junior an afternoon.

## 6. Chaos suite

Weekly (D14), staging-shaped environment, real processes. Chaos engineering here means:
inject the failure from the [03](03-architecture-overview.md) failure-mode table, then
assert the *game outcome* — not merely "it recovered."

| Injection | Method | Assertions |
|---|---|---|
| Resolver SIGKILL | Kill −9 at **200 randomized points** per run, instrumented to include the nasty windows: mid-transaction, after claim / before resolve, after resolve / before status update | Every due event eventually resolves **exactly once**; final state equals an uninterrupted control run; no orphaned claims after lease expiry |
| DB partition | Drop resolver↔Postgres connectivity 30 s mid-drain | In-flight transactions roll back cleanly; backlog drains after heal; outcomes equal control (R6) |
| Duplicate resolver | Force two resolvers onto the same shard (lease bypass) | Lease normally prevents; when raced anyway, the per-event atomic claim makes the loser a no-op — zero double resolutions across 10k events |
| Clock skew | Skew one resolver host ±500 ms, then ±5 s | Outcomes unchanged (stored `resolve_at`, never wall clock); the skew alarm fires and the worker stops claiming at the threshold ([17](17-observability-and-operations.md)) |
| Clock step / DST / leap | Step host clock backward 1 h and forward 1 h mid-run; run a fixture across a DST boundary and a leap-second table entry | No event resolves twice or never; UTC-everywhere means DST is a rendering concern only — this test keeps it that way |
| Redis loss | Flush/kill Redis mid-load | No game state affected (D3); limits and leases re-establish; sockets reconnect; assert via [15](15-security-and-anticheat.md)/[10](10-realtime-and-notifications.md) recovery checks |

Chaos runs publish the same metrics as production ([17](17-observability-and-operations.md)),
so every injection doubles as an alert-rule rehearsal: each injected failure **MUST**
fire the alert that claims to catch it.

## 7. Client timing and agreement tests

The client cannot corrupt state (R1), but it can *mislead the player about time* — and a
misleading countdown loses the same trust a wrong battle does.

### 7.1 Client/server agreement canary

A synthetic account plays continuously in production: builds, sends, schedules. A checker
compares client-side predicted values (the preview path through shared rules) with
server-authoritative results for every action. **Any divergence pages** — it means
preview and authority have drifted, i.e. a protocol or rules-version skew reached
production ([06-protocol-and-contracts.md](06-protocol-and-contracts.md)).

### 7.2 Network-shaping matrix

Client timing behavior **MUST** be tested under shaped networks, not office Wi-Fi. The
matrix: RTT {50 ms, 200 ms, 800 ms} × loss {0%, 2%, 10%} × jitter {0, ±150 ms}, applied
via a shaping proxy in E2E runs. Under **every** cell:

- **Scheduled sends land 100% exactly** on the requested slot. This is D8's fairness
  argument made testable: because the *server* computes launch and dispatch, the
  player's connection quality must have zero effect on landing accuracy. If any cell
  shows a missed slot, the scheduling path has a client-side dependency it must not have.
- Clock-offset estimation (D13 minimum-RTT sampling) converges; displayed countdowns are
  within one grid slot of server truth.
- Command submission under loss retries idempotently (D9) — exactly-once intent, no
  double-sends, verified server-side.

### 7.3 Countdown drift

With the app foregrounded 30 minutes on a skewed-clock device (device wall time set ±20
min): every visible countdown drifts **≤ 100 ms** from server truth over the session
(monotonic clock + offset per D13, never device wall time). Automated via a debug
overlay that samples countdown-vs-server delta.

### 7.4 Resume and resync

After each backgrounding interval in the §12 matrix, on resume the client **MUST**:
fetch the watermark delta ([10-realtime-and-notifications.md](10-realtime-and-notifications.md)),
reconcile every in-flight timer (completed things completed, pending things at correct
remaining time), and render zero stale countdowns — asserted by comparing every rendered
timer against fresh server state.

## 8. Scheduling-lag SLI assertions

Scheduling lag — `resolved_at − resolve_at` per event — is the system's #1 SLI
([17-observability-and-operations.md](17-observability-and-operations.md) owns the
production SLO; this section makes it a *test* assertion so regressions never reach
production). Under the §10 thundering-herd load profile, the resolver **MUST** hold:

| Percentile | Bound |
|---|---|
| p50 | < 50 ms |
| p99 | < 300 ms |
| p99.9 | < 1 s |

The load harness computes these from resolver metrics over the run and fails the build
outside bounds. A lag regression is a fairness regression: lag never changes outcomes
(D6, §5.3 proves it), but it delays reports and live-follow moments the product promises.

## 9. Economy simulation harness

Balance questions ("is the whale multiple bounded?", "can a casual survive week one?")
cannot be answered by unit tests and must not be answered by shipping. The harness runs
the **real** engine — rules package, real resolver, accelerated world config at 1000× —
over a simulated 30-day world with **10,000 scripted players**, nightly.

**Archetypes** (behavioral scripts, tunable mix):

| Archetype | Behavior |
|---|---|
| turtle | Max defense, never attacks, walls and stacks |
| rusher | Early aggression, all-in offense |
| farmer | Optimal barbarian-raiding loops |
| optimal | Plays the theoretical best line (the bot from [15](15-security-and-anticheat.md) §5.4's nightmares — deliberately included) |
| casual | 2 sessions/day, 10 minutes, suboptimal choices |
| whale | casual cadence + maximum D15-legal convenience spending |

**The assertion table** — every run must land inside every band, or the run is red:

| # | Assertion | Band |
|---|---|---|
| E1 | Point spread: p90/p10 player points at day 30 | within the configured band (world-config; initial 20×) |
| E2 | No archetype dominance | no archetype wins (top-decile share) > 60% of runs |
| E3 | Casual viability | casual archetype still holds ≥ 1 village at day 30 in ≥ 80% of runs |
| E4 | Whale multiple | whale points ≤ configured multiple of matched casual (D15's "convenience only" made numeric) |
| E5 | Per-capita resource stability | world resource-per-player curve stays inside band — detects inflation/drain spirals |
| E6 | Defense math sanity | standard nuke into a fully stacked village loses; the same nuke into the unstacked equivalent wins |
| E7 | Conquest rate | villages conquered/day/100 players inside band — detects both stalemate and snowball metas |

The harness is **red-gating on balance PRs**: any PR labeled `rules-change` (§4.4) runs
the simulation before merge, and out-of-band results block. Nightly runs trend the same
numbers so drift is visible before it is a crisis. Seeds are logged; any anomalous world
is replayable (constraint 5) for postmortem.

## 10. Load tests

Numbered scenarios, staging-shaped environment, nightly (short forms) and weekly (full).
Every scenario asserts the §8 lag SLIs plus scenario-specific bounds.

| # | Scenario | Profile | Pass criteria |
|---|---|---|---|
| L1 | World start | 5,000 registrations in 10 min (spawn + barbarian seeding is the most write-heavy path) | All succeed; API p99 < 1 s; no spawn-collision errors surface to users |
| L2 | Thundering herd | 500 armies landing across 20 villages within 3 s, while 5,000 clients poll and 200 chat msg/s flow | Lag SLIs hold; per-village order strictly `(resolve_at, seq)`; socket delivery lag bounded ([17](17-observability-and-operations.md)) |
| L3 | Prime time | 20,000 concurrent players, mixed realistic op mix, 4 h | SLIs hold for the full window; no memory growth trend on api or resolver |
| L4 | Soak | 72 h at 50% peak | `scheduled_event` churn stable: partition creation/detach on schedule, autovacuum keeps up, claim-query p99 flat over the whole run ([07-data-model.md](07-data-model.md) partitioning) |
| L5 | Cold-start drain | Stop the resolver, accumulate **200k overdue events**, restart | Backlog drains in `(resolve_at, seq)` order; **final state identical to a never-stopped control world** (R6 at scale); drain rate ≥ target; no starvation of any shard |

L5 is the operational twin of §5.3: the runbook for "resolver was down"
([17](17-observability-and-operations.md)) cites this test as the reason catch-up is
safe to run at full speed.

## 11. Security and exploit tests

The executable form of [15-security-and-anticheat.md](15-security-and-anticheat.md).
Every closed HOLE/GAP has a test that fails if it reopens.

### 11.1 The concurrency catalog

Pattern: fire **N = 50 parallel copies** of the same mutation and assert the invariant
held. v1 proved this catches real bugs (its two dupe races are pinned exactly this way);
v2 runs the full catalog:

| Race | Invariant asserted |
|---|---|
| Double-send same troops | Garrison never negative; total marching + garrisoned = owned |
| Recall + resend race | A returning army cannot be re-dispatched before it lands; unit conservation holds |
| Overlapping support/attack sets | Same troops cannot be in two commands; per-stack attribution consistent |
| Double market accept | One acceptance wins; goods move exactly once; merchant counts consistent |
| Double cancel refund | Refund paid exactly once; queue repricing consistent |
| Parallel spend | Resources never negative; total spent ≤ balance (v1's PARALLEL-SPEND RACE, kept) |
| Parallel schedule (D8) | Reserved troops reserved once; per-village scheduled-command cap never exceeded |

### 11.2 Input-tampering matrix

Every mutating endpoint is fuzzed with the hostile-value matrix; the assertion is always
a clean taxonomy error (D9), never a 500, never silent acceptance:

negative counts · `Number.MAX_SAFE_INTEGER` and beyond · `NaN`/`Infinity` · floats where
integers are required · out-of-map coordinates · self-target where forbidden ·
`desiredLandingAt` in the past, beyond horizon, and **off the 100 ms grid** (must snap or
reject per [08-timing-engine.md](08-timing-engine.md), never store sub-grid) ·
client-supplied durations/costs/arrival times (**MUST be ignored** — assert the server
value used, not just "no error") · oversized strings and arrays · unknown fields (strict
schemas per D9).

### 11.3 Authorization sweep

A generated IDOR sweep: for **every** endpoint carrying an object id, call it as (a) a
different player in the same world, (b) a player in a different world, (c) an unverified
account, (d) a banned account. Expected results are declared per route in the protocol
package and asserted mechanically — new endpoints join the sweep by existing, not by
someone remembering.

### 11.4 Idempotency replay

For every mutation: replay the same idempotency key (a) after success → same response,
no second effect; (b) concurrently → exactly one effect; (c) after a taxonomy error →
retriable per D9 semantics; (d) with the same key but different body → rejected. The
suite asserts effects at the DB level, not response equality alone.

### 11.5 Purchase integrity

Against store sandboxes: receipt validated server-side (D15), replay and forgery rejected,
duplicate receipt credited once, and **refund clawback** — a sandbox refund revokes the
entitlement and writes the audited adjustment — verified end-to-end.

## 12. Device and lifecycle matrix

Simulators lie about push, IAP, background execution, and Live Activities; this layer
runs on **real hardware** before every release train: current iOS + previous major,
mid-tier and low-end Android.

Lifecycle matrix — for each backgrounding interval **{1 min, 10 min, 1 hr, 8 hr, 3
days}**, on resume assert §7.4's resync contract: timers correct, completed events
reflected, watermark catch-up complete, no stale countdown rendered, socket
re-established or long-poll fallback engaged.

Push path: delivery of each notification class, throttling behavior, deep-link routing
from cold start. Live Activities: countdown accuracy across the lifecycle matrix, ended
activities dismissed. IAP: full purchase/restore/refund pass per §11.5 on device.

## 13. CI wiring and launch readiness

### 13.1 What runs when (D14)

| Trigger | Suites |
|---|---|
| Every commit / PR | Lint + dependency wall ([04](04-monorepo-and-tooling.md)) · unit · property · golden compare · protocol contract checks |
| Every resolver-touching PR | + ordering determinism (§5.1) · **wave test** (§5.2) · lag invariance (§5.3) |
| `rules-change` label | + golden review gate (§4.4) · economy simulation (§9) |
| Nightly | Integration full · exploit catalog (§11) · simulation (§9) · load L1–L2 |
| Weekly | Chaos suite (§6) · load L3–L5 · full IDOR + fuzz sweep |
| Pre-release train | Device matrix (§12) · store sandbox purchases · canary rehearsal |

A red gate blocks its phase (D14). There is no "merge anyway" path for §5.2 or §5.3.

### 13.2 Launch-readiness thresholds

The go/no-go checklist for opening the first real world. Every line is a number, so the
meeting is short:

- [ ] Wave test: 50/50 identical runs, and 50/50 under 10× load, on the release SHA.
- [ ] Lag invariance: bit-identical on the release SHA.
- [ ] Chaos: latest weekly run fully green — 0 double resolutions, 0 lost events across
      all injections.
- [ ] Load: L1–L5 green; lag SLIs (§8) held in L2 and L3; L4 claim-query p99 flat.
- [ ] Cold-start drain (L5): 200k backlog drains within the runbook's stated window with
      state identical to control.
- [ ] Exploit catalog: 100% green; IDOR sweep 100% expected outcomes; tampering matrix
      0 uncaught 500s.
- [ ] Simulation: last 7 nightly runs inside all bands E1–E7.
- [ ] Golden fixtures: 100% pass, 0 pending `rules-change` reviews.
- [ ] Device matrix signed off on the release build; crash-free sessions ≥ 99.5% in beta
      ([17](17-observability-and-operations.md)).
- [ ] Canary (§7.1) live in staging for 7 days with 0 divergences.

## 14. Design notes

**Why golden files and properties, not one or the other.** Properties prove the engine
is *lawful* (conserving, deterministic, monotone); goldens prove it is *the game we
meant*. A combat engine that halves all losses passes every property in §4.2 and fails
half the goldens. A hand-tuned special case that breaks conservation passes its golden
and fails P1. You need both jaws of the vise.

**Why the wave test is one big test.** Test-design orthodoxy says prefer small isolated
cases — and §4 and §5.1 have hundreds. The wave test deliberately violates the orthodoxy
once: it is an *integration invariant*, the one scenario where ordering, idempotency,
settlement-as-of, seeded RNG, and per-village serialization must all hold *at once*, and
where their interactions hide. Small tests prove parts; the wave test proves the
promise. Its cost (~seconds) is trivial against what it guards.

**Why simulation gates balance PRs.** Balance regressions are the wrong-number problem
at macro scale: nobody notices in review, everybody notices in week three of a live
world, and by then rollback means a wipe. An hour of compute per balance PR is the
cheapest insurance in this document.

**Why determinism makes all of this affordable.** Every expensive suite here (§5, §6,
L5) ends in "assert bit-identical to control." That assertion is only *possible* because
of D5–D7. Systems without determinism test the same scenarios with fuzzy tolerances and
argue about every flake forever. The lesson worth carrying to other projects: determinism
is not just a game-fairness feature, it is what makes a system cheaply testable at all.

**v1 inheritance.** v1's test instincts were right and are kept as techniques: snapshot
pinning of formulas, race tests as N-parallel invariants, integration tests that skip
cleanly without infrastructure, the wave benchmark (`apps/server/scripts/bench-wave.ts`)
as the seed of L2. v2's additions are the layers v1 lacked: property tests, goldens with
a review gate, determinism/lag suites, chaos, simulation, and the exploit catalog —
which is exactly the list of v1 incidents and audit findings, turned into CI. The
August 2026 fix waves grew the live v1 suite substantially — §18 inventories it, and
several of its regression tests are the direct ancestors of catalog entries above.

## 15. Common mistakes

- **Asserting "no error" instead of exact state.** The wrong-number principle: a wave
  that resolves without throwing but computes the wrong survivor count passes a weak
  test and ruins a player. Assert numbers.
- **Mocking the database in timing tests.** The bugs live in transaction interleaving,
  claim contention, and index behavior. A mocked-DB determinism test proves nothing;
  §5 runs on real Postgres or it does not count.
- **Sleep-based test synchronization.** `sleep(500)` in a timing test is a flake
  factory. Drive the accelerated clock / poll for state transitions with deadlines.
- **Deleting the "weird" golden.** The tie, the zero-defense, the double-train goldens
  encode disputes players will actually file. The weird cases are the point.
- **Letting the wave test flake.** A flaky determinism test is a *positive detection*
  of nondeterminism. Quarantining it is suppressing the alarm (§5.2's failure policy).
- **Load-testing only the happy shape.** Uniform load misses the game's real profile:
  correlated spikes (ToT operations, world start). L1/L2 exist because the spike is the
  product.
- **Fuzzing without a taxonomy assertion.** "It didn't crash" hides silent acceptance of
  hostile input — the worse outcome. §11.2 asserts the *specific* rejection.
- **Testing balance by feel.** Six archetypes and seven bands (§9) replace "the beta
  players seemed fine," which failed every genre predecessor.

## 16. Exercises

1. Reproduce v1's wave benchmark (`apps/server/scripts/bench-wave.ts`) against the v1
   stack, then write the v2 wave-test fixture JSON (§5.2) — landing plan, seq
   assignments, snipe slot — and hand-compute the expected final garrison for attacker
   1's four waves plus the snipe. This is the M0→M3 bridge exercise.
2. Implement P1–P4 with fast-check against the v2 rules package. Then mutate the combat
   engine (drop a `Math.floor`, swap a `<` for `<=`) and record which property catches
   each mutation, and how many generated cases it took.
3. Take one golden family (noble trains) and author its five scenarios, README
   arithmetic included. Trade with another engineer and verify each other's arithmetic
   without looking at the engine.
4. Write the chaos injector for "SIGKILL after claim, before resolve" (§6): where in the
   resolver do you hook the kill point, and how do you prove you actually hit the
   window? (Hint: a fault-injection counter in the claim path, asserted > 0.)
5. Design the L5 cold-start control: how do you produce the "never-stopped" world to
   compare against, given the same seeds and fixture? Write the comparison script that
   diffs two worlds' state byte-for-byte and prints the first divergent row.
6. Compute the error-budget arithmetic for the §8 SLIs: at 150 events/sec steady state,
   how many events per day may exceed 300 ms before p99 breaches? Now read
   [17-observability-and-operations.md](17-observability-and-operations.md) and place
   the alert threshold.

## 17. Definition of done

- [ ] Strategy table (§3) realized as named CI jobs; every job green or red-gating per
      §13.1, no advisory-only correctness suites.
- [ ] Unit boundary matrix covers every exported rules formula; property suite P1–P10
      running at ≥ 1,000 cases each with logged seeds.
- [ ] ≥ 200 golden scenarios committed across all §4.3 families, each family with a
      README derivation; regen command and review gate (§4.4) operational and exercised
      by at least one real `rules-change` PR.
- [ ] Ordering-determinism, wave, and lag-invariance tests green on every
      resolver-touching PR; wave test has run 50× identical on the current main SHA.
- [ ] Chaos suite implemented for all six §6 injections; latest weekly run green; every
      injection verified to fire its paired alert.
- [ ] Network-shaping matrix runs in E2E; scheduled sends 100% exact in every cell;
      countdown-drift and resume-resync assertions automated.
- [ ] Simulation harness runs nightly with all archetypes; bands E1–E7 configured and
      trending; wired as a gate on `rules-change` PRs.
- [ ] Load scenarios L1–L5 scripted with pass criteria; latest runs green including §8
      SLI assertions.
- [ ] Exploit catalog (§11) complete: concurrency races, tampering matrix, IDOR sweep,
      idempotency replay, purchase clawback — all green.
- [ ] Device/lifecycle matrix documented and executed on the current release candidate.
- [ ] Launch-readiness checklist (§13.2) reviewed and every line either checked or
      formally waived with a written reason.

## 18. As-built notes (August 2026): the real v1 suite after the fix waves

The v2 program above is the target; this section is the inventory of what actually
runs green today, because the fix waves both grew it and *used* it. Every *rules-level*
wave fix shipped with a test; the process/infra fixes (graceful shutdown, rate-limiter
connection isolation, XFF keying, env NaN guards, the P2010 retry unwrap) were verified
live but remain untested — §18.3's manufactured-error rule exists precisely to close
that class. The suite is the regression fence v2 must not drop below.

### 18.1 The suite by the numbers

| Package | Files | Tests | What they cover |
|---|---|---|---|
| `apps/server/tests` | 6 | **70** | `integration.test.ts` (26): full HTTP flows — register→build→attack→report, conquest edge cases, alliances, view-parity. `hardening.integration.test.ts` (22): the exploit/race catalog — send-cap race, ci-unique names, admin-ban atomicity, deletion ghost-support. `conquest.test.ts` (12): pure capture-decision cases. `community.integration.test.ts` (8): market/trading, events, custom worlds, world chat. `reconcile.unit.test.ts` (1): per-item error isolation, failures not counted as progress. `push.unit.test.ts` (1): `DeviceNotRegistered` ticket pruning. |
| `apps/mobile/tests` | 3 | **19** | `socket.test.ts` (8): every socket event's cache-invalidation contract, incl. `alliance:kicked` / `alliance:role-changed`. `client.test.ts` (7): API client — bearer attach, single-flight refresh, 401 retry-once, session-ending vs. transient refresh failures. `session.test.ts` (4): session store — secure-storage persistence/hydration and logout revocation semantics. (Clock-skew sampling in `src/api/clock.ts` is currently untested — a known gap.) |
| `packages/shared/tests` | 3 | **44** | `combat.test.ts` (18), `formulas.test.ts` (15, snapshot-pinned levels incl. the level-0 `productionPerHour × worldSpeed` and `warehouseCapacity(0) = 500` fixes), `schemas.test.ts` (11, incl. the 0–1000 map bound and player-name impersonation rules). |

The seven regression tests wave 3 added are worth naming because each pins a bug class,
not a bug: mid-flight attack bounce; reconcile per-item isolation; `villageViews`
population parity (the batched read returns exactly what the per-village reads did);
the send-cap race under parallel sends; deletion ghost-support; admin-ban audit
atomicity; push-token pruning.

### 18.2 The live smoke test

Beyond the suite, wave 3 was signed off by an end-to-end smoke run **against the
running server**: real registration, real builds and attacks, real BullMQ timers, real
socket events — the v1-scale ancestor of the §7.1 canary. The practice to keep: a
hardening wave is not done when the suite is green; it is done when a scripted player
has walked the changed paths against the deployed process. The canary institutionalizes
this; until it exists, the manual smoke script is mandatory per release.

### 18.3 The adversarial-verification pattern

Wave 3's method — reviewers tasked to *disprove* each fix, with live reproduction as
the standard of proof — found the P2010 dead-retry bug that code-reading review had
passed twice ([15 §16.3](15-security-and-anticheat.md) has the full account). Two rules
this document adopts from it:

- **Error-classification code requires a manufactured real error.** A retry/fallback
  branch that has never fired in a test is untested code wearing a seatbelt-shaped
  sticker. The chaos suite (§6) already forces this for crashes; unit-level
  classification (Prisma error unwrapping, taxonomy mapping) needs the same: the test
  must produce the actual driver error, not a hand-built object shaped like one.
- **Run the exploit catalog (§11) in adversarial posture.** The assignment is "break
  the claim," not "confirm the fix" — concretely: each catalog PR review asks for the
  *strongest* attack the reviewer could not make work, written down. A catalog whose
  tests were authored only by the fixer converges on confirmation.

---

*Next: [17-observability-and-operations.md](17-observability-and-operations.md) — seeing it run, and running it.*
