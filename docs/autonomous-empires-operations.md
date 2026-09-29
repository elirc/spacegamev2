# Operating autonomous empires

The implementation uses this repository's Warband mechanics: villages, resources,
troops, coins, nobles, loyalty, trading, and alliances. Research, founding empty
tiles, and a victory engine are absent from this game and have no inert bot controls.
No runtime language model, browser, or human login is needed for a computer empire.

## Install and start

From the repository root, with the intended application database configured:

```sh
pnpm install
pnpm --filter @warband/shared build
pnpm --filter @warband/server db:generate
pnpm --filter @warband/server db:deploy
pnpm --filter @warband/server start
pnpm --filter @warband/mobile dev
```

The new migrations add trusted computer identities, controller/configuration/audit
records, committed rule snapshots, support cohorts, and coalesced wakeups. Existing
users are humans. Deployment does not create bots or enable their decisions. Only
disposable infrastructure was migrated during development of this feature.

Give the intended human operator the existing `User.role = ADMIN` role through the
project's database administration process. Alliance leadership grants no application
administration rights. Open **Profile → Computer empires** in the client.

## First population

1. Select the world. Review its bot policy and preview changes.
2. Select a behavior template independently of a mechanical rule profile.
3. Preview a population with a name prefix, seed, count, and optional weighted mix.
4. Spawn paused, inspect effective settings and provenance, then activate selected
   controllers. Enable the world and global decision switches when ready.

Human-equivalent profiles use ordinary human mechanics in the same world. Custom
development 2× or 10× changes production, construction, and recruitment only.
Movement, merchant travel, combat, costs, farm/warehouse capacity, and queue limits
have their own explicit controls. Unsupported fields and inconsistent modes fail
validation. World restrictions always apply to execution as well as previews.

Every bot starts through ordinary village spawning with 500 wood, 500 clay, 400
iron, normal starting buildings and protection, and no free army. Computer accounts
cannot authenticate or register push devices. Public map/ranking markers identify
computer opponents without exposing plans, configuration, or credentials.

## Behavior and cooperation

Bots develop infrastructure, save for prerequisites, recruit configured forces,
scout legal targets, assess known defenses, and use repeated noble attacks to
capture villages. Captured villages enter the same economic and military planning
cycle. Resource reservations protect expensive goals from incidental spending.
Alliance participation uses ordinary membership permissions, local public discovery,
invitations/applications, cooldowns, shared incoming attacks, and public trade offers.

Neutral villages and bots are the default target classes. Human attacks additionally
require explicit world permission, configured grace/protection checks, and player
opt-in when required by policy. Players manage consent in Profile. The daily human
hostile-launch limit includes scouts; it does not prevent repeated neutral conquest.
Removing consent prevents future launches and does not rewind already committed
commands.

## Changes, pause, and recovery

Configuration edits use expected versions. They settle resources under the old
rates, apply the new effective settings, invalidate uncommitted plans, and record
audit history. Profile versions are immutable; rollback creates/assigns a reviewed
version. Individual history supports rollback without rewriting past actions.

Pause, retirement, the global switch, and the world switch stop new decisions.
They preserve the empire's assets and already committed construction, recruitment,
merchant journeys, commands, combat, and returns. A world decision switch is not a
game-clock pause. Pause retains assigned mechanical rates. Retirement settles all
owned villages at the old rates, then gives retained assets ordinary human baseline
rates for future gameplay. Retired empires remain inspectable. Resuming retirement
settles baseline production and resolves assignments against current settings.
Configuration changes while retired describe planned resumption; the inspector
displays actual baseline mechanics.

World policy permits at most 500 non-retired, non-removed controllers, including
paused and defeated controllers. Retired history does not consume this capacity or
join atomic world/cohort configuration batches. Retire unused defeated controllers
to release capacity. A world can retain more than 500 historical identities.

**Remove automation** irreversibly removes a controller, preserving its empire.
The client previews retained villages/assets/history, then requires confirmation.
The API accepts `POST /admin/bots/:id/removal/preview` with `worldId`, followed by
`POST /admin/bots/:id/removal` with `worldId`, the returned `expectedVersion` and
`confirmationToken`, and `confirm: true`. Changed impact requires another preview.
Removal settles old production, normalizes future rules, fences queued decisions,
and records a `REMOVED` tombstone plus administrator audit. Identity, villages,
troops, alliance membership, committed journeys/queues, reports and receipts remain. Removed automation
cannot reactivate or be reconfigured. Delayed defeat notifications preserve its
tombstone. Assets remain subject to normal gameplay and conquest.

Existing queued work retains its committed cost and duration snapshot across rule
changes. A captured village adopts its new owner's future production and actions.
Committed construction survives capture with its original completion time;
recruitment is canceled by the existing conquest rules. Support cohorts retain
their sender/rules; mixed defensive casualties conserve actual unit counts.

Controllers use durable decision plans, fenced leases, and unique action receipts.
A restarted worker replays receipts instead of repeating paid actions. Game timers
use Postgres as authority; the separate bot queue cannot replace committed timers.
The outbox retries committed jobs and notifications even while bots are disabled.
The scheduler admits at most ten queued/active bot jobs at once. The default two
workers and twenty-second decision budget leave headroom within a 120-second claim
lease. Fencing rejects stale claims after infrastructure stalls; PostgreSQL can
reclaim the saved sequence. Multiple scheduler processes and unusually long
database calls can exceed this timing estimate; monitor due lag and lease churn.

Default zero-village behavior marks a computer empire defeated. A world can
explicitly opt into ordinary respawning. Humans retain ordinary respawn behavior.
Events require both bot and world permission; custom computer entrants are excluded
by default. Generative chat is unsupported.

## Verify without touching the application world

```sh
pnpm --filter @warband/shared test
pnpm --filter @warband/server test
pnpm typecheck
pnpm --filter @warband/server test:integration
pnpm --filter @warband/server bench:bots
```

Docker must be running for integration/load checks. The runner chooses random
loopback ports, a unique database, and an isolated Redis/queue namespace, and applies
the checked-in migrations there. It fails if isolation or infrastructure is missing.

The bot benchmark accepts `BOT_BENCH_COUNT` (10–2000), `BOT_BENCH_VILLAGES` (1–10),
`BOT_BENCH_DEVELOPMENT` (1–10), `BOT_BENCH_CONCURRENCY` (1–8), and an optional
`BOT_BENCH_OUTPUT` path. It measures a single sweep using synthetic multi-village
fixtures, actual decision/action transactions, and concurrent human `/me` requests.
Its output is a local measurement, not a sustained production capacity guarantee.

## Operational metrics and bounded retention

`GET /admin/bot-ops?worldId=<uuid>` requires an authenticated human account with
the current database `ADMIN` role. It returns controller counts by status, due
count/oldest due time/lag, controllers with failures and their summed consecutive
failure counts, plus the last 24 hours of rejections (count and at most 20 metadata
rows). Failure counts reset after a successful decision; they are not lifetime
failure totals. Due counts include leased controllers and worlds whose decision
gates are disabled, so interpret lag alongside world/global enablement.

The `infrastructure` object explicitly has `scope: "global"`: bot/game Redis queue
counts and pending outbox counts cover this deployment, not just the requested
world. Outbox diagnostics report oldest `availableAt`, its overdue lag, and the
number of pending rows with delivery errors. Retry backoff changes `availableAt`,
so this measures delivery eligibility, not original message age. Queue probes have
a 1.5-second response timeout; Redis trouble produces `available: false` for that
queue without hiding database metrics. Responses contain no lease tokens, action
payloads, credentials, or raw error messages.

Retention is operator-triggered only. There is no automatic purge timer. Use:

```http
POST /admin/bot-ops/cleanup/preview
Content-Type: application/json
Authorization: Bearer <admin-access-token>

{"worldId":"<uuid>","limit":100,"includeGlobalOutbox":false}
```

Review the returned cutoffs, scope and eligible counts, then send the same body to
`POST /admin/bot-ops/cleanup/apply`. `limit` is 1–500 per table (default 100).
Setting `includeGlobalOutbox: true` explicitly includes completed outbox rows from
all worlds. It defaults to false because the outbox does not carry a world column.
Preview is advisory: apply reevaluates eligibility and skips busy rows. `batchFull`
means another batch may be needed; even a smaller batch can leave locked rows for
a later run. Schedule these bounded calls from an operator's authenticated job if
regular housekeeping is required.

An action receipt must be older than 30 days, belong to the selected world, have a
sequence strictly below its controller's current sequence, and not be referenced
by its saved pending decision. Malformed pending decisions are retained
conservatively. Controller and receipt locks prevent a worker from changing the
saved plan during deletion; busy controllers are skipped with `SKIP LOCKED`.
Current/future sequence receipts remain indefinitely if necessary for crash
recovery. These constraints also apply to rejected-action receipts.

Only `DONE` outbox rows completed more than 7 days ago qualify. Pending rows,
including failing/retrying deliveries, are never purged. An indexed completion
cutoff and bounded locked batches avoid loading payloads for cleanup. Applying a
batch creates a `bot.retention` administrator audit entry in the same transaction
with the counts, cutoffs and scope. Cleanup permanently removes only qualifying
operational receipts/delivery records; back up those records first if longer
forensic retention is required. It preserves administrators' audit logs, profile
versions/configuration history, controllers, identities and every gameplay asset.
