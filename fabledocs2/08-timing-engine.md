# 08 — The Timing Engine

**Governs:** everything that happens at a future instant. **Governed by:** [D3–D6](00-START-HERE.md#4-decision-register),
rules R1–R7 ([03 §7](03-architecture-overview.md)). Table DDL is owned jointly with [07-data-model.md](07-data-model.md);
this doc owns the semantics. The intake side (how events get created) is [09-api-and-command-pipeline.md](09-api-and-command-pipeline.md).

This is the most important document in the pack. v1's deepest findings
([01](01-v1-postmortem.md) F1–F10) all live in the territory this spec covers. Build this
part slowly, test it brutally, and do not proceed past its milestone gate on a "mostly works."

---

## 1. What you will learn

- **Total ordering** in a distributed system: how to make "what happens first" a property of
  data, not of thread scheduling.
- **Idempotency** as a layered defense: CAS claims, uniqueness constraints, and why you need
  both.
- **Leases**: exactly-one-runner without a coordinator, and what happens when the lease lies.
- The discipline of **logical time vs physical time** — the single idea that separates
  systems that survive a slow deploy from systems that corrupt themselves during one.
- Why *polling a database* — the least fashionable design available — is the correct one
  here, and how to argue that case with numbers.

## 2. Context

One table holds every future game event (D3). The **WHAT** of an event lives in a domain row
(`command`, `build_queue_item`, `train_batch`, `trade_shipment`, `world_event`); the
**WHEN and ORDER** live here. The resolver claims due events from this table in a strict
order and resolves them through pure rules functions. There are no per-event Redis jobs, no
reconciliation sweeps, no boot-time re-scheduling — the failure modes those existed to patch
in v1 (F2, F3, F8) cannot occur, because there is only one copy of the schedule.

```
apps/api    ──insert (in the same tx as the domain row)──►  scheduled_event
apps/resolver ──claim loop (50 ms, per shard lease)──────►  scheduled_event
apps/resolver ──resolve tx: rules → state + report ─────►  everything else
```

## 3. The spec

### 3.1 The table

```sql
CREATE TABLE scheduled_event (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  world_id     int         NOT NULL,
  shard        smallint    NOT NULL,             -- hash(target_id) % world.shard_count, frozen at insert
  target_id    bigint      NOT NULL,             -- village that owns resolution order; 0 = world-scoped
  resolve_at   timestamptz(3) NOT NULL,          -- ALWAYS on a 100 ms slot boundary (R2)
  seq          bigint      NOT NULL,             -- global monotonic, assigned at insert (R3)
  kind         text        NOT NULL,
  ref_id       uuid,                             -- FK into the domain table for this kind
  payload      jsonb       NOT NULL DEFAULT '{}',
  status       text        NOT NULL DEFAULT 'pending',  -- pending | claimed | resolved | cancelled
  claimed_by   text,
  claimed_at   timestamptz(3),
  resolved_at  timestamptz(3),
  UNIQUE (kind, ref_id)
) PARTITION BY RANGE (resolve_at);

CREATE INDEX se_due ON scheduled_event (world_id, shard, resolve_at, seq)
  WHERE status = 'pending';

CREATE TABLE event_result (
  event_id   uuid PRIMARY KEY,                   -- the idempotency proof (R5)
  report_ids uuid[] NOT NULL DEFAULT '{}',
  summary    jsonb  NOT NULL DEFAULT '{}',
  created_at timestamptz(3) NOT NULL DEFAULT now()
);
```

Column semantics that carry weight:

- **`shard` is frozen at insert.** Rebalancing never moves events between shards; it moves
  *leases* between workers. This keeps R4 a static property of data.
- **`seq`** comes from one global `BIGSERIAL` sequence. It only ever *compares* between
  events on the same village in the same slot, but a global sequence is cheaper than
  per-anything sequences and gives a total insertion order for free. Gaps are fine;
  monotonicity per insertion is what matters.
- **`UNIQUE (kind, ref_id)`** means a domain row has at most one live event per purpose —
  re-scheduling is an UPDATE of `resolve_at` on the existing row (allowed only while
  `pending`, via CAS), never a second row. This kills v1's
  "jobId can't be re-added at a new time" footgun (F8) at the schema level.
- **`payload`** is for small resolution inputs frozen at schedule time. It MUST NOT contain
  anything derivable from the domain row at resolve time — one copy of every truth.

### 3.2 The event kinds

| `kind` | `ref_id` → | Created by | Resolution effect |
|---|---|---|---|
| `command.launch` | `command` | scheduled send intake (D8) | Flip `SCHEDULED → MARCHING`; emit defender-visible signal; insert `command.arrive` |
| `command.arrive` | `command` | send intake / `command.launch` | The battle/support/scout resolution |
| `command.return` | `command` | `command.arrive` resolution | Merge survivors + loot into origin |
| `build.complete` | `build_queue_item` | build intake | Apply level; recompute points; start next queue item |
| `train.complete` | `train_batch` | train intake | Add units (upsert, F12-safe) |
| `trade.arrive` | `trade_shipment` | market intake | Deposit goods; insert `trade.return` |
| `trade.return` | `trade_shipment` | `trade.arrive` | Merchants come home |
| `world.event_start` / `world.event_end` | `world_event` | event rotation | Open/close a world event, snapshot baselines, award prizes |
| `world.barb_seed` | — (payload) | registration | Seed barbarians near a spawn (out of the register tx — F21) |
| `loyalty.regen_check`* | — | conquest resolution | *Not an event.* Loyalty is continuous state; listed here as a reminder that it must never become one. |

Adding a kind = adding a row to this table in this doc, a handler in the resolver, and a
golden scenario in [16](16-testing-strategy.md). All three or the PR is incomplete.

`world.event_start` carries a v1 lesson (2026-08): the phase flip and the per-player
baseline snapshot MUST commit in one transaction, and registering or joining a world
*during* an active `POINTS_SPRINT` must create the newcomer's baseline row inside the
registration transaction (v1's `seedSprintBaselines`) — otherwise their standing computes
against a zero baseline and a day-one account "leads" the sprint with their entire score.

### 3.3 Quantization (R2)

```
SLOT_MS = 100
quantize(t) = floor(t / SLOT_MS) * SLOT_MS      -- round DOWN, always
```

- Applied **once, at intake**, by the API when it computes `resolve_at`
  ([09](09-api-and-command-pipeline.md)). The resolver MUST be able to assume every
  `resolve_at` is slot-aligned; a CHECK constraint enforces it:
  `CHECK (extract(milliseconds from resolve_at)::int % 100 = 0)`.
- Client-supplied `desiredLandingAt` with sub-slot precision is **rejected**
  (`VALIDATION_FAILED`), not silently rounded — silent rounding teaches players wrong
  intuitions about the grid.
- The grid is a **published game rule** (D4): the UI shows landing times with one decimal
  second, and the help text explains slot + launch-order resolution. Ambiguity here
  generates support tickets forever.

### 3.4 Ordering (R3, R4)

The total order for a village is `(resolve_at, seq)` ascending. Two consequences worth
stating plainly:

- **Within a slot, the army dispatched first lands first.** A defender cannot snipe *into*
  a slot ahead of an attack that was launched before their snipe — they must win the
  previous slot. This is deterministic and explainable; "whoever's packet arrived first"
  is neither.
- **Cross-category ordering is global per village.** A `build.complete` (wall upgrade) in
  slot N and a `command.arrive` in slot N resolve in `seq` order — the code path that
  caused v1's F2 (category-major recovery ordering) does not exist, because there is only
  one queue to drain.

### 3.5 Shards and leases

- Each world has a fixed `shard_count` (default **16**, set at world creation, never
  changed — it is baked into frozen `shard` values).
- A resolver instance holds **leases** on a set of `(world_id, shard)` pairs. Lease
  protocol (Redis): `SET lease:{world}:{shard} {worker_id} NX PX 15000`; renew every 5 s;
  **on a failed renewal the worker MUST stop claiming for that shard immediately** and
  abandon in-flight work at the next transaction boundary.
- Lease assignment is greedy self-service: each worker tries to hold
  `ceil(total_shards / live_workers)` leases, acquiring unheld ones and releasing excess.
  No coordinator. Convergence within a few renewal periods is fine; brief double-vacancy is
  harmless (events wait), and brief double-tenancy is safe (§3.8).

> **Teaching note — what a lease is:** a lock with a self-destruct timer. The timer is what
> makes crash recovery automatic, and the timer is also why the lease can *lie* (holder
> paused at the wrong moment, e.g. a GC pause or laptop-lid suspend, believes it still holds
> an expired lease). Every lease design needs a second, ground-truth defense underneath —
> here, that is §3.8's CAS claim. Lease for efficiency, CAS for correctness.

### 3.6 The dispatch loop

Per held `(world_id, shard)`, strictly sequential — claim a batch, resolve it fully, then
claim again. Parallelism comes from holding many shards, never from overlapping batches on
one shard (that would reopen the F9 window within a shard):

```sql
-- one round, executed every 50 ms when idle (immediately when the last batch was full):
UPDATE scheduled_event se
SET    status = 'claimed', claimed_by = $worker, claimed_at = clock_timestamp()
FROM (
  SELECT id FROM scheduled_event
  WHERE  world_id = $world AND shard = $shard
    AND  status = 'pending' AND resolve_at <= now()
  ORDER BY resolve_at, seq
  LIMIT  500
  FOR UPDATE SKIP LOCKED
) due
WHERE se.id = due.id
RETURNING se.*;
```

Then, in application code:

```ts
const byVillage = groupPreservingOrder(claimed, e => e.targetId);
await parallelMap(byVillage, async villageEvents => {
  for (const event of villageEvents) {         // serial per village — R4
    await resolveOne(event);                   // each its own transaction — §3.7
  }
});
```

Loop invariants:

- **`resolve_at <= now()` is the only wall-clock read in the entire resolution path**, and
  it is evaluated by *Postgres's* clock, not the worker's — so worker clock skew cannot
  change what is due (the arbiter of "now" is the same machine that stores "when").
  `now()` here decides *when work happens*; it never feeds *what the work computes* — that
  is the R6 line, and a lint rule bans `Date.now()`/`new Date()` in resolver handler code
  outside the loop harness.
- Poll at 50 ms against a 100 ms grid (headroom ×2). When a batch comes back full (500),
  re-claim immediately — this is the backlog-drain mode, and it needs no special code path.
- `SKIP LOCKED` exists for the transition window where two workers briefly hold one shard;
  it prevents them from serializing on each other's row locks. It is an optimization, not
  the correctness mechanism.
- Cross-village parallelism within the batch is bounded (default 16 concurrent villages)
  to keep transaction pool pressure predictable.
- A worker that loses its shard lease abandons the rest of its claimed batch; §3.9's
  reclaim returns those events to `pending`.

### 3.7 The resolution transaction (R5, R6)

`resolveOne(event)` — one transaction per event, in this exact shape:

```
BEGIN
  1. CAS the claim:      UPDATE scheduled_event SET status='resolved', resolved_at=clock_timestamp()
                         WHERE id=$id AND status='claimed' AND claimed_by=$worker
                         → 0 rows? someone else owns it now. ROLLBACK, skip silently.
  2. Load domain state:  the ref row + village rows, SELECT … FOR UPDATE,
                         lock order: target village → other villages (sorted ids) → players (K6).
  3. Settle as-of:       all continuous state (resources, loyalty) is materialized
                         AS OF event.resolve_at — never now() (R6; kills F4).
  4. Decide:             result = rules.resolve(kind, snapshot, prng(world.seed, event.id))
                         Pure. Returns {stateChanges, reports, followOnEvents, signals}
                         with per-stack integer mutations (kills F6/F7).
  5. Apply verbatim:     write stateChanges; INSERT reports (with rules_version + seed);
                         INSERT event_result(event_id) — the idempotency proof;
                         INSERT followOnEvents, each with resolve_at computed from
                         event.resolve_at (+ travel/duration), quantized — never from now()
                         (kills F5).
COMMIT
→ only after commit: drain signals (socket emits, push enqueues)  — K5's Effects pattern.
```

Hard rules:

- **Step 4 may not touch the database**, and steps 2–3–5 may not compute game outcomes.
  The handler is a loader and a clerk; the rules package is the judge. (Kills F19/F20.)
- The PRNG seed is `(world.seed, event.id)` — a transaction retry replays the identical
  roll (kills F1). The seed material is stored in the report for replay (constraint 5).
- Follow-on scoring, badge awards, and anything non-essential to the battle itself is a
  *follow-on event*, not part of this transaction — a scoring bug can never un-fight a
  battle (kills F10).
- If the transaction aborts on a retryable error, `gameTx` retries it; steps 1–5 are
  deterministic, so the retry is byte-identical. If it aborts fatally, the event stays
  `claimed` and §3.9 reclaims it.

### 3.8 Why double-resolution is impossible (layered proof)

Suppose worker A claims event E, stalls (GC pause), its lease expires, worker B takes the
shard, reclaims E (§3.9), resolves it. A wakes and tries to finish:

1. A's step-1 CAS requires `status='claimed' AND claimed_by=A` — but B's reclaim set
   `claimed_by=B` (or status is already `resolved`). **0 rows. A aborts.**
2. Even if a bug bypassed layer 1, A's step-5 `INSERT event_result(event_id)` violates the
   primary key. **The transaction aborts.** No partial state escapes — it was all one
   transaction.

Layer 1 is the mechanism; layer 2 is the proof. The chaos suite
([16](16-testing-strategy.md)) SIGKILLs workers at 200 random points to demonstrate both
layers earn their keep.

### 3.9 Reclaim, cancellation, re-scheduling

- **Reclaim:** on acquiring a shard lease (and every 10 s while holding it):
  `UPDATE scheduled_event SET status='pending', claimed_by=NULL WHERE world_id=$w AND
  shard=$s AND status='claimed' AND claimed_at < now() - interval '30 seconds'`.
  Safe by §3.8; the reclaimed event re-enters the ordered queue and — because ordering is
  by `(resolve_at, seq)`, not by claim time — resolves in its correct logical position.
- **Cancellation** (player cancels a scheduled send, a build, an offer): the API CASes
  `status: pending → cancelled` in the same transaction that refunds/releases the domain
  state. If the CAS returns 0 rows, the event is already claimed or resolved — the cancel
  loses the race and the API returns `CONFLICT` ("already resolving"). No grace heuristics,
  no job removal, no 10-second dance (kills the F8 sweep-race).
- **Re-scheduling** (rare; e.g. build queue reprice shifting completion times): CAS
  `UPDATE … SET resolve_at=$new WHERE id=$id AND status='pending'`, same-transaction with
  the domain change. 0 rows → `CONFLICT`.

### 3.10 Scheduled sends (D8) through this machinery

A scheduled send at intake creates: the `command` row (`status='SCHEDULED'`, units
reserved — they left the garrison at schedule time), a `command.launch` event at
`departure = desiredSlot − travel`, and *nothing else*. At launch resolution: flip to
`MARCHING`, insert `command.arrive` at `desiredSlot` (computed from the launch event's
`resolve_at + travel`, which reproduces `desiredSlot` exactly — integer math on slot
boundaries, no drift), emit the defender's outgoing-army signal. Cancellation before launch
refunds the reservation via §3.9. The scheduled send is thereby **100% slot-exact at every
network condition** — which is the entire fairness argument for the feature
([02](02-product-spec.md)).

### 3.11 World-scoped events

`target_id = 0` with `shard = hash(world_id) % shard_count` serializes all world-scoped
events (`world.event_start/end`, `world.barb_seed`) per world through one shard — the Redis
lease that v1's event rotation lacked (F16) falls out of the ordinary machinery, and no
module-level boolean exists anywhere.

### 3.12 Recovery narrative (the whole point)

- **Resolver restarts:** loop resumes; nothing to rebuild. Backlog drains in
  `(resolve_at, seq)` order at full batch speed. Outcomes are bit-identical to an
  uninterrupted run (R6) — *tested*, not asserted, by the lag-invariance suite.
- **Redis lost:** leases vanish; workers re-acquire within seconds; §3.8 covers the
  overlap. No game state was in Redis (D3).
- **Postgres failover:** resolution pauses; resumes from the table. The claim loop is
  stateless between rounds.
- **200k events overdue after a 30-minute outage:** ~400 full batches; at 16 shards
  draining in parallel this is minutes, in order, with every event's settlement computed
  as-of its own `resolve_at`. v1's equivalent required 20-pass reconcile loops, 100k
  sequential Redis re-adds, and produced different battle outcomes than a healthy run
  (F2, F4, F8). This paragraph is the rebuild's thesis statement.

### 3.13 Instrumentation (contract with [17](17-observability-and-operations.md))

Every resolution emits: `scheduling_lag_ms = resolved_at − resolve_at` (histogram; **the**
SLI: p50 < 50 ms, p99 < 300 ms, p99.9 < 1 s), `claim_batch_size`, per-shard
`pending_depth` (gauge, sampled), `reclaims_total`, `cancel_conflicts_total`. A worker whose
clock diverges from Postgres `now()` by > 500 ms alarms and stops claiming (belt for R6's
suspenders).

## 4. Design notes

**Why not BullMQ?** (The honest case for it: mature retries/backoff, a dashboard, delayed
jobs without writing a loop.) It was v1's choice and it *worked* — the postmortem's charge
is not that BullMQ failed but that **mirroring the schedule into it** created a second
source of truth, which created reconciliation, which created the F2/F3/F8 family. The delay
feature is also the wrong shape: BullMQ promises "at or after, at-least-once, in no
particular order," and this game needs "exactly this order, exactly once, computed as-of."
Everything BullMQ adds (retries, backoff) the resolver needs *transactionally*, which a
queue outside the database cannot give. BullMQ remains a fine tool here for genuinely
queue-shaped work: push batching, e-mail, receipt validation — none of which change game
state.

**The v1 postscript (2026-08): what keeping the mirror alive cost, itemized.** Three fix
waves hardened v1's Redis-mirrored engine shortly before this rebuild. The list is the
strongest evidence for D3, so it is recorded here — each entry is a real incident class,
verified in `apps/server` (several by adversarial test agents, one by live reproduction):

- *Reconcile needed per-item error isolation.* `resolveOverdue` walks due rows
  oldest-first, so ONE permanently-failing item (a battle whose rim respawn throws
  `WORLD_FULL` on a packed map) was first on *every* sweep and aborted it — permanently
  killing the safety net for everything queued behind it, including at boot. Each item now
  resolves inside its own try/catch, and failures do not count as progress (otherwise the
  boot drain loop spins its full 20-pass budget re-attempting the same poisoned rows). In
  v2, isolation is not a patch but the shape: one transaction per event (§3.7), a poisoned
  event stays `claimed`, §3.9 reclaims it, and nothing behind it waits.
- *Boot re-scheduling needed `addBulk`.* Re-adding tens of thousands of Redis jobs one
  `queue.add` at a time serialized a big world's restart for minutes; v1 now
  bulk-schedules in chunks of 500. v2 re-schedules nothing at boot — the claim loop simply
  resumes (§3.12) — and boot survives a reconcile failure by design, because there is no
  reconcile.
- *The deadlock retry was dead code.* Prisma 6 wraps raw-SQL failures as `P2010` with the
  Postgres SQLSTATE nested in `meta.code`; v1's `gameTx` checked only the top-level code —
  and since every row lock in the codebase is a raw `SELECT … FOR UPDATE`, deadlock
  victims (`40P01`) were precisely the errors that never retried. Found by forcing a live
  deadlock through the real client. The rule ([09 §3.3](09-api-and-command-pipeline.md)):
  the retryability predicate MUST unwrap wrapped driver errors, and the regression test
  MUST provoke a real deadlock, not a mocked error object.
- *The Worker needed an `"error"` listener.* BullMQ Workers emit `error` for run-loop and
  Redis-level problems (lock renewal on a dropped connection); an EventEmitter `error`
  with no listener throws — so a transient Redis blip killed v1's combined API+worker
  process. Every long-lived emitter in the v2 resolver gets a listener, or the chaos suite
  finds the gap.
- *Shutdown needed to be graceful.* v1 now drains on SIGTERM/SIGINT — `worker.close()`
  (waits for active jobs), `app.close()`, queue close, `prisma.$disconnect()`, hard exit
  after a 10 s cap. Without it, every deploy hard-killed in-flight responses and abandoned
  jobs mid-transaction into the stalled set (~30 s limbo; two unlucky consecutive deploys
  moved a job to failed). The v2 resolver gets the same discipline: stop claiming, finish
  the in-flight event, release leases, exit.
- *Rim respawn needed a retry.* The respawn runs inside a `SAVEPOINT` so its failure
  cannot roll back the battle — correct — but a single transient error then permanently
  stranded a rimmed player at zero villages; v1 retries 3×. The v2 shape makes the retry
  free: respawn is a *follow-on event*, and retry-on-failure is inherited from the engine
  instead of hand-rolled inside a battle handler.

None of these are BullMQ bugs. They are the operational surface that a second copy of the
schedule makes you own; the spine has none of it to operate.

**Why polling and not LISTEN/NOTIFY?** A 50 ms poll on a partial index that is almost
always tiny costs ~20 trivial queries/sec/shard. NOTIFY saves those queries but adds a
delivery channel that can drop, which means you keep the poll as a fallback anyway — so the
poll *is* the mechanism and NOTIFY is at best an optimization. MAY be added later for
sub-poll latency; the spec's SLOs do not need it.

**Why shards + leases and not one advisory lock per village?** Both satisfy R4. Advisory
locks put the serialization *inside* Postgres per village; shards give worker locality
(one shard's events claim in one round trip), natural backpressure metrics per shard, and a
place to hang the lease. The cost is the frozen-shard discipline. At 100× today's scale the
answer might flip; the interface (`resolveOne`) would not change.

**Why one transaction per event, not per wave?** A 50-event wave in one transaction holds
the village lock for its whole duration, amplifies retry cost, and turns one poisoned event
into 49 hostages. Per-event transactions with a strict order and an idempotent claim give
the same observable serial history (that is what R4 *means*) with graceful partial progress.
This is v1's F9 answered without repeating it: the "watermark" is simply each event's
status.

**Why `resolved` rows are kept (then partition-dropped).** They are the audit trail joining
`event_result` and reports for replay (constraint 5). Retention: see [07](07-data-model.md);
dropping a partition is O(1) and never touches the live index.

## 5. Common mistakes

- **Reading `now()` in a handler** "just for a log timestamp" and then it leaks into a
  duration. The lint ban exists because R6 dies by a thousand innocent cuts.
- **Fetching state before the claim.** Anything read before step 1's CAS may be stale by
  the time you own the event. Claim first, read second, always.
- **Putting derivable data in `payload`.** Two copies of truth, the miniature version of
  the exact disease this design cures.
- **Parallelizing within a village** because "these two events obviously don't interact."
  R4 has no exceptions; the whole proof of §3.4 rests on it.
- **Treating the lease as the correctness mechanism.** The lease is a performance hint.
  If your design is wrong when a lease lies, it is wrong.
- **Letting a follow-on event's `resolve_at` come from anything but the parent's
  `resolve_at`.** The drift compounds — v1's return-trip clocks (F5) are the cautionary
  tale.

## 6. Exercises

1. **Prove the ordering.** Insert 500 events into one slot for one village from 20
   concurrent connections in random order. Drain. Verify resolution order is exactly `seq`
   ascending. Now do it with 3 workers fighting over 2 shards. Same answer?
2. **Break R6 on purpose.** Change step 3 to settle as-of `now()`, run the lag-invariance
   test (pause the resolver 10 minutes mid-wave), and watch the loot totals diverge.
   Revert. You have now seen the bug class v1 shipped (F4) and will never write it.
3. **Race the cancel.** Fire a cancel and the resolver at the same event from two
   processes, 1000 iterations. Assert: exactly one wins, refund happens exactly 0 or 1
   times, never both a refund and a resolution.
4. **Kill it.** SIGKILL the resolver at a random uniform point during a 100-event drain,
   50 times. Assert: every event resolved exactly once, `event_result` count = 100, final
   state equals an unkilled control run.
5. **Size the poll.** Compute the claim query's cost at 16 shards × 20 polls/sec against a
   200-row partial index, and compare with one NOTIFY per event at 200 events/sec. Write
   three sentences on why "boring and measurable" won.

## 7. Definition of done (this is milestone M3's gate — the project's hardest)

- [ ] Ordering-determinism test: 100 randomized runs, byte-identical states.
- [ ] The wave test ([16](16-testing-strategy.md)): 80 armies, prescribed order, snipe in
      the gap — passes 50/50 runs, including under 10× background load.
- [ ] Lag-invariance test: 10-minute mid-wave pause ⇒ bit-identical outcomes.
- [ ] Chaos: 200 randomized SIGKILLs ⇒ zero double-resolutions, zero losses.
- [ ] Two workers, one shard (lease deliberately disabled) ⇒ still correct, only slower.
- [ ] `scheduling_lag` SLI emitted and alerting; skew guard trips in a skewed-clock test.
- [ ] No `Date.now()`/`new Date()` in any handler (lint-enforced, CI-verified).
