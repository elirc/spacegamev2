# 15 — Security and Anti-Cheat

**Governs:** threat model, forensics, cheat detection, enforcement, admin security, secrets hygiene.
**Governed by:** [D7, D8, D11, D12, D14](00-START-HERE.md#4-decision-register).
**Read first:** [`../fabledocs/anticheat.md`](../fabledocs/anticheat.md) — the v1 integrity audit. Every HOLE and GAP in that document is closed *by design* in this one. Companion specs: [07-data-model.md](07-data-model.md) (the `action_log` schema and its partitioning), [14-market-events-economy.md](14-market-events-economy.md) (market mechanics the anti-pushing rules attach to), [16-testing-strategy.md](16-testing-strategy.md) §11 (the exploit test catalog that pins this document).

---

## 1. What you will learn

- **Threat modeling**: enumerating attacker capabilities honestly instead of hand-waving
  "hackers," and designing so the *worst* assumed attacker still cannot win.
- **Prevention vs detection**: which cheats you make impossible (dupes, forged state) and
  which you make *visible and expensive* (botting, alts) — and why confusing the two
  produces either a broken game or a surveillance project.
- **Signals vs gates**: why device attestation, IP reputation, and bot scores inform humans
  but never block players automatically, and what the base-rate fallacy does to auto-bans.
- **Forensics**: append-only logs, evidence snapshots, and chain-of-custody thinking —
  the difference between "we think he cheated" and "here is the record."
- **Proportional enforcement**: sanction ladders, reversibility, and appeals as *design
  requirements*, not support-team improvisation.

## 2. Context

v1's audit reached a rare and useful verdict: the server-authoritative core was airtight —
no forged resources, no shortened timers, no influenced battles, both dupe races closed —
and **every** finding lived in the rules-and-social layer: 4 HOLEs (self-attack shuttle,
resource pushing, event-score farming, botting), 9 GAPs, and one top finding above all of
them: **zero forensic capability**. No IP, no device id, no session log, no action log.
Detection of anything was impossible even retroactively.

D11 is the answer to the top finding: forensics from day one. This document specifies the
forensics pipeline, then closes each v1 finding with a v2 mechanism. The economic
mechanisms (anti-pushing caps) are shared with [14-market-events-economy.md](14-market-events-economy.md);
the moderation surface is shared with [13-alliances-and-social.md](13-alliances-and-social.md);
every rule here that can be phrased as a request/response is pinned by a test in
[16-testing-strategy.md](16-testing-strategy.md) §11.

## 3. The threat model

v1's framing survives unchanged, because it was correct.

**Assume the client is fully compromised.** The Expo bundle can be extracted, patched, and
re-signed; more simply, the attacker skips it and drives the REST API with `curl`. There is
no anti-tamper, no obfuscation, and there **MUST NOT** be a design that depends on any —
constraint 1 says the client sends intent and the server computes consequences, and that is
the entire transport-security story for game state.

Attacker capabilities to assume, always, in every design review:

| # | Capability | Consequence for design |
|---|---|---|
| A1 | Arbitrary hand-crafted HTTP with a valid JWT, at any rate | Every route validates, authorizes, and rate-limits; nothing trusts "the app wouldn't send that" |
| A2 | Full knowledge of all formulas — `packages/rules` ships in the client bundle | **Fine by design.** Costs, combat math, travel times are public. Secrecy of rules is never a defense |
| A3 | Many accounts — registration is cheap even with email verification | Per-account limits alone never suffice; cross-account flows must be modeled (§5.2, §7.5) |
| A4 | Scripted play, 24/7, with millisecond timing precision | The skill ceiling of pure timing is capped by the 100 ms grid (D4); the *endurance* ceiling is a detection problem (§5.4) |
| A5 | Reads every byte the server sends, including report internals and luck values | Information asymmetry rules (defender report redaction) are enforced server-side; published randomness must be unpredictable *and* replayable (D7) |
| A6 | Colludes with other real players (pushing, score trading, sitting abuse) | Economy rules bind *pairs and clusters*, not individuals (§5.2, §5.3) |

Out of scope: compromise of the server, the database, the CI pipeline, or the app stores;
vulnerabilities in Postgres/Redis/Node themselves. Those are operational security concerns
([17-observability-and-operations.md](17-observability-and-operations.md)), not game
integrity.

The one-sentence summary a reviewer **MUST** be able to recite: *we prevent what touches
money-equivalent state, we detect what touches behavior, and we log everything either way.*

## 4. What server authority already guarantees

v1 proved this list; v2 preserves it structurally. Each property, and the v2 rule that
makes regression a build failure rather than a review catch:

| Property | v1 mechanism (proven) | v2 mechanism (structural) |
|---|---|---|
| Resource/troop state cannot be forged | Single settle path under `SELECT … FOR UPDATE`; client sends intent only | Same discipline ([09-api-and-command-pipeline.md](09-api-and-command-pipeline.md)); costs looked up in `packages/rules`, which the dependency wall keeps pure (D7) |
| Timers cannot be shortened | All times computed server-side from DB state | R1: client timestamps are requests, validated and discarded; `desiredLandingAt` is validated against travel math and the grid (D4, D8) |
| Battles cannot be influenced | Resolution from DB state in the worker; luck rolled server-side | R5/R7: resolution transactional, rules pure, PRNG seeded from `(world_seed, event_id)` — unpredictable to A5 *and* replayable |
| No dupes under concurrency | Atomic claims + lock order, regression-tested | R4 one-writer-per-village removes the race class; the N=50 concurrency catalog ([16](16-testing-strategy.md) §11) pins it |
| Double resolution impossible | Atomic status claims | R5 idempotent resolution + result uniqueness constraint; chaos-tested ([16](16-testing-strategy.md) §6) |
| Authorization not derived from the token | Role/ban/premium read from DB every request | Kept verbatim; session and revocation hardened in §6.3 |
| Socket is not an attack surface | Zero inbound handlers | Kept: server→client only, invalidation signals not state ([10-realtime-and-notifications.md](10-realtime-and-notifications.md)) |
| Cross-world isolation on writes | Commands reject cross-world targets | D10: `world_id` on every gameplay row; §6.8 extends the same scoping to reads |

Everything below assumes this floor holds. If any row above regresses, stop reading this
document and fix that first — detection layers on a forgeable core protect nothing.

## 5. Closing the four HOLEs

Each subsection names the v1 finding, states the v2 rule normatively, and names the test
that pins it. *Status note (August 2026): the fix waves on the live v1 codebase already
closed the narrow core of HOLEs 1 and 2 — send-time self-attack rejection plus a
mid-flight bounce, and a flat 24 h pair cap covering both direct sends and offer
imbalance. §16 records the as-built mechanisms and the new invariants the waves added;
the generalized rules below (linkage clusters, scaled caps, the ledger) remain v2 scope.*

### 5.1 Self-attack resource shuttle → lootless self-attacks

v1 allowed attacking your own villages; a garrison-free, wall-less target meant a lossless
win, and `computeLoot()` ran regardless — free resource transport that bypassed the market
entirely, and the cheapest possible event-score generator.

v2 rule: **attacks between a player's own villages are allowed** (players legitimately use
them to test wall strength and to time trains) **but MUST yield zero loot, zero loyalty
damage, and zero event credit.** The lootless rule extends beyond literal same-owner:

- The engine **MUST** zero loot when attacker and defender are **linked**: same `user_id`,
  OR an active or recent (≤ 7 days) sitter grant in either direction
  ([13-alliances-and-social.md](13-alliances-and-social.md) owns sitter grants), OR
  membership in the same device/IP cluster (§7.5).
- Linkage **MUST** be evaluated at *resolution* time, not send time, so transferring a
  village mid-flight cannot re-arm loot.
- Cluster-based linkage is computed offline (§7.5) and cached as `player_link` rows
  ([07-data-model.md](07-data-model.md)); the resolver reads the cache, never the graph.
- A lootless resolution **MUST** still produce a normal battle report, marked
  `lootSuppressed: "LINKED_PLAYERS"` so the player is told the rule, not left guessing.

Pinned by: exploit tests "self-attack loots zero," "sitter-linked attack loots zero,"
and the linkage-at-resolution race test ([16](16-testing-strategy.md) §11).

### 5.2 Unrestricted resource pushing → net-flow ledger and caps

v1's direct send had no ratio cap, no volume cap, no relationship requirement — the classic
alt-feeding attack worked in full, while offers were ratio-capped at 3:1, an asymmetry the
attacker simply routed around.

v2 rule set (mechanics and tunables live in [14-market-events-economy.md](14-market-events-economy.md);
the integrity requirements are normative here):

1. **Every** player-to-player resource movement — direct send, both legs of an accepted
   offer, and support-village feeding via loot from linked accounts (already zeroed by
   §5.1) — **MUST** write to a per-pair **net-flow ledger**: `resource_flow`
   `(world_id, from_player_id, to_player_id, day, amount)` with an upsert per day. One
   table, all channels. A transfer channel that skips the ledger is a P0 bug.
2. A receiving player has a **rolling 24 h net-inflow cap**. The cap **MUST** scale with
   the *points ratio* between sender and receiver: flows from a much smaller player into a
   much larger one get the tightest cap, because that direction is what pushing *is*.
   Ally-to-ally flows between comparable players stay generous — supporting a sieged
   alliance mate is the game working as intended.
3. Market offers keep the **3:1 ratio cap**, and accepted-offer legs count against the
   same ledger, so offer chains cannot become the new pushing channel.
4. A capped transfer **MUST** fail closed with error code `PUSH_LIMIT` and the reset time;
   it must never silently truncate (partial delivery makes the cap unauditable).
5. The ledger doubles as the detection dataset: the "one-directional flow" query (§7.5)
   reads it directly.

Pinned by: exploit tests "push cap enforced across direct+offer channels," "offer-chain
routing hits the same ledger" ([16](16-testing-strategy.md) §11).

### 5.3 Event-score farming → eligibility rules

v1 scored BARB_HUNT +1 for any won battle — including a single spear beating an empty,
wall-less barbarian — and LOOT_RACE counted self-shuttle loot. Event prizes made farming
strictly profitable.

v2 eligibility rules for **all** score-accruing events
([14-market-events-economy.md](14-market-events-economy.md) owns the event catalog):

1. **No credit against linked targets.** Own villages, sitter-linked players, and
   same-cluster players (§5.1's linkage definition, reused verbatim) score zero.
2. **Minimum defender value.** A battle scores only if it was contested: defender power
   above a per-world floor, or attacker losses above zero. A walkover is worth nothing.
3. **Diminishing returns per target.** Repeated wins against the same village inside a
   scoring window decay geometrically (full, ½, ¼, … per window). Farming one pet
   barbarian stops paying almost immediately; ranging across the map still pays.
4. **Per-player daily score ceiling** as a blunt backstop, sized so no legitimate play
   pattern reaches it (tunable in the world config row).
5. **Prizes and badges MUST be revocable**: prize deposits go through the normal audited
   admin adjustment path, and `player_badge` rows carry `revoked_at`/`revoked_reason`.
   v1 had no reversal path; a farmed win was permanent.

Pinned by: exploit tests "walkover scores zero," "linked-target scores zero," "score decay
per repeated target" ([16](16-testing-strategy.md) §11), and the economy simulation's
event-outlier assertion ([16](16-testing-strategy.md) §9).

### 5.4 Unrestricted botting → detection, not prevention

The #1 real-world cheat in the genre, and the one you cannot prevent: the API is public by
design (A1), so a ~100-line script can play forever. v1 had one 30/min limiter — 43,200
commands/day, far more than a bot needs — and *no data with which to detect anything*.

v2's position, stated plainly for the junior reader: **botting is a detection problem.**
Prevention theater (obfuscation, aggressive CAPTCHA, client heuristics) punishes legitimate
players and stops no one competent. The design goal is: cap the ceiling, record the
signal, score offline, review by humans, enforce proportionally.

**Cap the ceiling.** Per-route Redis rate limits (§6.4) plus a per-player daily command
budget, generous enough that no human ever notices it (e.g., 2,000 commands/day; exact
value in world config) and low enough that 24/7 scripting stops compounding.

**Record the signal.** The `action_log` (§7.1) is the substrate. Nothing in this section
works without it — which is exactly why v1 could do none of it.

**The analytics program.** Nightly jobs over `action_log` compute, per player:

| Signal | Computation | Why humans differ |
|---|---|---|
| Inter-action interval variance | `stddev` of gaps between consecutive commands over the trailing 500 | Humans are noisy; σ under ~2 s at volume is a machine |
| 24/7 activity windows | Distinct active UTC hours over trailing 7 days | Humans sleep; 24/24 for a week is a script or account sharing |
| Superhuman reaction to incoming | Latency from `command:incoming` creation to the defender's first responsive action, repeatedly < 2 s | A human must receive a push, unlock a phone, read, decide |
| Perfect farm periodicity | Autocorrelation of send times per target; fraction of commands issued < 1 s after a RETURN resolves at the same village | Perfect loops have machine-grade periodicity |

**The scoring pipeline.** Signals combine into a `bot_score` row per player per night
(feature vector kept alongside the score, never just the scalar — reviewers need to see
*why*). Scores above threshold enter the review queue ordered by score × account impact.

**Human review before enforcement — MUST, not SHOULD.** No automated sanction, ever, from
a bot score. The base-rate fallacy makes this arithmetic, not philosophy: with 100,000
players, a 1% bot rate, and a detector that is 95%/99% accurate, roughly half of flagged
accounts are innocent. A false ban of a paying human is strictly worse than a missed bot.
The pipeline's output is a *queue*, and the enforcement ladder (§8) is what happens next.

Declared sitting (§8) **MUST** be excluded from these signals before scoring — otherwise
the program's first victims are the game's most legitimate power users.

## 6. Closing the nine GAPs

| # | v1 GAP | v2 mechanism | Spec |
|---|---|---|---|
| 1 | Predictable RNG (`Math.random()`, outputs published) | Seeded PRNG from `(world_seed, event_id)` per D7 — unpredictable without the server-held world seed, and replayable | §6.1 |
| 2 | No email verification; ban evasion in 30 s | Verified-before-acting accounts + disposable-domain policy; bans widen via forensics | §6.2 |
| 3 | Irrevocable 30-day refresh tokens | `refresh_token` table with `jti`, rotation, family reuse-detection | §6.3 |
| 4 | In-memory rate limits (×N per instance) | All limits in Redis per D12; multi-instance honest by R0 | §6.4 |
| 5 | Full map enumerable in ~260 requests | Chunk-request budgets per player | §6.5 |
| 6 | Names bypass the profanity filter | Normalized filter on every name surface + report pipeline | §6.6 |
| 7 | World chat unmoderatable through the API | Mod tooling: delete, mute, report queue — all audited | §6.7 |
| 8 | Cross-world reads unscoped | Every read filtered by `world_id` (D10), tested by sweep | §6.8 |
| 9 | Push-token hijack (harassment channel) | Shape validation + cross-user uniqueness + logging | §6.9 |

### 6.1 Randomness

All gameplay randomness comes from the D7 PRNG: seeded from `(world_seed, event_id)`,
consumed only inside `packages/rules`. The world seed is server-held and **MUST NOT** ship
to the client or appear in any API response. Published outcomes (luck in reports) reveal
nothing about future draws because each event has an independent stream. Display values
**SHOULD** round (luck to whole percent) — not for security, which the seeding already
provides, but to keep the UI honest about precision. Full spec:
[05-rules-engine.md](05-rules-engine.md).

### 6.2 Account creation and ban evasion

- Registration creates the account; **mutating gameplay routes MUST reject users without
  `email_verified_at`**. Reads stay open so the client can render a "confirm your email"
  state. Verification tokens are single-use and expire in 24 h.
- A disposable-domain denylist is applied at registration, refreshed from a maintained
  source. This raises alt cost; it does not eliminate alts (A3 stands) — the real answer
  is §7.5's cluster detection.
- Bans bind to more than a row: the sanction (§8) records `user_id`, device ids, and
  registration/last IPs, and the admin surface supports "ban all accounts sharing this
  device/IP," with the widened set going through the same evidence-and-review flow.

### 6.3 Session and token lifecycle

- Refresh tokens are rows: `refresh_token (jti, user_id, family_id, expires_at,
  revoked_at, replaced_by)` ([07-data-model.md](07-data-model.md)). Refresh rotates the
  `jti` and marks the old row replaced.
- Presenting a **replaced** token **MUST** revoke the entire family — the standard
  reuse-detection signal for a stolen token — and write an `auth.token_reuse` action-log
  entry.
- `POST /auth/change-password` and `POST /auth/logout-all` exist from day one; both revoke
  every family for the user.
- Live sockets re-verify ban/token state periodically (5 min) and on the Redis adapter,
  so revocation reaches every instance (D12).

### 6.4 Rate limits

All limits live in Redis (`INCR` + `EXPIRE`, or sorted-set sliding windows where burst
shape matters) per D12 — R0 forbids the in-memory versions outright. The limit table
(exact numbers in [09-api-and-command-pipeline.md](09-api-and-command-pipeline.md)) covers
auth routes per-IP, commands per-player, chat per-player, and — new relative to v1 —
build/train/market mutations and the heavy read endpoints. Rejections increment a metric
([17-observability-and-operations.md](17-observability-and-operations.md)) because a
rate-limit spike *is* a detection signal.

### 6.5 Map scraping

`GET /map` chunk requests draw from a per-player budget: a burst allowance sized for fast
panning (a human pans tens of chunks a minute) and a daily ceiling sized so full-world
enumeration takes days, not seconds. Budget exhaustion returns `RATE_LIMITED` with reset
time, and repeated exhaustion feeds the bot-score features (§5.4). The map is public
in-game — this is a *cost floor* against external live-map tooling, not secrecy.

### 6.6 Names and content

`player`, `village`, and `alliance` names (and tags) pass the moderation filter at
creation **and** rename — v1 filtered chat but left names, the highest-visibility text in
the game, unfiltered. The filter normalizes before matching (Unicode NFKC, confusable
folding, separator stripping) and is a maintained library, not a five-word denylist. And
because no denylist survives contact with players, the **report pipeline** is the real
mechanism: any name or message can be reported in two taps; reports are immutable rows
(D11) feeding the moderation queue in [13-alliances-and-social.md](13-alliances-and-social.md).

### 6.7 World-chat moderation

Every chat surface supports, from day one: soft-delete by moderators (audited),
`muted_until` on the player (checked in every chat write path), and report-message. v1
shipped a `deletedAt` column that no endpoint could set; v2 treats "unmoderatable surface"
as a launch blocker. Tooling spec: [13-alliances-and-social.md](13-alliances-and-social.md).

### 6.8 Cross-world isolation on reads

Every read endpoint that resolves an entity by id **MUST** filter by the caller's active
`world_id`. D10 makes this cheap (every gameplay row carries `world_id`); the IDOR sweep
in [16-testing-strategy.md](16-testing-strategy.md) §11 walks every object-id endpoint
with a foreign-world id and asserts `NOT_FOUND`. Scope leaks are integrity leaks: an alt
in world A enumerating world B defeats D10's blast-radius argument.

### 6.9 Push-token binding

`POST /me/push-token` validates token shape, enforces **cross-user uniqueness** (a token
registered to a new user is cleared from any previous user — push tokens are per-install,
so a collision is device transfer or abuse), is rate-limited, and logs every change to the
action log. This closes v1's harassment channel: pointing your game notifications at a
victim's phone.

## 7. The forensics pipeline

D11 is the highest-leverage single change from v1: *you cannot enforce what you cannot
see, and you cannot see what you did not record.* Every mechanism in §5 and §6 either
writes to or reads from this pipeline.

### 7.1 The action log

Schema and partitioning are owned by [07-data-model.md](07-data-model.md); the contract
here:

- `action_log` is **append-only** — the application role has no `UPDATE`/`DELETE` grant.
- One row per: mutating API request (success or rejection), auth event (register, login,
  refresh, token reuse, logout), and admin action (including reads — see §9).
- Columns: actor (`user_id`, `player_id`), `world_id`, `action` (closed vocabulary, e.g.
  `command.send`, `build.queue`, `auth.login`, `admin.ban`), object ids, **`ip`**,
  **`device_id`**, `user_agent`, `request_id` (joins to API logs,
  [17-observability-and-operations.md](17-observability-and-operations.md)), `created_at`.
- Written from a single API-layer hook, not per-route code — a route that forgets to log
  cannot exist.
- Partitioned by day, retained 90 days ([07-data-model.md](07-data-model.md) owns the
  mechanics). Sanction evidence that must outlive retention is *snapshotted into the
  sanction row* (§8), never served live from the log.

### 7.2 The session log

`session` rows record each login: user, device, IP, user agent, created/last-seen, how it
ended. This is what answers "was this account shared?", "did the ban evader come back?",
and "is this login geographically impossible?" — the login-geography-jump query joins
sessions to IP geodata and flags same-account logins from distant IPs minutes apart.

### 7.3 Device identity and attestation

- The client sends a stable install id; the server keeps a `device` table joined to users.
  Spoofable (A1), and still worth having — it clusters the lazy 95% of cases.
- Platform attestation (iOS App Attest, Android Play Integrity) is collected at login when
  available and stored as a verdict on the device row. **Attestation is a SIGNAL, never a
  gate.** False negatives are routine on legitimate devices — rooted-for-good-reasons
  phones, older OS versions, emulators used by reviewers, attestation-service outages.
  A failed attestation raises the account's review weight; it **MUST NOT** block login or
  play. Treating attestation as a gate is the single most common way mobile games ban
  their own QA team and a slice of paying customers.

### 7.4 IP and ASN clustering

A nightly job resolves logged IPs to ASN and coarse geography. Datacenter-ASN logins are a
signal (bots overwhelmingly run where the compute is); shared-mobile-carrier NAT is *noise*
(thousands of legitimate players behind one CGNAT IP) and the clustering **MUST** weight
by ASN type so carrier NATs do not generate false clusters. This asymmetry — datacenter
IP: strong signal, mobile IP: weak — is worth internalizing; naive IP matching is the
second most common way games ban innocents.

### 7.5 The multi-account detection graph

The graph that turns raw forensics into alt clusters:

- **Nodes**: accounts. **Edges**: device co-occurrence (strong), IP co-occurrence
  (weighted per §7.4), and one-directional resource flow above threshold from the §5.2
  ledger (strong when combined with either identity edge).
- Connected components above an edge-weight threshold become **clusters**; clusters are
  materialized nightly into `player_link` rows, which is what the resolver reads for the
  lootless rule (§5.1) and event eligibility (§5.3).
- Cluster membership alone is *not* a sanction — households and dorms exist. It changes
  game rules (no loot, no event credit between members: harmless to legitimate
  households) and raises review priority. That property — "the automated consequence of
  being flagged is one an innocent player barely notices" — is the design test every
  automated consequence in this document must pass.

## 8. The enforcement ladder

Detection without a defined enforcement path decays into either inaction or moderator
improvisation. The ladder is spec, stored in the `sanction` table
([07-data-model.md](07-data-model.md)):

| Step | Action | Typical trigger | Reversible |
|---|---|---|---|
| 1 | **Note** — internal annotation, player not notified | First weak signal | trivially |
| 2 | **Warning** — in-game message naming the conduct and the rule | Clear first offense, low harm | trivially |
| 3 | **Temporary restriction** — feature-scoped (no attacks / no market / muted) for 1–7 days | Repeat offense, active pushing, chat abuse | yes, time-bound |
| 4 | **Temporary ban** — account locked 7–30 days | Serious or repeated; botting confirmed by review | yes |
| 5 | **Permanent ban** — account locked; cluster-widened where evidence supports | Egregious or ladder-exhausted | by appeal only |

Normative requirements, every step:

- Every sanction row **MUST** carry: reason code from a closed vocabulary, free-text
  rationale, **evidence snapshot** (the relevant action-log rows, flow-ledger rows, and
  score features, copied as JSON into the sanction at creation — evidence must survive
  log retention and be exactly what the reviewer saw), acting admin, and appeal state.
- Every sanction **MUST** be reversible by a defined path: restrictions expire, bans lift,
  §5.3 makes prizes and badges revocable *and restorable*. Irreversible enforcement plus
  imperfect detection equals destroyed trust.
- Every sanction is appealable; the appeal flow shows the player the reason code and
  conduct window (not the raw detection features), and appeals route to a *different*
  reviewer than the sanctioning one.
- Skipping steps is allowed for severity (dupe exploitation, harassment) but **MUST** be
  justified in the rationale.

**The sitting policy is written down.** Account sitting
([13-alliances-and-social.md](13-alliances-and-social.md)) is legitimate and looks exactly
like account sharing to every detector in §5.4 and §7. Therefore: sitting happens through
an explicit in-game grant, sitter actions are logged *as the sitter* (`action_log` records
the acting user), sitter capabilities are restricted by the product spec, and declared
sitting windows are excluded from behavioral scoring. Publish the policy so players know
declared sitting is safe and undeclared sharing is not.

## 9. Admin surface security

The admin panel is where a game integrity system gets breached in practice — it is the
one place authority concentrates.

- **Role gates**: `SUPPORT` (read + notes), `MOD` (chat/name enforcement, ladder ≤ 3),
  `ADMIN` (full ladder, world management), `OWNER` (role grants). Roles are read from the
  DB per request, never from token claims (§4).
- **2FA is mandatory** for every admin-role account, enforced at login, no exceptions.
- **Reads are audited, not just writes.** v1 audited inspections and that instinct was
  right — a support tool that lets staff browse player data invisibly becomes a stalking
  tool. Every admin read and write produces an action-log row including the admin's IP.
- Audit rows are append-only at the DB grant level (same discipline as §7.1).
- The admin app is a separate deployable (D2) behind its own auth; it shares the protocol
  package and nothing else with the game client.
- Admin mutations of game state (resource adjustments, renames, revocations) go through
  the same service layer as gameplay — no raw-SQL side doors that skip settlement,
  locking, or logging.

## 10. Secrets, PII, and client-bundle hygiene

- **No PII in application logs.** Logs carry `user_id`/`player_id`, never email or IP;
  IPs live only in `action_log` and `session` with defined retention (90/180 days), which
  is what makes the retention policy enforceable and data-subject requests answerable.
  Logging spec: [17-observability-and-operations.md](17-observability-and-operations.md).
- **Secrets never reach the client bundle.** The world seed (§6.1), JWT secrets, provider
  keys are server-only. CI greps the built client bundle for known secret patterns and
  fails on match; `EXPO_PUBLIC_`-prefixed variables are the *only* config that ships, and
  the allowed list is in [04-monorepo-and-tooling.md](04-monorepo-and-tooling.md).
- **Certificate pinning: deliberately not used.** The design gains nothing from transport
  secrecy of game traffic (A2 — formulas are public; A1 — the attacker owns the client
  end anyway), and pinning costs real operational pain: broken corporate/school proxies,
  bricked clients on certificate rotation mistakes, emergency app-store releases. TLS via
  platform trust stores, HSTS on the API. This stance **MAY** be revisited for the
  payment surface only.
- Password hashing is argon2id; login timing is constant-shape for unknown emails (v1's
  dummy-hash trick, kept).

## 11. Terms of service

Written **before** launch, because enforcement without a stated rule is arbitrary and
appeals without a stated rule are unwinnable:

- An explicit **automation clause**: unattended play, scripted API access, and input
  automation are prohibited; the API is for the official client.
- Multi-account and pushing definitions matching §5.1–§5.2's mechanics, so the rules the
  code enforces and the rules the player agreed to are the same rules.
- The sanction ladder and appeal process, summarized in player language.
- Sitting policy (§8) published as the positive counterpart: what *is* allowed.

## 12. Design notes

**Why detection over prevention for behavior.** The prevention ceiling for an open API is
low (A1) and every prevention layer above it taxes legitimate players: CAPTCHAs interrupt
humans, attestation gates brick edge-case devices, obfuscation breaks accessibility
tooling. Detection inverts the economics — the cheater must be *perfectly* human-shaped
forever, while the defender needs one slip across 90 days of logs. v1's audit said it
cleanly: automation cannot be eliminated; the goal is to make it detectable and cap its
ceiling.

**Why the lootless rule instead of banning self-attacks.** v1's audit offered both. v2
allows self-attacks because they have legitimate uses (wall testing, train timing) and
because "allowed but worthless" removes the incentive without creating a rule players
trip over — and the same linked-players predicate then generalizes to sitters and
clusters, which an outright ban would not.

**Why humans stay in the loop.** The base-rate arithmetic in §5.4 is the argument. Every
automated consequence in this design is either game-rule-shaped (lootless, no event
credit — harmless to innocents) or a queue entry. The moment a scalar score can ban a
player, the score's false-positive rate becomes the game's reputation.

**What v1 got right and v2 keeps.** DB-derived authorization, the socket as a
non-surface, report snapshots as permanent evidence, audited admin actions, constant-time
login probes, ratio-capped offers. The audit's "what is already airtight" section (§4) is
the foundation this document builds on, not replaces.

## 13. Common mistakes

- **Building detection before forensics.** Signals need substrate. v1's lesson in one
  line: with no action log, detection was not merely absent but *impossible
  retroactively*. Ship §7.1 before any of §5.4.
- **Auto-banning on a score.** See §5.4's base-rate arithmetic. The queue is the output.
- **Treating attestation or IP as ground truth.** CGNAT and rooted phones ban innocents;
  datacenter proxies pass naive checks. Both are weighted signals (§7.3–§7.4).
- **Capping one transfer channel.** v1 capped offers at 3:1 and left direct send
  uncapped. Economic rules **MUST** bind at the ledger, where all channels meet (§5.2).
- **Forgetting the sitter.** Any behavioral detector that does not model declared sitting
  flags the most engaged, most legitimate players first (§8).
- **Evidence that expires.** Sanctions referencing live log rows go blind when retention
  runs. Snapshot at sanction time (§8).
- **Invisible admin reads.** Audit reads, not just writes (§9).
- **Writing the ToS after the first incident.** Then the first enforcement is retroactive
  rulemaking, and the appeal is unwinnable for *you* (§11).

## 14. Exercises

1. Re-read [`../fabledocs/anticheat.md`](../fabledocs/anticheat.md) and build a trace
   matrix: every HOLE and GAP → the v2 section and mechanism that closes it → the test in
   [16-testing-strategy.md](16-testing-strategy.md) that pins it. Any row you cannot
   complete is a finding against *this* document — file it.
2. Write the SQL for the four bot signals in §5.4 against the
   [07-data-model.md](07-data-model.md) `action_log` schema, using window functions.
   Run them against a synthetic log containing one scripted player and ten noisy humans;
   verify separation.
3. Threat-model the scheduled-send feature (D8) the way §3 models the API: what new
   capabilities does an attacker gain from scheduling? (Consider: reservation griefing,
   cap probing, timing oracles.) Write the abuse cases and check
   [02-product-spec.md](02-product-spec.md)'s caps against them.
4. Design the appeal screen: what the player sees (reason code, conduct window, appeal
   box) and what they must not see (feature vectors, thresholds). Justify each redaction
   — every hidden field is detection surface an attacker would probe via appeals.
5. Compute the base-rate table from §5.4 for detector accuracies of 90/95/99/99.9% at bot
   prevalences of 0.1/1/5%. Find the accuracy at which auto-banning would be defensible.
   Notice you cannot ship a detector you can prove has that accuracy; conclude §8.

## 15. Definition of done

- [ ] `action_log`, `session`, `device`, `refresh_token`, `resource_flow`, `sanction`,
      `player_link` exist per [07-data-model.md](07-data-model.md); `action_log` and the
      audit rows are append-only at the DB grant level.
- [ ] The single logging hook covers every mutating route, auth event, and admin action
      (read and write); a route without a log row is unreachable in the route table.
- [ ] Lootless-linked, push-cap, and event-eligibility rules enforced in the engine and
      green in the exploit catalog ([16](16-testing-strategy.md) §11).
- [ ] All rate limits Redis-backed; the in-memory limiter class does not exist in v2 code.
- [ ] Email verification, refresh rotation with family revocation, change-password,
      logout-all live; token-reuse test green.
- [ ] IDOR sweep green across every object-id endpoint with cross-world ids.
- [ ] Nightly pipeline produces `bot_score` + review queue on a seeded synthetic world;
      the scripted account ranks first; declared sitting excluded.
- [ ] Sanction ladder implemented with evidence snapshots, appeals, and revocable
      prizes/badges; admin 2FA enforced; admin reads audited.
- [ ] Client bundle secret-grep gate green in CI; ToS with automation clause and sitting
      policy drafted and reviewed.

## 16. As-built notes (August 2026): exploits closed and invariants added in live v1

The three fix waves are the best available case study for this document: every item
below is a real vulnerability or integrity gap found in the running codebase, closed,
and pinned by a test. v2 reviewers should treat this list the way §5 treats the audit —
as a seed corpus of attacks that MUST stay closed.

### 16.1 Exploits closed at the rules level

| Exploit | Mechanism that closes it | Where |
|---|---|---|
| Self-attack resource shuttle (lossless, merchant-free self-loot bypassing the send cap) | `ATTACK` with `target.playerId === playerId` rejected at send time (`BAD_TARGET`) | `apps/server/src/services/commands.ts` |
| Shuttle via mid-flight capture (wave 1 captures, wave 2 "attacks" your own new village) | Attack bounces home without battle; `SYSTEM` report `kind: "attack-bounced"`; no loot, no support kill | `apps/server/src/workers/handlers.ts` |
| Lopsided-offer pushing (3000-for-1000 offers accepted by an accomplice — uncapped net transfer) | Accepted offers count their **net** imbalance against the same 24 h `DIRECT_SEND_DAILY_CAP` as direct sends ([14 §8.2](14-market-events-economy.md)) | `apps/server/src/services/market.ts` |
| Send-cap race across the sender's villages (two 90k sends passing a 100k cap in parallel) | Cap check-and-insert serialized by `FOR UPDATE` on the sender's `Player` row | `services/market.ts` |
| Conqueror steals the old owner's troops (support-stack ownership is *derived* via `supportFromVillage.playerId`, so captured villages' stationed-elsewhere support became recallable by the conqueror) | Capture deletes the captured village's support stationed elsewhere and cancels its in-flight `SUPPORT` commands | `workers/handlers.ts` |
| Offer-merchant overcommit (audit GAP §3.3) | Open offers reserve merchants at creation (`availableMerchants` counts them) | `services/market.ts` |
| Case-twin impersonation (`Bob` vs `bob`, `[TAG]` vs `[tag]` racing the app-level check) | DB functional unique indexes `("worldId", lower(name/tag))`, migration `ci_unique_names`; `P2002` mapped to friendly errors | `prisma/migrations/20260806120000_ci_unique_names` |
| Event-score farming via sprint-baseline gaps | `event.start` claim + baseline snapshot in one tx; `seedSprintBaselines` for mid-sprint joiners | `services/events.ts` |

### 16.2 New integrity invariants (the §4-table additions)

- **XFF rightmost-hop rule.** The socket-handshake rate limiter keys on the client IP;
  behind a proxy, `handshake.address` is the proxy (one bucket for the whole world) and
  the *leftmost* `X-Forwarded-For` entry is attacker-chosen — spoof a fresh IP per
  connect to bypass the limit, or a victim's IP to consume their bucket. The code
  honors XFF only when `TRUST_PROXY` is set, and takes the **rightmost** hop — the one
  appended by the proxy we trust (`apps/server/src/lib/socket.ts`). Any v2 limiter
  keyed on IP MUST follow this rule; it generalizes to every appending-proxy header.
- **Admin audit atomicity.** Admin audit rows commit in the **same transaction** as the
  action they record (`routes/admin.ts`) — with one deliberate exception:
  `create-event`, whose action commits its own writes and schedules Redis jobs, so its
  audit is still write-after (annotated in the route). The prior write-after shape
  everywhere else could apply an action and crash before auditing it — "audited is
  mandatory" (§9) means atomic, not
  eventual. Admin renames of players now also validate against `playerNameSchema`
  (3–20 chars, `[A-Za-z0-9_]` + single spaces), so the admin panel cannot mint names
  registration would reject; `adminResourceAdjustSchema` requires finite bounded
  integers (`Infinity` and floats were previously accepted into warehouse math;
  zod already rejected `NaN`).
- **Rate-limiter isolation, fail-open by design.** The HTTP rate limiter has its own
  Redis connection with `maxRetriesPerRequest: 1`, no offline queue, and
  `skipOnError: true` (`lib/redis.ts`, `app.ts`). Sharing BullMQ's mandatory
  `maxRetriesPerRequest: null` connection meant a Redis outage queued every limiter
  command forever — hanging every HTTP request *including `/health`*. Decision recorded:
  during a Redis outage the limiter admits traffic rather than killing the API; abuse
  during an outage window is accepted risk, an unavailable game is not. (This is the
  operational face of D3: Redis must never be load-bearing for availability.)
- **Account deletion leaves no levers.** Deletion removes the player's support
  stationed elsewhere *before* barbarianizing villages (derived ownership again),
  cancels in-flight `SUPPORT`, deletes dangling invites, promotes an alliance
  successor or disbands, anonymizes the row, and disconnects sockets in every world
  ([13 §8](13-alliances-and-social.md)).
- **Boot-time config honesty.** `PORT`/`WORLD_SPEED`/`WORLD_SIZE` fail fast on NaN, and
  the well-known dev JWT secrets refuse to boot outside
  `NODE_ENV=development/test`-with-localhost-DB (`lib/env.ts`) — the old guard only
  fired on exactly `NODE_ENV=production`, so a staging box sailed through with
  forgeable tokens.

### 16.3 The verification pattern that found the deepest bug

Wave 3 was produced by *adversarial review agents* instructed to disprove, not confirm,
the hardening claims — and the standard was live reproduction, not code reading. The
flagship find: `gameTx`'s deadlock retry was **dead code**. Prisma 6 wraps raw-SQL
failures as `P2010` with the Postgres code nested in `meta.code`; the retry matched
only top-level `P2034` — and since **every row lock in the codebase is raw
`SELECT … FOR UPDATE`**, exactly the statements that deadlock were never retried. The
fix unwraps `meta.code` (`40P01` deadlock, `40001` serialization failure) and was
verified against a live forced deadlock (`lib/prisma.ts`). Two lessons this document
adopts: (1) *a retry path that has never fired in a test is a claim, not a mechanism* —
error-classification code needs a test that produces the real error; (2) review agents
tasked to break a claim find what confirmation-shaped review misses. The v2 exploit
catalog ([16 §11](16-testing-strategy.md)) should be run in exactly that adversarial
posture.

---

*Next: [16-testing-strategy.md](16-testing-strategy.md) — the test program that pins all of it.*
