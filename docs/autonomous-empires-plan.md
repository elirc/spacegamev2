# Configurable autonomous empires — engineering plan

Audit date: 2026-09-29. Repository revision: `817b2fd`. This document records the initial, pre-implementation audit and design. See [implementation status](autonomous-empires-status.md) for delivered behavior and final verification. Paths below are relative to the repository root. **Verified** means inspected source at that revision; **Proposed** means the original implementation design; **Assumption** means a recommended scope choice. No application code, database, world settings, or gameplay were changed during the initial audit.

**Execution amendment:** after receiving the audit, the user explicitly authorized full implementation without further questions and requested twenty Astra specialist assignments. The original planning-only boundary below records the initial request; that boundary is superseded. Implementation and validation are recorded in [the status report](autonomous-empires-status.md), separately from these design intentions.

## 1. Confirmed scope, assumptions, non-goals, and blockers

**Confirmed destination:** durable server-controlled empires that develop, recruit, scout, trade, fight, conquer, defend, recover, and cooperate across multiple villages and worlds. Independently configurable behavior, activity, mechanical rates, and explicit advantages; 1×/2×/10× development presets; several hundred concurrent bots; administration and explainability. No client session or runtime LLM dependency. Humans retain ordinary play.

**Verified mismatch:** this checkout is the medieval-themed Warband implementation, despite the directory name `spacegame` and the supplied space-empires description. It uses Expo/React Native, including web dependencies, rather than a separately implemented space web frontend. Villages, wood/clay/iron, HQ/Barracks/Academy, scouts, nobles, and loyalty are the actual concepts. There is no research tree, planetary founding, energy, upkeep, fleet system, or runtime world-victory resolver. `fabledocs2/00-START-HERE.md` explicitly targets a fresh v2 repository; its planned packages, event table, admin app, and scheduled launches are not present here.

**Assumption:** extend the existing `apps/server` / `apps/mobile` / `packages/shared` implementation. Preserve runtime identifiers and avoid combining bot delivery with a reskin or v2 rewrite. Research and space conversion are separately scoped product prerequisites, not invented bot features. There is no blocker to this plan. If the intended implementation target changes to another branch/repository, re-audit before coding.

**Non-goals:** human governors/auto-attack, browser automation, paid inference, universal bot omniscience, new gameplay unrelated to current capabilities, automatic live activation, arbitrary admin code execution, mandatory chat, or reversing already-resolved battles. Bot-only event participation policy and operational guardrails are included because boosted bots affect existing human competition.

**Original approval boundary (superseded):** the supplied request initially called for a read-only plan followed by implementation approval. The user subsequently authorized implementation. The design below is retained as audit history; it must not be read as the current implementation status.

## 2. Repository findings and reuse

### 2.1 Current implementation map

| Area | Verified source and symbols | Reuse / necessary change |
|---|---|---|
| Stack/entry | `package.json`; `apps/server/src/app.ts:buildApp`; `apps/server/src/index.ts`; `apps/mobile/package.json` | Keep Fastify, Prisma, BullMQ, Redis, Socket.IO, Expo Router, Zod, Vitest. Add no external AI framework. |
| Identity/world | `apps/server/prisma/schema.prisma:User,World,Player,Village` | Required `Player.userId`; per-world identity; nullable village owner means barbarian. `World.speed` is one scalar; no bot state. |
| Identity checks | `apps/server/src/plugins/auth.ts:authenticate,resolveActivePlayer,requireAdmin`; `routes/auth.ts`; `lib/socket.ts` | JWT authenticates a human account; database supplies role/world/player. Extend with non-login computer accounts; no bot JWTs. |
| Economy | `services/economy.ts:computeSettlement,peekVillage,settleResources,spendResources,depositResources,usedPopulation`; `lib/prisma.ts:gameTx` | Lazy Float resources, warehouse cap, farm population. Writes lock Village rows. Reuse settlement and retryable transactions; add explicit time/rules contexts. |
| Construction | `services/construction.ts:queueBuild,cancelBuild,recomputePoints`; `routes/villages.ts` | Prerequisites, sequential queue, 2 ordinary / 4 premium slots; 90% cancellation refund and repricing. Need captured paid costs/rates for custom rules. |
| Recruitment | `services/training.ts:queueTrain,addUnits`; `services/conquest.ts:countLivingNobles,mintCoin` | One sequential village queue, no explicit queue-item count cap; integer/count validation partly in routes; population includes stationed/marching/queued units. |
| Travel/commands | `services/commands.ts:sendCommand,createCommand,cancelCommand,recallSupport,expelAllSupport`; `routes/commands.ts` | ATTACK/SUPPORT/SCOUT/RETURN; slowest-unit travel; cancellation within 60 seconds. Route also provides limiter, tutorials and incoming notifications. |
| Combat/conquest | `workers/handlers.ts:resolveDueAtVillage,resolveArrival,resolveReturn`; `packages/shared/src/combat.ts:resolveBattle,computeLoot`; `services/conquest.ts:decideCapture` | Reuse real battle math, reports, loyalty hits, transfer, support expulsion. Engine extensions required for participant-specific bonuses. |
| Starting/neutral state | `services/worldgen.ts:createVillage,pickSpawnPoint,seedBarbariansAround,spawnPlayerVillage,isProtected` | Standard spawn and ring placement. Barbarians have static random starting buildings/garrisons and no AI. Inject seeded RNG for reproducible bot seeding. |
| Trade/logistics | `services/market.ts:availableMerchants,sendResources,createOffer,acceptOffer,cancelOffer`; `workers/handlers.ts:handleTradeArrive,handleTradeReturn` | Merchant capacity/travel/return, escrow, 1:3–3:1 offer ratio. Transfers require owned same-world destination; service does not require an alliance. |
| Alliances | `routes/alliances.ts:allianceRoutes,joinAlliance,expelMemberSupport` | Roles, invites/applications, 40-member cap, cooldowns, shared incoming war room, leave/kick cleanup. Extract route-local operations and read projections. |
| Other gameplay | `services/tutorial.ts:onTutorialEvent`; `services/events.ts:recordEventProgress,eventStandings,handleEventStart,handleEventEnd`; `routes/misc.ts`; `routes/community.ts` | Tutorial rewards, loot/barbarian/points events, badges, rankings, world chat. Include event/reward effects in shared command execution. No runtime domination win condition. |
| Timers | `lib/queues.ts:jobIdFor,scheduleGameJob,scheduleGameJobs`; `workers/index.ts:startWorkers`; `reconcile.ts:resolveOverdue,reconcile,startReconcileSweep` | Existing Redis jobs with Postgres source rows. Command arrivals ordered by `(arrivesAt,departedAt,id)` per target; configurable worker concurrency. Preserve authoritative queue priority. |
| Admin/UI | `routes/admin.ts:adminRoutes`; `plugins/auth.ts:requireAdmin`; `apps/mobile/app/(game)` | Admin APIs exist, admin frontend does not. Add Expo admin route group and dedicated server capabilities response. `/me.role` is alliance role, not User ADMIN. |
| Verification | `packages/shared/tests`; `apps/server/tests`; `apps/server/scripts/bench-wave.ts` | Pure formula/combat tests; database integration and wave harness need isolation work before use for bots. No actual mobile test suite. |

Paths in this table under `services/`, `routes/`, `workers/`, and `lib/` mean `apps/server/src/`. Code inspection takes precedence over the README's outdated claim of worker concurrency 1 and five admin endpoints.

### 2.2 Representative authoritative paths

1. **Build:** `POST /villages/:id/build` → `buildSchema` → `gameTx` → `queueBuild` → `settleResources`/Village lock → owner, completed prerequisites, max level, slots, price → resource debit and `BuildQueueItem` timestamps → `onTutorialEvent` → commit → `scheduleGameJob` → `handleBuildComplete` claims/deletes item, updates Building, recomputes points, emits/pushes. Bot integration is the shared dispatcher before this transaction, preserving all effects.
2. **Recruit:** `POST /villages/:id/train` → `trainSchema` → route ownership check → `queueTrain` rechecks under Village lock → Barracks/Academy, empire-wide noble cap under Player lock, farm population → debit → `TrainQueueItem` → tutorial → commit/job → `handleTrainComplete` → `addUnits`. Make actor mandatory and move full input validation to dispatcher; current `requesterId?` and count `<1` checks are insufficient as an internal API contract.
3. **Launch:** `POST /commands` → process-local 30/minute limiter → `sendCommandSchema` → transaction → `sendCommand` validates origin, world, unit availability, scout-only/noble restrictions, attack protection → removes troops → `createCommand` + CommandUnit → tutorial → commit → job + defender/alliance notifications. Bots must receive the same applicable notifications/rewards/limits; calling `sendCommand` alone misses orchestration.
4. **Arrive:** BullMQ or reconciliation → `handleCommandArrive` → `resolveDueAtVillage` scans ordered commands/returns → `resolveArrival` atomic status claim + target settlement/lock → scout report, stationed support, or `resolveBattle` → losses/loot/events → possible capture → reports and returns → post-commit effects. Existing scout missions succeed and survive, revealing a report at arrival; there is no counter-scout battle.
5. **Conquer:** winning ATTACK with at least one surviving NOBLE → `decideCapture` subtracts one 20–35 hit per attack, regardless of noble count → loyalty ≤0 transfers village → consumes one noble, removes old own garrison, expels support, cancels training without refund, retains builds, updates owner/points, reports → survivors return home. Captured village is not automatically occupied by the victorious army. Last-village loss currently always respawns the losing player at the edge with 24h protection.

### 2.3 Prerequisites and correctness risks discovered

- No bot configuration, identities, planners, persistence, scheduler, admin controls, or tests exist. The “anti-bot” comment in `routes/commands.ts` describes a spam limiter, not computer players.
- Input/schema validation, tutorials, limiter, and incoming fan-out are split between routes and services. Internal execution must consolidate these before autonomous commands.
- Redis scheduling follows DB commit; a crash leaves a gap repaired by the periodic overdue sweep. Durable command receipts do not exist. Some worker `Effects` arrays are allocated outside the retryable transaction callback and can retain effects from a rolled-back attempt.
- Current settlement uses wall-clock `now()`. A late build settles resources using the old building level through the downtime, then upgrades; reconciliation processes event types in groups. Return travel starts from handler wall time. This is **not** exact historical event-time catch-up. Build/train handlers also accept completion up to 1.5 seconds early. Faster rates require a timing prerequisite, not a claim that current recovery is already exact.
- Capture recomputes the new owner's total; a losing owner with remaining villages can retain stale points until another recompute. Fix both owners under consistent locks.
- Friendly attacks are legal in the current engine, including allied noble attacks (`apps/server/tests/conquest.test.ts`). Bot policies should prevent unwanted friendly attacks; do not silently ban a human mechanic. Protection checks apply to ATTACK at send, not every possible mission or later ownership change.
- `CLOSED`/`ARCHIVED` world status is not a complete gameplay pause. Admin changes status; joins require OPEN; workers/gameplay do not uniformly freeze. Add separate bot decision gates, not a fictitious existing world-pause capability.
- Current random spawning and loyalty hits use `Math.random`; attack luck is derived in the worker. Reproducible AI streams are separate from authoritative game randomness; record/inject battle draws for simulation without letting the AI choose them.
- In-memory command limiting, event-rotation guards, and socket fan-out assume process locality. Multiple AI workers are possible after DB leases; scaling API/timer instances requires explicit coordination. Preserve one timer/event coordinator until that work is validated.
- Existing server integration tests call `ensureWorld()` and write configured infrastructure; wave benchmark calls `gameQueue.obliterate({force:true})`. A world ID alone does not isolate Redis. These were not run.

## 3. Gameplay coverage and missing prerequisites

Phase labels refer to section 12. All bot capabilities below are proposed.

| Player capability / engine location | Required autonomous capability | Integration / prerequisite | Phase |
|---|---|---|---|
| Spawn/protection; `worldgen.ts` | Normal starting assets, varied placement, respect protection | Computer identity, seeded placement, collision retries | P1–P2 |
| Resource growth/spending; `economy.ts` | Forecast bottlenecks/reserves/storage | Actor rules, exact settlement boundaries, batch legal projections | P0–P3 |
| Build/cancel; `construction.ts` | Stage-dependent development, prerequisites, saving/cancellation | Shared dispatcher, paid-cost and duration snapshots | P0–P3 |
| Tutorial; `tutorial.ts` | Earn ordinary rewards once | Preserve hooks, never grant rewards directly | P0/P3 |
| Research | **Absent**; infrastructure unlock planning is applicable | Reject research commands/settings. A research tree, queue, rules, UI and tests would precede a future AI research capability | Explicit separate extension |
| Train/population/coins; `training.ts,conquest.ts` | Local force roles, noble prerequisites/cap, replacements | Mandatory actor, validated batches, farm accounting | P3–P4 |
| Scouting/reports/map; `handlers.ts,routes/misc.ts` | Explore public map, scout, use dated intelligence | Permission-filtered projection; reports owned by actor only | P4–P5 |
| Attack/cancel/return; `commands.ts,handlers.ts` | Raid/retaliate/conquer; stop stale preparation | Safe campaign intents, legal force reservations, 60s cancel policy | P4–P5 |
| Defense/support/recall | Visible threat response, home reserves, reinforce/recover | No incoming composition; travel estimates; support commitments | P4–P6 |
| Conquest; `decideCapture,resolveArrival` | Repeated winning noble attacks, integration, loss recovery | Timing/ownership fixes, capture hooks, explicit defeat policy | P5 |
| Found/claim empty tile | **Absent**; conquest is current expansion | No free `createVillage` during decisions. Founding rules/UI/limits are a separate feature prerequisite | Explicit separate extension |
| Multi-village ownership | Roles, budgets, staged growth and defense | Persistent goals, legal per-village resources, fair scheduling | P3–P5 |
| Shipments/offers/cancel; `market.ts` | Rebalance by merchants and priced offers | Reuse escrow/ratios/capacity; no instant empire bank | P3/P6 |
| Alliance membership/war room | Join/found per policy, shared threat support, bounded campaigns | Extract services, authorization, current membership, shared-incoming consent | P6 |
| Events/rankings/badges | Optional event goals, lawful awards | Explicit bot eligibility; boosted entrants cannot silently compete for ordinary prizes | P3/P6 |
| Rename/world switching/profile | Admin naming, fixed world membership, public bot label | Bot world fixed; human profile edits cannot enable AI | P1/P7 |
| Alliance/world messages | Optional fixed attributable notices | Disabled by default, existing permissions/limits; no required chat | P6/P7 |
| Energy/upkeep/recycling/siege/diplomatic treaties | **Absent** | Do not invent unit roles, capacities, conversions, or formal relations | Out of current parity |
| Victory/endgame | Rankings and competitions exist; domination resolver **absent** | No claim that bot victory completes a missing world endgame | Explicit separate extension |
| Admin lifecycle/diagnostics | Full profiles, overrides, population and emergency controls | New APIs/UI with existing ADMIN guard and atomic audit | P1/P2/P7 |

Research, founding, and theme conversion are not silently omitted: they cannot be represented as existing bot capabilities. They require independent game design and engine implementation before adapters can be enabled. Current-game full scope is complete only after P0–P8, including conquest and cooperation.

## 4. Recommended architecture and responsibility boundaries

**Proposed:** keep the present monorepo and dependencies. Add bot-specific server modules and shared configuration contracts. Shared static unit/building definitions remain immutable in `packages/shared/src/config`.

| Module (proposed unless existing) | Responsibility |
|---|---|
| `packages/shared/src/schemas/bots.ts`, `config/bots.ts`, `bot-types.ts` | Strict serialized contracts, default templates/rule catalog, pure config helpers. Public code contains no secrets or private plans. |
| `apps/server/src/services/actions.ts` | Single authoritative command dispatcher used by HTTP and bots: schema/identity, limits, gameTx, shared service call, tutorial/event effects, receipts/outbox. |
| `services/rules.ts` | Create trusted ActorContext from DB; resolve allowed mechanics; human context ignores all bot inputs. |
| `services/visibility.ts` | Own-state/public-map/report/alliance projections with shared human visibility semantics. AI receives no raw Prisma handle. |
| `bots/config.ts`, `personality.ts`, `rng.ts` | Versioned resolution, trait sampling, deterministic decision streams. |
| `bots/observe.ts`, `strategy.ts`, `planner.ts` | Bounded observation, persistent empire goals, village roles, scoring; produce intents only. |
| `bots/capabilities/{economy,military,logistics,campaigns,defense,alliances}.ts` | Eligible actions using actual mechanics; common capabilities weighted by personality. |
| `bots/scheduler.ts`, `worker.ts`, `lifecycle.ts` | Due work, leases/fencing, decision budgets, wakeups, creation/retirement. |
| `services/outbox.ts`, `lib/bot-queue.ts` | Durable post-commit job/effect delivery; separate logical AI BullMQ queue on current Redis. |
| Existing gameplay services and workers | Sole resource/troop/ownership mutations and authoritative timer resolution; rule-aware, never copied into AI. |
| `routes/admin-bots.ts`; `apps/mobile/app/(admin)/...` | Validated management APIs and role-protected operator UI. |

Flow: due DB claim → legal observation → goals and candidates → scored bounded intents → shared dispatcher → ordinary game transaction + receipt/outbox → existing authoritative jobs → gameplay events/reports → coalesced bot wakeups. The planner cannot write resources or schedule battles directly.

Avoid an LLM agent service, replacement database, new queue product, new admin framework, or v2 event-store rewrite. A small transaction outbox and isolated AI queue address demonstrated commit gaps and workload isolation using infrastructure already present. AI capability availability is reported explicitly by the server and gated until its phase passes acceptance.

## 5. Configuration, rules, inheritance, and exact speed semantics

### 5.1 Proposed shape and precedence

Use camelCase TypeScript/JSON and strict Zod objects, matching current contracts. Persist immutable configuration revisions. A difficulty preset references a behavior template, rule profile and activity/randomness patch; reusable behavior and mechanics remain independent.

Resolution: product defaults → world defaults → assigned behavior/rule revisions (disjoint concerns) → one optional cohort patch → individual patch → enforced world restrictions. Permit one cohort per bot initially to avoid ambiguous ordering. Objects merge by known leaf; numbers/booleans replace; arrays replace as a whole; omitted means inherit; null is permitted only for explicitly nullable settings. Expand `developmentSpeed` inside its source layer before merging, with explicit per-dimension values in that same layer winning. Never multiply two inherited bonuses.

World restrictions specify allowed modes, maxima, engagement classes, human opt-in/grace, allowed custom mechanics, population/colony limits, and operational gates. Reject a violating candidate configuration with field paths, origins, and affected bot IDs; do not silently clamp numbers or change mode. A newly tightened policy immediately inhibits noncompliant bots from new actions while an atomic transition settles old production and switches to a validated revision. Preview shows requested and effective values and the inhibition reason. Existing units, queues, and voyages continue under the documented commitment policy.

```ts
function resolveConfig(inputs, capabilities): EffectiveBotConfig {
  let values = productDefaults;
  const provenance = new Map();
  for (const layer of orderedLayers(inputs)) {
    const expanded = expandDevelopmentPreset(layer, capabilities);
    ({ values } = mergeKnownLeaves(values, expanded, provenance));
  }
  const parsed = botConfigSchema.strict().parse(values);
  assertSupportedFields(parsed, capabilities); // research is not silently ignored
  validateBudgetsAndRanges(parsed);
  validateHumanEquivalent(parsed); // differences produce field-level errors
  assertWorldRestrictions(parsed, inputs.worldPolicy);
  return freezeWithRevisionHash(parsed, provenance, inputs.revisions);
}
```

### 5.2 Modes, initial bounds, and catalog

**Human-equivalent:** relative-world basis; production/build/recruit/travel/combat/cost/capacity multipliers all 1; default ordinary non-premium queue (2); normal starting village/resources/protection/tutorial/event eligibility; standard observable information and prerequisites. Do not give bots premium privileges through a fake subscription. An explicitly modeled comparable premium entitlement could be added later; the first baseline is non-premium. Strategy can voluntarily reserve resources, send fewer attacks, avoid humans, or stop expanding; those choices are not hidden engine penalties.

**Custom:** differences must be present in the effective view. Recommended initial hard bounds below are proposed safety/product limits, not current measurements. Product caps are absolute; world policy may narrow them. Reject NaN, infinity, unknown keys, malformed counts, and unsupported combinations.

| Dimension | Proposed support and bounds | Authoritative integration |
|---|---|---|
| Production / construction / recruitment | Each 0.1–10 relative multiplier; combined world×bot rate ≤100 | `economy`, shared time formulas, queue services; P1/P3 |
| Research duration | Unsupported until a research engine exists | Input produces `UNSUPPORTED_CAPABILITY: research`; preview N/A |
| Army / merchant movement | Separate 0.25–4 rates, custom only; development preset leaves both 1 | All sends, recalls, forced returns, shipments and return legs; P4/P6 |
| Build / train / coin costs | Separate 0.25–4 cost factors, ceil each final resource amount, minimum 1 for positive base | Store actual debits and rate basis; refunds/repricing use paid values; P3 |
| Warehouse / farm capacity | Separate 0.5–4 factors | Owner-aware settlement/population and preview; no retroactive troop destruction; P3 |
| Build queue | Explicit 1–8 slot count, ordinary default 2 | Queue admission; lowering leaves committed items intact; P3 |
| Training queue | Default engine-unbounded item count; optional custom maximum 1–100 items | Bound AI's planning horizon independently of engine limits; P3 |
| Combat attack / defense | Separate 0.5–2 factors, default 1 | Participant-aware battle math and support attribution; P5 |
| Starting assets | Standard by default; explicit custom start recipe constrained to actual max levels, capacity, population and unit types | Audited batch lifecycle only, no recurring grants; P2/P7 |
| Information, prerequisites, instant completion, free replenishment | Unsupported/disabled | Strict rejection, not disabled-looking fields that execute shortcuts |

Behavior traits: [0,1]; decision score weights: [0,10]; spending shares sum to 1; reserves [0,0.8]; risk loss ceiling [0,0.75]. Normal interval 15–3600 seconds, urgent debounce 2–60 seconds, at most 1–5 actions per decision; initial defaults 90s/10s/2. Random intensity [0,0.25], schedule jitter [0,0.25]. Profile planning village limit 1–200, bounded by world policy; revisit caps with measurements. Activity windows use explicit UTC day/time ranges, permit zero active windows only for a visibly paused bot. Invalid impossible compositions or budgets fail validation.

### 5.3 Rates: verified baseline and proposed composition

Let `W = World.speed`, `L` be building level, `H` HQ, `B` Barracks, `n` training count. Existing human formulas in `packages/shared/src/formulas.ts`:

```text
P(L,W) = L == 0 ? 5 : 30 × 1.163^(L−1) × W           resources/hour
Dbuild  = floor(baseSeconds × 1.18^(L−1) × 0.96^H / W)
Dtrain  = floor(baseTrainSeconds × n × 0.97^B / W)
Dtravel = round(distance × slowestMinutesPerTile × 60000 / W)  milliseconds
warehouse = floor(1000 × 1.2294^(L−1)); farm = 240 × L
```

World speed also scales merchant travel and loyalty regeneration (`1/hour × W`). Production level zero notably ignores world speed. Current build/train/travel helpers have no universal minimum; cancellation and some return paths add a 1-second clamp.

**Recommended relative-world semantics:**

```text
production = P(L,W) × mProduction
buildSec   = max(1, floor(rawBuildSeconds / (W × mConstruction)))
trainSec   = max(1, floor(rawTrainSeconds / (W × mRecruitment)))
travelMs   = max(1, round(rawTravelMs / (W × mArmyMovement)))
merchantMs = max(1, round(rawMerchantMs / (W × mMerchantMovement)))
```

Apply the resolved multiplier once, before the existing final rounding. At multiplier 1, legal current world/config combinations retain their times; add parity fixtures to verify the minimum does not change current valid cases. Reject nonpositive raw durations except explicit already-instant actions such as coin minting. Remove the 1.5s early-completion tolerance before fast bots; final timestamps are integer UTC milliseconds, with build/train duration quantized to whole seconds. Keep existing special cancellation-return clamp as an explicit normal rule.

Level-zero production in relative mode is `5 × mProduction`, not `5 × W × mProduction`; preserving this special case is part of parity. Float storage keeps fractional resources across settlements; integer UI displays do not round persistent balances. Costs use existing integer base calculations followed by one custom cost rounding. Every spend still needs available resources, prerequisites, slots and population.

`developmentSpeed:10` expands to production/construction/recruitment 10. Research is displayed as unavailable. It does not change movement, coin price, storage, population, queue slots, loyalty, protection, combat, observation access, or decision intervals. Expansion is still constrained by warehouse and noble requirements.

**Optional absolute-base mode (P8, disabled until tested):** a rate references a standard W=1 human, e.g. `P(L,1) × absoluteProductionRate`, duration raw/absoluteRate. Modes are discriminated per dimension so production can be absolute while movement remains relative 1. Preview shows both base-world and equivalent relative-world rates; level-zero production keeps its special baseline. Human-equivalent mode forbids absolute mode, even if a current world happens to make numbers equal. No absolute field is accepted before the capability flag is available.

Worked example: `TIMBER` level 2 upgrade, HQ1: raw duration `600 × 1.18 × .96 = 679.68s`. Production shown at TIMBER1; one SPEAR at BARRACKS1 has raw duration 582s; a scout travels one tile in 540000ms at W1.

| World W | Development m | Timber1/hour | Timber→2 seconds | One spear seconds | Scout one-tile minutes (movement 1) |
|---|---|---:|---:|---:|---:|
| 1 | 1 | 30 | 679 | 582 | 9 |
| 1 | 2 | 60 | 339 | 291 | 9 |
| 1 | 10 | 300 | 67 | 58 | 9 |
| 3 | 1 | 90 | 226 | 194 | 3 |
| 3 | 2 | 180 | 113 | 97 | 3 |
| 3 | 10 | 900 | 22 | 19 | 3 |

At W3, absolute production2 would be 60/hour, equivalent to relative 2/3 for positive mine levels. The same label must never ambiguously mean 180/hour.

### 5.4 Rule changes, capture, and mixed participants

Profile versions are immutable. On application, settle each affected village to a scheduled boundary under the old revision, then switch its owner-rule revision. For large cohorts, stage per-bot transitions with explicit progress/boundaries rather than one giant world transaction. Existing committed build/train/movement timestamps remain fixed; new work uses new rates. Maintain a per-village production anchor/rule reference so lazy settlement cannot apply today's profile retroactively. World rate changes need equivalent epoch handling; current admin APIs do not expose speed updates.

Queue records gain paid cost, authorized rule revision and duration-basis snapshots. Cancel/refund and level repricing use that snapshot, not the currently selected cost discount. Preserve elapsed progress; changing profile or canceling another queue entry must not reprice time using a new speed accidentally.

Capture policy follows existing gameplay explicitly: settle resources to capture time using old owner; switch production/capacity to new owner; training disappears without refund; builds retain paid costs and committed timestamps. Thus a human can inherit **finite already-committed faster construction**, just as current conquest transfers builds; the advantage ends with that queue. No ongoing multiplier transfers. Show this in admin preview and capture report. A later “normalize remaining work on capture” option requires atomic work-based rescheduling and is not part of the first release. Capacity shrink clamps resources at transfer consistently with settlement; lowering farm capacity never deletes units but blocks new training until valid.

Combat extensions operate on stack owner contexts, never global `UNITS`. Attacking power uses launch-committed combat rules; each stationed support stack carries owner identity and its committed rules revision, while home defense resolves the current owner's rules at battle time. Wall effects belong to the village; apply one explicit host-wall calculation, not a supporter's multiplier to the whole army. Compute attack class shares after per-stack attack factors, defense contributions per stack before wall multiplier, and distribute losses deterministically with conserved counts. Neutral stacks use baseline. Report revisions/powers. All-1 mixed-stack results must match current combat; costs, training speed, and owner takeover never covertly change a captured asset's stats. More detail and golden fixtures are required before enabling combat bonuses.

## 6. Personality, randomness, strategy, and action selection

Persist the sampled personality once, alongside seed and configuration revision. Traits control utility weights, spending shares, reserve floors, risk thresholds, force composition, retaliation, patience, infrastructure, logistics, and expansion. Balanced, builder, defender, raider, conqueror, and alliance supporter are common-capability presets; trader is a useful additional archetype. No template invokes privileged gameplay.

Empire state tracks a stage (developing, preparing, campaigning, defending, recovering, defeated), long-term expansion objective, current target, funding goal, role assignments and pending decision. Village roles include capital, production, military, frontier and recovering. A goal has a target action, per-resource budget, prerequisite, expiry, last-progress time and abandonment reason. Urgent visible threats may interrupt a campaign without deleting its long-term identity.

Generate only eligible actions, then score marginal gain, bottleneck relief, goal progress, danger, cost, and reserve impact. Apply seeded bounded noise to eligible scores. Snapshot the chosen ordered intents before any mutation; a retry reuses those intents instead of observing a changed state and choosing a different action under the same identity. Use independent streams for personality, target choice, build ties, composition and schedule. Battle randomness remains an engine input, never an AI choice.

```ts
async function decision(bot, lease) {
  const saved = bot.state.pendingDecision;
  const plan = saved ?? planBot(await observeBot(bot), bot.effectiveConfig,
                              bot.state, bot.decisionSequence);
  await persistPlanIfLeaseCurrent(bot, lease, plan);
  for (const [index, intent] of bounded(plan.intents).entries())
    await executeBotAction({ botId: bot.id, leaseToken: lease.token,
      decisionSequence: bot.decisionSequence, actionIndex: index,
      configVersion: bot.configVersion, intent });
  await finishLeaseWithNextUsefulTime(bot, lease, plan);
}
```

Waiting is explicit: `SAVING_FOR_COIN`, `WAITING_FOR_QUEUE`, `FARM_CAPACITY`, `INTELLIGENCE_STALE`, `NO_SAFE_TARGET`, `FORCES_RETURNING`, `PROTECTED`, or `NO_LEGAL_ACTION`. Schedule toward resources/queue/arrival milestones with bounded jitter, retain a maximum reconsideration interval, and flag repeated unchanging waits for inspection. A colony role or target must remain stable until its progress, expiry, threat or ownership condition changes.

## 7. Economy, military, logistics, expansion, defense, and cooperation

Economy prioritizes production bottlenecks, warehouse headroom, HQ efficiencies, farm room, and capability prerequisites. Early growth does not reserve resources indefinitely for late-game nobles; transition to expansion funding when infrastructure is viable. Saving uses per-resource floors and stops unrelated spending only when it would delay the active goal. Near-full resources fund useful upgrades or merchant transfers. Scarce iron should not be spent blindly on a sword-heavy composition while saving for a noble.

Military planning uses actual statistics: SPEAR primarily cavalry defense, SWORD infantry defense, AXE infantry offense, LIGHT_CAV raiding/carry, SCOUT intelligence, NOBLE conquest. Farm capacity and available Barracks levels gate recruitment. Track home launchable units separately from support stationed elsewhere, inbound returns, queued training and forces committed to a campaign. Own support in another village retains its origin and cannot launch there as that village's own troops.

Conquest requires HQ20/Barracks15/Academy1, storage for the Academy, coins and noble, and one available noble slot per living/marching/queued noble. Normal warehouse levels 17/18/21 hold Academy/coin/noble respectively. A coin costs 28000/30000/25000; noble costs 40000/50000/60000 and 100 population. Several nobles in one attack still cause one loyalty hit. Budget repeated successful attacks and regeneration; verify noble survival, not merely attacker victory. An exact combat tie kills the attacker and cannot capture.

```ts
function planConquest(observation, goal) {
  if (!targetStillEligible(goal, observation)) return abandon("TARGET_CHANGED");
  if (!freshOwnedReport(goal.targetId)) return prepareScout();
  if (!hasAcademyAndStorage()) return nextLegalPrerequisite();
  if (!hasFreeNobleSlot()) return saveThenMintCoin();
  if (!hasAvailableNoble()) return saveThenTrainNoble();
  const estimate = simulateConservatively(knownDefenders, knownWall, staleBounds);
  if (!estimate.nobleSurvives || estimate.lossFraction > allowedLoss)
    return reinforceOrWait("INSUFFICIENT_FORCE");
  if (homeReserveWouldFail()) return wait("DEFENSIVE_RESERVE");
  return legalAttackWithCommitment(); // reports determine repeat/capture/recovery
}
```

Target scoring uses distance, public ownership/alliance, legal scout/battle intelligence, expected loot or strategic gain, losses, expansion concentration, and engagement policy. A bot cannot read hidden enemy stacks to make a perfect estimate. Unknown defenses cause scouting or conservative waiting. Default targets are neutral/bot; human attacks require explicit world enablement, optional opt-in and grace, and harassment limits. Default no-allied-attacks is a bot policy; existing human friendly fire remains legal. In-flight attacks follow the existing game's arrival rules; new preparation stops on target or alliance changes and cancellation is only available within the legal window.

Defense uses legitimately visible incoming origin/time, never incoming composition. Recruit defense, build wall, send support from reachable surplus villages, recall support, or move resources through available merchants. Do not oscillate between recalls and fresh support. Newly captured villages need a defensive shipment because the victorious army returns home. Loss invalidates village plans immediately; recovery reduces risk and rebuilds productive capacity and reserves. Bot defeat defaults to no automatic replacement; an explicit respawn policy can reuse existing edge spawning while human respawn remains unchanged.

Logistics uses `sendResources`, merchant round trips, market escrow and allowed offer ratios. Reserve capacity for urgent supply. Stale offers and owner changes are revalidated at commit. Alliances reuse membership/invite/cooldown/role services and the consent-filtered war room. A leader can allocate target commitments to willing bot members using only shared information; membership changes cancel pending cooperation and existing expulsion rules return support. No universal hidden bot alliance, secret intelligence exchange, or mandatory messages. Human-equivalent tutorial and event effects flow through normal commands; custom-bonus participation in competitions is explicit world policy.

## 8. Persistence, commands, concurrency, scheduling, time, and lifecycle

Keep the required Player→User relationship. Add immutable `User.accountKind=HUMAN|COMPUTER`; computer accounts have no usable password, token, push registration or human session. All current users default HUMAN. One BotController per Player holds sparse assignment patches, resolved config/version, stable seed/personality, strategic state, next due timestamp, decision sequence, lease/fence and failure state. Neutrals remain `Village.playerId=null`.

Immutable BotProfile versions independently store behavior and rule configurations; BotCohort carries a world patch. BotAction stores the unique `(botId,decisionSequence,actionIndex)` intent, version, outcome and command IDs. BotCampaign stores durable target/force commitments. BotOutbox delivers committed jobs and necessary wakeups. World.botSettings and BotGlobalSettings provide explicit gates. Queue/command/support snapshots retain paid cost, rates and owner provenance where needed. Derive resources, queue availability and target estimates; do not persist whole duplicate world snapshots.

```ts
async function executeSafely(request) {
  return gameTx(async tx => {
    const bot = await lockController(tx, request.botId);
    const receipt = await findReceipt(tx, request.identity);
    if (receipt?.status === "COMMITTED") return receipt.result;
    assertLeaseVersionAndPersistedIntent(bot, request);
    await assertCurrentWorldPolicyAndIdentity(tx, bot);
    const result = await dispatchValidatedOrdinaryCommand(tx, bot.playerId, request.intent);
    await writeReceiptAndOutbox(tx, request, result);
    return result;
  });
}
```

Locks are short and exclude observation/scoring. A decision lease locks only controller state while claiming; command execution locks the controller then ordinary game entities. Capture workers must not synchronously acquire controller locks after village locks: publish a wakeup and let later AI work reconcile ownership. Audit existing queue/command/alliance lock orders, sort multiple village/player locks, and test deadlock retries. Every transaction retry receives fresh local effect buffers. Unique receipts, not Redis delivery guarantees, prevent double spending.

```ts
async function dueWork() {
  for (const world of fairBoundedWorldPage()) {
    const claims = await claimDueWithSkipLocked(world, worldBudget);
    for (const claim of claims) await enqueueBotJob(claim); // sequence + fence ID
  }
}
```

Use separate logical AI queue, initial concurrency 2, 120s leases, short bounded planning, at most two actions/decision by default, bounded per-world claims and rotating world/village cursors. Tune from measurements. Worker recovery retains the same sequence and persisted plan with a new fencing token. Stop stale workers at every mutation. Visible threat/completion wakes coalesce into earlier due times; global/world disable stops fresh AI work but not outbox delivery or game timers. Backpressure delays thinkers first. Repeated exceptions isolate a bot with a visible error; valid waiting does not count as failure.

Restart resolves already-committed game state and repairs outbox/leases, then performs fresh bounded decisions. It never replays every missed decision tick. Timestamp/rate changes require explicit accounting at the old/new boundary; committed queues and journeys preserve timestamps. Existing imperfect event-time catch-up is a prerequisite to any claim of exact lag invariance; do not label eventual reconciliation as that guarantee.

Lifecycle: preview → create standard identity/village/seed → paused or deliberately active → configure/resume → pause → retire. Batch spawning has bounded transactions, unique placement checks, weighted mixes and staggered due times. Retirement stops decisions while assets/queues/ships continue; destructive neutralization/deletion requires a preview of affected villages, troops, alliances, reports and in-flight work. Hard deletion of referenced historical players is not a safe default. Version rollback changes future configuration, never completed battles or resources already earned.

## 9. Administration, authorization, diagnostics, and operations

Add an Expo `(admin)` group using existing theme/components, authenticated API and TanStack Query. Server ADMIN checks protect every endpoint; `/me.role` is alliance role and must not unlock it. Use an admin capabilities endpoint and explicit world IDs. Provide world gates/defaults/restrictions; behavior/rule profile creation, clone/version/history; cohort and bot overrides; effective settings with origins; weighted batch preview/spawn; bulk pause/resume/reassignment; individual goals/roles/campaigns/reasons; profile impact preview and rollback. Simple archetype/development controls coexist with strict advanced JSON editing/import/export.

Audit configuration and lifecycle mutation in the same DB transaction. Use optimistic config versions to reject stale admin saves. A world policy edit previews every affected bot; invalid profiles are visibly inhibited rather than silently changed. Keep diagnostic routes/admin socket subscriptions separate from ordinary game rooms. No private enemy data or bot military plan appears in public profiles. A public computer-player label is appropriate.

Metrics: active/paused/failed/defeated bots, managed villages, due lag, decision latency, command outcomes, rejected reason counts, duplicate suppression, queue occupancy, resources/storage bottlenecks, waiting durations, campaign success/failure, lock retries and worker failures. Initial detailed history retention 7 days/1000 recent decisions per bot, aggregate longer; preserve intent dedupe tombstones while referenced work can retry. Sampling must not erase correctness receipts. Runbooks: global stop for engine errors, world stop for balance issues, isolate repeated failures, preview/revert config for bad tuning, and throttle decisions when authoritative lag increases.

## 10. Example configurations and failure walkthroughs

Illustrative API patches below use the proposed shared camelCase contract, not medieval-to-space aliases. Rules are relative to human rates in the selected world.

```json
{
  "balancedHuman": { "behaviorTemplate": "balanced", "ruleProfile": "human-equivalent" },
  "builder2": { "behaviorTemplate": "builder", "ruleProfile": "development2" },
  "conqueror10": { "behaviorTemplate": "conqueror", "ruleProfile": "development10" },
  "fortifier1": { "behaviorTemplate": "defender", "ruleProfile": "human-equivalent" },
  "individualOverride": {
    "behaviorTemplate": "conqueror", "ruleProfile": "development10",
    "individualPatch": { "mechanics": { "production": 2 }, "behavior": { "reserves": 0.3 } }
  },
  "invalid": { "individualPatch": { "mode": "human-equivalent", "developmentSpeed": 10 } }
}
```

The individual override resolves production2/construction10/recruitment10; it does not multiply 2×10. Invalid human-equivalent/development10 reports paths `mechanics.production`, `mechanics.construction`, `mechanics.recruitment` and their origin. A W1 world and W3 world can share a profile but have rates shown in section 5; no hidden movement bonus.

| Archetype | Priorities / aggression / reserves | Forces and expansion | Variation and activity |
|---|---|---|---|
| Balanced human | Balanced economy/military, moderate aggression/reserves | Mixed defense/offense/scouts; measured conquest | Light noise, ordinary cadence, neutral/bot targets |
| Builder2 | Investment and storage, low aggression, larger reserves | Small defense; prerequisite-driven expansion | Calm cadence, production/build/train2, all other mechanics1 |
| Conqueror10 | Infrastructure toward nobles, high aggression, campaign savings | Axes/cavalry/scouts/nobles plus home defense | Strong target commitment, bounded risk, development10, normal travel/combat |
| Fortifier1 | Walls/population/defense, low aggression, high reserves | Spears/swords and reinforcement; cautious expansion | Normal mechanics, faster response to visible danger |
| Alliance supporter | Shared defense and lawful supply, low solo aggression | Defensive support, merchant reserves, role diversity | Cooperative goals, no privileged intel |

Mixed population example: 35% balanced human, 25% builder2, 20% defender1, 10% raider1, 10% conqueror10, varied per-index seeds and staggered start. World defaults permit bot/neutral engagements, human targeting disabled, no bot chat, and explicit competition eligibility. Cohort override can slow cadence without changing mechanics; individual overrides can lower risk without rerolling identity.

Walkthroughs:

1. **1× builder:** starts with 500/500/400 and six level-one buildings; earns tutorial rewards through ordinary queue actions; expands production/storage/HQ, recruits affordable defense/scouts, and waits for actual completion/resources. It has no autonomous research command because the game has none.
2. **10× conqueror:** earns resources/trains/builds faster but saves the same coin/noble costs, builds sufficient storage, scouts, leaves home reserves, and launches actual repeated noble attacks. Travel and 20–35 loyalty hits are unchanged. On capture it sends lawful support/resources and develops the new village; it cannot immediately teleport its army into occupation.
3. **Threatened empire:** visible incoming attack interrupts nonessential spending. A distant military village sends support only if travel arrives in time, another sends merchant resources where useful, and the threatened capital recruits/walls if completion is timely. Unknown attacking composition remains unknown. Goal resumes after danger and recovery thresholds clear.
4. **Human captures boosted village:** old-owner production settles to transfer, human rules apply afterward; training is canceled, support expelled, built assets remain, and retained construction finishes at its committed timestamps. Old bot plans fail ownership validation even if observed moments earlier.
5. **Commit before acknowledgment:** command/resource debit/receipt/outbox commit together. Worker crashes; lease expires; recovered worker uses saved intents and the same receipt identity. Dispatcher returns existing result, outbox repairs delivery, and no second army or debit is created.

Failure cases include full storage (upgrade/ship or explicit wait), full farm (upgrade/stop training), unavailable prerequisites (queue next legal dependency), stale intel (rescout), no legal target (develop/defend/wait), alliance removal (invalidate support assumptions), and zero villages (defeated or explicitly configured respawn). Repeated losses reduce temporary risk rather than forcing a revenge loop.

## 11. Tests, simulations, benchmarks, and acceptance

Use actual shared formulas and services. Pure tests cover strict schemas/provenance, presets/conflicts, stable seeded streams, score thresholds/reserves/goals, and deterministic candidate selection. Domain tests compare cloned ordinary human and 1× bot states, isolated 2×/10× dimensions, world-rate composition, unchanged movement/combat/protection, cost/refund snapshots, queues/population, mixed support and owner changes. Input tests reject negative/fractional/empty units and client-injected bot privileges.

Database/worker tests cover duplicate intent delivery, simultaneous lease claims, expired fences, same-village spending, commit-before-ack crashes, missed Redis adds, restart, stale targets, capture during planning, profile changes with queued work, paused bots with traveling forces, alliance departure and worker exceptions. Security tests exercise human/admin/computer auth, hidden data boundaries and cross-world settings. Admin tests cover previews, config conflicts, audit atomicity and effective provenance. UI checks exercise gated navigation, preset and advanced editing, batch preview and errors.

End-to-end simulation uses an injected or controlled clock, persistent seeds, the real command services and real arrival handlers: ordinary village → development → scouts/military → Academy/coin/noble → repeated legal attack → conquest → management of the captured village. No post-start resource/unit grants count as legitimate progression. Fixture-based combat edge tests remain separate. Multi-seed runs compare growth diversity, military mix, captures/losses, overextension, recovery, war frequency, reserves and diagnosed stagnation rather than demanding one winner.

The current integration harness needs disposable Postgres **and** Redis namespace before execution. Required-infrastructure runs must fail if unavailable instead of silently skipping. Benchmarks must never obliterate a shared game queue. No simulation is authorized against a human world by this implementation request.

Proposed benchmark baseline: 500 bots ×3 villages; optional 1000-bot stress. Record host CPU/memory, world layout, seeds, population and ordinary human request traffic. Measure no-bot baseline, normal/10× development, concentrated battle wave, spawn burst, large empire fairness and restart backlog. Collect human p50/p95/p99 command latency, game/AI due lag, actions/minute, query counts, lock waits/retries, queue depth, CPU/memory and growth slope.

Initial release targets (unmeasured): zero duplicate actions, unauthorized information reads or resource/troop conservation failures; all mandatory integration tests execute; all end-to-end milestones pass; sustained queues do not grow without bound; game timers remain ahead of AI work; human p95 latency regression ≤20% from matched baseline; ordinary AI p95 due lag below its configured interval; no empire starves for more than two fair scheduling rounds. Any invariant failure blocks release regardless of throughput. Report actual achieved scale and hardware; do not extrapolate unsupported capacity or claim 10× final empire size.

## 12. Dependency-ordered implementation and rollout

All phases need tests and clearly disabled unfinished capabilities. Migrations are additive; existing users default HUMAN, existing worlds have bots disabled, existing queue snapshots are nullable and use historical baseline fallback. Apply only in an isolated environment before canary rollout.

| Phase | Objective, exact modules and schema/interfaces | Tests / acceptance | Flag and rollback |
|---|---|---|---|
| P0 | Consolidate `services/actions.ts,outbox.ts`; update `routes/villages.ts,commands.ts`, queues, handlers and timing/lock correctness. Introduce validated dispatcher and durable effects. Fix capture points and retry effects. | Human regressions, input/race/cancellation/arrival ordering and outbox crash tests | New bot gates off; rollback code with additive columns retained; committed jobs continue |
| P1 | Shared `bot-types.ts,schemas/bots.ts,config/bots.ts,bots.ts`; server `services/rules.ts,bots/config.ts`; User kind, world settings, BotProfile/Cohort/Controller/global gates; trusted auth exclusion | Strict parity, bounds, invalid modes, provenance, no login or client escalation | COMPUTER creation gated; disable bot decisions and preserve profile history |
| P2 | `bots/lifecycle.ts,scheduler.ts,worker.ts,types.ts`, `lib/bot-queue.ts`, `index.ts`; leases/sequence/receipts/pending plans and seeded spawn | Concurrent claims, restart/fencing, staggered batches, zero-village policy | Per-world/global enabled; pause stops new decisions, timers keep running |
| P3 | `bots/observe.ts,planner.ts`, economic/logistics capabilities; rule-aware `economy,construction,training,conquest,market`; paid/rate snapshots | Development from normal assets, goal savings, queue/population/storage, 1×/2×/10×, legal trade/tutorial effects | Economic capability canary; not full request complete |
| P4 | Military/defense/scout planners, visibility projections and movement snapshots | Hidden-info restrictions, own/support/marching distinctions, visible threat response and reserves | Military/scout gates; cancel only legally cancelable sends |
| P5 | Campaign and post-conquest state, BotCampaign; attributed combat and ownership lineage; defeat policy | Repeated successful noble campaign, post-capture defense/economy, stale target, losses/recovery, mixed bonuses | Conquest/custom-combat gates; stop future campaigns without reversing battles |
| P6 | Extract `services/bot-alliances.ts` from routes; cooperation/logistics/event eligibility and campaign assignments | Membership/cooldown/war-room consent, alliance removal, lawful support/supply, prize policy | Alliance/event participation flags; leave committed support/shipments to normal rules |
| P7 | `routes/admin-bots.ts`, `app.ts`, Expo `(admin)` routes and API hooks; profile/override/batch/diagnostic/rollback workflows | Admin authorization, optimistic versions, impact preview, usable workflows and atomic audit | Admin API guards; profile rollback affects future rules only |
| P8 | Isolated test runner, AI simulation/load scripts, regression/chaos suites, docs/runbooks and tuning | Actual autonomous conquest E2E, multi-seed distributions, 500-bot measurements and security/UX review | Internal test world → small canary → measured population; global stop always available |

Separate future extensions: research engine, tile founding, space conversion, full world victory, absolute-rate mode and remaining-work normalization on capture. Their contracts must be designed and tested before being exposed as capabilities; they are not represented as complete bot functionality today.

## 13. Risks, alternatives, and completeness checklist

Main risks are amplified existing timer/order bugs, economy snowballing from combined advantages, mixed-owner troop attribution, inadequate target intel, strategy saving deadlocks, accidental test-world leakage, and administrative configurations that appear to apply atomically but do not. Address them with current-code reuse, explicit snapshots/receipts, legal projections, progress/expiry reasons, isolated infrastructure, previewed revisions and measured rollout.

Alternatives considered: nullable Player.userId (clean separation but wider auth/push migration), whole v2 timing rewrite (unrelated scope and larger rollout), single bot queue mixed with battles (starvation), public HTTP bots (session/rate/notification mismatch), duplicated bot battle engine (drift), and LLM-controlled decisions (unnecessary cost/nondeterminism). The selected approach extends trusted existing services with small persistent planners.

Completion checklist: all existing gameplay in section 3 accounted for; ordinary human behavior preserved; bots distinguishable from neutrals; trusted identity; independent personality/activity/mechanics/advantages; strict modes and config provenance; all speed dimensions mathematically defined; seeded durable behavior; military/conquest/recovery and multiple villages operational; legal visibility; safe idempotent execution; bounded scheduling/restarts; lifecycle and admin UI usable; isolation, regression and full-loop tests run; performance measured and limitations recorded; global/world stops verified; no claim of implementing absent research/theme/endgame systems.

The first implementation slice is trusted identity/configuration plus shared command validation and isolated tests. Full-scope milestones remaining after that slice are persistent scheduling, complete planning, military/conquest, cooperation, administration and measured validation. The session's subsequent user authorization permits proceeding through those milestones without another approval request; actual outcomes belong in the implementation status document.
