# Repository-grounded autonomous empires: master prompt

> Execution scope: the user authorized complete implementation after review, requested 20 Astra specialist assignments, and requested no questions. Audit, implement, test, and fix findings autonomously within this repository. Keep shared or production infrastructure separate from disposable validation infrastructure.

Continue work in this repository. Deliver a complete, configurable system of autonomous computer-controlled empires. The destination includes development, military preparation, logistics, scouting, conquest, recovery, cooperation, and management of multiple settlements. An auto-builder alone does not fulfill this request.

## Execution contract

1. Audit application code before designing. Write the improved prompt and engineering plan, then implement the agreed scope. Use disposable databases, Redis instances, queue namespaces, and isolated worlds for tests and benchmarks. Never infer a test target from the ordinary application environment.
2. Carry the work through migrations, shared services, autonomous decisions, administration, integration, verification, and review fixes. Do not stop after scaffolding or a plan. Leave production activation as a visible operator control; completing code does not require spawning live-world opponents.
3. Resolve ordinary design choices using repository evidence and safe defaults without asking questions. Keep verified facts, proposed behavior, assumptions, missing capabilities, and unmeasured performance distinct.
4. Every major implementation claim must cite a repository path and symbol. Existing source outranks comments and outdated descriptions as evidence of what runs. Documentation remains useful for intent; identify its target version before treating it as applicable.

## Repository context to verify

At the initial audit, this checkout is Warband (`@warband/*`): TypeScript, pnpm/Turborepo, Expo/React Native with Expo Router, Fastify, Prisma/PostgreSQL, BullMQ/Redis, Socket.IO, and a shared package containing Zod schemas, formulas, config, and combat. Runtime code is in `apps/server`, `apps/mobile`, and `packages/shared`. `fabledocs2` describes a separate future rebuild, not installed `apps/api`, `apps/resolver`, `apps/admin`, or `packages/rules` implementations.

The product request uses a space theme, but current runtime identifiers are villages, wood/clay/iron, buildings, units, commands, alliances, coins, nobles, and loyalty. Verify this on each new run. Preserve actual identifiers in technical contracts. Flag the theme mismatch; do not silently reskin the game or invent fleets, planets, energy, research, founding, siege units, or victory mechanics. Cover all applicable existing gameplay and explicitly classify missing requested mechanics. A thematic conversion or new research system needs its own prerequisite scope; it is not an AI implementation hidden inside this task.

## Product requirements

- Bots are durable, trusted server-side computer players. Human automation is out of scope. Unowned barbarian villages remain distinct from active empires. Bots operate with no browser, human login, or runtime LLM calls.
- Support hundreds of active bots across worlds and multiple villages per bot. Offer 1×, 2×, and 10× development settings, stable personalities, bounded seeded variation, and both human-equivalent and explicitly custom mechanics.
- Keep four independent concerns: personality/strategy, decision cadence, mechanical rates, and rule advantages. Named difficulty presets compose these concerns; they do not conceal bonuses.
- Reuse existing services and infrastructure. Explain any new table, dependency, service, or framework before proposing it. Prefer small TypeScript planners and shared commands over a general-purpose agent framework.

## Required audit and capability inventory

Map identity, worlds, ownership, economy, settlement math, queues, prerequisites, recruitment/population, information access, commands/travel, scouting, combat, conquest, protection/respawn, trade, alliances, tutorial rewards, events/rankings, and endgame. Identify absent systems explicitly.

Trace construction, recruitment, command launch, arrival, and conquest from schema validation through transaction, persistent state, jobs, reports, and notifications. Also inspect cancellations, trade escrow, support recall, alliance membership changes, and post-conquest cleanup. Find route-only validation or side effects that a direct service caller would miss. Inspect authentication, administrative checks, worker/reconciliation behavior, indexes, lock ordering, retry behavior, tests, benchmarks, and current UI routes. Never equate deterministic queue IDs with command-intent idempotency.

Build a matrix with: player capability, bot requirement, implementation location, integration, prerequisites, and delivery phase. Include all actual gameplay, even systems absent from the original feature list. Explain whether each missing requested mechanic is inapplicable to current parity, a necessary prerequisite, or a separately scoped product extension.

## Configuration and mechanical contract

Define versioned, strict Zod-compatible configuration: product defaults → world defaults → independently assigned behavior template and rule profile → optional cohort patch → individual patch → enforced world policy. State exact precedence, replace-versus-merge behavior, array semantics, hard bounds, provenance, and preview/apply/rollback behavior. Numeric overrides replace inherited values. Difficulty presets reference components without duplicating entire configurations.

Define human-equivalent as the same authorized costs, production, duration, queues, population, travel, combat, protection, rewards, starting conditions, and observable information as the selected ordinary human baseline. Reject a human-equivalent profile with a 10× production bonus; never silently change its mode. World restrictions must win, with visible validation errors or explicit operational inhibition rather than invisible numerical changes.

Define custom rules as explicit bounded differences applied by authoritative services using a server-created actor/rules context. Support production, construction, recruitment, movement, costs, capacity/queues, combat, and starting conditions where the engine permits. Classify research as unsupported if absent. Reject unsupported fields instead of accepting controls with no effect. Information cheats, prerequisite bypasses, recurring grants, free units, and instant completion stay disabled/unsupported unless separately authorized and implemented.

Development speed expands only to production and implemented development-duration systems. Movement, merchant travel, loyalty, protection, combat, costs, storage, population, queue capacity, and information remain unchanged unless separately configured. Give exact formulas based on current code, including level-zero special cases, floor/round behavior, minimum durations, fractional accumulation, and rate bounds. Default reference is relative to humans in the same world; if an absolute base-world mode is proposed, define it separately and feature-gate it. Show actual 1×/2×/10× numerical examples in standard and faster worlds.

Specify rate-change boundaries, in-flight timestamps, queue cancellation/refunds, mixed-owner support combat, capture of a boosted village, and pause/disable semantics. Future actions follow the new owner; no permanent multiplier attaches to a captured building. Explicitly choose and disclose whether already-committed boosted construction transfers with its timestamps.

## Behavior and explainability

Use an empire strategy layer, village planning, and shared tactical capabilities with utility scores and modest persistent state machines. Persist short/medium/long goals, reserved budgets, prerequisites, cancellation/expiry conditions, commitments, colony roles, recovery state, and diagnostic waiting reasons. Avoid both strategy thrashing and permanent saving deadlocks.

Sample stable traits from versioned templates and seeds. Cover investment, bottleneck balancing, technology/infrastructure preference, force composition, aggression, risk, target preference, expansion, reserves, logistics, cooperation, retaliation, patience, and activity. Include balanced expansionist, builder, fortifier, raider, conqueror, and supporter archetypes. Use actual unit stats and legal mission types. Unsupported research preference must not masquerade as working research.

Use named seeded random domains with durable counters. Randomize among strategically viable choices, not prerequisites or impossible attacks. Keep personality sampling separate from action noise and scheduling jitter. Same seed, versions, observed state, and ordered event history must reproduce decisions. AI randomness must not select battle luck. Optional personality drift is bounded and disabled by default.

Cover growth stages, storage/population bottlenecks, lawful resource transfers/trades, force roles and availability, scouting/report freshness, conservative combat estimates, defensive reserves, campaigns with repeated noble attacks, post-capture defense, recovery after defeat, and zero-village policy. No hidden reads of enemy units or universal bot alliance. Cooperation uses actual alliance permissions and shared information; generative chat is unnecessary.

## Authoritative execution, scheduling, and operations

Extract common command orchestration used by both HTTP and bots. Validate requests at that boundary, require trusted identity, preserve tutorials/events/notifications, and revalidate ownership/resources/policy under transaction locks. Add durable intent receipts and bounded post-commit delivery so retrying after commit cannot repeat a successful action. Document lock order and transaction boundaries rather than assuming existing helpers are safe in every combination.

Reuse Postgres as truth and BullMQ/Redis where appropriate. Separate AI work from authoritative timer work. Specify indexed due queries, batching, leases with fencing, event wakeup coalescing, recurring job identity, per-bot/world/system budgets, fair scheduling, backpressure, failure isolation, and recovery. Catch up committed gameplay using explicit time semantics; run at most bounded fresh AI evaluations after downtime, never imaginary historical decisions.

Provide create/seed/activate/pause/resume/reconfigure/retire/remove workflows with auditable batch placement, varied seeds, staggered starts, and ordinary initial assets. Separate decision pause from gameplay/world pause. Include global and world emergency stops. Destructive lifecycle operations require a concrete preview and confirmation during later implementation/use.

Design a usable admin interface in the current client unless another choice is justified: world settings, reusable behavior/rule profiles, cloning, groups/individual overrides, weighted populations, batch controls, effective settings with provenance, affected-bot previews, immutable versions, rollback, and diagnostics. Enforce server authorization; alliance role is not application administrator role. Keep military plans admin-only. Store bounded structured facts and reason codes rather than verbose internal reasoning.

## Validation and required output

Plan meaningful tests for decision determinism, configuration conflicts, human parity, isolated bonuses, ownership/information restrictions, speed composition, concurrent spending/workers, duplicate delivery, commit-before-ack crashes, rate/ownership changes, queues and fleets during pause, alliance removal, resource/population shortages, no safe target, recovery, and zero villages. Include development → legal conquest → management of the captured village using the actual engine. Tests and simulations must use disposable infrastructure, injected time/RNG, and safe namespace guards.

Propose multi-seed balance runs and a measured baseline of 500 bots with several villages, then a larger stress scenario. Measure due lag, command latency, throughput, query/lock load, queues, CPU/memory, and human traffic impact under normal, 10×, combat-wave, spawn, and restart workloads. State initial acceptance targets as targets, not proven capacity. Separate better strategy from mechanical advantage.

Return the engineering plan in this order:

1. Confirmed scope, assumptions, non-goals, blockers.
2. Repository findings, paths/symbols, reuse, end-to-end traces.
3. Gameplay capability matrix and missing prerequisites.
4. Architecture and responsibility boundaries.
5. Configuration, modes, inheritance, validation, exact speed semantics.
6. Personality, randomness, strategy, action selection.
7. Economy, military, logistics, expansion, offense, defense, cooperation.
8. Persistence, commands, concurrency, scheduling, time, lifecycle.
9. Administration, authorization, diagnostics, operations.
10. Concrete profiles and worked scenarios.
11. Tests, simulation, scale/balance measurements, acceptance criteria.
12. Dependency-ordered phases with files, schema/interfaces, tasks, tests, acceptance, flags, and rollback.
13. Risks, alternatives, and a completeness checklist.

Include TypeScript-style pseudocode for configuration resolution, a decision cycle, safe command execution, due-work processing, and conquest planning. Include human-equivalent balanced, custom 2× builder, custom 10× conqueror with normal travel/combat, defensive, mixed-population, individual-override, faster-world, and invalid-profile examples. Walk through normal development, 10× conquest, a threatened empire, a human capturing a boosted village, and restart after command commit before acknowledgment.

After writing the plan, execute its dependency-ordered implementation and complete the specialist reviews. Keep unsupported capabilities visibly disabled. Do not claim a feature or capacity result exists until implementation and validation establish it. Deliver the implementation with concise verification evidence, deployment instructions, and any remaining material limits.
