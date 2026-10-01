# 18 — Build Order & Curriculum

**Governs:** the sequence. **Governed by:** every other doc; gates cite their Definitions of done.
This is the capstone: docs 01–17 say *what* and *why*; this one says *when*, *in what order*,
and *how you know you're ready to move on*.

---

## 1. What you will learn

- How to sequence a system so that the hardest, highest-risk part is proven **early**, with
  the cheapest possible harness — not discovered late under a UI.
- Phase gates: objective, testable exit criteria, and the discipline of not negotiating with
  them.
- How to turn a spec pack into issues, PRs, and review standards — the mechanics of running
  a project, which is a skill distinct from writing its code.

## 2. Context

Durations assume 1–2 engineers with this pack in hand (the design work is done; these are
build weeks). A junior working alone should expect the upper bounds and treat every gate as
a tutor: a red gate is the curriculum working, not the student failing.

The single rule of sequencing: **the timing spine (M3) is the project.** Everything before
it exists to make it buildable; everything after it is comparatively ordinary app work.
v1's history confirms this — its UI was never the problem; every deep finding in
[01](01-v1-postmortem.md) lives in the spine.

## 3. The build order

### M0 — Understand (week 1)

Read [01](01-v1-postmortem.md), [02](02-product-spec.md), [03](03-architecture-overview.md).
Run v1 locally; play it; fire its `bench-wave` script and watch the wave drain. Do
postmortem exercises 1 and 2 (the retry-RNG and NULL-constraint reproductions) — they are
mandatory inoculation.

**Gate:** you can state R1–R7 and the five constraints from memory, and explain to a
rubber duck why v1's reconcile sweep exists and why v2 doesn't have one.

### M1 — Foundations (weeks 2–4)

Build, in order: the monorepo skeleton with the dependency wall live in CI
([04](04-monorepo-and-tooling.md)); `packages/rules` complete — every formula, the seeded
PRNG, replay ([05](05-rules-engine.md)); `packages/protocol` — schemas, error taxonomy,
idempotency spec ([06](06-protocol-and-contracts.md)). No server, no database, no UI. A CLI
that simulates battles and prints reports is the milestone's demo.

**Gate:** [05](05-rules-engine.md) DoD — property suite green (conservation, monotonicity,
determinism, symmetry), first ~50 golden scenarios locked, hand-computed battle matches the
engine, replay produces bit-identical reports. CI enforces the wall and the golden review
rule (D14) from this week forward.

*Why rules-first:* pure code is the cheapest place to learn testing discipline, and every
later milestone consumes this package. It is also the confidence base for M3 — when a wave
test fails there, you will know the *engine* is not the suspect.

### M2 — Persistence & economy (weeks 5–7)

The schema with every constraint ([07](07-data-model.md)); migrations; `gameTx` and the lock
canon; settle/peek economy; auth (register/login/refresh with revocation); idempotency
middleware; the build/train intake paths ([09](09-api-and-command-pipeline.md)). Drive it
with HTTP tests, not a UI.

**Gate:** the N=50 concurrency catalog ([16](16-testing-strategy.md) §security) passes for
every implemented endpoint — parallel spends cannot dupe, parallel trains cannot exceed
farm, the F12 stack race is provably closed. Schema constraints fire in tests (try to
write a negative balance; the *database* must refuse).

### M3 — The timing spine (weeks 8–12) ★ the project

[08-timing-engine.md](08-timing-engine.md), in full: `scheduled_event`, the claim loop,
leases, resolution transactions, command arrive/return, scheduled sends. Build a **headless
bot client** (a script speaking the protocol) as the driver — the UI must not be the test
harness.

**Gate:** [08 §7](08-timing-engine.md) verbatim: wave test 50/50, lag-invariance
bit-identical, 200-SIGKILL chaos clean, two-workers-one-shard correct, lint-enforced
`now()` ban. **Do not proceed on a "mostly works."** This gate is the one the whole pack
exists to protect; v1 shipped past it and spent its future patching the consequences.

### M4 — The client vertical slice (weeks 13–17)

Expo app ([11](11-mobile-client.md)): auth, village, build, recruit, reports; the Skia map
([12](12-world-map.md)); sockets + resync + push ([10](10-realtime-and-notifications.md));
clock sync and countdown rendering; send attack → watch it land → read the report, on a
real device, with the app backgrounded through the arrival.

**Gate:** an internal 3-day accelerated world (world speed ≥ 10×) played end-to-end by ≥ 5
people without a hard blocker; countdown drift ≤ 100 ms over 30 min on device; resume from
8 h background renders no stale timer; crash-free sessions > 99%.

### M5 — The living world (weeks 18–22)

Alliances, chat, war room, ops planner ([13](13-alliances-and-social.md)); market, world
events ([14](14-market-events-economy.md)); scheduled-sends UX polish; vacation/sitting;
moderation surface. The economy simulation harness comes online and runs nightly.

**Gate:** feature-complete against [02](02-product-spec.md)'s v1 list; sim-harness bands
green (no archetype > 60% dominance, casual viability ≥ 80%, bounded whale multiple);
an alliance of testers executes a real ToT operation through the planner and the waves
land in prescribed order.

### M6 — Hardening (weeks 23–26)

Forensics + detection queries + enforcement ladder ([15](15-security-and-anticheat.md));
the full load/chaos program at target scale ([16](16-testing-strategy.md)); dashboards,
alerts, runbooks, restore drill ([17](17-observability-and-operations.md)); store
compliance pass (account deletion in-app, report/block on every surface, receipt
validation).

**Gate:** load targets at 2× projected peak with scheduling-lag SLOs held; cold-start
drain of 200k overdue events verified bit-identical; a practiced restore drill; every
anticheat HOLE from v1's audit demonstrably closed by a test or a query.

### M7 — Beta and launch (weeks 27+)

Closed beta: one **recruited, invite-based** world of 200–500 genre veterans — not a
geo-test with bought installs; this genre is only fun at density, and veterans find timing
bugs in week one (that is what they are for). Run it to an endgame at least once at
accelerated speed. Then scale the beta, then the launch world with everyone entering
together.

**Gate to launch:** [16](16-testing-strategy.md)'s launch-readiness thresholds — plus 30
consecutive days of moderation SLA met and a support-ticket rate below threshold during
open beta.

### Critical path, stated once

`rules → schema → spine → slice → world → hardening`. The map, the ops planner, the market
— none are on the critical path until M4/M5, and nothing before M4 needs a pixel drawn.
If schedule pressure comes, cut M5 scope (ship fewer social features), never M3/M6 rigor.

## 4. The curriculum overlay

### 4.1 Skills ledger

Track these per engineer; each is "earned" by shipping the cited gate, not by reading.

| Skill | Earned at | Evidence |
|---|---|---|
| Property-based testing | M1 | The rules suite finds a seeded bug you plant for a colleague |
| Contracts-first API design | M1 | A route implemented from its protocol entry with zero schema drift |
| Transactions, locking, isolation | M2 | The concurrency catalog green; can explain *why* each lock exists |
| Constraints as guarantees | M2 | A CHECK/unique fires in a test you wrote to attack your own schema |
| Distributed scheduling & idempotency | M3 | The chaos suite; can walk §3.8's two-layer proof unprompted |
| Logical vs physical time | M3 | Exercise 08-2 performed; can spot an R6 leak in review |
| Mobile state & timing discipline | M4 | Countdown drift test; the resume state machine implemented |
| Canvas rendering & perf budgets | M4 | 60 fps pan on the mid-tier device with the perf harness |
| Product/economy thinking | M5 | A balance change proposed, simulated, and defended with harness data |
| Security mindset | M6 | An exploit test you authored that the current code fails, then passes |
| Operations literacy | M6 | You handled a game-day drill page using only the runbooks |

### 4.2 Exercise index

Every doc's §6 exercises, by module: M0 → 01, 03; M1 → 04, 05, 06; M2 → 07, 09;
M3 → 08 (all five are mandatory); M4 → 10, 11, 12; M5 → 02, 13, 14; M6 → 15, 16, 17.
Exercises marked mandatory in their doc are gate inputs, not homework. The §9 fix-wave
case studies below slot into this index per their module tags — the two marked
mandatory join the M0 inoculation set.

### 4.3 Review rubric (what the senior checks on a junior's PR — and what a solo junior self-checks)

1. **Correctness under adversity first:** what happens on retry? on crash between these two
   statements? when two of these run at once? If the PR description doesn't say, ask.
2. **The right layer:** does any game *decision* live outside `packages/rules`? Does any
   wall-clock read live inside resolution? (grep `Date.now` is a legitimate review step.)
3. **Constraint parity:** every invariant the code assumes — is it also in the schema?
4. **Test honesty:** does the new test fail if the feature is reverted? (Mutation-check the
   test, not just the code.)
5. **Contract discipline:** protocol changed → version bumped → client behavior for old
   version specified?
6. **Ops trace:** new failure mode → new metric or log line → runbook touched?
7. Golden-file diffs reviewed line-by-line, never bulk-approved (D14).

### 4.4 Reading list (external, per module)

- **M1:** *fast-check* docs (property testing); "Parse, don't validate" (Alexis King) — the
  philosophy behind protocol-first Zod.
- **M2:** PostgreSQL docs ch. 13 (Concurrency Control / MVCC), and *Designing
  Data-Intensive Applications* ch. 7 (Transactions).
- **M3:** DDIA ch. 8–9 (Distributed troubles, Consistency); Kleppmann's "Is Kafka a
  Database?" talk for the outbox/truth intuition; Martin Fowler's "Two-Phase" antidotes.
- **M4:** React Native New Architecture docs; Reanimated worklets guide; Skia RN examples.
- **M6:** Google SRE book ch. 4 (SLOs) and ch. 17 (Testing for Reliability); OWASP ASVS as
  a checklist quarry.

### 4.5 Process discipline

- **Issues mirror docs:** every milestone becomes an epic; every doc §3 subsection that
  ships code becomes one issue citing the doc section. Traceability beats memory.
- **A decision log** (`fabledocs2/decisions/` — create it at M1) records every deviation
  from this pack: one file per deviation, what/why/what-it-invalidates. A spec you silently
  drift from is a spec you no longer have.
- **Weekly cadence:** demo against the current gate's checklist, not against vibes.
- **The gates are not negotiable by the person behind schedule.** If a gate must move, the
  register (00) changes first, in writing, with the risk named.

## 5. Design notes

**Why gates instead of sprints?** Sprints measure motion; gates measure risk retired. A
timer game's risks are lumpy — 60% of the project's danger sits in M3 — so the schedule
must be allowed to flex while the *criteria* stay rigid. This is the opposite of most
consumer-app processes, and it is deliberate.

**Why a headless bot client before a UI?** Because the UI is the most expensive and least
precise instrument for testing a server. The bot client also becomes the load harness (M6)
and the sim driver (M5) — it is not throwaway.

**Why veterans for beta?** This genre's failure modes (timing feel, wave fairness, economy
snowballing) are only visible to players who know what a snipe should feel like. 5,000
bought installs tell you your D1 retention; 300 veterans tell you whether the game works.

## 6. Common mistakes

- **Building the client first** because it demos well. You will then debug distributed
  timing through a phone screen, at 1× speed, with your hands.
- **Letting M3 slip past on "mostly works."** Named twice in this doc because it is the
  failure that costs the most and tempts the hardest.
- **Treating exercises as optional.** The two mandatory M0 reproductions take an hour and
  have prevented these exact bugs in this exact codebase's history from recurring.
- **Solo devs skipping M6 ops work** ("it's just me"). It is *because* it's just you that
  the runbook must exist — 3 a.m. you is a different, dumber engineer.
- **Scope-cutting rigor instead of features** under pressure. Cut features. Always
  features.

## 7. Exercises

1. Turn M1 into a real issue tracker epic: titles, doc citations, dependency edges,
   estimates. Have someone (or future-you, one week later) audit whether the issues alone
   are buildable without reopening the docs.
2. Write the M3 gate's demo script — the exact commands and expected outputs you will show
   on gate day. Doing this *before* building M3 is the point.
3. Draft the decision-log entry you would write if you chose to defer scheduled sends
   (D8) to post-launch. What does it invalidate in 02, 08, 11, 13? (This is a drill in
   tracing decision dependencies; the register says D8 is locked.)

## 8. Definition of done (for the whole program)

- [ ] All milestone gates M0–M6 passed with their cited DoD checklists archived (dated) in
      the decision log.
- [ ] The skills ledger (§4.1) has evidence entries for every engineer on the project.
- [ ] A closed-beta world reached an endgame condition and was archived cleanly.
- [ ] The launch-readiness thresholds in [16](16-testing-strategy.md) are green on the
      launch world's infrastructure, not a staging lookalike.
- [ ] `fabledocs3/` does not need to exist. If it someday does, its 01 will be this
      build's postmortem — write code you'll enjoy auditing.

## 9. The August 2026 fix waves as curriculum

Three fix waves (~60 fixes — every rules-level fix shipped with a test; the
process/infra fixes were verified live, one by forced-deadlock reproduction)
landed on the running v1 codebase this month. They are the best teaching material this
project has produced since the v1 postmortem, because every one is a *real* bug in
*this* codebase with the diff, the test, and the lesson sitting in git. Each exercise
below names its module and the doc that owns the deeper story. Do them against the
actual `apps/server` / `apps/mobile` code — reproduction first, then read the fix.

1. **Find the dead retry branch** (M2, mandatory — [15 §16.3](15-security-and-anticheat.md)).
   Check out the pre-wave `gameTx` in `apps/server/src/lib/prisma.ts` (it retried only
   top-level `P2034`). Force a real deadlock: two transactions taking raw
   `SELECT … FOR UPDATE` on two village rows in opposite orders. Observe the error that
   actually arrives — `P2010` with the Postgres code buried in `meta.code` — and that
   the retry never fires. Now write the test *first*, then the unwrapping fix. Lesson:
   error-classification code is untested until a test manufactures the real error.
2. **Make a poisoned timer survivable** (M3 — [17 §19.2](17-observability-and-operations.md)).
   In a dev world, hand-corrupt one overdue command so its handler throws
   deterministically, then run the pre-isolation `resolveOverdue` and watch one item
   kill the entire safety net — ordered-by-due-time, it is first on *every* sweep.
   Re-run against current code; confirm the sweep logs, skips, continues, and does not
   count the failure as progress. Lesson: a recovery loop's unit of failure must be the
   item, never the sweep — and "failures ≠ progress" is what keeps the boot drain from
   spinning.
3. **Close the lopsided-offer channel — on paper first** (M5 — [14 §8.2](14-market-events-economy.md)).
   Given the send cap alone, design the cheapest laundering scheme through 3:1 offers
   (the answer is in 14 §8.2 — don't peek). Then spec the counter-rule precisely
   enough that balanced trades stay free, and compare with the shipped
   net-imbalance rule in `services/market.ts`, including *why* it locks the payer's
   Player row. Lesson: closing one transfer channel re-arms its twin unless all
   channels share one metered budget.
4. **Steal troops with a recall button** (M5 — [15 §16.1](15-security-and-anticheat.md)).
   On pre-wave code: capture a village that has support stationed elsewhere, then
   recall that support as the conqueror. Explain the root cause in one sentence
   (ownership *derived* via `supportFromVillage.playerId`) and enumerate every other
   place derived ownership bites (account deletion's ghost support is the second one
   the waves found). Lesson: every derived relationship is an invariant someone must
   own on *every* mutation of its base.
5. **Spoof the leftmost hop** (M6 — [15 §16.2](15-security-and-anticheat.md)). With
   `TRUST_PROXY` on, drive the socket-handshake limiter with forged
   `X-Forwarded-For` headers: first bypass it (fresh fake IP per connect), then starve
   a victim's bucket, against a naive leftmost-hop reading. Fix by taking the
   rightmost hop and explain why that one — and only that one — is trustworthy behind
   an appending proxy.
6. **Kill the API with a shared connection** (M6, mandatory —
   [17 §19.1](17-observability-and-operations.md)). Point the rate limiter at BullMQ's
   `maxRetriesPerRequest: null` connection, stop Redis, and watch every route —
   including `/health` — hang forever. Then split the connection (fail-fast +
   `skipOnError`) and watch the same outage become a non-event. Lesson: availability
   isolation is a *connection-config* property, and health checks may not share a
   failure domain with optional dependencies.
7. **Emit before you evict** (M4 — [13 §8](13-alliances-and-social.md)). Reorder the
   kick route so `refreshAllianceRoom` runs before the `alliance:kicked` emit; observe
   the kicked client's frozen UI. Restore the order and write the socket test that
   pins it. Lesson: when a mutation changes room membership, the emit-vs-eviction
   order is part of the contract, not an implementation detail.
8. **Break idempotency with a crash window** (M3 — [14 §8.4](14-market-events-economy.md)).
   In `handleEventStart`'s pre-wave shape (claim commits, then baselines), inject a
   crash between the two and show the sprint is permanently unrepairable — the
   idempotency check itself blocks the retry from fixing it. Lesson: an atomic claim
   only confers idempotency on what commits *with* it; this is the single most common
   way "idempotent" handlers aren't.

**Why these are curriculum and not trivia.** Each maps to a skills-ledger row (§4.1):
1 and 8 are "distributed scheduling & idempotency" evidence; 2 and 6 are "operations
literacy"; 3 and 4 are "security mindset"; 5 is threat-model discipline; 7 is "mobile
state & timing." And collectively they teach the wave-3 method itself — adversarial
verification with live reproduction as the standard of proof
([16 §18.3](16-testing-strategy.md)) — which is the review posture §4.3 asks the senior
to bring to every PR.
