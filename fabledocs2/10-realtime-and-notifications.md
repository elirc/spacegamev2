# 10 — Realtime and Notifications

**Governs:** the socket layer, the resync protocol, the push pipeline, live timer surfaces.
**Governed by:** [D3, D4, D8, D9, D11, D12, D13](00-START-HERE.md#4-decision-register), R0/R1 ([03 §4, §7](03-architecture-overview.md)).
**Siblings:** [08-timing-engine.md](08-timing-engine.md) (what fires the signals), [11-mobile-client.md](11-mobile-client.md) (what consumes them), [06-protocol-and-contracts.md](06-protocol-and-contracts.md) (where the schemas live). Curriculum module M4 ([18-build-order-and-curriculum.md](18-build-order-and-curriculum.md)).

---

## 1. What you will learn

- **Pub/sub fan-out**: how one emit reaches sockets on any instance, and why a
  socket server without a shared adapter is a single-instance system wearing a
  cluster costume.
- **Cache invalidation as a protocol**: designing realtime traffic so a dropped
  message costs freshness, never correctness.
- **Watermarks**: turning "what did I miss?" into a single integer comparison.
- **Best-effort delivery honesty**: what phones actually promise (very little),
  and how to design game UX that survives that truth instead of denying it.
- **Throttling and batching** at the edge where your system meets a third-party
  quota (Expo/APNs/FCM).

## 2. Context

This doc specifies everything that moves server → client outside the request
path: the Socket.IO layer, the reconnect/resync protocol, push notifications,
and lock-screen live timers. It sits downstream of the resolver
([08-timing-engine.md](08-timing-engine.md)): resolution transactions commit,
then drain their side-effect buffers into this layer. Nothing here is ever part
of a transaction, and nothing here is ever authoritative — the read path is
(03 §8).

Decisions in force: D12 (Redis adapter from day one, no in-process cross-request
state — R0), D13 (the client renders server timestamps only), D4 (the 100 ms
grid the client displays), D8 (scheduled sends are the mechanic that makes
best-effort delivery survivable), D9 (every payload is a Zod schema in
`packages/protocol`), D11 (push-token changes are action-logged).

v1's realtime design was right in shape and wrong in reach: invalidation-signal
sockets, a per-`(player, title)` push throttle, and a 250 ms batch buffer were
all good ideas implemented in process memory on a single instance
([01-v1-postmortem.md](01-v1-postmortem.md) catalogs the damage). v2 keeps the
shapes and moves every piece of state to Redis.

## 3. The socket layer

### 3.1 Transport and topology

- The server MUST run Socket.IO with `@socket.io/redis-adapter` on every
  instance, in every environment including development (D12). The adapter is
  **pub/sub fan-out**: each instance publishes emits to Redis channels and
  subscribes to them, so `io.to(room)` reaches sockets held by *any* instance.
  Without it, `emitToPlayer` reaches only sockets that happen to be connected to
  the emitting process — v1 shipped exactly that, which made ban enforcement on
  live sockets partial and would have made every gameplay signal a coin flip
  behind a load balancer.
- Direction is **server → client only. The server MUST register zero inbound
  message handlers.** No `socket.on(...)` for any client-emitted event, ever —
  including "harmless" pings. This is v1's best realtime rule, kept verbatim:
  the socket is not a gameplay surface, so it cannot be abused as one, needs no
  per-message validation, no rate limiting, no idempotency, and no entry in the
  threat model beyond the handshake. Anything the client wants to say goes
  through the REST surface with auth, Zod parsing, and idempotency keys (D9).
  Clock-sync sampling is HTTP for the same reason
  ([11 §6](11-mobile-client.md)).
- Transport: WebSocket only (`transports: ["websocket"]`); polling fallback
  disabled. CORS restricted to known origins in production.

### 3.2 Handshake

The handshake is the socket's entire inbound attack surface, so it is specified
exactly:

1. Client connects with `auth: { token }` — a standard access JWT.
2. Server verifies signature and expiry. Failure → reject `"unauthorized"`.
3. Server loads the user row (`banned_at`, `last_world_id`). Missing or banned
   → reject `"unauthorized"`. The JWT's claims are never trusted for
   authorization; the DB row is (v1 rule, kept).
4. Server resolves the active player for `last_world_id`. No player → reject
   `"no_player"`.
5. `socket.data = { userId, playerId, allianceId, worldId }`.
6. Socket joins rooms: `player:<playerId>`, `alliance:<allianceId>` (members
   only), `world:<worldId>`.
7. Server emits `hello { v, serverTime, wm }` to the new socket — a freshness
   anchor: the client learns the current watermark (§5) and gets a coarse
   server-time reading (the precise clock sample is the client's HTTP exchange,
   [11 §6](11-mobile-client.md)).

Post-handshake, the server MUST re-validate each connected socket every 5
minutes: re-read `banned_at` and player existence; disconnect on failure; if
`alliance_id` drifted from `socket.data`, fix the rooms. v1 authenticated
sockets once, forever — a socket outlived bans on other instances
(`../fabledocs/anticheat.md` §7.3).

> **v1 status (2026-08, `apps/server/src/lib/socket.ts`).** Live v1's
> handshake now matches the shape above: one DB query (user + players, the
> same active-player ordering as the REST preHandler, so sockets can never
> join a different world's rooms than the API serves), a per-IP rate limit
> (each accepted handshake costs DB queries), and a 5-sockets-per-player
> cap. The rate-limit key, when behind a proxy (`TRUST_PROXY`), is the
> **rightmost** `X-Forwarded-For` hop: standard proxies APPEND the peer
> they saw, so the leftmost value is attacker-chosen — spoof a fresh IP per
> connect to bypass the limit, or a victim's IP to consume their bucket.
> Only the last hop, added by the proxy you trust, is trustworthy. The
> 5-minute re-validation remains v2-only.

### 3.3 Emit helpers

`emitToPlayer(playerId, event, payload)`, `emitToAlliance(allianceId, …)`,
`emitToWorld(worldId, …)` are the only emit surface. They MUST be callable from
both `api` and `resolver` deployables (each runs a Socket.IO server or an
adapter-connected emitter — the resolver has no HTTP clients but MUST still be
able to publish; `@socket.io/redis-emitter` or an equivalent adapter-backed
emitter satisfies this). Emits happen only in post-commit side-effect drains
(03 §8): an emit for a rolled-back transaction is a bug class this ordering
makes impossible.

## 4. The event catalog

**The invalidation principle.** Socket payloads are *invalidation signals, not
state*. A payload carries identifiers — never resource amounts, never troop
counts, never timestamps the UI would render as truth. The client's response to
every event is the same: invalidate the named TanStack Query keys and refetch
through the read path.

The argument, in full, because it governs every row below:

1. **Delivery is best-effort.** Sockets drop events during disconnects, app
   suspension, and adapter hiccups. If events carried state, a dropped event
   means the client renders *wrong* state — silently, until something else
   overwrites it. A dropped invalidation signal means the client renders
   *stale* state — visibly bounded by the poll fallback and repaired exactly by
   the resync protocol (§5). **A dropped event costs a stale card, never a
   wrong game state.** Staleness is a UX bug; wrongness in a game about exact
   numbers is a trust bug.
2. **One rendering path.** All data reaches the screen through the read path —
   one serialization, one authorization check, one shaping. A state-carrying
   socket would be a second path that must be kept byte-identical with the
   first forever.
3. **Order-insensitivity.** Invalidation is idempotent and commutative:
   duplicated, reordered, or coalesced signals are harmless. State-carrying
   events need per-entity versioning and ordering guarantees — an entire
   protocol this design simply does not require.
4. **Minimal disclosure.** Payloads of ids leak nothing if misrouted and cost
   almost nothing to fan out.

The cost is one refetch round trip (~100–300 ms) per signal. For a game whose
grid is 100 ms and whose UI is cards and timers, that is invisible.

### 4.1 Envelope

Every event payload is a Zod schema in `packages/protocol` (D9) extending:

```ts
{ v: 1, wm: number, at: number }   // wm: world watermark at emit (§5); at: server ms
```

`at` exists for telemetry (signal latency), not for rendering.

### 4.2 Catalog

Query keys are the canonical vocabulary from `packages/client-core`
([11 §4](11-mobile-client.md)); the socket layer and the hooks import the same
constants, so drift is impossible.

| Event | Payload (beyond envelope) | Query keys invalidated | Receives |
|---|---|---|---|
| `build:completed` | `{ villageId }` | `["village", id]`, `["villages"]`, `["buildOptions", id]` | `player:` owner |
| `train:completed` | `{ villageId }` | `["village", id]`, `["villages"]` | `player:` owner |
| `resources:sync` | `{ villageId }` | `["village", id]` | `player:` owner (market arrival, loot deposit, admin adjust) |
| `command:incoming` | `{ targetVillageId }` | `["village", id]`, `["commands", id]`, `["warRoom", allianceId]` | `player:` defender |
| `command:resolved` | `{ commandId, villageId }` | `["village", id]`, `["commands", id]`, `["reports"]` | `player:` attacker owner; `player:` defender owner |
| `report:new` | `{ reportId }` | `["reports"]` | `player:` recipient |
| `village:attacked` | `{ villageId }` | `["village", id]`, `["commands", id]`, `["warRoom", allianceId]` | `player:` owner |
| `village:lost` | `{ villageId }` | `["villages"]`, `["village", id]`, `["me"]`, `["commands", id]` | `player:` former owner |
| `alliance:message` | `{ allianceId }` | `["allianceMessages", id]` | `alliance:` room |
| `alliance:member-joined` | `{ allianceId, playerId }` | `["alliance", id]` | `alliance:` room |
| `alliance:member-left` | `{ allianceId, playerId }` | `["alliance", id]` | `alliance:` room |
| `alliance:invited` | `{ allianceId }` | `["invites"]` | `player:` invitee |
| `alliance:joined` | `{ allianceId }` | `["me"]`, `["alliance", id]`, `["invites"]` | `player:` new member (their invite/application was accepted) |
| `alliance:kicked` | `{ allianceId }` | `["me"]`, `["alliance", id]`, `["allianceMessages", id]`, `["warRoom", id]`, `["invites"]` | `player:` kicked player — MUST fire **before** room removal (§6) |
| `alliance:role-changed` | `{ allianceId, playerId }` | `["alliance", id]`, `["me"]` | `alliance:` room (role gates UI actions; the affected player refetches identity) |
| `alliance:incoming-attack` | `{ allianceId }` | `["warRoom", id]` | `alliance:` room (war-room sharing, [13-alliances-and-social.md](13-alliances-and-social.md)) |
| `alliance:village-lost` / `alliance:village-captured` | `{ allianceId, villageId }` | `["alliance", id]` | `alliance:` room (conquest ticker) |
| `world:message` | `{ worldId }` | `["worldChat"]` | `world:` room |
| `op:updated` | `{ opId, allianceId }` | `["ops", allianceId]`, `["op", opId]` | `alliance:` room |

Rules:

- Adding an event = adding a schema to `packages/protocol` *and* a row to this
  table *and* a handler in the client socket module. CI SHOULD diff the three
  (see [16-testing-strategy.md](16-testing-strategy.md)).
- An event whose payload contains a field the client would render directly
  (an amount, a count, an `arrivesAt`) MUST be rejected in review. The one
  deliberate exception is `hello` (§3.2), which is a sync bootstrap, not game
  state.
- Note `command:incoming` does not carry the arrival time. The defender's
  client refetches `["commands", villageId]` and receives `resolve_at` through
  the read path — where it is computed once, on the 100 ms grid (D4), by the
  server (R1).
- The `alliance:*` membership family is fully wired in live v1 as of 2026-08
  (grep `emitToPlayer`/`emitToAlliance` in `apps/server`): `kicked` and
  `role-changed` are new **server** events from that wave; `invited`, `joined`,
  and `village-lost`/`-captured` existed earlier but had no **client** handler
  until the same wave. Each closing a
  concrete staleness bug: an invite that only appeared after a manual
  refetch, a promoted player keeping old role-gated UI, a kicked player's
  frozen alliance screen (its polls 403'd silently). The rows above are those
  events with payloads reduced to the catalog rule; v1's versions carry a
  couple of public names (allowed) and one role string (borderline — v2
  drops it, the client refetches).

## 5. The watermark and resync protocol

This section is the correctness backstop that makes §4's "best-effort is fine"
claim true. It is referenced by [03 §8](03-architecture-overview.md) (reads
carry a watermark).

### 5.1 The watermark

- Each world maintains a monotonically increasing 64-bit counter `wm`, bumped
  by every committed transaction that changes player-visible state (command
  intake, [09-api-and-command-pipeline.md](09-api-and-command-pipeline.md);
  resolution, [08-timing-engine.md](08-timing-engine.md)).
- Every read-path response envelope MUST include the `wm` current at snapshot
  time. Every socket event carries the `wm` of its transaction (§4.1). The
  client tracks `lastWm = max(seen)`.

### 5.2 The change feed

- After commit, alongside the socket emit, the server appends to a per-player
  change feed in Redis: `feed:player:{playerId}` → entries
  `(wm, invalidationKeys[])`, trimmed to the most recent 500 entries and a 24 h
  horizon.
- Redis is the right store by the 03 §9 test: losing the feed loses no game
  state — the server just answers "full resync" (R0-honest degradation).

### 5.3 The sync endpoint

`GET /sync?since={wm}` → one of:

```ts
{ type: "delta", wm: number, invalidate: QueryKey[] }   // deduped; ≤ 64 keys
{ type: "full",  wm: number }
```

The server MUST answer `full` when: `since` predates the feed horizon; the feed
is missing (Redis loss, trim); or the deduped key set exceeds 64. Otherwise it
MAY answer `delta`.

### 5.4 Client rules

- On socket **reconnect** (not first connect): call `/sync?since=lastWm`.
  `delta` → invalidate exactly the listed keys. `full` → §5.5.
- If the app was **backgrounded > 60 s**, the client MUST NOT attempt a delta:
  it requests a full resync directly. Suspension durations are unknowable from
  inside the app ([11 §7](11-mobile-client.md)); 60 s is the cutoff below which
  a delta is plausibly small.
- On **cold start** the client has no `lastWm`; the initial query fetches are
  the full resync.

### 5.5 Full resync choreography

Invalidate all queries; refetch the curated active set first — active village,
`["villages"]`, first page of `["reports"]`, `["warRoom"]` — after 0–2 s of
random jitter (kept from v1: a network blip reconnects thousands of clients at
once, and jitter is what stops the refetch stampede). Everything else refetches
lazily on next mount.

### 5.6 The connection state machine

| State | Entered when | Client behavior | Exits to |
|---|---|---|---|
| `LIVE` | sync complete | signals invalidate; poll fallbacks idle at long intervals | `DISCONNECTED` on transport loss |
| `DISCONNECTED` | socket lost | poll fallbacks continue (correctness backstop); banner after 10 s | `SYNCING` on reconnect |
| `SYNCING` | socket reconnected | call `/sync`; apply delta or run §5.5 | `LIVE` when applied |
| `RESUMING` | app foregrounded | clock resample first, then as `SYNCING`, full if background > 60 s ([11 §7](11-mobile-client.md)) | `LIVE` |

Testable sentence: sever the socket for five minutes during active play; after
reconnect, every visible card MUST converge to server truth within one
`/sync` round trip plus one refetch — with zero events replayed.

## 6. Room lifecycle

Room membership is derived at handshake and mutated live by exactly these
triggers. With the adapter (§3.1) every one of these is cluster-wide — v1's
versions only touched sockets on the calling process, which turned "banned" into
"banned on one instance."

| Trigger | Action | Mechanism |
|---|---|---|
| Alliance join / leave / kick | Move the player's live sockets between `alliance:` rooms | `io.in("player:{id}").socketsLeave(old)` / `.socketsJoin(new)` |
| Alliance disband | All members' sockets leave the room | iterate members, as above |
| Ban | Force-disconnect all the player's sockets; handshake rejects thereafter | `io.in("player:{id}").disconnectSockets(true)` |
| Account deletion | Same as ban | same |
| World join / switch | Force-disconnect; the fresh handshake re-derives player, world, and alliance rooms | same |
| Periodic re-validation (§3.2) | Disconnect on ban; repair alliance room on drift | per-socket check |

Rule: room membership is always *derivable from the database*. No code path may
put a socket in a room the handshake would not have chosen — the force-
disconnect escape hatch exists so that "when in doubt, reconnect and re-derive"
is always available and always correct.

**Ordering around removal (normative, learned live 2026-08):** any event
addressed to the player being *removed* fires to their `player:` room
**before** their sockets leave the `alliance:` room. v1's kick once relied on
the room-wide `alliance:member-left` broadcast — which the kicked player,
freshly removed from the room, never received; their app kept rendering a
frozen alliance UI (its polls 403'd silently) until an unrelated `/me`
refetch. Hence `alliance:kicked` and the fixed sequence in
`apps/server/src/routes/alliances.ts`: emit to the player room (plus the
push), *then* `socketsLeave(old)`, *then* broadcast `member-left` to the
alliance room. The same rule generalizes to ban and deletion: tell the
player — if you are going to — before you take away the room or the socket
that would carry the message.

## 7. The push notification pipeline

Push exists to bring a player *back* to the app; it is never a data channel.
Payloads carry a deep-link route and ids, nothing the client renders as game
state (§4's principle applies here too).

The deep-link `data` contract — live in v1, consumed by the tap router in
[11 §3.1](11-mobile-client.md):

```ts
{ screen: "report" | "reports" | "alliance" | "village",
  reportId?: string, villageId?: string }
```

A route name and ids, nothing renderable. Unknown `screen` values MUST no-op
on the client (an old bundle receiving a newer server's payload), which is
also why the field is a closed string and not a free-form path.

### 7.1 Transport abstraction

Expo push ships first; the interface keeps APNs/FCM-direct as a swap, not a
rewrite:

| `IPushTransport` method | Contract | Expo (now) | APNs direct (later) | FCM direct (later) |
|---|---|---|---|---|
| `validateToken(t)` | shape check at registration | `Expo.isExpoPushToken` | hex device token | FCM token format |
| `sendBatch(msgs)` | ≤ N per call, returns per-message tickets | chunks of 100 | HTTP/2 multiplexed | HTTP v1 batched |
| `getReceipts(ids)` | async delivery outcome | receipt API | synchronous response | response |
| `invalidSignal` | which error means "token dead" | `DeviceNotRegistered` | `410 Unregistered` | `UNREGISTERED` |

### 7.2 Throttle and batching (kept from v1, moved to Redis)

- **Throttle:** per `(playerId, kind)`, one push per 30 s window. Implemented
  as `SET push:th:{playerId}:{kind} 1 NX PX 30000`; proceed only if the set
  succeeded. v1 keyed by `(player, title)` in a process-local `Map` — the
  window multiplied by instance count (R0 violation) and broke the moment a
  title string was localized. Keying by `kind` fixes both.
- **Batch buffer:** producers `LPUSH push:buf {json}`; the **notifier**, a
  singleton role behind a Redis lease (D12), drains the buffer every 250 ms:
  claim up to 500 entries atomically, group by player, one batched token
  lookup, chunked `sendBatch` calls. A crash between claim and send loses at
  most one 250 ms batch — acceptable, because push is best-effort by
  definition (§9). v1's buffer was a process-local array; an instance recycle
  silently dropped it, and N instances did N token lookups per wave.
- **Why both exist:** a coordinated 100-attack wave must cost the defender one
  "Incoming attack!" notification (throttle) and cost the system one token
  lookup and a handful of HTTP calls (batch) — not 100 of each.
- **Ticket inspection is not optional.** Expo answers each `sendBatch` with
  per-message tickets *in message order*; a `DeviceNotRegistered` ticket is
  the `invalidSignal` (§7.1) and MUST prune the token binding. v1 shipped
  send-and-forget and re-sent to every dead token on every flush forever —
  fixed 2026-08 (`apps/server/src/lib/push.ts`: tickets aligned to the chunk
  by index, dead tokens collected, bindings nulled in one update). The v2
  notifier does the same plus the async receipt check (`getReceipts`), which
  catches the deaths the synchronous ticket cannot.

### 7.3 Priority tiers

Within a flush, messages sort by tier; if the provider budget is constrained,
lower tiers are dropped first. Tier 0 bypasses the 250 ms buffer entirely —
latency matters most exactly there.

| Tier | Kind | Example | Throttle window | Buffer |
|---|---|---|---|---|
| 0 | `attack.incoming`, `attack.warning` | "Incoming attack — lands 03:14" | 30 s | bypass |
| 1 | `conquest` (village lost / gained, rimmed) | "You have lost Riverwatch" | none (rare, always send) | 250 ms |
| 2 | `report` (battle, scout, trade) | "New battle report" | 60 s | 250 ms |
| 3 | `chat` (@mention, alliance) | "Kael mentioned you" | 300 s | 250 ms |

### 7.4 Warning pushes and scheduled notifications

- When a hostile command targeting a player's village is created with arrival
  more than 5 minutes out, the intake path schedules `notify.warn` rows in
  `scheduled_event` at T−5 min and T−60 s ([08-timing-engine.md](08-timing-engine.md)).
  They inherit the timing engine's crash recovery for free — a deploy cannot
  eat a warning. Command cancellation cascades to its warning rows.
- Scheduled sends (D8) get the same first-class treatment on the *sender's*
  side: a `notify.warn` at T−60 s before launch ("Your attack on Riverwatch
  launches in 60 s") — SHOULD, player-toggleable.
- Warning pushes are `attack.warning` kind and share its throttle: a 50-wave
  op generates one warning per window, not fifty.

### 7.5 Push-token hygiene (closes v1's hijack GAP)

v1 stored whatever string the client posted, unbound and unvalidated — anyone
could register a *victim's* Expo token and turn their own game's notifications
into a harassment channel (`../fabledocs/anticheat.md` §7.4). v2:

| Rule | Spec |
|---|---|
| Binding | `push_token` rows are `(token UNIQUE, user_id, device_id, platform, created_at, last_seen_at)`. A token is bound to exactly one `(user, device)` pair. |
| Registration | MUST pass `validateToken`; MUST include the client `device_id` ([15-security-and-anticheat.md](15-security-and-anticheat.md) device identity). |
| Re-registration | Registering a token currently bound elsewhere MUST atomically invalidate the prior binding (device transfer is legitimate; two live bindings never are). |
| Audit | Every binding change is an `action_log` row (D11) — the forensic trail v1 lacked. |
| Rate limit | ≤ 3 registrations per device per day (Redis, per R0). |
| Reaping | `invalidSignal` receipts (§7.1) delete the binding; tokens unseen for 90 days are purged. |

The residual risk — an attacker who *obtains* a victim's token and a device id
can still claim it once — is bounded by the rate limit, surfaced by the audit
log, and self-healing: the victim's next app launch re-registers and steals the
binding back.

## 8. Live timer surfaces: the honest timing story

The mobile OS truth this game is designed around: **when the app is
backgrounded, iOS suspends it.** No socket, no JS timer, no "background
service" survives in any form worth building on. Push delivery is best-effort
and routinely seconds late. Nothing puts a hard real-time signal on a phone.

D8 is the game-design answer — scheduled sends mean winning never requires
being awake at T−0. This section is the UX answer: put the countdown where the
OS can render it.

### 8.1 The `ILiveTimerSurface` abstraction

| Method | Contract | iOS (ActivityKit Live Activities) | Android (Live Updates / ongoing notification) | Fallback (both) |
|---|---|---|---|---|
| `canStart()` | OS support + remaining budget | `areActivitiesEnabled` | API-level check | always true |
| `start(event)` | lock-screen countdown to `resolve_at` | Live Activity; Dynamic Island on supported devices | promoted ongoing notification with chronometer | scheduled local notifications at T−5 m / T−60 s / T−0 |
| `update(event)` | correct state remotely | ActivityKit remote push (dedicated token) | notification update via push | reschedule locals |
| `end(outcome)` | resolve and dismiss | `end(…, dismissalPolicy)` | cancel notification | cancel locals |

### 8.2 Rules

- At most **one** live surface exists at a time: the single most imminent
  player-relevant event (min `resolve_at` among incoming attacks on own
  villages, own command arrivals, own scheduled launches). When it resolves or
  is superseded by a more imminent event, the surface switches.
- The OS renders the per-second countdown *locally* from the target timestamp
  (`Text(timerInterval:)` and the chronometer are OS-side). Our pushes correct
  *state*, not seconds — updates fire only on state changes and the T−5 m /
  T−60 s milestones, respecting ActivityKit's update budget.
- iOS Live Activities have a hard lifetime ceiling (~8 h) and an update budget.
  Events further out than the ceiling get plain scheduled local notifications
  until they enter the window; the surface starts when the event is inside it.
- The target timestamp handed to the OS is the server's `resolve_at` verbatim.
  The OS clock is NTP-disciplined and independent of the app's clock-sync
  module — accept the ≤ 1 s divergence; the alternative (re-pushing corrections)
  burns budget for nothing.

## 9. What each channel can promise

The delivery-expectation table. UX copy and product decisions MUST be written
against this table, not against hope.

| Channel | Reaches | Typical latency | Guarantee | Role |
|---|---|---|---|---|
| Socket (app foregrounded) | live app | < 500 ms | none — at-most-once | invalidation signals |
| Socket (app backgrounded, iOS) | nothing — process suspended | — | — | — |
| Push (Expo → APNs/FCM) | device | 1–30 s; occasionally minutes; occasionally never | none | attention, deep link |
| Live Activity / Live Update | lock screen | countdown OS-rendered; state updates in seconds | budgeted | the single most imminent event |
| Scheduled local notification | device | ± seconds of fire time | high, OS-throttled | offline T−warnings |
| Poll fallback | foregrounded app | ≤ poll interval (30–60 s) | yes, while foregrounded | correctness backstop |

Corollary, stated once and honored everywhere: the game MUST NOT contain a
mechanic or a promise whose fairness depends on a backgrounded phone reacting
in under a minute. That is D8's whole reason to exist
([02-product-spec.md](02-product-spec.md)).

## 10. Design notes

**Why Socket.IO rather than raw WebSocket.** Rooms, the Redis adapter, and
reconnection with backoff are exactly the three things this layer needs, and
they are the three things you would otherwise hand-build. Raw `ws` + custom
Redis pub/sub was rejected as reinventing the adapter with fewer eyes on it.
SSE was rejected for weaker RN client support and no room primitive; MQTT for
operational surface without benefit at this scale.

**Why invalidation signals won again.** v2 re-litigated state-carrying events
(they save one round trip) and rejected them for the reasons in §4 — v1 ran
this design in production and its failure mode was provably benign: every
observed socket loss produced stale cards that self-healed, never a wrong
number. That operational evidence is worth more than the round trip.

**Why the feed is per-player, not per-room.** Resync is a per-client question
("what did *I* miss"), and player-scoped feeds keep entries small and the
horizon math trivial. Alliance/world signals fold in because membership is
known at append time.

**v1 → v2 in one table.**

| Concern | v1 | v2 |
|---|---|---|
| Fan-out | process-local emits | Redis adapter, cluster-wide (D12) |
| Ban on live sockets | partial (local only) | cluster-wide disconnect + 5-min re-validation |
| Missed events | narrow curated refetch, no protocol | watermark delta / full resync (§5) |
| Push throttle | in-memory, `(player, title)` (bounded eviction since 2026-08; still per-process — the R0 gap stands) | Redis, `(player, kind)` |
| Push batching | in-memory array, per process | Redis buffer + leased notifier singleton |
| Push token | unbound string (hijackable); dead tokens pruned via ticket inspection since 2026-08 | `(user, device)` binding, audited, rate-limited |
| Dead-token reaping | `DeviceNotRegistered` tickets prune (2026-08) | same + async receipts |
| Membership events | `alliance:kicked` / `role-changed` etc., player-room-first ordering (2026-08) | same catalog + 5-min re-validation |
| Warning pushes | none | `scheduled_event` rows, crash-safe |
| Lock-screen timers | none | `ILiveTimerSurface` |

## 11. Common mistakes

- **"Just this once" state in a payload.** The first `{ newAmount: 512 }` field
  creates the second rendering path and the silent-wrongness failure mode. The
  review rule in §4.2 exists because this creeps one field at a time.
- **"Just one inbound handler."** A ping handler today is a chat handler next
  quarter. The zero-inbound rule survives only if it is absolute.
- **Testing on one instance.** Every v1 realtime bug was invisible in
  single-instance dev. The dev docker-compose runs two `api` instances for a
  reason ([04-monorepo-and-tooling.md](04-monorepo-and-tooling.md)); the
  cross-instance ban test is a phase gate.
- **Treating socket delivery as reliable** and skipping the poll fallback or
  the resync protocol. The socket is a latency optimization; §5 is the
  correctness mechanism.
- **Invalidating everything on every signal.** `["villages"]` on a chat message
  is a self-inflicted stampede. Signals invalidate their catalog row's keys,
  nothing more.
- **Forgetting jitter on mass reconnect.** One cell-tower blip = one synchronized
  thundering herd, unless §5.5's jitter is in place.
- **Per-second Live Activity pushes.** The OS renders the countdown; pushing
  every second exhausts the budget in minutes and gets the app throttled.

## 12. Exercises

1. Run two `api` instances behind a local proxy. Connect a client to each,
   ban the user, and verify both sockets drop. Comment out the adapter and
   watch enforcement become partial — v1's bug, reproduced in ten minutes.
2. Write the Zod envelope and the `command:incoming` schema, then write the
   lint/CI check that fails when the catalog table, the protocol schemas, and
   the client handler set disagree.
3. Kill the socket (airplane mode) for two minutes of active play on a second
   device. Verify convergence after reconnect via `/sync` — measure how many
   queries refetched for a delta vs a full.
4. Implement the Redis throttle and property-test it: N concurrent
   `pushToPlayer` calls across M simulated instances yield exactly one send per
   `(player, kind)` per window.
5. Prototype a Live Activity against a fake event 30 minutes out. Measure how
   many updates the budget really allows, and write down what the fallback
   experience is when `canStart()` is false.

## 13. Definition of done

- [ ] Adapter wired; the two-instance ban test and alliance-room-move test are
      green in CI ([16-testing-strategy.md](16-testing-strategy.md)).
- [ ] `packages/protocol` contains schemas for every catalog row; the
      three-way catalog/schema/handler diff runs in CI.
- [ ] Zero inbound handlers, enforced by a lint rule on `socket.on` in server
      code.
- [ ] `/sync` implemented with feed trim and full-resync fallback; the
      five-minute-outage convergence test passes.
- [ ] Push throttle, buffer, and notifier lease live in Redis; instance recycle
      under load loses ≤ one 250 ms batch.
- [ ] Push tokens bound `(user, device)`, audited, rate-limited; the hijack
      regression test (register someone else's token) passes.
- [ ] T−5 m / T−60 s warnings ride `scheduled_event` and survive a mid-window
      deploy.
- [ ] `ILiveTimerSurface` ships with the fallback implementation at minimum;
      the delivery-expectation table is reproduced in the product copy review
      checklist.
