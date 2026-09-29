# Autonomous empires: implementation status

Completed against the running Warband repository on 2026-09-29. The improved
[master prompt](autonomous-empires-prompt.md) and original
[engineering plan](autonomous-empires-plan.md) are accompanied by the implemented
behavior below. Twenty numbered Astra specialist assignments covered implementation
and independent review in waves, within the runtime's concurrency limit.

## Delivered behavior

- Trusted computer accounts operate on the server without human sessions or an LLM.
  Neutral villages remain separate. Existing human accounts and worlds retain safe
  defaults; both global and world bot decision gates start disabled.
- Strict, versioned configuration resolves world defaults, independent behavior and
  rule profiles, cohorts and individual overrides, with enforced world restrictions,
  provenance, previews, immutable profile versions and audited rollback.
- Human-equivalent mechanics and explicit custom mechanics support 1×, 2× and 10×
  development, separate movement/combat/cost/capacity controls, persistent seeded
  personalities, seven archetypes, weighted populations and UTC activity windows.
- Autonomous strategy includes development and resource reservations, recruitment,
  scouting, raids, repeated noble conquest, defense, support, recovery, legitimate
  trade, alliance participation and management of captured villages. Affordable
  development goals gain priority while waiting so short raids cannot starve them.
- Bots use shared authoritative commands, permission-limited observations, current
  ownership checks, protection, human engagement consent/policy, and launch limits.
  Command receipts, fenced leases, saved plans, durable outbox delivery and ordered
  timer recovery preserve committed work across retries and restarts.
- Configuration changes settle old production. Committed work retains its snapshots;
  captured assets use their new owner's future rules. Mixed support cohorts preserve
  sender rules and conserve casualties. Events enforce computer participation policy.
- The client has an administrator console for worlds, populations, profiles, cohorts,
  individual settings, diagnostics, audit/history, pause/resume, retirement, confirmed
  removal, operational metrics and bounded retention. Human profile consent and public
  computer labels are integrated into existing screens.

Major source paths and review fixes are mapped in the
[independent review](autonomous-empires-review.md). The
[operator guide](autonomous-empires-operations.md) covers installation and activation.

## Final verification

| Check | Result |
| --- | --- |
| Shared build and tests | Passed; 73 tests across four files |
| Combined server unit/integration suite | Passed; 211 tests across 19 files |
| Actual engine progression | Three fixed seeds developed from ordinary starting assets, recruited paid nobles, conquered and subsequently managed a captured village |
| Shared/server/mobile TypeScript | All passed with `corepack pnpm -r typecheck` |
| Android production export | Passed; 1,195 modules, 3.43 MB Hermes bundle |
| Database migrations | All seven migrations applied to fresh disposable PostgreSQL; Prisma schema diff reported no differences |
| Prisma client | Regenerated successfully from the final schema |
| Whitespace check | Passed with Git's Windows CRLF handling |

The combined server run includes actual deadlock retry, duplicate action delivery,
commit-before-ack recovery, wakeup races, cross-world isolation, rate/capture boundaries,
late timer ordering, event eligibility, consent/policy enforcement, retirement/removal,
population replacement and retention. Shared and server totals are **284 passing tests**;
focused reruns are not counted again. No browser/device visual verification is claimed.

The machine exposes pnpm through Corepack; Turbo's root command could not locate a
standalone pnpm binary here. Direct recursive Corepack package typechecks passed.
This environment issue did not skip any package's TypeScript validation.

## Measured load

- 500 bots, three observed villages each, actual scheduler and two workers: 65.99 s
  for one normal-development sweep; decision p95 213 ms.
- The same 500-bot dispatch configuration at 10× development: 70.14 s; decision
  p95 259 ms. Different concurrent host workloads prevent causal timing comparison.
- 1,000 bots across two worlds, three observed villages each, direct worker stress:
  84.46 s; all 1,000 action receipts succeeded.
- 1,000 simultaneous real combat arrivals across 200 targets: 35.11 s with four
  command workers.
- Actual admin API spawned 50 paused bots across all seven archetypes in 4.04 s;
  preview took 17.75 ms. All 50 had ordinary starting assets and audit records.
  Decision-throughput measurements above use the balanced archetype.

See the [load report](autonomous-empires-load.md) and its JSON artifacts for human
request latency, queue state, CPU/memory, exact fixtures and limitations. These are
bounded local measurements, not sustained production capacity or long-run balance
claims. Earlier decision measurements with incomplete village observations are
explicitly superseded.

## Scope and deployment boundaries

The implemented game uses villages and troops. Research, empty-tile founding,
energy/upkeep, a space reskin and an endgame resolver do not exist in this engine;
they were not invented as hidden bot prerequisites. Unsupported controls fail
validation. Optional custom starting recipes and generative chat are not provided.
Alliance cooperation uses supported membership, shared threats, support and trade;
there is no new central alliance campaign-order system or autonomous role/kick policy.

Deployment and activation remain explicit operator steps. Development applied no
migrations, bot population or settings changes to ordinary application/production
infrastructure. All database simulations and load tests used disposable infrastructure.
Removal stops automation permanently while preserving accounts, assets and history;
it does not erase an empire or rewind completed battles.
