# 06 — Protocol and Contracts

**Governs:** `packages/protocol` — every byte that crosses the wire. **Governed by:**
[D4, D8, D9, D13](00-START-HERE.md#4-decision-register).
**Read first:** [03-architecture-overview.md](03-architecture-overview.md) §8 (the four data paths).
**Siblings:** [09-api-and-command-pipeline.md](09-api-and-command-pipeline.md) (server side of every
contract), [10-realtime-and-notifications.md](10-realtime-and-notifications.md) (socket + watermark
semantics), [11-mobile-client.md](11-mobile-client.md) (client side), [07-data-model.md](07-data-model.md)
(storage for idempotency and refresh-token records).

---

## 1. What you will learn

- **Contracts-first design:** why the schema is written before the handler, and how one Zod
  schema yields runtime validation, static types, and documentation from a single source.
- **Idempotency keys** — the industry-standard pattern (Stripe popularized it) that makes
  "the request timed out, did my attack send?" a solved problem instead of a support ticket.
- **Closed error taxonomies:** why a client can only be exhaustive over errors the protocol
  enumerates, and where domain-specific detail goes without reopening the set.
- **Cursor pagination and watermarks:** resumable reads and "what changed since?".
- **Protocol versioning for OTA clients:** shipping new JS to phones daily without ever
  letting an old bundle talk a dialect the server no longer speaks.

## 2. Context

D9 locks the decisions this document elaborates: all contracts live in `packages/protocol`
as Zod schemas; every mutating request carries a client-generated idempotency key, per
intent, not per retry; errors come from a closed taxonomy. D4 fixes time representation
(millisecond epoch integers, 100 ms slots). D8 adds scheduled sends to the surface. D13
consumes this package from `client-core`.

v1 had the right instinct — request schemas in `packages/shared`, imported by both sides —
and three structural gaps: error codes were open-ended ad hoc strings invented at throw
sites (`EMAIL_TAKEN`, `BAD_TARGET`, `QUEUE_FULL`, dozens more, no registry), responses had
no schemas at all (the client trusted whatever shape appeared), and no request was
idempotent, so a client retry after a timeout could double-send an army. The route table in
§3.5 is v1's real surface, kept where it earned it, upgraded where the audits
([01-v1-postmortem.md](01-v1-postmortem.md), `../fabledocs/anticheat.md`) demanded it.

> **v1 status (2026-08).** Three fix waves moved live v1 closer to this spec before the
> rebuild: self-attack is now rejected at send time (`BAD_TARGET` — it had been a lossless,
> merchant-free self-loot transfer that bypassed the anti-pushing cap), accepted market
> offers now count their **net imbalance** against the same 24 h direct-send cap
> (`PUSHING_CAP`), and case-insensitive name/tag uniqueness is now backstopped by DB
> functional unique indexes ([07 §6.2, §6.5](07-data-model.md)) — the app-level
> `mode: "insensitive"` pre-checks remain, but as UX only; the index is the real gate. The
> reason vocabulary this document formalizes (`BAD_TARGET`, `QUEUE_FULL`, `PUSH_LIMIT` —
> live v1: `PUSHING_CAP` — `NO_MERCHANTS`, …) is therefore already exercised in
> production, not aspirational.

Per the dependency wall (03 §5): `protocol` imports only `rules`; everything else imports
`protocol`. A type that both client and server need and that crosses the wire lives here or
it does not exist.

## 3. The spec

### 3.1 Package structure

```
packages/protocol/src/
  schemas/            # Zod schemas by domain: auth.ts, village.ts, build.ts, train.ts,
                      #   command.ts, map.ts, report.ts, market.ts, alliance.ts, ops.ts,
                      #   community.ts, event.ts, account.ts, admin.ts, common.ts
  routes/             # route contract objects binding method+path+schemas (§3.3), same split
  socket.ts           # socket event catalog (§3.9)
  errors.ts           # the closed taxonomy (§3.7) + per-domain reason enums
  version.ts          # PROTOCOL_VERSION, MIN_SUPPORTED discussion (§3.10)
  index.ts
```

Rules:

- Every Zod object schema MUST be `.strict()`. v1's mass-assignment safety hung on Zod's
  *default* strip behavior — one dependency default away from a privilege bug (anticheat
  P2-22). v2 makes unknown keys a `VALIDATION_FAILED`, loudly.
- Wire types are `z.infer<>` exports; no hand-written interface may duplicate a schema.
- `protocol` MAY import types and enums from `rules` (unit types, building types) so the
  wire vocabulary and the rules vocabulary cannot drift.

### 3.2 Conventions

| Concern | Convention |
|---|---|
| Time | Millisecond epoch **integers** (00 §7). Never ISO strings (v1 regret: string dates parsed ad hoc client-side). Slot-valued fields MUST be divisible by 100 (D4) and are named `*Slot`. |
| Ids | Opaque strings (UUID). Clients MUST NOT parse them. |
| Field names | `camelCase` on the wire, `snake_case` in SQL ([07-data-model.md](07-data-model.md)); the mapping is mechanical. |
| Numbers | Resource/troop counts are integers on the wire. Watermarks are decimal strings (bigint-safe). |
| Nouns/verbs | Collections are plural nouns (`/villages`, `/reports`); actions that are not CRUD are verbs on a sub-resource (`/commands/:id/recall`, `/market/offers/:id/accept`). |
| Status codes | 200 read/act, 201 created, 4xx from the taxonomy (§3.7), 5xx = `INTERNAL` only. |
| Success envelope | None. A 2xx body **is** the response schema. Wrapping (`{ok, data}`) duplicates what the status line already says. |
| Error envelope | `{ "error": { "code", "message", "reason?", "details?", "retryAfterMs?" } }` — `code` from §3.7, `reason` from the route's enumerated reason list, `message` human-readable and never parsed, `details` schema-bound per reason. |

### 3.3 Route contract objects

A route exists when — and only when — a contract object binds its parts. Server route
registration and the client API layer both consume the same object; neither may restate a
path or schema literal.

```ts
// packages/protocol/src/routes/command.ts
export const sendCommand = route({
  method: "POST",
  path: "/commands",
  auth: "player",                    // "none" | "player" | "admin"
  idempotent: true,                  // Idempotency-Key header REQUIRED (§3.6)
  rateClass: "command",              // bucket class, enforced in 09
  request: SendCommandRequest,       // Zod, .strict()
  response: CommandCreatedResponse,  // Zod — responses are validated in dev/test builds
  reasons: ["BAD_TARGET", "TARGET_PROTECTED", "YOU_ARE_PROTECTED",
            "SCOUTS_ONLY", "NOBLE_NOT_ALLOWED", "SELF_ATTACK_FORBIDDEN"] as const,
});
```

`route()` is a ~20-line identity helper with generics; there is no framework here, only a
convention with types. The server MUST fail its boot if a registered handler's path is not
backed by a contract object (a startup-time walk of the route table).

### 3.4 Schema naming

`<Verb><Noun>Request` / `<Noun>Response` (`CreateOfferRequest`, `VillageDetailResponse`).
Query-string schemas end in `Query` (`MapQuery`, `CursorQuery`). Shared fragments live in
`schemas/common.ts` (`ResourceAmounts`, `UnitCountsSchema`, `CursorQuery`, `Watermarked`).

### 3.5 The route table

Normative surface for v2. Columns: **Idem** = requires `Idempotency-Key`;
**Rate** = bucket class ([09-api-and-command-pipeline.md](09-api-and-command-pipeline.md) enforces).
All routes except `auth: none` rows require a Bearer access token. All world-state reads
return `watermark` (§3.8).

**Auth** (public, per-IP limited)

| Method+Path | Request → Response | Idem | Rate |
|---|---|---|---|
| POST `/auth/register` | `RegisterRequest` → `AuthTokensResponse` | yes | auth-ip |
| POST `/auth/login` | `LoginRequest` → `AuthTokensResponse` | no¹ | auth-ip |
| POST `/auth/refresh` | `RefreshRequest` → `AuthTokensResponse` | no¹ | auth-ip |
| POST `/auth/logout` | `LogoutRequest` → `OkResponse` | no¹ | auth-ip |
| POST `/auth/logout-all` | `Empty` → `OkResponse` | no¹ | auth-ip |
| POST `/auth/change-password` | `ChangePasswordRequest` → `AuthTokensResponse` | yes | auth-ip |
| POST `/auth/verify-email` | `VerifyEmailRequest` → `OkResponse` | no¹ | auth-ip |
| POST `/auth/resend-verification` | `Empty` → `OkResponse` | no¹ | auth-ip |

¹ Naturally idempotent or self-limiting: retrying login/refresh/logout cannot duplicate
game state. Registration and password change mutate durable state → keyed. The refresh
retry-after-timeout case is handled by the rotation grace window
([09-api-and-command-pipeline.md](09-api-and-command-pipeline.md)), not by a key.

Logout carries one non-negotiable property, kept from live v1 (which answers **204** in
both cases): the response MUST NOT distinguish a valid refresh token from an invalid or
already-revoked one — "nothing to revoke" and "revoked" are the same answer, so the
endpoint cannot be used as a token-validity oracle.

**Worlds & account**

| Method+Path | Request → Response | Idem | Rate |
|---|---|---|---|
| GET `/worlds` | — → `WorldListResponse` | — | read-light |
| GET `/worlds/:id` | — → `WorldDetailResponse` (config, speed, **the 100 ms grid**, night bonus, endgame) | — | read-light |
| POST `/worlds/:id/join` | `JoinWorldRequest` → `PlayerCreatedResponse` | yes | auth-ip |
| POST `/worlds/:id/switch` | `Empty` → `OkResponse` | yes | read-light |
| GET `/me` | — → `MeResponse` | — | read-light |
| PATCH `/me/settings` | `SettingsPatchRequest` (shareIncomingAttacks, notification prefs) → `MeResponse` | yes | read-light |
| POST `/me/push-token` | `PushTokenRequest` (shape-validated, ownership-unique) → `OkResponse` | yes | read-light |
| DELETE `/account` | `DeleteAccountRequest` → `OkResponse` | yes | auth-ip |
| POST `/telemetry/divergence` | `DivergenceReport` (§3.10) → `OkResponse` | no | read-light |

**Villages (read + rename)**

| Method+Path | Request → Response | Idem | Rate |
|---|---|---|---|
| GET `/villages` | — → `VillageListResponse` (**batched**, fixed query count server-side) | — | read-heavy |
| GET `/villages/:id` | — → `VillageDetailResponse` (economy peek, queues, garrison, commands in/out) | — | read-heavy |
| PATCH `/villages/:id` | `RenameVillageRequest` (profanity-filtered) → `OkResponse` | yes | build |

**Build**

| Method+Path | Request → Response | Idem | Rate |
|---|---|---|---|
| GET `/villages/:id/build-options` | — → `BuildOptionsResponse` (next-level cost/time/requirements per building) | — | read-heavy |
| POST `/villages/:id/build` | `BuildRequest` → `BuildQueuedResponse` (authoritative `startsAt`, `completesAt`) | yes | build |
| DELETE `/build-queue/:itemId` | — → `CancelBuildResponse` (refund, repriced queue) | yes | build |

**Train & nobles**

| Method+Path | Request → Response | Idem | Rate |
|---|---|---|---|
| GET `/villages/:id/train-options` | — → `TrainOptionsResponse` | — | read-heavy |
| POST `/villages/:id/train` | `TrainRequest` → `TrainQueuedResponse` | yes | build |
| DELETE `/train-batches/:itemId` | — → `CancelTrainResponse` (untrained remainder only, 90% refund) | yes | build |
| POST `/villages/:id/mint-coin` | `MintCoinRequest` (count) → `MintCoinResponse` | yes | build |

**Commands** — immediate and scheduled (D8)

| Method+Path | Request → Response | Idem | Rate |
|---|---|---|---|
| GET `/commands` | `CursorQuery` → `CommandListResponse` (own active commands) | — | read-heavy |
| POST `/commands` | `SendCommandRequest` → `CommandCreatedResponse` (`departAt`, `arriveSlot`, `seq`) | yes | command |
| DELETE `/commands/:id` | — → `CommandRecalledResponse` (within cancel window → return leg) | yes | command |
| POST `/commands/schedule` | `ScheduleCommandRequest` (`landAtSlot` desired) → `ScheduledCommandResponse` (`launchAt`, `landSlot`; troops reserved now) | yes | command |
| DELETE `/commands/scheduled/:id` | — → `OkResponse` (pre-launch cancel, instant release) | yes | command |
| POST `/commands/recall-support` | `RecallSupportRequest` → `CommandCreatedResponse` | yes | command |

**Map, reports, sync**

| Method+Path | Request → Response | Idem | Rate |
|---|---|---|---|
| GET `/map` | `MapQuery` (x, y bounded to the max world size — 1000, a real bound, not a "big number"; radius ≤ 15) → `MapChunkResponse` | — | read-heavy |
| GET `/reports` | `ReportListQuery` (cursor, filter) → `ReportListResponse` | — | read-heavy |
| GET `/reports/:id` | — → `ReportDetailResponse` (immutable JSON snapshot) | — | read-light |
| PATCH `/reports/:id` | `MarkReadRequest` → `OkResponse` | no² | read-light |
| GET `/sync` | `SyncQuery` (`since` watermark) → `SyncResponse` (changed-entity ids; [10-realtime-and-notifications.md](10-realtime-and-notifications.md)) | — | read-heavy |

² Setting a read flag is naturally idempotent.

**Market** (economy rules in [14-market-events-economy.md](14-market-events-economy.md))

| Method+Path | Request → Response | Idem | Rate |
|---|---|---|---|
| GET `/villages/:id/market` | — → `MarketStateResponse` (merchants incl. open-offer reservations) | — | read-heavy |
| POST `/villages/:id/market/send` | `SendResourcesRequest` (push-ledger enforced) → `ShipmentCreatedResponse` | yes | market |
| POST `/villages/:id/market/offers` | `CreateOfferRequest` (escrow at creation, ratio cap) → `OfferCreatedResponse` | yes | market |
| GET `/market/offers` | `OfferListQuery` → `OfferListResponse` | — | read-heavy |
| DELETE `/market/offers/:offerId` | — → `OkResponse` (escrow returned) | yes | market |
| POST `/market/offers/:offerId/accept` | `AcceptOfferRequest` → `OfferAcceptedResponse` (net-imbalance pushing cap enforced — `PUSHING_CAP`) | yes | market |

**Alliances & ops planner** (mechanics in [13-alliances-and-social.md](13-alliances-and-social.md))

| Method+Path | Request → Response | Idem | Rate |
|---|---|---|---|
| GET `/alliances` | `CursorQuery` → `AllianceListResponse` | — | read-heavy |
| POST `/alliances` | `CreateAllianceRequest` → `AllianceResponse` | yes | social |
| GET `/alliances/:id` | — → `AllianceDetailResponse` (world-scoped³) | — | read-heavy |
| PATCH `/alliances/:id` | `UpdateAllianceRequest` → `AllianceResponse` | yes | social |
| POST `/alliances/:id/invites` | `InviteRequest` (by player name) → `OkResponse` | yes⁴ | social |
| GET `/invites` | — → `InviteListResponse` | — | read-light |
| POST `/invites/:id/accept` | `Empty` → `OkResponse` | yes | social |
| POST `/invites/:id/decline` | `Empty` → `OkResponse` | yes | social |
| POST `/alliances/:id/applications` | `Empty` → `OkResponse` | yes | social |
| GET `/alliances/:id/applications` | — → `ApplicationListResponse` | — | read-light |
| PATCH `/alliances/:id/members/:playerId` | `MemberRoleRequest` → `OkResponse` | yes | social |
| DELETE `/alliances/:id/members/:playerId` | — → `OkResponse` (kick; support auto-expelled) | yes | social |
| POST `/alliances/:id/leave` | `Empty` → `OkResponse` | yes | social |
| GET `/alliances/:id/messages` | `CursorQuery` → `MessageListResponse` | — | read-heavy |
| POST `/alliances/:id/messages` | `PostMessageRequest` (filtered) → `MessageResponse` | yes | chat |
| DELETE `/alliances/:id/messages/:messageId` | — → `OkResponse` (officer soft-delete) | yes | social |
| GET `/alliances/:id/war-room` | — → `WarRoomResponse` (arrival times only, never composition; soonest 100 rows — a triage view, not an archive) | — | read-heavy |
| GET `/alliances/:id/operations` | — → `OperationListResponse` | — | read-heavy |
| POST `/alliances/:id/operations` | `CreateOperationRequest` (target, ToT `landAtSlot`) → `OperationResponse` | yes | social |
| PATCH `/alliances/:id/operations/:opId` | `UpdateOperationRequest` → `OperationResponse` | yes | social |
| POST `/alliances/:id/operations/:opId/slots` | `ClaimWaveSlotRequest` → `OperationResponse` | yes | social |

³ All by-id reads (`/players/:id`, `/alliances/:id`, `/events/:id/standings`) are scoped to
the caller's world — closing v1's cross-world enumeration leak (anticheat §10.1).

⁴ The invite/application/kick/promote sub-surface is live in v1 as of 2026-08
(`apps/server/src/routes/alliances.ts`) and carried here as-proven: one open thread per
`(alliance, player)` pair with a `kind` (`INVITE`/`APPLICATION`) upserted on re-send;
`POST /invites/:id/accept` serves **both directions** (the player accepts an INVITE, an
officer accepts an APPLICATION — the handler branches on `kind` and re-checks role and
membership under the lock); decline is legal for the target *or* an officer of the
alliance. Kick fans out the player-scoped `alliance:kicked` (with a normative ordering
constraint — [10 §6](10-realtime-and-notifications.md)); role changes fan out to the
room (live v1 emits `alliance:role-changed`; the v2 catalog in §3.9 folds role changes
into the room-wide `alliance:updated`).

**Community & events**

| Method+Path | Request → Response | Idem | Rate |
|---|---|---|---|
| GET `/world-chat` | `CursorQuery` → `MessageListResponse` | — | read-heavy |
| POST `/world-chat` | `PostMessageRequest` (filtered; mute-checked) → `MessageResponse` | yes | chat |
| GET `/players/:id` | — → `PlayerProfileResponse` (world-scoped³) | — | read-light |
| GET `/rankings` | `RankingsQuery` → `RankingsResponse` | — | read-heavy |
| GET `/news` | — → `NewsResponse` | — | read-light |
| POST `/flags` | `FlagRequest` (report player/message) → `OkResponse` | yes | social |
| GET `/events` | — → `EventListResponse` | — | read-heavy |
| GET `/events/:id/standings` | — → `StandingsResponse` (world-scoped³) | — | read-light |

**Admin** (`auth: "admin"`; every mutation audited per D11; surface spec in
[09-api-and-command-pipeline.md](09-api-and-command-pipeline.md) and
[15-security-and-anticheat.md](15-security-and-anticheat.md))

| Method+Path | Purpose |
|---|---|
| POST `/admin/sanctions` | Ban/mute/unban with kind, scope (account/device/IP), duration, reason — replaces v1's bare `/admin/ban` with an auditable `sanction` record |
| GET `/admin/players/:id`, GET `/admin/villages/:id` | Support inspection (reads audited too) |
| POST `/admin/rename` | Rename village/player/alliance |
| POST `/admin/adjust-resources` | Audited clawback/grant |
| POST `/admin/worlds`, PATCH `/admin/worlds/:id` | World lifecycle |
| POST `/admin/worlds/:id/events` | Manual event scheduling |
| POST `/admin/broadcast` | World notice |
| DELETE `/admin/world-chat/:messageId` | Chat moderation (v1 had the column, no endpoint) |
| DELETE `/admin/badges/:id` | Revoke farmed event badges |
| GET `/admin/audit` | Read the append-only audit log |
| GET `/admin/replay/:reportId` | Bit-exact battle replay (constraint 5; consumed by `apps/admin`) |

### 3.6 Idempotency keys, in depth

**The pattern, named:** *idempotency key* — a client-generated token that makes a
non-idempotent operation safely retryable by giving the server a way to recognize "this is
the same intent again" and replay its first answer.

**Client side.** The client generates a UUID **per intent** — at the moment the player
commits to an action (taps *Send attack*) — and attaches it to that intent's request and
every retry of it. A *new* intent (the player taps again to send a second wave) gets a new
key. Per intent, not per retry, and not per request: a key generated inside the retry loop
is cryptographically unique garbage that defeats the entire mechanism (D9).

**Wire.** Header `Idempotency-Key: <uuid>`. Required on every route marked `Idem: yes`;
a missing key on such a route is `VALIDATION_FAILED`. Replayed responses carry
`Idempotency-Replayed: true`.

**Server side.** The server keeps a record per `(userId, key)`:
`key, user_id, route, request_hash (SHA-256 of the canonicalized body), status,
response_status, response_body, expires_at` — table DDL in [07-data-model.md](07-data-model.md).
The record is written **in the same transaction as the state change it guards**
([09-api-and-command-pipeline.md](09-api-and-command-pipeline.md) has the intake sequence),
so "work committed" and "response recorded" are atomically the same fact. Retention: 24 h
TTL, swept.

| Situation | Server behavior |
|---|---|
| Key unseen | Execute normally; record `(key, hash, response)` atomically with the work |
| Key seen, hash matches, completed | Return the stored status + body verbatim; execute nothing |
| Key seen, in flight (concurrent duplicate) | `409 CONFLICT`, `reason: "IDEMPOTENCY_IN_FLIGHT"`, `retryAfterMs` — retry with the **same** key |
| Key seen, hash differs | `409 CONFLICT`, `reason: "IDEMPOTENCY_KEY_REUSED"` — client bug, never retried |

**The walkthrough that justifies all of it — retry after timeout:**

1. Player taps *Send attack*. Client mints key `K`, stores `(K, intent)` locally, sends
   `POST /commands` with `Idempotency-Key: K`, and times out client-side at 10 s.
2. Unknown to the client, the server committed at 10.4 s: army marching, response recorded
   under `K`.
3. The client retries — same body, same `K`. The server finds the completed record, hash
   matches, and returns the stored `201` with the original command id and arrival slot.
   **One army.** Without the key this retry is a second army — v1's exact exposure, listed
   in 03 §12 as "client retry could double-send."
4. Counterfactual: the retry raced the original mid-flight → `409` + `retryAfterMs`; the
   client waits and retries `K` again, landing in case 3.
5. `INTERNAL` (5xx) responses are **not** recorded, so retrying `K` after a server error
   re-executes cleanly — which is precisely what the client should do, with backoff.

### 3.7 The closed error taxonomy

The complete set. The server MUST NOT emit a code outside this table; adding a code is a
protocol version event (§3.10). Clients switch exhaustively over it.

| Code | HTTP | Meaning | Client behavior |
|---|---|---|---|
| `VALIDATION_FAILED` | 400 | Body/query/params failed schema, or a required header is missing | Client bug; log, never auto-retry |
| `UNAUTHENTICATED` | 401 | Missing/expired/invalid access token, revoked session | Single-flight refresh, retry once; on second 401, end session |
| `FORBIDDEN` | 403 | Authenticated, not allowed (not your village, banned, not officer, world closed to you) | Surface; refetch entitlements; no retry |
| `NOT_FOUND` | 404 | No such entity in the caller's scope/world | Invalidate cached entity |
| `CONFLICT` | 409 | State moved under the request (queue changed, offer taken, idempotency cases §3.6) | Refetch, then re-issue as a **new intent** (new key) if the player still wants it |
| `INSUFFICIENT_RESOURCES` | 422 | Semantically valid, unaffordable now (`details`: shortfall per resource) | Refetch village; show shortfall; no auto-retry |
| `INSUFFICIENT_UNITS` | 422 | Garrison lacks the requested troops (`details`: per-unit available) | Same |
| `RATE_LIMITED` | 429 | Bucket empty (§3.11 headers) | Obey `Retry-After`; never hot-loop |
| `WORLD_CLOSED` | 409 | World not open for the attempted lifecycle action (join/register) | Return to world list; refetch `/worlds` |
| `PROTOCOL_TOO_OLD` | 426 | Client protocol below server minimum (§3.10) | Forced-update UX; no gameplay retries |
| `INTERNAL` | 500 | Unhandled server fault | Backoff-retry with the same idempotency key |

Domain specificity lives one level down, without reopening the set: `error.reason` is a
string from the **route contract's enumerated `reasons` list** (§3.3) — `QUEUE_FULL`,
`NOBLE_CAP`, `FARM_FULL`, `PUSH_LIMIT` (live v1 spells it `PUSHING_CAP`; v2 renames it, see
14 §3.3), `SCHEDULE_HORIZON`, `SELF_ATTACK_FORBIDDEN`, … Each
reason maps to exactly one top-level code (e.g. `QUEUE_FULL` ⇒ `CONFLICT`,
`FARM_FULL` ⇒ `INSUFFICIENT_RESOURCES` family). The taxonomy stays closed and exhaustive;
the reasons stay closed *per route*; UI copy keys off `reason`, control flow keys off `code`.

v1 comparison: v1's `GameError("QUEUE_FULL", …)` strings were the reasons — real and useful —
but with no registry, no HTTP discipline (nearly everything mapped to 400), and no
exhaustiveness anywhere. v2 keeps the vocabulary and closes the set.

### 3.8 Pagination and watermarks

**Cursor pagination** (kept from v1, formalized): list endpoints take
`CursorQuery { cursor?: string; limit: int 1–100 = 25 }` and return
`{ items, nextCursor: string | null }`. The cursor is an opaque base64 of the last row's
sort key + id; ordering is always a stable compound (`createdAt DESC, id DESC`). Offset
pagination is banned: offsets skip or duplicate rows when writes land mid-scan, and
`OFFSET 50000` is a table scan.

**Watermarks.** Every world-state read response includes `watermark: string` — the world's
monotonic version, incremented by every committed mutation in that world
([10-realtime-and-notifications.md](10-realtime-and-notifications.md) owns the mechanism).
Client rule (D13): remember the highest watermark seen; on reconnect, `GET /sync?since=W`
returns the ids of entities changed after `W` — refetch those, not the world. Socket
payloads carry the emitting mutation's watermark so a client can detect a gap (received
watermark > stored + expected) and fall back to `/sync` instead of trusting event ordering.

### 3.9 Socket event catalog

Server → client only; there are zero inbound handlers (kept from v1 — the socket is not a
gameplay surface). Rooms: `player:<id>`, `alliance:<id>`, `world:<id>`.

**The invalidation-signal rule (normative):** payloads contain ids, timestamps, public
names, and the watermark — *never* state (no unit counts, no resource amounts, no report
bodies). A dropped event costs one stale card until poll/resync; it can never cost a wrong
game state, because state only ever arrives through the read path (03 §8).

| Event | Room | Payload (beyond `{watermark}`) | Client invalidates |
|---|---|---|---|
| `village:changed` | player | `{villageId}` | `["village", id]` — the workhorse: build/train completion, arrivals, loot, settle |
| `command:incoming` | player | `{commandId, targetVillageId, arrivesAt, originPlayerName}` | `["village", id]`, `["commands"]` |
| `command:resolved` | player | `{commandId, originVillageId, targetVillageId}` | `["commands"]`, both villages if owned |
| `scheduled:launched` | player | `{commandId, originVillageId}` (D8 — reservation became a march) | `["commands"]`, `["village", id]` |
| `report:new` | player | `{reportId, kind}` | `["reports"]` |
| `village:lost` | player | `{villageId}` | `["villages"]`, session context |
| `alliance:updated` | alliance | `{allianceId}` | `["alliance", id]` — roster, roles, description; the room-wide face of joins/kicks/promotions |
| `alliance:kicked` | player | `{allianceId}` (MUST fire before the socket leaves the alliance room — [10 §6](10-realtime-and-notifications.md)) | `["alliance", id]`, `["me"]` |
| `alliance:invited` | player | `{allianceId}` | `["invites"]` |
| `alliance:chat` | alliance | `{allianceId, messageId}` | `["alliance-messages", id]` |
| `alliance:incoming-attack` | alliance | `{commandId, targetVillageId, arrivesAt}` (war room; arrival only, composition never) | `["war-room", id]` |
| `world:message` | world | `{messageId}` | `["world-chat"]` |
| `world:notice` | world | `{title, body}` (admin broadcast — the one payload that is its own content) | — |
| `event:phase` | world | `{eventId, phase}` | `["events"]` |

v1's finer-grained `build:completed` / `train:completed` / `resources:sync` collapse into
`village:changed`: the client reaction (refetch the village) was identical for all three,
and distinct names invited clients to treat event *presence* as state.

### 3.10 Protocol versioning for OTA clients

The problem: EAS Update ships new client JS without a store review (00 glossary), so at any
moment real players run a *range* of bundles against one server. The contract:

- `packages/protocol` exports `PROTOCOL_VERSION: number` (an integer, bumped by any breaking
  wire change: removed/renamed field, semantics change, new required header, new error code).
  The client bundle embeds the version it was built with.
- Every request carries `X-Warband-Protocol: <int>`. The server config pins
  `MIN_SUPPORTED_PROTOCOL`; an onRequest hook rejects lower versions with **426
  `PROTOCOL_TOO_OLD`**, `details: { min, yours }`, before auth or parsing.
- Client behavior on 426 is fixed by contract: block gameplay, trigger the forced-update
  flow (EAS Update check, store link fallback), never silently retry. Servers SHOULD keep
  `MIN_SUPPORTED_PROTOCOL` at least one version behind current for a grace window sized to
  OTA uptake (days, not hours).
- Additive changes (new optional response fields, new endpoints) are not breaking and MUST
  NOT bump the minimum; clients ignore unknown response fields by construction.

**The production canary.** Because client and server share `packages/rules` (previews vs
authority, 03 §3), any divergence between deployed bundle and deployed server is detectable
mechanically — so v2 detects it. On every mutating response the client compares its own
predicted values (cost, duration, arrival slot — computed with its bundled rules) against
the server's authoritative response. Match tolerance: exact for integers, one slot for
times. On mismatch it fires `POST /telemetry/divergence` with
`{route, protocolVersion, rulesVersion, field, predicted, actual}`.
**Any nonzero divergence rate in production is a P0**: it means players are being shown
previews the server will not honor — the one bug class that erodes trust in every number in
the UI at once. The alert wiring lives in
[17-observability-and-operations.md](17-observability-and-operations.md).

### 3.11 Rate-limit response headers

Every response from a rate-classed route carries the draft-IETF headers; every 429 adds
`Retry-After`:

| Header | Meaning |
|---|---|
| `RateLimit-Limit` | Bucket capacity for this class |
| `RateLimit-Remaining` | Tokens left |
| `RateLimit-Reset` | Seconds until meaningfully replenished |
| `Retry-After` (429 only) | Seconds to wait; clients MUST honor it (`retryAfterMs` mirrors it in the error body) |

Enforcement design (token buckets in Redis) is server-side and lives in
[09-api-and-command-pipeline.md](09-api-and-command-pipeline.md); the headers are protocol.

### 3.12 What a 2xx promises about timing (post-commit scheduling)

A 2xx means the **state change committed** — nothing more. In v2 that sentence covers
timing automatically: the `scheduled_event` row commits in the same transaction as the
domain row (D3), so "committed" and "scheduled" are one fact. v1 cannot say that — its
schedule lives in Redis, written *after* commit — so v1 converged (2026-08) on the
contract clients MUST assume under either backend:

- A mutation whose post-commit scheduling fails **still returns 2xx**. The server logs the
  failure and the reconcile sweep resolves the row within ~60 s
  (`apps/server/src/reconcile.ts`). Returning a 500 after commit was strictly worse: it
  invited the client to retry a *committed* action, with only the idempotency record
  (where present) standing between that and a double-send.
- The response's `arriveSlot` / `completesAt` is therefore authoritative about *when the
  effect is due*, never a claim that a timer object exists somewhere. Clients render
  server timestamps (D13) and refetch on the resolution signal; there is no "was it
  scheduled?" to poll for, and no error code that could ever mean it.

## 4. Design notes

**Why contracts-first.** One Zod schema is simultaneously the runtime gate (`.parse` at the
edge), the static type (`z.infer`), and the documentation (the schema file *is* the API
reference). Three artifacts, one source, zero drift. The alternative orderings all failed
somewhere in v1: handler-first left responses unschema'd, and the docs were the code.

**Why not OpenAPI-first, tRPC, or GraphQL.** OpenAPI codegen inverts authority into YAML and
adds a generation step between "change" and "type error" — Zod gives the same wire contract
with the type system in the loop directly. tRPC couples client to server through inferred
router types — hostile to versioned OTA clients, where the *explicit* wire contract is the
point (§3.10). GraphQL's flexible queries are a liability when the server must bound every
read's cost against scraping (anticheat §8.2); a fixed route table with fixed rate classes
is the defensible shape. All three rejected for cause, not fashion.

**Why the key is a header.** Bodies are hashed for conflict detection; the key must be
outside the thing it identifies. Headers also survive body-encoding middleware untouched,
and the pattern is where engineers already expect it (`Idempotency-Key` is the de facto
standard name).

**Why the taxonomy is closed and small.** Eleven codes is few enough that the mobile error
boundary handles every one deliberately, and TypeScript's exhaustiveness checking proves it.
Open string unions rot into "log and toast" for everything. The `reason` sublayer exists so
closing the set does not flatten the domain into mush.

**Why watermarks are strings.** They are bigints; JSON numbers silently lose precision past
2⁵³ and this is a counter designed to run for the life of a world.

## 5. Common mistakes

- **Minting the idempotency key in the retry loop.** The classic. Key-per-retry is
  indistinguishable from no key; the pattern is per *intent* (§3.6). Test it by asserting
  two retries produce one command row.
- **Retrying a `CONFLICT` with the same key and a fixed body.** `CONFLICT` means the world
  moved; re-issuing is a *new decision* and needs a new key after a refetch.
- **Branching on `error.message`.** Messages are for humans and change without notice.
  Control flow keys off `code`, copy keys off `reason`.
- **Leaking storage errors.** A Prisma unique-violation surfacing as a raw 500 with a P2002
  body is a protocol violation and an internals leak. The error mapper in 09 converts or
  dies trying: unmapped ⇒ `INTERNAL`, logged loudly.
- **New required request fields without a version bump.** Old OTA bundles cannot send them;
  their requests start failing validation in production. Required-anything is breaking.
- **State in socket payloads.** The moment a payload carries a resource count, some client
  renders it, and the dropped-event failure mode silently upgrades from "stale card" to
  "wrong number." The catalog rule exists to keep that door welded shut.
- **Offset pagination "just for admin."** The admin panel pages the biggest tables in the
  system. Cursors everywhere.

## 6. Exercises

1. Write `SendCommandRequest` and `CommandCreatedResponse` as `.strict()` Zod schemas from
   §3.5's row alone, including the D4 constraint that `arriveSlot % 100 === 0` via
   `.multipleOf(100)`. Then break a field type on the "client" side and observe where the
   compiler catches it.
2. Implement the `route()` helper with full generic inference, and the boot-time walk that
   fails the server when a Fastify route has no contract object. Prove it fires by
   registering a bare route.
3. Simulate the §3.6 walkthrough against a stub: client with a 100 ms timeout, server with
   a 200 ms handler, five retries. Assert exactly one execution and five identical
   responses. Then move key generation inside the retry loop and count executions again.
4. Write the exhaustive client error switch over §3.7. Add a hypothetical `TEAPOT` code to
   the enum and confirm the switch stops compiling — that failure is the feature.
5. Design the wire diff for adding "attack presets" (saved unit templates): list every new
   route/schema, decide whether anything is breaking, and state whether
   `MIN_SUPPORTED_PROTOCOL` moves. Defend the decision in two sentences.
6. Using only §3.10, write the incident timeline for "divergence rate jumped to 4% at
   14:02": what shipped, what the canary saw, what the on-call does first, and why
   rolling back the *server* is usually wrong. ([17-observability-and-operations.md](17-observability-and-operations.md)
   holds the runbook format.)

## 7. Definition of done

- [ ] Every route in §3.5 exists as a contract object; the server boot-walk verifies
      handler↔contract 1:1 and fails on any orphan (both directions).
- [ ] Every object schema is `.strict()`; a CI grep proves no `z.object(` lacks it.
- [ ] Idempotency behavior covered by integration tests: replay returns byte-identical
      response; concurrent duplicate 409s then succeeds; hash-mismatch 409s permanently;
      5xx is re-executable.
- [ ] The error mapper emits only §3.7 codes; a fuzz test throwing random errors through it
      never produces an unlisted code or a stack trace on the wire.
- [ ] Socket catalog payloads are schema-validated in dev builds; a payload with a resource
      count fails the build.
- [ ] 426 flow demonstrated end to end: bump `PROTOCOL_VERSION`, raise the server minimum,
      observe the stale client hit the forced-update screen.
- [ ] The divergence canary reports a seeded rules mismatch in a staging world within one
      mutation.
