# Autonomous empire load measurements

These are local, disposable-database measurements of one decision per controller,
not a production capacity certification. Current decision results below were rerun
after correcting observer pagination and assert that **every decision processed all
three owned villages**. All decision-throughput rows use the **balanced archetype**.
The fixtures have starter resources, level-one buildings, no armies and no alliance
activity. They exercise an economical opening decision,
not a mature empire's military/logistics workload.

## Current measured results

Runs on 2026-09-29 used Windows x64, Node v24.21.0, PostgreSQL 16 and Redis 7 in
disposable Docker containers. Worker concurrency was two. The developer workstation
was not an otherwise isolated or calibrated performance host. The accelerated run
overlapped a combat-wave benchmark and integration tests on the same host, with
separate disposable databases but contending host resources.

| Scenario | Worlds | Verified decisions / villages each | Sweep time | Decisions/s | Decision p95 | Warm human `/me` p95 baseline / concurrent | Due lag p95 |
|---|---:|---:|---:|---:|---:|---:|---:|
| 500 bots, development 1, actual scheduler at 8/world/s | 1 | 500 / 3 | 65.99 s | 7.58 | 213 ms | 14.23 / 24.42 ms | 59.44 s |
| 500 bots, development 10, actual scheduler at 8/world/s | 1 | 500 / 3 | 70.14 s | 7.13 | 259 ms | 22.92 / 27.44 ms | 62.45 s |
| 1000 bots, development 1, direct worker | 2 | 1000 / 3 | 84.46 s | 11.84 | 187.95 ms | 15.68 / 22.20 ms | 79.88 s |

The [500-bot scheduler artifact](bot-benchmark-500-scheduler8-full-observation.json)
records 500 complete timing samples, 500 coverage checks, 500 successful action
receipts and 500 completed decision-queue jobs. The latest decision started at
62.45 seconds. The decision queue ended with zero waiting, active or failed jobs.
The remaining sweep time includes completion checks and the final outbox drain.
There were 500 delayed game jobs; game completion workers were deliberately absent.

The [500-bot development-10 artifact](bot-benchmark-500-scheduler8-development10-full-observation.json)
uses the same scheduler admission, two workers, ten-job backlog bound and three-village
coverage assertion as development 1. All 500 decisions, timing samples and coverage
checks completed; all 500 action receipts succeeded. Its decision queue ended with
500 completed jobs and no waiting, active or failed jobs. There were 500 delayed game
jobs. The latest decision started at 65.48 seconds. The difference between these
single samples cannot be attributed to development speed alone because their local
host contention differed.

The [1000-bot stress artifact](bot-benchmark-1000-stress-full-observation.json)
records 1000 complete timing samples, 1000 three-village coverage checks and 1000
successful action receipts across two capped worlds. Its latest decision started
at 84.20 seconds. All 1000 resulting game jobs remained delayed, with no failed jobs.
The 32 manual claim queries took 118.71 ms total, with p95 7.48 ms; those query
timings are not a measurement of sustained queue or scheduler throughput.

The measured scheduler uses eight admissions per world per one-second poll, two
workers and a ten-job pending/active backlog ceiling. A default 90-second minimum
decision interval with jitter means 500 continuously active controllers need roughly
5.3–5.6 admissions/second before urgent wakeups. The former four/world/second setting
could not maintain that requested cadence. Eight handled this single opening wave;
that is not a steady-state guarantee for multiple worlds or mature military activity.

## What was superseded

The five early decision-sweep JSON files without `full-observation` in their names are explicitly
marked **SUPERSEDED for decision load**. Although each controller owned three
villages, an observer paging bug exposed only one village in its first decision.
Those old throughput and latency numbers must not be presented as three-village
decision capacity. They are excluded from the current results table.

The benchmark now checks `Object.keys(state.villageRoles).length` against
`min(villagesPerBot, planningVillageLimit)` after every completed decision and
records `observationCoverage.verifiedDecisions`. A mismatch aborts the run.
The current fixture has three villages and a planning limit of twenty.

Other corrected measurement issues in those superseded artifacts were a cold HTTP
request included in the earliest baseline, an invalid preliminary admin preset
payload, and BullMQ's local `active` event omitting jobs fetched through completion
chaining. Current scheduler timings use every completed job's durable
`processedOn` and `finishedOn` timestamps and report sample counts. None of the
superseded decision results is used to claim the current implementation's capacity.

## Method and boundaries

The real observation, planner, action dispatcher, PostgreSQL transactions, action
receipts and outbox delivery are used. Controllers become due together immediately
before timing and are paused after their first completed decision. A cleared lease,
completed-decision timestamp, no controller error and full village coverage are
checked. Due lag is measured from the common due time until execution begins and
includes deliberate admission waiting.

Five HTTP requests are discarded before collecting 100 warm baseline requests.
During the sweep, one client sends an authenticated Fastify-injected `/me` request
and waits 25 ms after each response. Every request must return 200. This includes
application, authentication and database work, but excludes TCP/TLS, external
networking, mobile rendering and multiple human clients. The closed-loop probe
reduces its offered rate when responses slow down. Percentiles use nearest rank.

Direct-worker mode claims up to 32 PostgreSQL rows per batch and calls the real
handler with two concurrent executions, followed by outbox delivery. It bypasses
the production scheduler and BullMQ decision queue. Direct-mode throughput is not
scheduler capacity. Its 1000-bot fixture uses two worlds of 500 bots, respecting
the per-world cap, and visits worlds sequentially. Sweep timings include fixture
pause/check work, outbox delivery and the concurrent HTTP probe.

Fixture `seedMs` measures direct bulk database insertion, excluding disposable
infrastructure startup. It is **not** mass-spawn latency through the admin API and
does not exercise that endpoint's per-controller creation path. A separate actual
50-bot API spawn measurement is reported below.

Development 10 accelerates production and game timers. A single sweep with game
completion workers disabled does not measure the extra sustained completion work
that faster timers may cause. The corrected development-10 result above verifies
one opening sweep through the actual decision scheduler, not a mature accelerated
world continuously completing construction, training and combat.

RSS and process CPU in JSON cover Node, not PostgreSQL, Redis or the whole machine.
Event-loop monitoring has a 20 ms resolution, so a roughly 25–30 ms p95 is not
evidence of an application stall of that length. Database CPU, lock-wait distributions,
query plans, multiple simultaneous human clients, mature-world contention and
multi-hour memory trends are not measured. These one-run samples do not provide
statistical confidence intervals or a production service-level guarantee.

## Concentrated combat wave

The [real-engine combat-wave artifact](combat-wave-benchmark.json) records **1000
simultaneous attacks across 200 targets**, processed by four actual command workers
in **35.112 seconds**, or **28.48 battles/second**. Completion was polled every 250 ms,
so drain time includes that polling granularity.

This used a separate disposable world/database and overlapped the development-10
bot benchmark and final integration tests on the same host. There was no human HTTP
probe or bot scheduler in the combat world. It verifies one concentrated real-engine
wave, not sustained combat capacity or human latency during combined bot/combat load
in a shared production world.

## Actual mixed-population spawn

The [actual admin spawn artifact](bot-benchmark-admin-spawn-50-mixed.json) used a
trusted human administrator and the real authenticated preview/spawn endpoints in a
fresh disposable world capped at 500 bots. It requested **50 paused bots**, seed
`42`, with equal weights across all seven behavior templates and human-equivalent
mechanics. No scheduler ran during this measurement.

Preview returned **200 in 17.75 ms** with seven resolved profiles and zero created
controllers. Spawn returned **201 in 4.037 seconds**. Verification found 50 unique
computer controllers, all paused, 50 spawn audit records and ordinary assets for
all 50: one owned village each, the standard level-one building set, 500 wood,
500 clay, 400 iron, no starting units and baseline mechanics. Normal world generation
also created 522 nearby barbarian villages; that work is included in spawn latency.

The weighted draw produced nine balanced, nine builder, eight defender, and six each
of raider, trader, conqueror and alliance-supporter. This verifies mixed population
creation, **not mixed-archetype decision throughput**; the decision-sweep rows above
remain balanced-only. Spawn uses separate bounded transactions per empire rather
than one atomic transaction for the whole batch. No 500-bot spawn timing, concurrent
human latency during spawning or sustained population-growth capacity is inferred.

## World configuration at the population cap

The separate [admin measurement in the earlier stress artifact](bot-benchmark-1000-stress.json)
remains valid: the administrative settlement path independently enumerated all
1500 owned villages and did not use the faulty observation page.

An authenticated administrator changed world defaults for 500 paused controllers.
Preview returned 200 in **3.495 seconds**, reported 500 affected controllers and
changed zero controller versions. Apply returned 200 in **28.492 seconds**, and all
500 controller versions advanced. This used a real mechanics patch and the settings
endpoint's revision. These timings are outside the decision/concurrent-HTTP samples.

Apply used the previous 30-second transaction timeout, leaving little headroom.
Preview validates the proposed inheritance graph and rolls its temporary world
update back; it does not perform apply's full resource settlement and audit work.
Preview latency therefore does not predict apply latency. Larger mature empires
and contention can take longer.

Bounded administrative transactions now have a 120-second allowance; ordinary game
transactions retain 30 seconds. This allows capped atomic batches more time to
finish but can hold world/resource locks longer and does not make them faster.
The 28.492-second observation predates that timeout change. No safe maximum village
count or concurrent-human latency guarantee for atomic reconfiguration is claimed.

## Reproduction

From the repository root, with Docker available:

```powershell
$env:BOT_BENCH_COUNT = '500'
$env:BOT_BENCH_SPAWN_ONLY = '0'
$env:BOT_BENCH_VILLAGES = '3'
$env:BOT_BENCH_DEVELOPMENT = '1'
$env:BOT_BENCH_CONCURRENCY = '2'
$env:BOT_BENCH_SCHEDULER = '1'
$env:BOT_BENCH_ADMIN = '0'
$env:BOT_BENCH_OUTPUT = '../../docs/bot-benchmark-500-scheduler8-full-observation.json'
node apps/server/scripts/test-isolated.mjs --bots
```

Set `BOT_BENCH_COUNT=1000` and `BOT_BENCH_SCHEDULER=0` for direct stress,
`BOT_BENCH_DEVELOPMENT=10` for accelerated mechanics, or `BOT_BENCH_ADMIN=1`
to time authenticated world-settings preview/apply after the sweep.

The optional spawn-only mode is off by default and skips the decision fixture:

```powershell
$env:BOT_BENCH_SPAWN_ONLY = '1'
$env:BOT_BENCH_SPAWN_COUNT = '50'
$env:BOT_BENCH_OUTPUT = '../../docs/bot-benchmark-admin-spawn-50-mixed.json'
node apps/server/scripts/test-isolated.mjs --bots
```

Set `BOT_BENCH_SPAWN_ONLY=0` before returning to decision-sweep runs.

The harness creates uniquely named loopback-only PostgreSQL/Redis containers,
migrates only that database, passes explicit isolated connection settings and
removes only its own containers in `finally`. It does not use or migrate the normal
application database. Output paths resolve from `apps/server`. Runs should be
sequential to avoid benchmarking against each other.

The attack-wave harness is also isolated:
`node apps/server/scripts/test-isolated.mjs --bench` (or the server package's
`bench:wave` script). `WAVE_BENCH_OUTPUT` optionally writes a JSON result with real
command-worker drain time. The recorded combat wave used `WAVE_SIZE=1000`,
`TARGETS=200` and `WORKER_CONCURRENCY=4`.
