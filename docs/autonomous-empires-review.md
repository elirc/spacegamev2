# Autonomous empires: final independent review

Reviewed 2026-09-29 against the master prompt, original plan and uncommitted
implementation. The plan records design intentions; this review distinguishes
running behavior from extensions and capacity claims. Application/production worlds
were not activated or migrated by this review.

## Coverage and source evidence

| Requirement | Implementation and verification |
| --- | --- |
| Trusted computer players | `prisma/schema.prisma:BotController`, `bots/lifecycle.ts:spawnBots`, `plugins/auth.ts:authenticate`; administrator tests reject computer logins and human alliance leaders. Ordinary spawning provides ordinary initial assets. |
| Independent configuration and rates | Shared `schemas/bots.ts:botConfigSchema,botWorldPolicySchema`, `config/bots.ts:resolveBotConfig`; strict fields, replacement inheritance, provenance, seeded traits, 1/2/10 development presets, explicit mechanics and world restrictions. Shared tests reject contradictions and unsupported controls. |
| Economy/combat/travel boundaries | `services/rules.ts:rulesForPlayer`, `economy.ts:settleResources`, construction/training/market/commands services and `workers/handlers.ts`; committed paid costs/timing snapshots, mixed support ownership, capture and rate settlement. Rules/actions/recovery suites verify these boundaries. |
| Empire strategy | `bots/planner.ts:planBot`, `bots/capabilities/{economy,military,campaigns,cooperation}.ts`; persistent goals/budgets, development, bottlenecks, recruitment, scouts, conservative attacks, repeated noble campaigns, logistics and recovery. Planner/military/cooperation suites and actual engine conquest E2E cover progression. |
| Restricted information | `bots/observe.ts:observeBot`, `services/visibility.ts`; authorized reports, public discovery and consent-filtered incoming attacks. Observation tests cover ownership and rotating full village pages. |
| Authoritative shared actions | `services/actions.ts:dispatchGameAction,executeBotAction`; request/ownership/policy checks, transactional tutorial/gameplay/outbox effects, saved plan matching and unique receipts. Runtime/action/recovery tests cover duplicate delivery and commit-before-ack recovery. |
| Timer and event semantics | `services/pending-timers.ts`, `workers/handlers.ts`, `services/events.ts`; overdue committed work uses explicit time boundaries; events require bot/world eligibility. Recovery/events tests cover conservation and participation. |
| Administration | `routes/admin-bots.ts:adminBotRoutes`, client `(admin)` routes; account authorization, populations/mixes, profiles/versioning, cohort/individual edits, previews, lifecycle, audit/rollback and effective diagnostics. Administrator integration tests cover permission and atomic rollback. |
| Operations | `bots/scheduler.ts:startBotScheduler`, `worker.ts:processBotDecision`, `services/outbox.ts:processBotOutbox`, `bots/operations.ts`; separate queues, indexed fenced leases, fair cursors, coalesced wakes, durable plans, failure isolation and bounded explicit retention. Scheduler/runtime/operations tests exercise recovery and cleanup. |

## Findings repaired in this assignment

1. World/cohort edits previously rejected more than 500 total controller records,
   while policy allowed 10,000 and retirement/replacement accumulated history.
   Policy now caps non-retired/non-removed controllers at 500. Retirement settles
   old production and switches retained assets to ordinary future mechanics;
   retired identities no longer enter inherited rate-change batches. Resumption
   settles baseline production, resolves current assignments and advances version.
   A regression constructs 501 retired identities plus a replacement and applies
   world inheritance without changing retired mechanics.
2. Removal now has a concrete preview, version/impact token and explicit
   confirmation. A `REMOVED` tombstone permanently stops automation, preserves
   identity/assets/history, and retains an administrator audit. Delayed defeat
   delivery cannot overwrite removed/retired lifecycle state.
3. A 256-job backlog could outlive 120-second claims during slow decisions. Ten-job
   admission leaves headroom for the default two workers and twenty-second decision
   budget. SQL fencing/reclaim remain necessary during stalls. Tests exercise full
   ten-job backpressure and admission of only the remaining queue capacity.

No additional migration is required for these review fixes: status is already a
string column and history is preserved. All seven checked-in migrations applied
successfully in a fresh disposable PostgreSQL database for focused validation;
the runner's Prisma schema diff reported no difference.

## Recorded verification

- Shared package build and server typecheck passed during this assignment.
- `node apps/server/scripts/test-isolated.mjs bot-admin.integration.test.ts bot-scheduler.test.ts`:
  **24 tests passed**, including population history, retirement production,
  resumption, retired inspection after restrictive policy changes, confirmed
  irreversible removal, delayed defeat and queue admission.
- The runner used generated database/Redis identities and loopback ports, applied
  migrations, then removed its containers. Ordinary infrastructure was not used.
- The final repository validation supersedes these focused results and covers
  subsequent response/audit formatting edits and other specialist changes.

## Product and capacity boundaries

- Runtime mechanics remain Warband villages/troops. Research, founding on empty
  tiles and an endgame resolver are absent engine prerequisites. Space reskin,
  custom starting recipes and additional gameplay are extensions. Ordinary starts
  are implemented; chat, hidden-information cheats and unsupported fields fail
  validation instead of presenting inert controls.
- Cooperation implements real creation, applications, invitation/application
  acceptance, support, shared threats and public trade. Autonomous kicks/role
  administration and a central alliance campaign-assignment protocol are not
  implemented. Human membership changes still invalidate cooperation and return
  support through authoritative services.
- Campaigns persist in bounded `BotController.state`. The earlier `BotCampaign`
  table and `Village.productionRules` column are unused extension scaffolding;
  administrator campaign summaries derive from controller state.
- Removal preserves the empire with ordinary future rules; it does not physically
  delete assets/accounts. Finite already-committed work retains its timing/combat
  snapshots, consistently with ordinary rate-change semantics.
- A 500-controller world cap is an operational bound, not sustained capacity proof.
  Consult the load report for actual workloads and human impact. Early benchmark
  fixtures had three villages but observed only one; follow-up measurements after
  the full-page observation fix supersede those results. Long-term balance and
  production-host capacity still need measurement.
- Atomic world/cohort edits have a 120-second transaction timeout. Large conquered
  empires can make settlement expensive. Multiple scheduler processes can race the
  Redis backlog observation; leases and receipts protect correctness, but queue
  admission is not a distributed semaphore or response-time guarantee.

See [the operator guide](autonomous-empires-operations.md) for deployment and lifecycle
semantics, and [final implementation status](autonomous-empires-status.md) and
[load report](autonomous-empires-load.md) for overall suite and capacity results.
