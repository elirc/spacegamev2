# 13 — Alliances and Social Systems

**Governs:** alliances, chat, the ops planner, moderation, sitting, vacation, profiles,
outbound integrations.
**Governed by:** [D4, D8, D9, D10, D11, D12](00-START-HERE.md#4-decision-register).
**Read first:** [02-product-spec.md](02-product-spec.md),
[08-timing-engine.md](08-timing-engine.md), [10-realtime-and-notifications.md](10-realtime-and-notifications.md).

---

## 1. What you will learn

- **Permission matrix** design: turning "officers can kick members" prose into an
  exhaustive action × role table that code, tests, and support docs all read from.
- **Principal vs actor**: when one human acts *as* another account (sitting), identity and
  authorization split in two, and every log line must carry both.
- Moderation as a product requirement, not a virtue: report/block/mute on all user-generated
  content is an **App Store review requirement** (Apple Guideline 1.2), and a launch blocker.
- **Time on Target (ToT)** coordination: how a shared landing time plus per-member travel
  math turns a spreadsheet ritual into a one-tap product feature.
- Secrecy modeling: deciding *who can see what* as a table, before writing any endpoint.
- Why first-party **read-only** integrations beat fighting third-party bots.

## 2. Context

Alliances are not a side feature: the domination endgame ([02 §3.2](02-product-spec.md)) is
won by an alliance, and the genre's retention curve is social — solo players quit when first
rimmed; alliance members log in for each other. v1 shipped a sound alliance core (cap,
roles, invites, chat, war room, support auto-expulsion) and this doc keeps those designs
where the audit found them sound. What v1 lacked — and what this doc adds — is the layer
above coordination (the **ops planner**, built on D8's scheduled sends) and the layer below
it (a real **moderation surface**; the v1 audit flagged unfiltered names and unmoderatable
world chat as GAPs — `../fabledocs/anticheat.md` §9).

Everything here rides existing spines: memberships and messages are Postgres rows (D10,
world-scoped); chat fan-out is invalidation-signal sockets on the Redis adapter (D12,
[10](10-realtime-and-notifications.md)); every social mutation lands in the `action_log`
(D11). Curriculum: module M5 ([18-build-order-and-curriculum.md](18-build-order-and-curriculum.md)).

## 3. The spec

### 3.1 Alliance model

Kept from v1, with constants as spec:

| Rule | Value |
|---|---|
| Member cap | **40** players, enforced under an `alliance` row lock (two officers accepting at 39/40 must not overshoot — v1's fix, kept) |
| Roles | `LEADER`, `OFFICER`, `MEMBER`; exactly one `LEADER` per alliance at all times |
| Tag / name | Tag 2–6 chars, unique per world case-insensitively; both MUST pass the name filter (§3.6) |
| Creation cooldown | One alliance creation per player per **7 days** |
| Invites and applications | Both live in `alliance_invite` with `kind ∈ {INVITE, APPLICATION}`; expire after **72 h**; joining deletes all of the player's pending rows |
| Rejoin cooldown | **24 h** after leaving or being kicked before joining or creating any alliance |
| Disband | The last member leaving disbands the alliance and deletes its invites and messages |
| Leadership | A `LEADER` with other members present MUST transfer leadership before leaving |

**Auto-expulsion of support** (kept from v1, sound): when a player leaves or is kicked,
every support stack they have garrisoned in alliance members' villages is expelled home as
system `RETURN` commands, host villages locked in sorted-id order (the canonical lock
discipline, [09-api-and-command-pipeline.md](09-api-and-command-pipeline.md)). Political
exits MUST NOT leave military tripwires behind.

### 3.2 The permission matrix

The full action table. Code MUST derive checks from this matrix (one function, one table —
not per-route ad-hoc conditionals), and this matrix is the test fixture.

| Action | LEADER | OFFICER | MEMBER |
|---|---|---|---|
| Edit alliance name/description | ✔ | ✔ | ✖ |
| Send invite | ✔ | ✔ | ✖ |
| Accept/decline application | ✔ | ✔ | ✖ |
| Kick `MEMBER` | ✔ | ✔ | ✖ |
| Kick `OFFICER` | ✔ | ✖ | ✖ |
| Kick `LEADER` | ✖ | ✖ | ✖ |
| Promote/demote (MEMBER↔OFFICER) | ✔ | ✖ | ✖ |
| Transfer leadership | ✔ | ✖ | ✖ |
| Post in alliance chat | ✔ | ✔ | ✔ |
| Delete a chat message (soft) | ✔ | ✔ | ✖ |
| View war room | ✔ | ✔ | ✔ |
| Toggle own `share_incoming_attacks` | ✔ | ✔ | ✔ |
| Create operation | ✔ | ✔ | ✖ |
| Add op co-coordinator | ✔ | op coordinators | ✖ |
| View op details | see §3.5 secrecy table | | |
| Manage webhooks (§3.10) | ✔ | ✔ | ✖ |
| Leave alliance | after transfer | ✔ | ✔ |

**Concept — permission matrix.** The transferable idea: enumerate *actions*, not endpoints.
Every row is a unit test; every ✖ is a 403 test. When a new action is added without a row
here, CI's coverage check on the matrix fixture fails — the matrix is the spec's
enforcement arm, same pattern as D14.

### 3.3 Alliance chat

- Messages are `alliance_message` rows; reads are cursor-paginated; deletes are soft
  (`deleted_at`) so moderation can review what was removed.
- Rate limit: **5 messages / 10 s** per player — in Redis (D12), not process memory (the v1
  limiter multiplied by instance count; audit §8.1).
- `@name` mentions push to the mentioned member only (v1's rule, kept: mention-only push;
  a busy chat MUST NOT buzz 40 phones). Push respects the block/mute state of §3.6.
- The socket event is an invalidation signal carrying the message id; clients refetch
  through the read path ([10](10-realtime-and-notifications.md)). Chat MUST NOT become a
  second gameplay transport.
- All chat bodies pass the content filter (§3.6) at write time.

### 3.4 War room

Kept from v1, with its privacy rule elevated to a MUST:

- Each member has `share_incoming_attacks` (default **on** in v2; opt-out). The war room
  lists every `MARCHING` attack targeting a sharing member's villages.
- Each row exposes: target village (name, coordinates, owner), attacker player name, and
  arrival time on the grid. **Troop composition MUST NOT appear, ever** — not in the API
  payload, not in the socket signal, not in webhooks. The defender's own richer view stays
  personal; sharing composition would make the war room a perfect-intel oracle.
- Scheduled sends appear only after launch ([02 §3.6](02-product-spec.md)); the war room
  learns nothing earlier than the defender does.
- War-room reads carry the watermark like every read path, and the client polls at 30 s as
  fallback (v1 cadence, kept).

### 3.5 The ops planner — flagship

**What it replaces.** Today an alliance op is a Discord spreadsheet: a coordinator picks a
Time on Target, hand-computes per-member launch times from village coordinates and unit
speeds, pastes rows into chat, and members set alarm clocks. Every step has a failure mode:
timezone math, stale troop counts, a member asleep at launch minus one minute, and zero
secrecy once the sheet leaks. The ops planner moves the whole ritual server-side, where
D4's grid and D8's scheduled sends make it exact.

**Data model** (domain tables — WHAT; the launches themselves live in each member's
`command` + `scheduled_event` rows per [08-timing-engine.md](08-timing-engine.md)):

| Table | Row meaning |
|---|---|
| `operation` | One op: `alliance_id`, name, `status`, `tot_slot` (the shared landing slot, 100 ms grid), created_by, secrecy fields |
| `operation_wave` | One wave of one op: `target_village_id`, `land_slot` (offset from ToT, on the grid), `role` label (`CLEAR`, `NOBLE`, `SUPPORT`, `FAKE`) |
| `operation_assignment` | One member's task in one wave: `player_id`, origin village, planned units, `status` |

**Lifecycle.**

```
DRAFT ──publish──► OPEN ──lock──► LOCKED ──ToT passes──► RESOLVED
  │                  │                                      (report card)
  └──cancel──────────┴──cancel──► CANCELED
```

Normative rules:

1. **Creation.** `OFFICER`+ MAY create an op: name, one or more waves, each wave a target
   village and a landing slot. All landing slots MUST lie within the world's
   `scheduled_horizon_hours` at publish time. Multi-target ops are the normal case (fakes
   on five villages, reals on one).
2. **Invitation.** Coordinators invite members to assignments. A member sees an op only
   once invited (secrecy table below).
3. **Personal launch times.** For each assignment, the server computes and displays *that
   member's* launch moment: `land_slot − travel(origin, target, slowest planned unit)`.
   Members never do timezone or travel math. Changing the planned unit mix recomputes
   live — using the same shared rules code the send screen previews with (R1 discipline:
   preview client-side, authority server-side).
4. **One-tap commitment.** Accepting an assignment converts it into a **scheduled send**
   (D8) with desired landing slot = the wave's slot. All of D8's rules apply unchanged:
   troops reserved at schedule time, counted against the origin village's cap of 5,
   cancelable before launch, invisible to the defender until launch. The ops planner adds
   *no new send mechanics* — it is a coordination skin over one primitive. If the member's
   village lacks the troops or free scheduled-send slots, the tap fails with the standard
   error taxonomy (D9) and the assignment stays `ACCEPTED`.
5. **Participation tracking.** Assignment status walks
   `INVITED → ACCEPTED → SCHEDULED → LAUNCHED → LANDED | MISSED | CANCELED`, updated by the
   command pipeline events, visible to coordinators as a live board. After ToT, the op's
   report card links each participant's battle reports (share-token mechanics,
   [02 §3.10](02-product-spec.md)). Flaking is visible; credit is attributable.
6. **Lock.** At `tot − 1 h` (configurable per op) the op auto-locks: waves and slots
   freeze; members can still cancel their own sends (their troops, their right — D8 rule 6)
   but the plan stops moving under them.

**Secrecy model** — who sees what:

| Viewer | Op exists | Targets + ToT | All waves & assignments | Own assignment | Participation board |
|---|---|---|---|---|---|
| Coordinators (creator + co-coordinators) | ✔ | ✔ | ✔ | ✔ | ✔ |
| Invited participant | ✔ | own wave's target + ToT only | ✖ | ✔ | own row only |
| `LEADER` (not on op) | ✔ (title, coordinator, ToT date) | ✖ | ✖ | — | ✖ |
| Other alliance members | ✖ | ✖ | ✖ | — | ✖ |
| Outside the alliance / defender | ✖ — nothing, through any endpoint, until individual launches occur | | | | |

Participants seeing only their own wave is deliberate: a leaked member account burns one
wave, not the op. The `LEADER` visibility row prevents ghost ops run behind leadership's
back without exposing the plan. These cells are IDOR tests in
[16-testing-strategy.md](16-testing-strategy.md) — every ✖ is an endpoint probe.

**Why this beats the spreadsheet** (say it in the app's marketing, too): no timezone math
(slots are absolute server time, rendered locally); no stale travel math (server computes
from real coordinates and real unit speeds); no alarm clocks (D8 launches while everyone
sleeps); no leaked sheet (secrecy table); no "did Bob actually send?" (participation board);
and slot-exact landings that a human with a browser refresh could never produce — legally,
because every mechanism is available to every player.

### 3.6 Moderation surface

**This section is a launch blocker.** App Store Guideline 1.2 requires, for apps with
user-generated content: a content filter, a report mechanism, a block mechanism, and
published contact for abuse. v1 had a 5-word substring filter on two call sites and no
report flow at all (audit §9.1–9.2). v2 ships the full surface:

**Report / block / mute — on every user and every message.**

| Verb | Actor | Effect |
|---|---|---|
| Report | any player, on any player, message, name, or profile | Creates a `moderation_report` row (reporter, subject, content snapshot, reason enum, context) feeding the queue |
| Block | any player, on any player | Blocker no longer sees the blocked player's chat messages anywhere; blocked player cannot mention them. Gameplay (attacks, trades) is unaffected — block is a social mute, not a shield. |
| Mute (staff) | moderator/admin | `muted_until` on the player: all chat posts rejected server-side; game actions unaffected |

- The report button MUST be reachable from every rendering of user content: world chat,
  alliance chat, profiles, map (names), reports containing names.
- Reported message content is **snapshotted into the report row** — a later edit or soft
  delete MUST NOT destroy evidence (same receipts principle as battle reports).
- **Moderation queue SLA: 24 h** from report to first human disposition (action or
  dismissal), measured as an SLO in [17-observability-and-operations.md](17-observability-and-operations.md).
  The queue lives in `apps/admin`; every disposition is an audited admin action (D11).

**Name filtering — closing v1's highest-visibility GAP.** The filter MUST run at write time
on: player names (register and world join), village renames, alliance tags and names, and
op names. Requirements: a maintained deny/allow-list library, Unicode NFKC normalization
plus confusable folding *before* matching (`𝐟𝐮𝐜𝐤` and `fvck` must hit; `Scunthorpe` must
not), and a re-scan job when the list updates that queues existing names for review rather
than auto-renaming. Names are the most visible strings in the game — map, rankings,
reports — which is exactly why v1's omission was a GAP.

**World-chat moderation tooling** (v1 had a `deleted_at` column no endpoint could set):
staff delete (soft, audited), per-player mute, per-world chat freeze (incident brake), and
IP/device context on every message via the `action_log` (D11) for ban-evasion clustering
([15-security-and-anticheat.md](15-security-and-anticheat.md)).

### 3.7 Account sitting

**Concept — principal vs actor.** Sitting is the genre's answer to sleep and vacations
that predates any of this spec: a trusted player operates your account while you're away.
Unformalized, it happens anyway — as password sharing, which destroys forensics (D11) and
enables every alt-account abuse. v2 formalizes it: the *principal* (owner) grants a scoped
*actor* (sitter); the actor logs in as **themselves** and switches into a sitting context.
Password sharing becomes a bannable offense because the legitimate path exists.

Rules:

| Rule | Value |
|---|---|
| Grant | `sitter_grant(owner_user_id, sitter_user_id, world_id, expires_at, revoked_at)`; both parties confirm; either revokes instantly |
| Concurrency | Max **1** active sitter per account per world; a user may sit at most **2** accounts per world |
| Duration | A grant lasts ≤ **72 h**, renewable; total sitting for one account ≤ **14 days per rolling 30** |
| Cooldown | After a grant ends, the same pair cannot re-grant for **24 h** |
| Logging | Every action while sitting records `user_id = owner`, `acted_by_user_id = sitter` in the `action_log` (D11). Both parties see the sitting log in-app. |

**Sitter permission scope** (server-enforced; the matrix pattern again):

| Action | Sitter |
|---|---|
| Build, train, settle economy | ✔ |
| Attack barbarian villages | ✔ |
| Attack players / send nobles / mint coins | ✖ |
| Support and recall between the sat account's own villages | ✔ |
| Support other players | ✖ |
| Schedule sends (D8) | ✔ vs barbarians and own-villages only, same restriction as above |
| Send/trade resources off the account | ✖ |
| Market offers within ratio rules | ✔ |
| Alliance: chat as the owner, change roles, leave/disband | ✖ (sitter chats as themselves) |
| Spend money, change email/password/settings, delete account | ✖ |

The ✖ rows are exactly the actions whose abuse the audit traced to account access: pushing
(§14's ledger treats sitter-linked accounts as one economy), noble sniping by proxy, and
social engineering. Sitting keeps a village alive; it MUST NOT wage its war.

### 3.8 Vacation mode

For absences longer than sitting covers. Designed so it cannot be a panic shield:

- **Activation delay: 24 h.** Requesting vacation arms it; it begins one full day later.
  An incoming noble train cannot be dodged by vanishing — the delay outlasts any attack's
  travel time worth panicking about.
- At activation: all in-flight commands resolve normally first (returns land, shipments
  arrive); scheduled sends and open market offers auto-cancel; the resolver then freezes
  the account — resource anchors stop (rate 0), queues pause, loyalty regen pauses.
- During vacation: villages cannot be attacked, scouted, or supported; the player cannot
  act at all. The map shows a vacation flag. The account is a photograph.
- Bounds: minimum **48 h**, maximum **14 days** per activation, **30 day** cooldown between
  activations, ≤ **60 days** per rolling year.
- Vacation and sitting are mutually exclusive; activating vacation revokes active grants.
- Worlds in `ENDGAME` phase MAY disable new vacation activations (world config) — the
  domination census must not be gamed by freezing villages.

### 3.9 Public profiles and world chat

- **Profiles** (kept from v1): name, points, village count, alliance, `rimmed_count`,
  badges ([14](14-market-events-economy.md)). Profile lookups MUST be scoped to the
  caller's world (v1 leaked cross-world reads — audit §10.1). Profiles carry the report
  button (§3.6).
- **World chat**: one public room per world, cursor-paginated, 5 msgs / 10 s Redis rate
  limit, filtered at write, moderatable per §3.6, fanned out as socket signals on the
  world room. World chat is the town square and the support funnel — assume every string
  in it will someday be a screenshot in an App Store review.

### 3.10 Read-only integrations (Discord et al.)

Alliances live on Discord; fighting that is unwinnable, and *joining* it — a bot that
accepts commands from Discord — would create a second, unauthenticated gameplay surface
(no idempotency keys, no rate limits, no device forensics: everything D9/D11 exist for).
The line v2 draws: **information flows out; intent never flows in.**

- `OFFICER`+ MAY register up to 3 outbound **webhooks** per alliance (Discord-compatible
  JSON): war-room events (new incoming on sharing members — arrival time and target only,
  never composition, same rule as §3.4), op lifecycle events (published/locked/resolved —
  respecting the op secrecy table: wave details are never posted, only title and ToT), and
  event/endgame announcements.
- Deliveries are signed (HMAC over body + timestamp), batched, and rate-limited per
  alliance; failing endpoints back off and auto-disable after 24 h of failures.
- A member MAY export their own assignments and timers as a personal **ICS calendar feed**
  (read-only, token-authenticated, revocable).
- There is no inbound API. A request to "let the bot schedule the op from Discord" is a
  request to delete §3.5's secrecy table and D9's intake discipline; the answer is no.

## 4. Design notes

**Why cap 40, roles fixed.** The cap keeps the domination endgame contested (at 60% share,
a 40-player alliance must actually fight for it) and keeps the social graph human-scale.
Custom role editors (rejected alternative) turn the permission matrix into user-generated
configuration — unbounded test surface, support tickets, and privilege-escalation bugs; three
fixed roles cover the genre's real org charts. v1 shipped exactly this and no player asked
for more roles; they asked for *ops tooling*.

**Why the ops planner is a skin over D8, not a mechanic.** The rejected alternative — ops
as their own send type with server-fired "op launches" — would duplicate the reservation,
cancellation, and visibility rules and inevitably fork from them. Building on the scheduled
send means every property proved in [08](08-timing-engine.md)/[09](09-api-and-command-pipeline.md)
(reservation atomicity, cap enforcement, defender-visibility timing) is inherited, and the
op UI could be deleted without touching game rules. Features that are *views over
primitives* stay cheap forever; features that are *new primitives* never do.

**Why sitting is scoped instead of full-access.** The genre's classic sitting scandal is
the sitter who nobles a village to their own alliance or empties the warehouse on the way
out. The scope table makes the interesting abuses structurally impossible instead of
socially discouraged, and the dual-identity log makes the rest attributable. Rejected:
owner-configurable sitter permissions — same argument as custom roles; a fixed scope is
testable and explainable in support tickets.

**Why moderation got a whole section of budget.** v1 treated moderation as polish and
launched with an unmoderatable public chat and unfiltered names — the audit called both
GAPs, and Apple would have called them rejection reasons. The cost asymmetry is stark: the
full surface here is days of work; a featured slur screenshot is permanent. This is the
teachable pattern: *moderation debt compounds faster than tech debt because its interest is
paid in players and store standing.*

**v1 comparison.** Kept: cap 40, three roles, 72 h invites, 24 h rejoin cooldown, 7-day
creation cooldown, disband-on-last-leave, support auto-expulsion, mention-only pushes,
war room arrival-times-only. New: permission matrix as fixture, ops planner, full
moderation surface, sitting, vacation, webhooks, world-scoped profile reads, Redis-backed
chat limits (D12). *The August 2026 fix waves upgraded live v1 substantially — full
mobile management UI, membership-change socket events, leader succession on account
deletion, case-insensitive tag uniqueness at the DB — see §8 for the as-built record;
several v2 requirements above now have working reference implementations.*

## 5. Common mistakes

- **Authorization in the client.** Hiding the kick button from members is UX; the server
  matrix check is security. Every ✖ cell needs a 403 test, not a hidden button.
- **Filtering some name fields and not others.** v1 filtered alliance names but not player
  or village names — the attacker uses whichever field you forgot. Filter at a single
  choke point through which *all* name writes pass.
- **Leaking through secondary surfaces.** Composition kept out of the war room but present
  in the webhook payload, or op details readable via a generic `GET /operations/:id` with
  no secrecy check — secrecy tables must be enforced per *data element*, not per screen.
- **Logging the actor as the principal.** If a sitter's actions log as the owner, forensics
  (D11) are poisoned exactly when you need them. Two columns, always.
- **Making chat a gameplay transport.** The moment a socket chat message can trigger a
  game mutation, the entire intake discipline (D9) is bypassed. Server→client only, forever.
- **Vacation without the delay.** Instant vacation is a dodge button that deletes the
  consequence spine ([02 §3.1](02-product-spec.md)). The 24 h delay *is* the feature.
- **Building inbound Discord commands "just for convenience."** See §3.10 — it reopens
  every intake guarantee. Convenience flows out; intent flows in through one door.

## 6. Exercises

1. Implement the permission matrix as a pure function
   `can(role, action): boolean` driven by a table literal, and generate its test suite
   *from the same table*. Now add a new action without a row and make CI fail.
2. Compute, by hand, launch times for a 3-member op: ToT slot `T`, targets at distances
   9.4, 17.2, and 30.0 tiles, forces of (AXE+LIGHT_CAV), (LIGHT_CAV only), and
   (NOBLE train) respectively, world `speed 1`, `unit_speed 1`. Use the unit table in
   [02 §3.4](02-product-spec.md). Which member launches first? By how much?
3. Write the IDOR probe list for the op secrecy table (§3.5): every viewer × every cell
   marked ✖, as concrete HTTP requests and expected error codes (D9 taxonomy).
4. Red-team sitting: with the scope table as written, find the worst thing a malicious
   sitter can still do in 72 h. (There is one — economic sabotage via legal builds and
   wasted training.) Propose the smallest rule that bounds it, and its cost to honest sitters.
5. Design the moderation queue's triage view: which fields from `moderation_report` does a
   moderator need to act in under 60 s per item, and which SLA metrics does
   [17-observability-and-operations.md](17-observability-and-operations.md) need from it?

## 7. Definition of done

- [ ] Permission matrix implemented as a single table-driven check; matrix fixture test
      green; every ✖ covered by a 403 integration test.
- [ ] Alliance lifecycle (create → invite → apply → accept → kick → leave → disband) passes
      the M5 integration suite, including the 39/40 double-accept race and support
      auto-expulsion.
- [ ] Ops planner end-to-end: create → invite → accept → one-tap schedule → launch → land →
      report card, exercised in a test world; secrecy probes (exercise 3) all green.
- [ ] Report/block/mute reachable from every content surface in the client; moderation
      queue live in `apps/admin` with SLA clock; name filter active on all four name
      surfaces with normalization tests (confusables, spacing, leetspeak).
- [ ] Sitting and vacation state machines integration-tested, including the
      activation-delay attack dodge attempt and the dual-identity `action_log` rows.
- [ ] One webhook delivered to a real Discord channel from a test alliance, with signature
      verification documented; payload audit confirms no composition or wave data leaks.

## 8. As-built notes (August 2026): the live v1 alliance layer, post-fix-waves

Three fix waves landed on the running v1 codebase this month. This section records what
the alliance/social layer *actually does now* — both because several v2 requirements
above gained working reference implementations, and because the bugs fixed are precisely
the failure classes §5 warns about.

**The full lifecycle is now reachable from the client.** v1's server always had the
routes; the mobile app finally has the management UI (`apps/mobile/app/(game)/
alliance.tsx`): applications inbox with accept/decline (officers + leaders),
invite-by-name, kick, promote/demote, transfer leadership, and leave with confirmation.
Both invites and applications ride `AllianceInvite` rows expiring after 72 h
(`INVITE_EXPIRY_HOURS`); joining deletes all of the player's pending rows; kick and
leave both stamp `allianceJoinCooldownUntil` (+24 h, `REJOIN_COOLDOWN_HOURS`); creation
honors the 7-day `CREATE_COOLDOWN_DAYS`. The 39/40 double-accept race is closed by a
`SELECT … FOR UPDATE` on the alliance row in `joinAlliance`
(`apps/server/src/routes/alliances.ts`) — v1's fix, kept, exactly as §3.1 requires.

**Membership changes now push to live sockets — and ordering matters.** Two events were
added and are handled by the mobile client (`apps/mobile/src/socket/index.ts`):

| Event | Emitted when | The subtlety |
|---|---|---|
| `alliance:kicked` | to the kicked player's **player room**, plus an Expo push ("Removed from alliance") | The subtlety is that the kicked player needs a player-room-addressed event *at all*: the `alliance:member-left` broadcast goes to the alliance room, which they leave the moment `refreshAllianceRoom` runs, so no room broadcast can ever inform them (the emit-before-removal ordering in the route is defensive, not load-bearing — `player:<id>` membership is untouched by the room refresh). Pre-fix, a kicked player's open app rendered a frozen alliance UI (its polls 403'd silently) until an unrelated `/me` refetch. |
| `alliance:role-changed` | to the whole alliance room after promote/demote/transfer | Without it, the promoted player kept their old role-gated UI, and after a transfer the *old* leader kept leader controls until a refetch. |

The transferable rule: when a mutation *removes* someone from the room that would have
told them about it, they need a personally-addressed event — a room broadcast can never
reach the person the mutation just evicted, no matter how you order it. This is a
live-code instance of §5's "leaking through secondary surfaces," inverted — here the
risk was *losing* the notification, not leaking it.

**Account deletion now settles its politics.** `DELETE /account`
(`apps/server/src/routes/misc.ts`) walks every player of the user, in one `gameTx`:

1. **Ghost-support deletion, ordered before barbarianization.** Support-stack ownership
   is *derived* (`supportFromVillage.playerId`), so the player's stacks garrisoned
   elsewhere MUST be deleted while `playerId` is still set — afterwards the filter
   matches nothing and the stacks sit in allies' villages forever as unrecallable ghost
   defense. In-flight `SUPPORT` commands are cancelled (they would recreate the stacks
   on arrival); attacks/returns resolve normally and disband at the barbarian home.
2. **Succession or disband.** A departing `LEADER` with members remaining promotes a
   successor — officers first, then highest points, player-id as the deterministic
   tiebreak; a sole member's alliance is disbanded (invites, messages, row deleted).
   The v2 rule "exactly one LEADER per alliance at all times" (§3.1) is thus enforced
   on the deletion path too, which the original code forgot.
3. **Cleanup that stops dangling state**: the player's pending `AllianceInvite` rows
   are deleted, the player row is anonymized, and live sockets are disconnected in
   **every** world (`disconnectPlayerSockets`) so the handshake's ban check takes
   effect immediately.

**Tag uniqueness is now the database's job.** Migration `ci_unique_names` adds
functional unique indexes `("worldId", lower("tag"))` on `Alliance` (and
`("worldId", lower("name"))` on `Player`). The route's `mode: "insensitive"` pre-check
runs outside the insert's serialization point, so two concurrent creates of `[TAG]` and
`[tag]` could both commit — visual impersonation, the exact GAP §3.6's filter aims at
from the other side. `P2002` on a target containing `tag` maps to `TAG_TAKEN`. Lesson
for §5's list: *a read-then-write uniqueness check is a race; only a constraint is a
guarantee* — the same "constraint parity" rule as [18 §4.3](18-build-order-and-curriculum.md).

**Post-commit job scheduling is fail-soft.** Kick/leave expulsion `RETURN` commands are
created in the transaction but their BullMQ jobs are scheduled after commit; a Redis
failure there logs (`expel scheduling failed; reconcile will recover`) instead of
returning a 500 for a kick that *did* commit. The reconcile sweep resolves the overdue
command within ~60 s. v2's equivalent is R5's outbox — but the interim rule stands: a
post-commit side-effect failure must never masquerade as a failed mutation.

**Still open in v1** (and unchanged as v2 requirements): the chat rate limit is
in-process (`makeRateLimiter(5, 10_000)` in `routes/alliances.ts` — the ×N-instances
bug §3.3 bans; D12 stands), the war room caps at the soonest 100 incoming rows (a
triage view, not an archive), and there is no moderation queue, sitting, vacation, or
webhook surface — those remain v2 net-new.
