# Warband — PM Onboarding Guide & Complete Feature Reference

Welcome to the team. This doc gets you from zero to "can run a roadmap
conversation without asking what a noble is." Part 1 is the game and product in
plain language. Part 2 is the complete feature inventory — every system that
exists in the shipped app, what it does, and its known limitations. Part 3 is
where the product is going and what to read next.

Companion docs: `fabledocs/` is the v1 as-built architecture + anti-cheat
audit; `fabledocs2/` is the normative spec pack for the v2 rebuild. This doc is
the product-side view of what's live *today*.

---

## Part 1 — What is Warband?

### The elevator pitch

Warband is a **server-authoritative, real-time strategy game for mobile** in
the lineage of Tribal Wars: thousands of players share one persistent world
map, build villages, raise armies, form alliances, and take each other's
villages. Everything happens in real time — a building takes minutes to hours
of wall-clock time, an army marches for real minutes across the map, and the
game keeps moving while you sleep. The core loop is *check in, queue things,
coordinate with your alliance, come back later*.

### Why "server-authoritative" matters to a PM

Every number that matters — resources, troops, timers, battle outcomes — is
computed and stored on the server. The mobile app is a *view* onto the server;
it never computes an outcome. This is our anti-cheat foundation and our
biggest product constraint: features must be expressible as server rules, and
client "snappiness" is achieved by rendering server timestamps, not by
trusting the phone's clock. When engineering says "the client can't decide
that," this is why.

### The core loop (a player's day)

1. **Economy** — your village's Timber Camp / Clay Pit / Iron Mine produce
   resources continuously (even offline). Warehouse caps storage; Farm caps
   population.
2. **Build** — spend resources to queue building upgrades (2 queue slots free,
   4 for premium — the entitlement hook exists, nothing sells premium yet).
3. **Train** — Barracks produces 6 unit types over real time.
4. **Fight** — send attacks/scouts at neighbors or barbarian (NPC) villages,
   loot resources, read battle reports.
5. **Socialize** — alliance chat, world chat, coordinate defense in the war
   room.
6. **Conquer** — late game: mint gold coins, train Nobles, knock a village's
   loyalty to zero, and take it. Losing your last village "rims" you (respawn
   at the map edge).

Session cadence is a handful of short check-ins per day. Push notifications
(attacks incoming, events finishing) are the re-engagement lever, with
batching/throttling so a 100-attack wave doesn't fire 100 pushes.

### The strategic layer

- **Alliances** are the real game. Roles (Leader/Officer/Member), invites and
  applications, chat, and a shared **war room** showing incoming attacks on
  members who opt in. Wars are won by coordination, not by any single player.
- **Multiple worlds** run in parallel, each a fully isolated game instance
  (separate map, players, rankings). Players can join several and switch
  between them. Admins create worlds and set speed (a 2× world runs all
  timers twice as fast).
- **Auto-rotating public events** (48h competitions with resource prizes and
  permanent winner badges) give every world a recurring reason to log in.

### What "winning" looks like

There is no formal end-of-world condition yet (v2 spec territory). Today the
goals are the rankings (player and alliance leaderboards), event wins/badges,
and territorial dominance through conquest.

### Monetization state

**Nothing is monetized yet.** The only premium hook in the code is build-queue
slots (2 free → 4 premium) behind `User.premiumUntil`, which no flow ever
sets. Treat monetization as a greenfield PM problem with one design decision
already made: premium is convenience (queue depth), not power (no buying
troops/resources) — consistent with the genre's expectations.

### Player protections & fairness (product rules already enforced)

- **Beginner protection**: no PvP either direction for 72h or until 500
  points, whichever comes first. Fresh protection after joining a new world
  and after being rimmed.
- **Anti-pushing**: market trades capped at 3:1 value ratio so a big account
  can't just gift resources to a friend (direct sends are still unrestricted —
  a known, documented hole; see Part 2 §7).
- **Luck** (±15%) keeps battles from being perfectly calculable.
- **Rate limits & moderation**: chat profanity filter (crude v1 denylist),
  per-player chat rate limits, admin message deletion, audited admin actions.

### The tech in one paragraph (for roadmap conversations)

pnpm/Turborepo monorepo. **Server**: Node/Fastify API + Postgres (Prisma) as
the source of truth + Redis/BullMQ where every game timer is a delayed job +
Socket.io pushing "something changed" events to clients. **Mobile**: Expo /
React Native, 6-tab app; data flows over REST with sockets used purely as
cache-invalidation hints, so the app degrades gracefully to polling. **Shared
package**: all game constants, formulas, and the deterministic combat engine
live in one TypeScript package imported by both sides — rebalancing is a
config diff, and formula snapshots are locked by tests. 57 server + 44 shared
tests run against real Postgres/Redis. There is no CI pipeline yet and no
mobile test suite — both are open engineering asks a PM should know about.

---

## Part 2 — Complete feature inventory

Legend: each feature lists what it does, key rules, and ⚠ known gaps/debt a
PM should track. Numbers in *(italics)* are tunable config in
`packages/shared` — changing them is a one-line diff plus a snapshot-test
update.

### 1. Accounts & auth

- **Register / login** — email + password (argon2 hashing). Registration
  spawns your first village in the newest open world (or a chosen world).
  Rate-limited; hardened against email-enumeration timing.
- **Sessions** — 15-min access tokens + 30-day refresh tokens with rotation:
  each refresh token can be redeemed exactly once; logout (single session or
  "everywhere") revokes server-side.
- **Account deletion** — app-store compliance: villages become barbarian,
  every player row anonymized across all worlds, user banned/scrambled, live
  sockets dropped, tokens revoked.
- **Push token registration** for Expo notifications.
- ⚠ No email verification, no password reset/change flow (needs an email
  provider — unowned product area).

### 2. Villages & economy

- **10 building types**: Headquarters (build speed), Timber/Clay/Iron
  (production), Farm (population cap), Warehouse (storage cap), Barracks
  (units), Wall (defense), Market (trading), Academy (conquest). Levels gated
  by requirement chains; costs/times/points follow shared exponential
  formulas *(snapshot-tested levels 1–25)*.
- **Lazy resource settlement** — production is computed on demand from
  timestamps; no tick loop. Warehouse overflow is destroyed (and reported
  when it eats a trade delivery).
- **Build queue** — 2 slots free / 4 premium. Cancel refunds 90%; in-progress
  items keep their clock; later same-type items re-price.
- **Village rename**; points recompute on every change and drive rankings.
- ⚠ Buildings consume no population (troops only) — flagged SPEC-GAP.

### 3. Military & combat

- **6 units**: Spear (anti-cav defense), Sword (anti-inf defense), Axe (cheap
  attack), Scout (intel, no combat power), Light Cavalry (fast raider), Noble
  (conquest). Unlocked by Barracks level *(1/3/5/7/10/15)*; training respects
  Farm capacity and noble caps.
- **Commands**: ATTACK / SUPPORT / SCOUT with real travel time (slowest unit
  sets pace, world speed multiplies). Cancel within a grace window; support
  can be recalled; armies returning to a village you lost are destroyed.
- **Combat engine** (deterministic, shared, 20 spec tests): power ratio,
  winner losses on a `(1/r)^1.5` curve, Wall multiplier + flat bonus, ±15%
  luck, defense weighted by the attacker's infantry/cavalry mix. Loot =
  min(carry capacity, available), split across resources.
- **Support stacking** — defenders host allied troops with per-origin
  attribution; supporters get their own loss reports; all support is expelled
  on capture.
- **Scouting** produces intel reports (resources, buildings, troops).
- **Beginner protection** blocks PvP both ways (72h / 500 pts).

### 4. Conquest (late game)

- **Gold coins** minted per village *(28k/30k/25k resources)* raise your
  living-noble cap; Academy *(HQ 20 + Barracks 15)* gates Noble training.
- Winning noble attacks roll **loyalty hits** *(20–35)*; at ≤0 loyalty the
  village changes owner (loyalty resets to 25, regenerates +1/hr × speed to
  100). Captured villages keep their build queue, lose their training queue.
- **Rimming** — lose your last village and you respawn at the world edge with
  fresh protection; `rimmedCount` is tracked and public on profiles.

### 5. Map, reports, rankings, news

- **Map** — windowed queries around a coordinate; pannable grid client-side
  with tile inspect → prefilled attack/support/scout.
- **Reports** — 7 types (battle, scout, support, trade, system, tutorial,
  event results); cursor-paginated, read-tracking; kept forever ("auditable
  forever" — ⚠ unbounded growth, archival unowned).
- **Rankings** — player and alliance leaderboards, world-scoped, DB-side
  aggregation, paginated.
- **News** — admin broadcast cards rendered in-app.

### 6. Alliances (the social core)

- Directory, create *(1 per player per 7 days)*, tag/name/description.
- **Roles**: Leader / Officer / Member; promote, demote, kick, leave; empty
  alliances auto-delete; 24h re-join cooldown after leaving.
- **Invites AND applications** (both directions), with accept/decline and
  expiry.
- **Alliance chat** — profanity-filtered, rate-limited, officer deletion,
  @mention pushes.
- **War room** — shared feed of incoming attacks on members who opted in
  (`share attacks` toggle); realtime + push. This is the flagship
  coordination feature.

### 7. Trading & market

- **Merchants** come from Market level *(2 per level, 1,000 carry, 6
  min/tile)* and are a real logistics resource: busy merchants can't carry
  new trades, and open offers reserve them up front.
- **Direct sends** to any player village (capacity-limited).
- **Offer market** — post escrowed offers (goods leave your warehouse
  immediately), browse world-wide, accept ships both legs simultaneously;
  cancel refunds. *(3:1 max value ratio; 10 open offers/village max.)*
- Shipments march, deliver, and walk home before merchants free up; arrival
  reports include anything destroyed by the receiver's warehouse cap.
- ⚠ Direct sends have no anti-pushing ratio (documented HOLE — a big account
  can feed a small one). ⚠ Conquest transfers open-offer escrow to the new
  owner (documented as loot-like semantics, revisit-able).

### 8. Multi-world

- Worlds are fully isolated instances: separate players, villages, alliances,
  chat, events, rankings. OPEN / CLOSED / ARCHIVED lifecycle.
- Players **join** any open world (fresh village + protection) and **switch**
  active context; the app re-derives everything, sockets reconnect into the
  right world's rooms.
- Admin-created with configurable **speed** and size. ⚠ No world capacity
  cap beyond map space; no end-of-world condition.

### 9. Public events & competition

- **Three rotating types**, one always scheduled or running per open world
  *(48h duration, 60-min lead)*: **Loot Race** (most resources looted),
  **Barb Hunt** (most barbarian villages beaten), **Points Sprint** (most
  points gained from a baseline snapshot).
- Prize pool *(20k×3 resources)* split 50/30/20 across the top 3, delivered
  to the winner's first village; the winner earns a **permanent badge**.
  Results reported + pushed to every ranked participant. Payouts are atomic
  (a crash cannot eat the prizes).
- Live standings in-app (top 10 + your own score); admins can hand-schedule
  custom events.
- ⚠ Event-score farming between consenting accounts is a documented HOLE
  (e.g. feeding barb wins).

### 10. World chat & public profiles

- **World chat** — per-world public room; profanity filter, 5 msgs/10s,
  admin deletion (audited), realtime + 30s polling fallback.
- **Public profiles** — name, points, village count, alliance, rimmed count,
  badges. Privacy-tested: no resources, coordinates beyond what the map
  shows, or account data.

### 11. Tutorial / FTUE

- 5-step auto-advancing checklist (upgrade Timber → queue Warehouse → train
  5 Spears → scout a barbarian → raid it) with auto-claimed rewards, a "rich
  barbarians near you" map ping, and a protection explainer. Never blocks or
  breaks gameplay; step state on the player row.
- ⚠ This is the entire FTUE — no interactive overlay, no D1/D7 retention
  instrumentation of any kind (see §14).

### 12. Admin & moderation

Admin-only endpoints (role on the user row, every action audit-logged): ban,
rename player/village/alliance, inspect village, adjust resources, create
world, change world status/speed, schedule events, broadcast news, delete
world-chat messages.
⚠ No moderation UI — admins use the API directly. No report-a-player flow.

### 13. Realtime & notifications

- **Sockets**: rooms per player / alliance / world; ~18 event types
  (build/train completions, resource syncs, incoming/resolved commands,
  village attacked/lost, new reports, alliance membership + chat + war room,
  world chat). Server → client only; the client can't send gameplay via
  socket at all. Handshake rate-limited, 5 sockets/player cap.
- **Push** (Expo): batched (250ms) and throttled (30s per player+title);
  used for attacks, mentions, event results.
- Clients treat socket events as *hints* and refetch over REST — dead sockets
  degrade to 30s polling for chat and pull-to-refresh elsewhere.

### 14. Mobile app (Expo / React Native)

Six tabs — **Village** (overview, tutorial checklist, queues), **Map**,
**Reports**, **Alliance** (directory/chat/war room; world chat when
allianceless), **Compete** (events + rankings), **Profile** (stats, badges,
coin minting, world join/switch, share-attacks, logout, delete account) —
plus buildings, barracks, rally point, and market screens. Persistent chrome:
live-ticking resource bar and a red incoming-attack banner. Secure token
storage, single-flight refresh, jittered reconnect refetch.
⚠ **Zero mobile tests.** ⚠ **Zero analytics/telemetry** — no events, no
funnels, no crash reporting. Any data-informed PM work needs instrumentation
first; this is likely your highest-leverage early ask.
⚠ Server features with no UI yet: cancel command, recall support, news feed,
village rename.

### 15. Platform & operations (PM-relevant summary)

- Every timer is a Redis job with a three-layer recovery net; Postgres is
  truth, so a Redis wipe self-heals. Battle resolution is race-tested at
  1,000-attack waves (bench script included).
- Deploy story: single Node process (API + workers), Docker only for
  Postgres/Redis. ⚠ No CI, no staging environment, no crash/error
  aggregation, in-memory rate limiters assume one server instance (Redis-
  backed global limiter is the exception). Horizontal scale is a v2 topic.
- Security posture is documented honestly in `fabledocs/anticheat.md`: the
  economy/combat core is fabrication-proof and race-tested, with enumerated
  open HOLEs (resource pushing via direct sends, self-attack shuttling,
  event farming, botting) and GAPs (no email verification, predictable RNG,
  no forensic logging) — all consciously deferred to v2.

---

## Part 3 — Orientation for your first weeks

### The product's current life stage

Feature-complete v1 of a genre-proven loop, pre-launch, pre-monetization,
pre-analytics. The codebase just went through a 10-area audit + hardening
wave (see the latest commits). The team has also written a full v2 rebuild
spec (`fabledocs2/`) with a frank v1 postmortem — read `01-v1-postmortem.md`
early; it tells you where engineering believes the bodies are buried.

### Open product questions nobody owns yet (pick your battles)

1. **Instrumentation** — no analytics at all; you cannot measure retention,
   funnel, or economy health today.
2. **Monetization design** — premium hook exists, store integration doesn't.
3. **FTUE depth** — 5-step checklist vs. the genre's notoriously steep ramp.
4. **End-of-world / seasons** — worlds currently run forever.
5. **Moderation tooling** — API-only admin, no player reporting.
6. **Live-ops cadence** — events rotate automatically, but there's no
   content calendar, no A/B capability, no featured tuning.
7. **v2 scope negotiation** — the rebuild spec is ambitious; sequencing it
   against launching v1 is the big strategic call.

### Vocabulary cheat sheet

| Term | Meaning |
|---|---|
| Barbarian village | NPC village; safe farming target, capturable |
| Rimming | Losing your last village → respawn at map edge ("the rim") |
| Noble | Conquest unit; lowers loyalty on winning attacks |
| Loyalty | Village capture meter (100 → 0 = captured) |
| Coins | Minted per-village currency raising your noble cap |
| Support | Defensive troops stationed in someone else's village |
| War room | Alliance-shared incoming-attack feed |
| World speed | Global multiplier on all timers for a world |
| Escrow | Offered trade goods held out of your warehouse while listed |
| Pushing | Illegitimate resource funneling between accounts |
| SPEC-GAP / HOLE | Code-comment taxonomy: chosen-not-specified values / known exploits |

### Suggested first-week reading order

1. This doc (done!)
2. `fabledocs2/01-v1-postmortem.md` — engineering's honest self-assessment
3. `fabledocs/anticheat.md` — the threat model and what's consciously unfixed
4. `fabledocs2/02-product-spec.md` — the v2 product vision to pressure-test
5. Play the game: `docker compose up -d`, `pnpm install`, `pnpm dev`, two
   accounts on two simulators, attack yourself. Nothing replaces feeling the
   timers.
