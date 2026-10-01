# 17 — Observability and Operations

**Governs:** SLIs/SLOs, metrics, logs, traces, dashboards, alerts, runbooks, deploys, backups, on-call.
**Governed by:** [D3, D6, D10, D12, D14](00-START-HERE.md#4-decision-register).
**Read first:** [08-timing-engine.md](08-timing-engine.md) (where scheduling lag comes from), [16-testing-strategy.md](16-testing-strategy.md) (the suites that rehearse everything this document operates). Companion: [07-data-model.md](07-data-model.md) (partition maintenance this document keeps alive), [15-security-and-anticheat.md](15-security-and-anticheat.md) (log-content rules: no PII).

---

## 1. What you will learn

- **SLI/SLO/error-budget thinking**: turning "the game should feel instant" into a
  measured indicator, a target, and a budget that decides when you ship features vs fix
  reliability — the single most transferable operations concept in this pack.
- **Metrics, logs, and traces as three different questions**: *is it healthy?* (metrics),
  *what exactly happened?* (logs), *where did the time go?* (traces).
- **Runbooks**: writing the incident procedure *before* the incident, so 03:00-you
  executes instead of improvises.
- **Safe deploys**: expand/contract migrations, rolling restarts against a timing engine,
  and what OTA client updates do to protocol compatibility.
- **Blameless postmortems and on-call literacy**: what a page means, what it does not
  mean, and how teams learn from incidents without burning people.

## 2. Context

v2's architecture makes strong promises — lag never changes outcomes (D6), Redis loss is
harmless (D3/D12), a world is a blast-radius boundary (D10). Operations is where those
promises are *watched*: every claim gets a metric that would expose its violation, and
every failure mode in the [03](03-architecture-overview.md) table gets a runbook. The
[16](16-testing-strategy.md) chaos suite rehearses these procedures weekly; production is
not the first place any runbook runs.

One number matters more than all others. **Scheduling lag** — `resolved_at − resolve_at`
per event — is the flagship SLI because it is the product promise in metric form: battles
land when the game said they would. It appears in the glossary of
[00-START-HERE.md](00-START-HERE.md), it is asserted under load in
[16](16-testing-strategy.md) §8, and it is the first panel on the first dashboard here.

## 3. SLIs, SLOs, and error budgets

### 3.1 The SLO table

| SLI | Definition | SLO | Page condition |
|---|---|---|---|
| **Scheduling lag** | `resolved_at − resolve_at`, per event, per world | p50 < 50 ms · p99 < 300 ms · p99.9 < 1 s | p99 > 1 s sustained 60 s |
| API latency | Time-to-response per route class | p99 < 400 ms reads, < 800 ms writes | p99 > 2× SLO for 5 min |
| API error rate | 5xx / total (taxonomy errors are *not* errors) | < 0.1% | > 1% for 5 min |
| Socket delivery lag | emit → client ack sample | p99 < 2 s | > 10 s for 5 min |
| Push pipeline lag | trigger → provider accept | p99 < 30 s | > 5 min for 10 min |
| Claim-loop idle ratio | Fraction of claim cycles that found zero due events | > 0.5 at steady state | < 0.1 for 10 min (falling behind) |
| Crash-free sessions | Mobile sessions without a crash | ≥ 99.5% | < 99% on a release, any window |

SLIs are computed **per world** where the dimension exists (D10): world 7 breaching while
world 6 is healthy is exactly the signal the shard design exists to produce.

### 3.2 Error budgets, explained for the learner

An SLO of p99 < 300 ms is not a promise of perfection — it *licenses* 1% of events to be
slower. That license is the **error budget**, and it converts reliability from a feeling
into a resource you spend:

- At 150 events/sec, a 30-day month resolves ~389M events; the p99 budget permits ~3.9M
  above 300 ms. A bad hour that burns 100k of those is ~2.5% of the monthly budget —
  logged, not paged.
- **Budget healthy → ship features.** Risky deploys, new mechanics, chaos experiments in
  production hours: all fine while budget remains.
- **Budget exhausted → reliability work only.** No balance PRs, no new mechanics on that
  world until the burn stops. This rule is what keeps "we'll fix perf later" from being
  a permanent lie — later is defined, and it arrives when the budget does.
- Page conditions in §3.1 are *burn-rate* alarms, not point breaches: a single slow
  minute is budget spend; a sustained breach is a fire.

The junior-engineer takeaway: SLOs are a *contract between features and reliability*, and
the budget is the exchange rate.

## 4. Metrics catalog

Prometheus-style, exported by every deployable. Labels **MUST** stay low-cardinality:
`world_id` yes, `player_id` never (that is what logs are for).

| Metric | Type | Labels | Purpose |
|---|---|---|---|
| `events_resolved_total` | counter | world, shard, event_type, outcome | Throughput; outcome=retried surfaces R5 retries |
| `event_scheduling_lag_ms` | histogram | world, shard | **The flagship SLI** (§3) |
| `claim_batch_size` | histogram | world, shard | Claim-loop health; sustained max-batch = falling behind |
| `claim_loop_idle_ratio` | gauge | world, shard | Steady-state headroom (§3.1) |
| `shard_lease_holder` | gauge (info) | world, shard, instance | Who owns what; flapping = lease trouble (D12) |
| `resolver_clock_skew_ms` | gauge | instance | Feeds the skew alarm; > 500 ms stops claiming ([03](03-architecture-overview.md) failure table) |
| `http_request_duration_ms` | histogram | route, method, status_class | Per-route API latency/error SLIs |
| `rate_limit_rejections_total` | counter | route_class | Abuse signal ([15](15-security-and-anticheat.md)) and misconfig detector |
| `idempotency_replays_total` | counter | route_class | Client retry health; spike = client bug or network event |
| `scheduled_events_pending` | gauge | world | Backlog per world; the "stuck world" tripwire (§9.2) |
| `scheduled_event_partition_bytes` | gauge | partition | Partition growth; feeds §9.6 |
| `pg_autovacuum_age` | gauge | table | Churn safety on hot tables ([07](07-data-model.md)) |
| `sockets_connected` | gauge | instance, world | Realtime capacity; sum vs API sessions sanity check |
| `socket_adapter_lag_ms` | histogram | — | Redis pub/sub fan-out delay (D12) |
| `push_pipeline_lag_ms` | histogram | provider | Push SLI (§3) |
| `commands_created_total` | counter | world, kind | Game health: commands/hour baseline |
| `battles_resolved_total` | counter | world | Game health: battles/hour baseline |
| `dupes_detected_total` | counter | world, invariant | **Canary metric: MUST read 0 forever.** Incremented by invariant checks (negative balance, conservation breach) that should be impossible; any increment pages as SEV-1 |

Game-health metrics (last three) are product telemetry *and* incident tooling: a world
whose commands/hour halves after a deploy failed even if every system metric is green.

## 5. Structured logging

- **pino**, JSON lines, one event per line, UTC timestamps. No `console.log` in any
  deployable (lint-enforced, [04-monorepo-and-tooling.md](04-monorepo-and-tooling.md)).
- **Correlation is mandatory**: every API log line carries `request_id` (generated at
  ingress, returned in the response header) and, when authenticated, `player_id` +
  `world_id`. Every resolver log line carries `event_id`, `world_id`, `shard`. The
  `request_id` ↔ `action_log` join ([15](15-security-and-anticheat.md)) is what turns a
  support ticket into a timeline.
- **No PII, ever** ([15](15-security-and-anticheat.md) §10): `user_id` not email, no IPs
  (IPs live in `action_log`/`session` with their own retention), no tokens, no password
  fields even redacted-by-name. A CI log-schema test greps sample log output for
  forbidden patterns.
- Levels: `error` = a human should look; `warn` = budget spend (retries, slow queries);
  `info` = state transitions; `debug` = off in production.
- Retention: 14 days hot/searchable, 90 days cold archive, then gone. The *forensic*
  record is `action_log`, not application logs — logs are for operating, not adjudicating.

## 6. Tracing

OpenTelemetry, sampled (100% of errors and slow requests, ~1% baseline). The one trace
that must exist end-to-end is the life of a command:

```
intake (api)      : route → auth → parse → idempotency → gameTx [settle, validate, write, insert scheduled_event]
  → commit        : transaction commit, seq assigned
claim (resolver)  : claim query → batch → per-village queue
resolve (resolver): gameTx [settle as-of resolve_at → rules.resolve → write state/report/follow-ons]
effects           : socket emit → push enqueue → provider accept
```

Span attributes carry `world_id`, `event_id`, `seq`, and batch sizes — so "why was this
battle report late?" decomposes into *which* hop spent the time (intake, sat-due,
claim-to-resolve, or effects) in one trace view. The trace boundaries deliberately match
the [08-timing-engine.md](08-timing-engine.md) pipeline stages so the trace reads like
the spec.

## 7. Dashboards

Four, kept deliberately few — a dashboard nobody opens is alert-rule debt:

1. **Resolver health** (the flagship): scheduling-lag percentiles per world, pending
   gauge, claim batch/idle, lease map, skew, retry rate. The first screen in any
   incident.
2. **World health** (per-world template, D10): commands/hr, battles/hr, active players,
   pending events, socket population, market volume, event-score rates — the game as its
   players experience it.
3. **API**: per-route latency/error/rate, rate-limit rejections, idempotency replays,
   auth failures.
4. **On-call landing page**: current SLO burn rates, active alerts, last deploys (api,
   resolver, OTA), links to every runbook in §9. The page a paged human opens first —
   it answers "what changed?" (deploys) and "how bad?" (burn rate) in one glance.

## 8. Alert rules

Every alert links its runbook; an alert without a procedure is noise. Severity: **SEV-1**
pages immediately, **SEV-2** pages during waking hours, **SEV-3** is a ticket.

| Condition | Severity | Runbook |
|---|---|---|
| Scheduling lag p99 > 1 s for 60 s (any world) | SEV-1 | §9.1 |
| `scheduled_events_pending` growing monotonically 5 min while lag SLI healthy elsewhere | SEV-1 | §9.2 |
| `dupes_detected_total` > 0 | SEV-1 | §9.2 (freeze first), then incident |
| Postgres primary unavailable / failover initiated | SEV-1 | §9.3 |
| Canary divergence ([16](16-testing-strategy.md) §7.1) | SEV-1 | §9.5 |
| API 5xx > 1% for 5 min | SEV-1 | §9.5 |
| `resolver_clock_skew_ms` > 500 on any instance | SEV-2 | §9.1 (worker already self-fenced) |
| Redis unavailable | SEV-2 | §9.4 |
| Partition maintenance job failed / next-day partition missing | SEV-2 | §9.6 |
| Push pipeline lag > 5 min for 10 min | SEV-2 | §9.7 |
| Autovacuum age beyond threshold on hot tables | SEV-2 | §9.6 |
| Socket adapter lag p99 > 10 s | SEV-2 | §9.4 |
| Crash-free sessions < 99% on newest release | SEV-2 | §9.5 (OTA rollback path) |
| Rate-limit rejection spike (10× baseline) | SEV-3 | [15](15-security-and-anticheat.md) review queue |

Chaos runs ([16](16-testing-strategy.md) §6) **MUST** fire these same alerts in staging —
an alert that never fired in rehearsal cannot be trusted in production.

## 9. Runbooks

Written as numbered procedures. The on-call engineer executes; deviation is allowed but
noted in the incident log. All timestamps UTC.

### 9.1 Resolver behind (scheduling lag SLO breach)

The most-likely page. **Safety first**: D6/R6 guarantee catch-up is *safe* — outcomes are
computed as-of `resolve_at`, so draining a backlog at full speed produces bit-identical
results ([16](16-testing-strategy.md) proves it as L5 and the lag-invariance test). Lag
is a latency incident, never a correctness incident. Do not rush; nothing is corrupting.

1. Open the resolver dashboard. Identify scope: one world, one shard, or all
   (`event_scheduling_lag_ms` by world/shard).
2. **All worlds** → shared-resource problem. Check Postgres: claim-query latency,
   connections, locks, autovacuum on `scheduled_event`. Go to §9.3/§9.6 as indicated.
3. **One world/shard** → check `shard_lease_holder` for flapping (lease churn), one
   instance's CPU/memory, and `claim_batch_size` pegged at max (throughput ceiling).
4. Check `resolver_clock_skew_ms` — a skew-fenced worker (> 500 ms stops claiming) looks
   like lag on its shards. Fix host clock; worker resumes automatically.
5. Throughput ceiling → scale: add resolver instances; shards rebalance via leases
   (D12). Confirm lag percentiles recover and `claim_loop_idle_ratio` rises.
6. If a specific event repeatedly fails and blocks its village queue → §9.2.
7. Close: annotate the incident with burn-rate spend; if a deploy correlates, §9.5.

### 9.2 Stuck world / poisoned event

`scheduled_events_pending` grows for one world while others are healthy — usually one
event whose resolution throws deterministically, jamming its village queue (R4 serializes
behind it).

1. Find the jam: oldest pending event per world; read its resolver error logs by
   `event_id`.
2. Confirm blast radius is the one village queue / world (D10). Other worlds need no
   action — say so in the incident channel to stop speculative fixes.
3. If the failure is a code bug: ship the fix (§9.5). The event resolves on retry;
   idempotency (R5) makes the retries safe.
4. Only if the event is unresolvable-by-design (corrupt input from an older bug): mark
   it failed via the admin procedure — **an audited admin action**
   ([15](15-security-and-anticheat.md) §9), never manual SQL — and file the follow-up
   to compensate affected players from the event log.
5. If `dupes_detected_total` fired: **freeze the world** (per-world flag, §10) before
   any diagnosis. A wrong number in flight outranks availability (the
   [16](16-testing-strategy.md) governing principle, operationally applied).
6. Verify drain: pending gauge returns to baseline; spot-check one late battle's report
   against a replay (constraint 5).

### 9.3 Postgres failover

1. Managed failover proceeds; expected shape: writes error for the failover window,
   API returns taxonomy errors, clients retry idempotently (D9).
2. Resolvers reconnect and **resume from the table** — the schedule is rows (D3); no
   reconciliation exists because no second copy exists. Expect a §9.1-shaped lag spike
   that self-drains; do not intervene in the drain.
3. Verify: replication healthy, no lost-commit alarms, lag draining, canary green.
4. If the failover lost committed transactions (should not happen with synchronous
   replication — see §11): treat as SEV-1 data incident; restore path §11, then replay
   verification before reopening the world.

### 9.4 Redis loss

Expected-safe by design (D3/D12): Redis holds no truth. This runbook mostly *verifies*
the design's promise.

1. Confirm game state unaffected: resolver still claiming (it polls Postgres), battles
   resolving, `events_resolved_total` flowing. If yes, the incident is degraded UX, not
   game integrity — set severity accordingly.
2. On recovery, verify in order: rate limits re-arm (empty counters are *more*
   restrictive of abuse than of players — fine); shard leases re-acquired cleanly
   (watch `shard_lease_holder` settle, no double-claims — the chaos suite's duplicate-
   resolver case is the evidence this is safe); sockets reconnect and the adapter fans
   out (send a test broadcast); push batching buffers resume.
3. Clients that reconnected during the outage refetch via watermark resync
   ([10-realtime-and-notifications.md](10-realtime-and-notifications.md)) — verify with
   the canary account.

### 9.5 Bad deploy rollback

Server: rolling deploys, so rollback is redeploying the previous image.

1. Identify which deployable regressed (api, resolver, or client OTA) from the on-call
   landing page's deploy log.
2. **api**: roll back the image; instances drain and restart behind the LB; idempotency
   keys make interrupted client retries safe.
3. **resolver**: roll back; leases hand shards to restarted instances; a brief §9.1 lag
   blip follows and self-drains. Never roll back a resolver across an *irreversible
   migration* — that combination is what §10's gates exist to prevent.
4. **Client (EAS Update / OTA)**: roll back by republishing the previous update on the
   channel. **Check protocol-version interaction first** — the OTA channel model and
   version negotiation live in [06-protocol-and-contracts.md](06-protocol-and-contracts.md):
   if the server has since moved its minimum supported protocol version, the *previous*
   client bundle may be below it, and "rollback" would brick sessions. In that case roll
   the server's minimum back one step in the same change, or roll forward with a fix
   instead.
5. Native-binary regressions cannot OTA-rollback (store review latency): flip the
   feature flag (§10) or ship a server-side mitigation; this asymmetry is why risky
   mechanics **MUST** launch behind per-world flags.
6. Post-rollback: canary green, SLO burn stopped, postmortem scheduled (§13).

### 9.6 `scheduled_event` partition maintenance failure

The one operational cost D3 carries ([03](03-architecture-overview.md);
[07-data-model.md](07-data-model.md) owns the scheme: daily partitions, pre-created
ahead, resolved partitions detached and dropped after retention).

1. Alert fires when the maintenance job fails **or** the next-day partition does not
   exist by the safety deadline. The second condition is the dangerous one: inserts for
   tomorrow's events would start failing at midnight UTC.
2. Run the maintenance job manually; if it fails, create the next partitions with the
   documented DDL (in the job's repo directory) by hand. This is the *only* sanctioned
   manual DDL in production.
3. If detach/drop is what failed: no player impact; disk and autovacuum pressure grow.
   Fix within the day; verify `scheduled_event_partition_bytes` and `pg_autovacuum_age`
   recover.
4. Postmortem the job failure — partition maintenance failing silently is how L4-soak
   guarantees ([16](16-testing-strategy.md) §10) rot in production.

### 9.7 Push-provider outage

1. Confirm scope from `push_pipeline_lag_ms` by provider (APNs vs FCM vs Expo relay).
2. Game correctness is unaffected — push is a courtesy layer; events resolve regardless.
   Severity is engagement, not integrity.
3. Ensure the pipeline degrades correctly: bounded queue with drop-oldest beyond TTL (a
   3-hour-late "incoming attack" push is worse than none), no unbounded Redis growth,
   no retry storm against the provider.
4. On recovery, verify throttling still holds (no burst-flush of stale notifications)
   and Live Activities resume updating.

## 10. Deploy pipeline

The sequence, every server release:

```
build + full commit-gates (16 §13) → migrate (expand phase) → deploy api (rolling)
  → deploy resolver (rolling, lease handoff) → verify (canary + SLO burn) → [later] migrate (contract phase)
```

- **Expand/contract migrations.** Expand = additive and backward-compatible (new
  columns nullable/defaulted, new tables, new indexes `CONCURRENTLY`); old and new code
  both run against the expanded schema during the roll. Contract = removals, shipped
  only after every instance (and the rollback horizon) no longer needs the old shape.
  The migration gate rejects: destructive DDL in an expand phase, non-concurrent index
  builds on hot tables, and any migration lacking a written rollback note.
- **Resolver rolling deploys** rely on lease handoff (D12): drained instance releases
  its shards, successor claims them, per-event atomic claims make any overlap a no-op
  (chaos-verified). Expected cost: a seconds-long lag blip, inside budget.
- **Feature flags are per-world** (D10): risky mechanics, new event types, and balance
  activations roll out world-by-world, and §9.5's non-OTA mitigation path depends on
  them. Flags are config rows read at runtime — flipping one is not a deploy.
- Client releases ride two tracks: OTA (JS-only, instant, §9.5 rollback rules) and
  store binaries (native changes, slow). Protocol versioning
  ([06-protocol-and-contracts.md](06-protocol-and-contracts.md)) is what lets the server
  support the straggler window.

## 11. Backup and disaster recovery

- **PITR** (continuous WAL archiving + base backups) on the primary. Targets: **RPO = 0**
  for committed game state (synchronous replica; a dupe-adjacent genre cannot shrug at
  lost commits), **RTO ≤ 30 min** for full-region restore.
- Redis is **not backed up**. Its loss is a rehearsed non-event (§9.4); backing it up
  would imply it holds truth, which D3 forbids. This is the rare backup policy that is
  *stricter by backing up less*.
- **The quarterly restore drill actually restores.** A backup that has never been
  restored is a hope, not a backup. Each quarter:
  1. Restore the latest backup to an isolated environment, to a point-in-time mid-battle
     on a busy world.
  2. Boot api + resolver against it; let the resolver drain what was pending at the
     restore point.
  3. **Replay verification** (constraint 5): pick three resolved battles from before the
     restore point and one that resolved during the post-restore drain; recompute each
     from `(world_seed, event_id)` and stored inputs; assert bit-identical reports.
     This proves the restore preserved not just rows but *replayability* — the property
     support and enforcement ([15](15-security-and-anticheat.md)) depend on.
  4. Record wall-clock RTO achieved; the drill fails if it exceeds target, and that
     failure gets a postmortem like any incident.

## 12. Capacity planning and cost model

Back-of-envelope per 10k concurrent players (~1 hot world; scale linearly per D10, then
re-measure — envelopes steer, load tests decide, [16](16-testing-strategy.md) §10):

| Component | Sizing basis | Order of magnitude |
|---|---|---|
| Postgres | 25–100 events/sec resolved, claim query per 50 ms per shard set, ~0.5–2.5M `scheduled_event` rows/day churn | One primary (4–8 vCPU) + sync replica; storage dominated by partitions × retention |
| Resolver | Serialized per village; throughput scales with instances | 2 instances for HA; CPU scales with battles/hr |
| API | Read-heavy (polling + map); writes are cheap | 2–3 instances behind LB; scale on p99 |
| Redis | Counters, pub/sub, leases — tiny data, latency-sensitive | One small HA pair; memory in the tens of MB |
| Push | Bursty (wave → notification fan-out), batched | Amortized by batching; provider quotas are the real limit |

Rules of thumb worth teaching: the database is the first bottleneck and the last thing
you shard; storage grows in `scheduled_event` and `action_log` partitions (both bounded
by retention, both on the §9.6 job); egress is dominated by map reads, which is why map
caching and the scraping budget ([15](15-security-and-anticheat.md)) are also cost
controls. Re-run the envelope against L3/L4 measurements each quarter and record the
delta — the gap between envelope and measurement is where the next incident lives.

## 13. On-call for juniors

This section is deliberately non-optional reading before first on-call.

**What a page means.** A page means *an SLO is burning and a human decision is needed*.
It does not mean you must understand the root cause in five minutes, and it does not mean
you broke it. The expected first five minutes: acknowledge → open the on-call landing
page → establish scope (one world? one deployable? everything?) → open the matching
runbook. Executing §9 well *is* the job; heroics outside the runbook are how incidents
get worse.

**What you never do alone at 03:00**: manual SQL against game state, force-releasing
leases, deleting events, restoring backups. Each of those has a procedure, and each
procedure names a second human. Escalate when: the runbook's steps are exhausted, scope
is growing, data integrity is in question (`dupes_detected_total`, §9.2 step 5), or 30
minutes pass without a diagnosis. Escalation is a professional act, not an admission of
failure — the rota lists the secondary and the DB owner for exactly this reason.

**Blameless postmortems.** Every SEV-1, every drill failure, every "that was weird" worth
learning from. The template, kept short enough to actually be used:

1. **Timeline** — UTC, facts only, from first signal to resolution.
2. **Impact** — players affected, worlds, SLO budget burned, any wrong numbers shown.
3. **Contributing causes** — plural on purpose; "root cause: human error" is banned.
   Humans err at a constant rate; systems decide whether an error becomes an incident.
4. **What worked / what didn't** — which alerts fired, which runbook steps helped,
   which lied.
5. **Actions** — each with an owner and a date; at least one that removes the failure
   class, not just this failure.

The test of a good postmortem: a person who caused an incident volunteers the details,
because the process demonstrably attacks systems, not people.

## 14. Design notes

**Why scheduling lag is the flagship and not API latency.** API latency measures how the
*server* feels; scheduling lag measures whether the *game* kept its word. A player
forgives a slow screen; a battle that visibly resolved late — or worse, whose report
timestamps contradict the promised landing slot — attacks the fairness story that D4–D6
exist to tell. The SLI hierarchy encodes the product's values.

**Why so few dashboards and alerts.** Every alert is a claim ("this condition needs a
human") that decays into noise if false. The catalog in §8 maps 1:1 to runbooks, and the
chaos suite audits the mapping weekly. Alert count grows only when a new failure class
earns a new procedure — the postmortem's "actions" line is the only door in.

**Why runbooks lead with safety statements.** The 03:00 failure mode is not ignorance
but *panic*: an engineer who believes lag is corrupting data will take risks (manual
SQL, force-drains) that create the corruption they fear. §9.1 opening with "D6 makes
catch-up safe" is not decoration; it is the operationally load-bearing sentence in this
document, and the lag-invariance test is what licenses it.

**Why the restore drill replays a battle.** Restoring rows proves the backup mechanism;
replaying a battle proves the *system invariant* — that seed, log, and state still agree
(constraint 5). A restore that loses replayability would pass a row-count check and
silently destroy the forensics and support story. Drills should verify the property you
actually sell.

**v1 inheritance.** v1 shipped with essentially no operations story: no metrics, no
SLOs, no runbooks, one process, and recovery logic (reconcile, sweeps) that substituted
for observability by silently self-healing. v2 inverts this: the architecture makes
failures boring (D3/D5/D6/D12), and this document makes them *visible* — self-healing
you can watch, budget, and rehearse. The August 2026 fix waves moved live v1 several
steps in this direction — graceful shutdown, isolated failure domains, loud instead of
silent recovery (§18) — and §19 is the runbook set for operating that v1 system today.

## 15. Common mistakes

- **Averages.** A 40 ms average scheduling lag hides a 4 s p99.9 that ruins every ToT
  operation. Percentiles or nothing; the SLO table has no mean column on purpose.
- **High-cardinality labels.** `player_id` on a metric melts the metrics store; that
  question belongs to logs/traces (§4's rule).
- **Alerting on causes instead of symptoms.** Page on SLO burn (lag, errors), ticket
  the causes (CPU, connections). Cause-alerts page for conditions players never felt,
  and train on-call to ignore pages.
- **Runbooks written during the incident.** Then they encode panic. Write them from
  chaos-suite rehearsals ([16](16-testing-strategy.md) §6), while calm.
- **Treating Redis as precious.** Backing it up, paging SEV-1 on its loss, rebuilding
  its contents by hand — each implies it holds truth, and each erodes the D3 discipline
  that makes §9.4 a verification exercise.
- **Contract-phase migrations shipped with the deploy.** The rollback window is the
  whole point of expand/contract; contracting immediately deletes your way back (§10).
- **OTA rollback without checking protocol versions.** The one rollback that can brick
  clients (§9.5 step 4).
- **Skipping the restore drill quarter after quarter.** The drill is the backup. An
  unexercised backup is a rumor with a line item.

## 16. Exercises

1. Instrument a toy resolver loop with `event_scheduling_lag_ms` and
   `claim_loop_idle_ratio`, then throttle it artificially and watch the §3.1 page
   condition trip. Compute the error budget spent during your experiment.
2. Write the PromQL (or your store's equivalent) for: p99 scheduling lag per world;
   burn-rate of the monthly p99 budget over the trailing hour; the §8 pending-growth
   alert. Test each against recorded metrics from a chaos run.
3. Tabletop §9.1 with a partner: one plays dashboards (inventing consistent numbers),
   the other executes the runbook cold. Note every step where the runbook's wording was
   ambiguous; PR the fixes. Repeat for §9.5's OTA case.
4. Design the failure: which single Postgres misconfiguration would violate the RPO = 0
   target in §11 *without any alert firing*? (Hint: replication mode.) Write the check
   that makes it fire.
5. Run a full restore drill against a dev world: restore, drain, replay three battles
   per §11. Time yourself against the RTO target and write the drill report.
6. Take one incident from the chaos suite's last run and write the §13 postmortem for
   it as if it had been production, including at least one class-removing action.

## 17. Definition of done

- [ ] Every SLI in §3.1 is computed from live metrics, per world where applicable, and
      visible on the dashboards in §7.
- [ ] The full metrics catalog (§4) is exported by api and resolver; `dupes_detected_total`
      is wired to real invariant checks and reads 0.
- [ ] Logging is pino JSON with enforced correlation ids; the no-PII log-schema test is
      green in CI; retention configured hot/cold as specced.
- [ ] The command-lifecycle trace (§6) renders end-to-end for a real command in staging.
- [ ] Every §8 alert exists, links a runbook, and has fired at least once in a chaos
      rehearsal.
- [ ] All seven runbooks (§9) are written, reviewed by someone who did not write them,
      and executed at least once in staging.
- [ ] The deploy pipeline enforces expand/contract gates; per-world feature flags exist
      and have gated at least one real rollout; the OTA rollback procedure has been
      rehearsed including the protocol-version check.
- [ ] PITR configured with a synchronous replica; the first restore drill (§11) has run,
      including battle replay verification, inside the RTO target.
- [ ] The capacity envelope (§12) is written down and compared against the latest
      L3/L4 load-test measurements.
- [ ] Every engineer joining the on-call rota has read §13 and completed exercise 3.

## 18. As-built notes (August 2026): what the live v1 process does now

The fix waves gave the running v1 codebase (one process: Fastify API + BullMQ worker +
socket.io) a real, if minimal, operations story. Each item below is verified against
`apps/server/src` and matters to anyone operating v1 today — and each is a concrete
precedent for a v2 requirement above.

- **Graceful shutdown.** `SIGTERM`/`SIGINT` drain instead of kill (`src/index.ts`):
  `worker.close()` waits for active jobs, `app.close()` drains HTTP, then the queue
  closes and Prisma disconnects — all under a 10 s hard cap (`process.exit(1)` after).
  Pre-fix, every deploy hard-killed jobs mid-transaction; they sat in BullMQ's stalled
  set ~30 s, and two unlucky consecutive deploys moved a job to `failed`. This is §10's
  rolling-deploy discipline in embryo.
- **The worker has an `error` listener.** A BullMQ `Worker` emits `error` for
  run-loop/Redis-level problems (lock renewal on a dropped connection); an
  EventEmitter `error` with no listener **throws**, which here killed the combined
  API+worker process over a transient Redis blip (`src/workers/index.ts`). The v2 rule:
  every long-lived emitter in a deployable has an `error` listener, lint-enforced if
  possible — one missing listener turns a degraded dependency into an outage.
- **Dedicated fail-fast Redis for the HTTP rate limiter** (`src/lib/redis.ts`;
  `skipOnError: true` is set at plugin registration in `src/app.ts`):
  `maxRetriesPerRequest: 1`, no offline queue, 2 s connect timeout. Sharing BullMQ's
  `maxRetriesPerRequest: null` connection made a Redis outage
  hang every request including `/health` — the health check lying at exactly the
  moment it matters. Rule: *the health-check path may not share a failure domain with
  any optional dependency.*
- **Reconcile is isolated and loud.** `resolveOverdue` (`src/reconcile.ts`) wraps each
  overdue item in per-item error isolation — one poisoned item logs
  `reconcile: <label> <id> failed` and the sweep continues; failures are *not* counted
  as progress, so boot's drain loop (≤ 20 passes) cannot spin its budget on the same
  poisoned head-of-line item. Boot itself survives a failed reconcile
  (`reconcile().catch(...)`) — a server that cannot boot is strictly worse than one
  with a delayed timer. Re-scheduling after downtime uses `addBulk` in chunks of 500
  (one Redis round trip per chunk; big-world restarts previously serialized tens of
  thousands of `queue.add` calls before boot finished — the API is already accepting
  requests during startup reconciliation).
- **Retention pruning, bounded.** The hourly branch of the 60 s sweep prunes: reports
  > 30 days, `RESOLVED`/`CANCELLED` commands > 7 days, `DONE` shipments > 25 h (one
  hour past the 24 h anti-pushing look-back) — each capped at 5000 rows per sweep so
  the first prune on an old world is never a minutes-long lock-heavy delete. (The
  expired-refresh-token purge in the same branch is still an unbounded `deleteMany` —
  the one remaining unbounded delete; small table, indexed filter.) Open
  product decision, flagged: 30-day report retention (previously "forever") awaits
  sign-off; v2's answer is `action_log`-style partitioning ([07](07-data-model.md)).
- **Config fails at boot, not in formulas.** `PORT`/`WORLD_SPEED`/`WORLD_SIZE` reject
  NaN at startup (`src/lib/env.ts`); a bad env var previously surfaced as 500s deep in
  travel math, far from the cause.

**What to alert on, operating v1 today** (log-based until the §4 metrics exist —
these strings are grep-stable):

| Signal (log line / condition) | Meaning | Action |
|---|---|---|
| `reconcile: <label> <id> failed` — same id on consecutive sweeps | Poisoned timer: a deterministically-failing item | §19.2 |
| `reconcile sweep failed` repeatedly | The safety net itself is down (DB trouble) | Treat as DB incident |
| `worker error (non-fatal, ...)` sustained | Redis degradation under the queue | §19.1 |
| `[redis] connection error` / `[redis:ratelimit] connection error` | Redis outage begins | §19.1 |
| `expel scheduling failed; reconcile will recover` spike | Post-commit scheduling failing (Redis) | §19.1; confirm sweep drains |
| `rim respawn failed for player <id>` | Player left villageless after 3 respawn attempts | Manual admin respawn; investigate WORLD_FULL |
| `PUSHING_CAP` rejections clustering on one pair | Pushing attempt hitting the cap | [15](15-security-and-anticheat.md) review, not paging |
| Deadlock retries exhausted (P2010/40P01 surfacing to routes) | Deadlock storm beyond retry budget | §19.3 |

## 19. Runbooks for the running v1 system: the three worst incidents

The §9 runbooks assume v2's architecture (resolver shards, leases, per-world flags).
Until that exists, these three procedures cover the incidents the live v1 process —
one Node process, Postgres as truth, Redis as scheduler — is actually exposed to. Each
was rehearsed in miniature by the fix waves; the safety statements cite the code that
licenses them.

### 19.1 Redis outage

**Safety statement:** Postgres is the truth; Redis only schedules (Doc 01 §10.6).
Nothing is corrupting. Committed game state, timers-as-rows, and resource math are all
intact; what degrades is *promptness* (jobs) and *liveness* (sockets).

1. Confirm the shape: `[redis] connection error` spam plus BullMQ `worker error`
   lines, while HTTP still answers. **HTTP answering is the fix waves' work** — the
   rate limiter's dedicated fail-fast connection with `skipOnError: true` admits
   requests without limiting during the outage. If HTTP is *also* hanging, you are on
   a pre-wave build; restart onto current code before anything else.
2. Do not restart the process to "fix" Redis. ioredis reconnects on its own; the
   worker's `error` listener keeps the process alive by design.
3. During the outage: BullMQ jobs do not fire. The 60 s reconcile sweep calls handlers
   directly against Postgres, **but it is not Redis-free**: build/train completions land
   without touching Redis, while command/trade arrivals schedule their follow-up
   (`command.return` / `trade.return`) on the queue post-commit — on the BullMQ
   connection, whose offline queue blocks forever during an outage. Expect the sweep to
   stall on the first arrival item (its `running` guard then skips later ticks): builds
   keep landing, battles pause until Redis returns, then reconcile drains the backlog.
   Treat resolved-but-unscheduled returns as expected and re-run/wait out reconcile
   after recovery. Rate limiting is open during the outage (accepted risk,
   [15 §16.2](15-security-and-anticheat.md)); watch for abuse afterward rather than
   blocking during.
4. On recovery, verify in order: `worker error` lines stop; the sweep log goes quiet
   (no overdue backlog); a test build/train job fires on time; sockets reconnect
   (mobile clients resync via refetch on reconnect).
5. Close by checking the stalled/failed job counts in BullMQ; deterministic job ids
   make re-adds idempotent, so re-scheduling via a process restart is safe *after*
   Redis is stable — but usually unnecessary; the sweep has already resolved anything
   lost.

### 19.2 Poisoned timer

**Safety statement:** since the wave-2 fix, one poisoned item cannot kill the sweep —
`resolveOverdue` isolates per item and does not count failures as progress. The blast
radius is the one entity, not the safety net. (Pre-fix, the ordered-by-due-time query
put the poisoned item first on *every* sweep, permanently jamming everything behind
it — the exact incident this runbook exists for.)

1. Identify: `reconcile: <label> <id> failed` with the **same id** across consecutive
   sweeps. The label tells you the lane: `build`, `train`, `arrival`, `return`,
   `trade`, `trade-return`, `event-start`, `event-end`.
2. Read the logged error. Three families, three paths:
   - **Transient** (deadlock, timeout): `gameTx` retries in-handler ([§19.3](#193-deadlock-storm));
     if it still surfaces, it will usually clear on a later sweep. Watch two more
     sweeps before intervening.
   - **Code bug** (TypeError, constraint violation from a handler defect): ship the
     fix; the sweep resolves the item on its next pass. Handlers are idempotent —
     re-running after a partial failure is safe because every handler starts with an
     atomic status claim.
   - **Unresolvable by design** (corrupt row from an older bug): resolve manually via
     the admin surface where possible; direct SQL is the last resort and follows §13's
     two-human rule. Cancelling a command (`status = 'CANCELLED'`) is the standard
     neutralization — the reconcile queries only select `MARCHING`/pending rows.
3. Known worked example: a capture that rims a player on a **full world** used to
   throw `WORLD_FULL` out of the battle transaction, leaving the command `MARCHING`
   forever and poisoning every sweep. That class is now impossible (savepoint-isolated
   respawn, 3 attempts, [12 §15](12-world-map.md)) — if you see a new permanent
   failure, you have found the *next* class: fix the handler to savepoint-isolate its
   optional side effect, and add the regression test alongside
   `reconcile.unit.test.ts`.
4. Close: confirm the id disappears from sweep logs and the affected player's state is
   sane (village screen, command list); file the postmortem with the handler-hardening
   action.

### 19.3 Deadlock storm

**Safety statement:** deadlocks abort cleanly; Postgres kills one victim and the other
transaction proceeds. Nothing dupes — every handler re-runs behind an atomic claim.
The risk is *throughput* (retry burn) and *error surfacing* (retries exhausted → 500s
to players, failed jobs to the queue).

1. Confirm the retry is actually firing — this is the wave-3 lesson. Deadlock victims
   on raw `SELECT … FOR UPDATE` surface as Prisma `P2010` with `meta.code = 40P01`
   (serialization failures as `40001`); `gameTx` unwraps and retries up to 2 times
   (`src/lib/prisma.ts`). If routes are returning raw P2010 errors, the running build
   predates the fix: deploy current code first — pre-fix builds have **zero** working
   retries on exactly the statements that deadlock.
2. Scope it: which pairs of code paths? Postgres logs name both queries of each
   deadlock. The known structural quirk (deliberately open): capture paths lock two
   *Player* rows — the new owner (`recomputePoints`), then the previous owner
   (`recomputePlayerPoints`) — in an order that depends on which side wins, so two
   simultaneous mutual captures are an ABBA pair, neutralized by the now-working
   retry, not removed. A storm from *this* pair under
   load is expected to self-clear; sustained storms mean new code broke the canonical
   lock order (sorted village ids, then player row — [09](09-api-and-command-pipeline.md)).
3. Mitigate throughput: `WORKER_CONCURRENCY` (env) is the pressure valve — halving it
   halves lock contention at the cost of drain speed; safe because per-village
   ordering never depended on serialized processing (due-list + claims + row locks,
   `src/workers/index.ts`).
4. Fix the cause, not the symptom: the permanent fix for any new deadlock pair is
   restoring lock-order discipline in the offending path, plus a regression test that
   *forces* the interleaving (the wave-3 live-reproduction standard — a deadlock fix
   verified only by reading code is unverified, [16 §18.3](16-testing-strategy.md)).
5. Close: deadlock rate back to baseline in Postgres logs; no `failed` jobs left (the
   sweep re-resolves any); postmortem notes which lock order was violated and why
   review missed it.

---

*Next: [18-build-order-and-curriculum.md](18-build-order-and-curriculum.md) — the order to build it all in.*
