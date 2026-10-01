# 11 — Mobile Client

**Governs:** the Expo app: structure, state, networking, time, rendering discipline.
**Governed by:** [D1, D8, D9, D13](00-START-HERE.md#4-decision-register), R1 ([03 §7](03-architecture-overview.md)).
**Siblings:** [10-realtime-and-notifications.md](10-realtime-and-notifications.md) (the signals this app consumes), [12-world-map.md](12-world-map.md) (the map screen, split out), [06-protocol-and-contracts.md](06-protocol-and-contracts.md) (contracts and error taxonomy). Curriculum module M4 ([18-build-order-and-curriculum.md](18-build-order-and-curriculum.md)).

---

## 1. What you will learn

- **State ownership**: why "who owns this piece of state" is the first question
  of client architecture, and what happens when two stores answer it.
- **Offset estimation**: rendering someone else's clock — the minimum-RTT
  sampling idea at the core of NTP, applied in 40 lines.
- **The React commit path** as a budget: why 30 ticking timers can cost either
  one JS tick per second or an unusable app, and nothing in between.
- **Idempotent networking**: retries that cannot double-fire, built from a key
  and a rule about when to mint it.
- **Honest optimism**: a decision procedure for when optimistic UI is a feature
  and when it is a lie.

## 2. Context

The client is a hostile-environment renderer (constraint 1): it holds no
authority, computes nothing binding, and treats its own device clock as
untrusted (R1, D13). Its job is to display server truth quickly, collect
intent, and never disagree with the server about a number.

Decisions in force: D1 (Expo RN, New Architecture), D9 (typed contracts,
idempotency keys, closed error taxonomy), D8 (scheduled sends get first-class
UX), D13 (clock sync, off-commit-path timers, no time-critical optimism).
Platform-neutral logic — the clock module, the query-key vocabulary,
session/offline logic — lives in `packages/client-core`, which imports no React
([03 §5](03-architecture-overview.md)).

v1's client got the big shapes right and this doc keeps them: TanStack Query as
the single owner of server state, query keys as the invalidation vocabulary,
single-flight token refresh, narrow jittered reconnect refetch, tokens in
`expo-secure-store`, cache cleared on logout so accounts never see each other's
data. What v1 got wrong: countdowns compared server timestamps against
`Date.now()` (device wall time — D13's target; live v1 patched this in
2026-08 with Date-header skew estimation, §6.3 — a stopgap, not the design),
every ticking timer re-rendered its component once per second,
resume-from-background had no protocol, and mutations carried no idempotency
keys. [01-v1-postmortem.md](01-v1-postmortem.md) has the itemized list; the
2026-08 fix waves also closed several client gaps this doc now records in
place (alliance management UI §3, tap routing §3.1, interpolation rule §4,
reset ordering §4).

## 3. App structure and screen inventory

Expo Router, file-based, two groups: `(auth)` for the unauthenticated stack and
`(game)` for the tabbed game shell. The `(game)` layout renders the persistent
chrome — resource bar, incoming-attack banner — above the tab navigator.

v1's inventory, upgraded (new-in-v2 rows marked):

| Route | Screen | Server state (query keys) | Live elements |
|---|---|---|---|
| `(auth)/login` | Login | — | — |
| `(auth)/register` | Register + world pick | `["worlds"]` | — |
| `(game)/index` | Village overview | `["village", active]`, `["villages"]`, `["commands", active]` | build/train/command timers, resource bar |
| `(game)/village/buildings` | Construction | `["village", id]`, `["buildOptions", id]` | queue timers |
| `(game)/village/barracks` | Recruitment | `["village", id]`, `["trainOptions", id]` | batch timers |
| `(game)/village/rally` | Send / **schedule** troops (D8) | `["village", id]`, `["mapChunk", …]` target lookup | travel preview, landing-slot picker |
| `(game)/village/market` | Market | `["market", id]`, `["marketOffers"]` | shipment timers |
| `(game)/commands` | **Command center (new)** — all in-flight and scheduled sends, cancel | `["commands"]`, `["villages"]` | every command timer |
| `(game)/map` | World map | `["mapChunk", cx, cy]` | [12-world-map.md](12-world-map.md) |
| `(game)/reports/index` | Reports (infinite list) | `["reports"]` | — |
| `(game)/reports/[id]` | Report detail | `["report", id]` | — |
| `(game)/alliance` | Alliance, war room, ops planner | `["alliance", id]`, `["allianceMessages", id]`, `["warRoom", id]`, `["ops", id]` | incoming-attack timers |
| `(game)/compete` | Events, rankings, world chat | `["events"]`, `["rankings", type]`, `["worldChat"]` | event countdown |
| `(game)/profile` | Profile, worlds, settings | `["me"]`, `["worlds"]` | — |

The rally screen is where D8 becomes UX: alongside "send now," a landing-slot
picker snapped to the 100 ms grid (D4) lets the player choose *when the attack
lands*; the server answers with the computed launch time, both render as server
timestamps, and the command center lists scheduled sends with their reserved
troops and a cancel action.

> **v1 status (2026-08).** Live v1's client caught up on several of these
> rows before the rebuild: the alliance screen is now a full management
> surface — applications inbox with accept/decline (officers + leaders),
> invite-by-name, kick/promote/demote/transfer-leadership, leave with a
> confirm (`apps/mobile/app/(game)/alliance.tsx`), with client-side
> validation matching the server's Zod schemas so rejects are previews, not
> surprises. Report detail renders SUPPORT/CONQUEST/TRADE payloads and the
> defender-side "you were scouted" report (by/origin/target). Two rally
> lessons carry into v2 verbatim: hidden-tab screens stay mounted, so
> prefills (map "Attack", report "Attack again") MUST re-apply on *focus* —
> `useState` initializers run once — and the unit picker filters by mission
> kind (no nobles outside attacks, scouts-only for SCOUT), mirroring server
> rules so the error path is for race conditions, not normal use.

### 3.1 Notification tap routing

Push taps deep-link; [10 §7](10-realtime-and-notifications.md) owns the
payload contract (`{ screen, reportId?, villageId? }`). The client half,
live in v1 (`apps/mobile/app/(game)/_layout.tsx`) and kept:

- One `route(response)` handler serves both delivery paths: the
  foreground/background listener
  (`addNotificationResponseReceivedListener`) *and* cold start
  (`getLastNotificationResponseAsync` — the app was launched by the tap).
  The two overlap on cold start; dedupe by
  `notification.request.identifier` or the report screen opens twice.
- Routing is a closed switch over `screen`: `"report"` → report detail
  (`reportId`), `"reports"` → inbox, `"alliance"` → alliance tab,
  `"village"` → set the active village (`villageId`), then home. Unknown
  screens no-op — an old bundle must ignore payloads from a newer server
  (§13).
- Registration is best-effort and passes the EAS `projectId` explicitly
  (`getExpoPushTokenAsync({ projectId })` — dev-client/EAS builds cannot
  infer it; Expo Go can). A denied permission or a failed upload logs and
  moves on; push is an accelerant, never a dependency (§9 of the realtime
  doc owns that promise).

## 4. The three state layers

Strict ownership. Every piece of state has exactly one home; the review
question for any new state is "which row?"

| Layer | Owns | MUST NOT hold |
|---|---|---|
| **TanStack Query** | ALL server state — every fact the server could restate | — |
| **Zustand** | session presence (in-memory token mirror), active village id, UI ephemera (open sheet, map bookmarks, draft form state) | anything the server knows |
| **expo-secure-store** | access + refresh tokens, device id | anything readable by other apps' standards — nothing else goes here |

The moment server data is copied into Zustand there are two sources of truth
and one of them is stale; the rule is mechanical so the review is mechanical.

**The one-interpolation rule.** Resources are the only server quantity the
client animates between refetches, and exactly one function may do the math.
v1's version (`apps/mobile/src/lib/resources.ts`, `interpolateResources`):
`stored + rate × hours` since the server sync, floored, capped at warehouse
capacity — precisely what the server settles to. Every surface that *shows
or compares* amounts imports it: the resource bar AND build/train
affordability checks. v1 shipped the bug this rule prevents: buttons
compared costs against the raw fetched snapshot while the bar interpolated,
so a build the bar said you could afford sat disabled (or bounced with
`INSUFFICIENT_RESOURCES` a refetch later). In v2 the shared math is `peek`
in `client-core`; the rule is the same — one function, imported everywhere,
fed by `serverNow()`.

**Reset ordering on world switch / join.** The game store (active village
id, rally prefills) resets **only after the mutation succeeds**; then the
query cache clears; then the socket reconnects (a fresh handshake re-derives
player/world/alliance rooms). v1 learned the ordering both ways: resetting
before the request let the layout's adopt-a-village effect re-adopt a
village from the *old* world's still-warm cache, and a failed switch left
the player with an emptied store for a world they never left. The adopt
effect is also the standing self-repair for a dangling `activeVillageId`
(world switch, village conquered): whenever the fetched village list no
longer contains the active id, adopt the first village in the list.

**The query-key vocabulary** is the shared language of this doc and
[10 §4](10-realtime-and-notifications.md). It lives in `packages/client-core`
as constructor functions (`keys.village(id)`, `keys.reports()`, …); both the
hooks and the socket handler import the same constants. A query-key literal
written outside `client-core` MUST fail lint.

| Key | Data | `staleTime` | Poll fallback |
|---|---|---|---|
| `["me"]` | account + active player | 30 s | — |
| `["villages"]` | village list summaries | 15 s | — |
| `["village", id]` | full village view | 10 s | 60 s |
| `["buildOptions", id]` / `["trainOptions", id]` | costed options | 10 s | — |
| `["commands", villageId?]` | in-flight + scheduled commands | 10 s | 60 s |
| `["reports"]` / `["report", id]` | report list / detail | 60 s / ∞ (immutable) | — |
| `["warRoom", allianceId]` | shared incoming attacks | 15 s | 30 s |
| `["alliance", id]` / `["allianceMessages", id]` / `["ops", id]` | alliance surface | 30 s | — |
| `["market", villageId]` / `["marketOffers"]` | market | 15 s | 30 s |
| `["events"]` / `["rankings", type]` / `["worldChat"]` | compete tab | 60 s | 60 s |
| `["mapChunk", cx, cy]` | map chunk | 60 s | — ([12 §5](12-world-map.md)) |
| `["worlds"]` / `["profile", playerId]` | directory / public profile | 5 min | — |

Poll fallbacks exist because sockets are best-effort
([10 §9](10-realtime-and-notifications.md)); they are the correctness backstop,
deliberately slow because the socket normally wins.

## 5. The API client

### 5.1 Typed fetch

The client speaks only through a typed wrapper generated from
`packages/protocol` contracts (D9): route paths, request/response Zod schemas,
and error codes come from one registry. A hand-typed URL string in a screen
fails review; a response is parsed (not cast) so contract drift surfaces as a
loud client error in development, not a silent `undefined` in production.

The server base URL has exactly one home (v1: `src/api/config.ts`, 2026-08 —
before that the REST client and the socket module resolved their own
fallbacks and could point at *different hosts* in dev, a bug that presents as
"sockets are broken" and is really configuration drift).

### 5.2 Single-flight token refresh (kept from v1)

- One in-flight refresh promise, module-scoped. A screen firing six queries
  into an expired token triggers exactly one `POST /auth/refresh`; the other
  five await the same promise.
- On refresh success: swap tokens, replay the original request once.
- Only a refresh answered `401/403` ends the session (logout, cache clear,
  socket teardown). Network failure, `429`, and `5xx` keep the tokens and
  surface the error — v1's rule, kept verbatim: transient trouble must never
  log a player out.
- Refresh-token rotation and reuse detection are server-side
  ([15-security-and-anticheat.md](15-security-and-anticheat.md)); the client's
  obligation is to store the newest pair atomically before resolving the
  promise.

### 5.3 Idempotency keys

Per D9, every mutating request carries `Idempotency-Key`.

- The key is minted **when the user commits the intent** — the tap on "Send,"
  not the render of the button, not the network attempt.
- Every retry of that intent — automatic backoff, tap on a retry toast —
  MUST reuse the SAME key. The server's dedupe makes the double-tap and the
  ambiguous-timeout retry harmless.
- A new user decision (edits the form, sends again deliberately) MUST mint a
  new key. Key lifetime is the pending mutation; keys are not persisted across
  app restarts — after a restart the client refetches and *sees* whether the
  command exists, which is the correct source of truth anyway.

### 5.4 Retry and backoff policy

| Error class | Examples | Retry | Backoff | Key |
|---|---|---|---|---|
| Network / timeout | fetch reject, no response | auto, ≤ 3 | 1 s, 2 s, 4 s + full jitter | same key |
| `401` | expired access token | refresh once (§5.2), replay once | — | same key |
| `429` | rate limited | reads: after `Retry-After`; mutations: no auto-retry — surface with a retry affordance | per header | same key |
| `5xx` | server fault | reads ≤ 3; mutations ≤ 2 (safe: idempotent) | 2 s, 4 s + jitter | same key |
| `4xx` taxonomy codes | `INSUFFICIENT_RESOURCES`, `QUEUE_FULL`, `BAD_TARGET`, … | never — these are answers, not failures | — | new intent ⇒ new key |
| Protocol mismatch | version gate (§13) | never — upgrade flow | — | — |

## 6. The clock: rendering someone else's time (D13)

This is the heart of the client. The server clock is the only clock (R1);
everything below exists so the client can *display* that clock without owning
one.

### 6.1 Why device wall time is banned

Users skew device clocks — sometimes to cheat timer games, sometimes by
accident. The OS steps the clock on NTP corrections. Travel and DST changes
reshuffle the display layer and tempt local-time arithmetic. v1 compared server
timestamps against `Date.now()` and was silently wrong by whatever the device
was wrong by: a phone 90 s fast showed every build finishing 90 s early, then
"hanging" at 0:00. None of these failure modes exist for a **monotonic clock**
(elapsed time since boot/app start — unsettable, never steps backward) plus a
measured **offset** to server time.

Rule: `Date.now()` / `new Date()` MUST NOT appear in any countdown,
scheduling, or comparison computation. A lint wall bans it in timer and
client-core modules (same enforcement style as the dependency wall,
[03 §5](03-architecture-overview.md)). Formatting an absolute server timestamp
for display ("arrives 03:14") MAY use the device *timezone*; it MUST NOT use
the device *clock* for arithmetic.

### 6.2 The sync exchange

The clock module lives in `packages/client-core` and exports `serverNow()`,
`isSynced()`, and an offset-change subscription. Sampling is HTTP — the socket
carries no inbound messages ([10 §3](10-realtime-and-notifications.md)):

1. `t0 = mono()` (monotonic ms). `GET /time` → `{ serverTime }` (ms since
   epoch, per 00 §7 conventions). `t1 = mono()`.
2. `rtt = t1 − t0`. Assume symmetric halves:
   **`offset = serverTime − (t0 + rtt / 2)`**, so
   `serverNow() = mono() + offset`.
3. Samples with `rtt > 1500 ms` are discarded unless no valid sample exists.
4. Keep a ring of the last **8** samples. The active offset is the sample with
   **minimum RTT** — this is offset estimation as NTP does it: queuing delay
   only ever *inflates* RTT, and the asymmetry error is bounded by `rtt / 2`,
   so the fastest sample is the most truthful. The 8-sample ring at 60 s
   cadence gives an ~8-minute horizon, so a one-off Wi-Fi hiccup ages out
   naturally.
5. Cadence: sample immediately on socket connect, on every app foreground
   (§7), and every 60 s while active. Never in background.
6. A new active offset applies atomically; timers re-derive on their next
   tick. An offset step > 900 ms SHOULD emit telemetry
   ([17-observability-and-operations.md](17-observability-and-operations.md))
   — it means a network anomaly or a mid-session device clock event.

Error budget: mobile RTTs of 60–300 ms bound the offset error well under
±150 ms. The UI renders whole seconds; the 100 ms grid (D4) is displayed as
slot labels (e.g. "lands 21:30:00.4"), which the error budget comfortably
supports. And because the server is the referee regardless (R1), a bad offset
can only ever mis-*display* — it can never change an outcome.

`isSynced()` is false until one valid sample exists; countdowns MUST NOT render
before that (skeleton state, §7).

### 6.3 The v1 interim: Date-header skew (2026-08)

Live v1 retrofitted a lighter version of §6.2, worth knowing because it runs
today (`apps/mobile/src/api/clock.ts`) and because it demonstrates the same
NTP idea on a zero-cost transport: every REST response's standard HTTP
`Date` header is a free server-time sample, noted by the API client on every
call. Each sample is corrected by `+rtt/2` (the header is stamped at
response generation, roughly mid-round-trip — uncompensated, a slow request
reads as skew and every countdown lurches); samples with `rtt > 5 s` are
discarded outright (a stalled request says nothing about the clock); and a
sample noticeably slower than the best RTT seen in a 5-minute window is
rejected as latency, not skew — the min-RTT preference of §6.2, windowed so
a network change (Wi-Fi → cellular) can't pin an unreachable minimum. The
`Date` header has 1 s resolution, so a ±3 s deadband snaps small skew to
zero rather than jittering healthy clocks. `serverNow() = Date.now() + skew`
feeds every countdown and the §4 resource interpolation.

What it lacks — and why §6.2 supersedes it: the base is still the *settable*
device wall clock (an NTP step or user fidget mid-session shifts every
timer until the next sample), 1 s header resolution against a 100 ms grid,
and no `isSynced()` gate. The monotonic base plus the min-RTT ring keeps
the sampling insight and removes all three.

## 7. Resume from background

iOS suspends the process; the monotonic clock MAY pause during suspension, so a
resumed app knows neither the time nor how long it slept. Therefore: **force a
clock resync BEFORE rendering any timer.** The exact state machine:

| State | Entered when | Timers | Data | Exits |
|---|---|---|---|---|
| `ACTIVE` | sync complete | live | live | app backgrounds → `BACKGROUND` |
| `BACKGROUND` | AppState leaves `active`; record `lastServerNow = serverNow()` | — (suspended) | — | app foregrounds → `RESUMING_CLOCK` |
| `RESUMING_CLOCK` | foreground; issue `GET /time` immediately | **frozen** at last text, subdued style; `onComplete` MUST NOT fire | cached, marked stale | sample ok → `RESUMING_STATE`; no response in 3 s → `DEGRADED` |
| `RESUMING_STATE` | compute `gap = serverTime − lastServerNow` | live (fresh offset) | `gap > 60 s` → full resync; else `/sync?since=lastWm` delta ([10 §5](10-realtime-and-notifications.md)) | refetch settled → `ACTIVE` |
| `DEGRADED` | `/time` unreachable | frozen, marked approximate | read-only banner (§11) | retry with backoff → `RESUMING_CLOCK` |

The background gap is measured in *server* time (two server readings), never in
device time — the device may have crossed a DST boundary, an NTP step, or a
user fidget while asleep. Frozen-not-ticking during `RESUMING_CLOCK` is
deliberate: a timer ticking on a stale offset can visibly jump backward when
the fresh offset lands, which reads as the game lying.

## 8. Countdown rendering

A village overview shows up to ~30 live timers. The budget: **all countdowns in
the app together cost one JS-thread tick per second, and zero React commits.**

### 8.1 The spec

- One shared 1 Hz clock for the whole app: a single driver updates a Reanimated
  shared value `serverNowSec` once per second, aligned to the *server* second
  boundary so every timer in view flips in unison. That update is the one JS
  tick.
- Each `<Countdown resolveAt={n} />` renders once on mount. Its text is a
  Reanimated `useDerivedValue` of `formatDuration(resolveAt − serverNowSec)`
  bound to a `ReText`-style text node (or Skia text) — the per-second string
  update happens **on the UI thread, off the React commit path**. React is not
  involved after mount; the component is memoized on `resolveAt`
  (**memoization**: same input, skip the work).
- Zero-crossing: the derived value flips the display to a "finishing…" state
  and fires `runOnJS` once to schedule a completion check. The authoritative
  completion is the socket signal ([10 §4](10-realtime-and-notifications.md));
  the timer-zero refetch (after a 500 ms grace) is only the fallback for a lost
  signal. The card MUST NOT show the completed state from the timer alone.
- Accessibility: countdown nodes expose an `accessibilityLabel` updated at
  ≥ 60 s granularity ("finishes in 5 minutes") and MUST NOT announce every
  tick.

### 8.2 The forbidden pattern, explained for the learner

Per-timer `setInterval` + `setState` is banned, and here is the cascade it
causes: each `setState` schedules a React re-render; the component's element
tree is rebuilt and **reconciled** (diffed against the previous tree); parents
re-render children; 30 timers means 30 commits per second — each allocating
element trees for the garbage collector — arriving *staggered* because 30
independent intervals drift apart, so the JS thread never goes idle and every
frame risks contention with gestures and navigation. The visible symptom is a
village screen that stutters while doing nothing. v1's single-interval
`useSyncExternalStore` design ("one timer, many subscribers") had the right
instinct and still re-rendered every subscribed component every second; v2
keeps the single tick and moves the text off the commit path entirely.

Testable sentence: with 30 timers on screen, a 10 s React Profiler capture
records zero commits and the JS thread shows one ~1 ms tick per second.

## 9. Optimistic UI policy

**Optimistic UI is BANNED for anything time-critical.** A send, a scheduled
send, a build, a train order shows a *pending* state until the server confirms
with the authoritative `resolve_at`. The reason is D13's core stance: the only
number worth showing for a timed action is the server's, and inventing one —
even for 300 ms — teaches the player that timers are approximate, which in a
100 ms-grid game (D4) is the exact opposite of the product.

| Action | Optimistic? | Why |
|---|---|---|
| Send / schedule command | **No** — pending until `resolve_at` returns | landing slot is the gameplay |
| Queue build / train, mint coin | **No** | server computes cost, duration, queue position |
| Market: send, offer, accept | **No** | escrow and merchant math are server truth |
| Mark report read | Yes — but write BOTH caches: the list entry and `["report", id]` (v1 lesson: marking read from the list left the cached detail unread) | cosmetic, idempotent, invisible to others |
| Toggle share-attacks / notification prefs | Yes | reversible preference |
| Chat message | Pending bubble ("sending…"), confirm on response | visible to others → must not fake confirmation |
| Map bookmark | Yes | client-local state (§4) |

Decision rule (use it for every new mutation): optimistic is allowed iff
(a) failure is invisible to other players, (b) no server-computed number is
displayed as a consequence, and (c) rollback is a single cache write. All three
or nothing.

## 10. Previews and the production canary

The client imports `packages/rules` for previews only
([03 §3](03-architecture-overview.md)): travel-time preview in the rally form,
the what-if battle simulator, cost/duration listings. Rules for rules:

- Every preview is labeled an **estimate** in the UI. Same code as authority
  (D7 purity makes that literal), never the same call site — the server's
  number always overwrites.
- **The canary:** a sampled fraction of production clients (~1%) recompute the
  preview for commands they actually sent and compare against the server's
  authoritative `resolve_at` and battle outcomes, reporting divergence as
  telemetry. Any divergence beyond display rounding is a **P0**: it means
  client and server are running different rules (OTA/protocol skew) or purity
  has broken (D7) — both are trust-destroying bugs that this canary catches
  before players do. Wiring: [16-testing-strategy.md](16-testing-strategy.md),
  [17-observability-and-operations.md](17-observability-and-operations.md).

## 11. Offline and degraded UX

- Offline (or `DEGRADED`, §7) the app is a **read-only cache view**: cached
  screens render with a "last updated HH:MM" stamp and an offline banner;
  every mutation affordance is disabled, visibly.
- **Commands never queue offline.** Not "not yet" — never, and the trap is
  worth spelling out: a queued command would be validated against stale world
  state, launch at a surprise moment when connectivity returns (minutes of
  drift in a game where 100 ms is a mechanic), and turn the client into a
  little scheduler asserting things about time — R1's spirit forbids exactly
  that. The user-facing rule is honest and simple: no connection, no orders.
- Reconnection follows the resume machine (§7) and the resync protocol
  ([10 §5](10-realtime-and-notifications.md)).

## 12. Error UX

The protocol error taxonomy (D9, [06-protocol-and-contracts.md](06-protocol-and-contracts.md))
maps to user-facing behavior in one table; screens MUST NOT invent per-call
error handling:

| Taxonomy class | Example codes | UX |
|---|---|---|
| Validation | `VALIDATION` | inline field error; no toast |
| Insufficient state | `INSUFFICIENT_RESOURCES`, `QUEUE_FULL`, `NO_MERCHANTS` | contextual card showing the deficit (amount short, slots busy) |
| Conflict / stale | `STALE_STATE`, `CONFLICT`, `ALREADY_RESOLVED` | auto-refetch affected keys + brief toast "That changed — updated" |
| Denied | `BAD_TARGET`, `PROTECTED`, `FORBIDDEN` | dialog with the rule stated plainly |
| Rate limited | `RATE_LIMITED` | cooldown affordance with countdown (server-timed) |
| Auth | `UNAUTHORIZED` | silent refresh path (§5.2); logout only on genuine rejection |
| Availability | `MAINTENANCE`, network | blocking maintenance screen / offline banner (§11) |
| Unknown | `INTERNAL` | generic apology + retry (same idempotency key) |

## 13. OTA updates and the protocol gate

- **EAS Update** ships JS-only changes over the air; anything touching native
  modules ships through store review with a new `runtimeVersion`. OTA is for
  fixes and rules-package updates, not for smuggling native changes.
- **The protocol gate:** before *applying* a downloaded OTA bundle — and on
  every cold start — the client compares its embedded protocol version range
  against the server's advertised version (`GET /meta`,
  [06-protocol-and-contracts.md](06-protocol-and-contracts.md)). A cached
  bundle outside the server's supported range MUST NOT activate; the client
  keeps the current bundle or shows the store-update screen. This is the OTA
  half of why protocol versioning exists (00 §8 glossary) — an old cached
  bundle waking up weeks later must not speak a dead dialect at the server.
- A client whose *running* version falls out of range receives the taxonomy's
  upgrade error and shows a blocking upgrade screen.

## 14. Performance and accessibility baselines

| Budget | Target |
|---|---|
| Cold start → interactive village screen (mid-tier Android, release) | ≤ 2.5 s |
| Warm resume → interactive (incl. §7 resync) | ≤ 1.5 s |
| Tab/screen transition | ≤ 250 ms |
| Reports list | virtualized (FlashList-class); 60 fps scroll; item render ≤ 4 ms |
| Countdown cost | §8: one JS tick/s, zero commits |
| Steady-state memory (excluding map, [12 §9](12-world-map.md)) | ≤ 250 MB |

Accessibility baseline (MUST): font scaling to 1.3× without truncating timers
or resource figures (tabular numerals, minimum-width containers); touch targets
≥ 44×44 pt; contrast ≥ 4.5:1; every interactive element labeled; urgency never
signaled by color alone (icon + text accompany the red timer); reduced-motion
honored (disable pulse animations); countdown announcement policy per §8.1.

## 15. Design notes

**Why TanStack Query owns everything server-side.** The alternative — copying
responses into a store — is how clients drift into stale caches with bespoke
invalidation. Query's cache *is* the client database; the socket layer speaks
its key vocabulary ([10 §4](10-realtime-and-notifications.md)); staleness,
refetching, and garbage collection come from configuration instead of code.
Rejected: Redux/RTK-Query (a second idiom for the same job), rolling our own
cache (v1 considered it; the invalidation vocabulary is the part you cannot
buy back later).

**Why the clock module is in `client-core`, not the app.** It has no React in
it, it needs unit tests with fake transports, and the admin panel wants the
same offset math. Purity of placement mirrors D7's purity of rules.

**Why frozen timers on resume instead of best-effort ticking.** v1 ticked
immediately on stale data and users watched timers jump. A 300–800 ms freeze
with a subdued style reads as "checking…" and never lies. Same judgment as the
optimism ban (§9): a brief honest gap beats a smooth fiction.

**v1 → v2 in one table.**

| Concern | v1 | v2 |
|---|---|---|
| Countdown time base | `Date.now()` raw; since 2026-08 Date-header skew + rtt/2 (§6.3) | monotonic + min-RTT offset (§6) |
| Timer rendering | 1 shared interval, re-render per subscriber per second | 1 shared tick, UI-thread text, zero commits (§8) |
| Resume | none (queries refetched on focus, timers ticked stale) | §7 state machine, resync-before-render |
| Mutations | no idempotency; double-tap = double order | per-intent keys (§5.3) |
| Reconnect refetch | narrow curated set + jitter (good) | kept, subsumed by watermark resync ([10 §5](10-realtime-and-notifications.md)) |
| Token refresh | single-flight (good) | kept verbatim |
| Resource display | one interpolation function shared by bar + affordability (2026-08) | same rule via `client-core` `peek` (§4) |
| Alliance management | full UI since 2026-08 (§3) | kept, plus ops planner |
| Notification taps | closed-switch deep-link router (2026-08, §3.1) | kept verbatim |
| Scheduled sends | n/a | rally slot picker + command center (D8) |

## 16. Common mistakes

- **Copying a query result into Zustand** "so it's easier to reach." Now two
  stores disagree and the bug report says "my resources flickered."
- **Minting the idempotency key per attempt.** That is a fancy way of having
  no key: the retry after an ambiguous timeout double-fires. Key per *intent*
  (§5.3).
- **`Date.now()` sneaking in** through a helper or a date library's default.
  The lint wall (§6.1) exists because this is the single most-relapsed rule in
  timer clients.
- **Rendering timers before the first clock sample** — the number is wrong by
  the device's skew for exactly one paint, and users screenshot that paint.
- **Optimistically completing a build at timer-zero.** The timer is display;
  the socket/refetch is truth. At zero you know the server *is about to*
  resolve it (within lag SLO, [08-timing-engine.md](08-timing-engine.md)) —
  not that it has.
- **Retrying 429s automatically on mutations.** The server said slow down; a
  retry loop says speed up. Surface it.
- **Per-screen error handling.** Fifteen bespoke toasts later, the taxonomy
  is decoration. One mapping table (§12), imported everywhere.
- **Letting a deferred callback outlive its owner.** v1's jittered reconnect
  refetch was a `setTimeout` that survived `disconnectSocket()` — after a
  logout or account switch it fired invalidations against a cleared cache.
  Every timer/subscription created by a module with a teardown path is
  cleared in that teardown, no exceptions; the resume state machine (§7) is
  where such stragglers otherwise hide.

## 17. Exercises

1. Implement the clock module in `client-core` with an injectable transport.
   Unit-test: skewed device clock (±hours), asymmetric RTT, a sample burst
   with one fast outlier — assert the min-RTT sample wins and error stays
   ≤ rtt/2.
2. Set your device clock 10 minutes fast and run v1's client against a local
   server. Document every wrong display. Then run the v2 clock module and
   verify indifference.
3. Build the countdown stack (driver, derived value, ReText). Put 30 on
   screen; capture 10 s in the React Profiler and the Hermes sampling
   profiler. Deliverable: zero commits, one tick/s. Then implement the
   forbidden per-timer version and measure the difference — keep the numbers
   for the next person who asks why.
4. Write the resume state machine as a pure reducer in `client-core` with
   simulated AppState/network events; property-test that no path renders a
   ticking timer before a fresh clock sample.
5. Kill the network mid-mutation (after send, before response). Retry with the
   same key; verify the server deduped. Retry with a fresh key; verify the
   double-order — now you have seen the bug the rule prevents.
6. Add a "cancel scheduled send" flow to the command center: pending state,
   taxonomy-mapped errors, no optimism. Review it against §9's decision rule.

## 18. Definition of done

- [ ] Query-key vocabulary lives in `client-core`; lint fails on key literals
      elsewhere; socket handlers and hooks import the same constants.
- [ ] Clock module merged with the §17.1 test suite; `Date.now()` lint wall
      active in timer/client-core modules.
- [ ] Countdown stack meets the §8 budget on a mid-tier device, verified by
      the profiler capture checked into the perf log.
- [ ] Resume state machine implemented; the airplane-mode/resume matrix
      (background 10 s / 5 min, clock skewed / not) passes manual QA script.
- [ ] Idempotency keys on every mutation; dedupe verified against the server's
      D9 implementation.
- [ ] Optimism decision table enforced in review; no time-critical mutation
      renders a client-invented number.
- [ ] Error taxonomy mapping is one module; all screens route through it.
- [ ] Protocol gate blocks a deliberately stale OTA bundle in a staging test.
- [ ] Accessibility baseline audited on both platforms at 1.3× font scale.
