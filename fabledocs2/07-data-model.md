# 07 — Data Model

**Governs:** every table, constraint, and index in v2. **Governed by:** [D3, D4, D5, D9, D10, D11](00-START-HERE.md#4-decision-register).
**Read first:** [03-architecture-overview.md](03-architecture-overview.md) §6 (the two kinds of state). **Pairs with:** [08-timing-engine.md](08-timing-engine.md), which owns the *behavior* of the spine this document gives a *shape*.

---

## 1. What you will learn

- **Invariants as constraints**: encoding "resources never go negative" as a `CHECK` the
  database enforces, so a bug becomes an error instead of a dupe.
- **Id strategy**: when `uuid` (client-generatable, unguessable) beats
  `bigint identity` (half the size, ordered, join-friendly) and vice versa.
- **The WHAT-vs-WHEN split**: domain rows describe what exists; one spine table owns
  when things happen and in what order.
- **Partial indexes**: indexing only the rows a query can ever want.
- **Declarative partitioning**: why high-churn tables die without it, and the
  unique-constraint rule that shapes their keys.
- **Expand/contract migrations**: changing a live schema without downtime or data loss.
- **Deletion is a design problem**: GDPR against a game where your history is other
  players' history.

## 2. Context

PostgreSQL is the sole source of truth (D3). Worlds are shards (D10): identity is
global, characters and everything they touch are per-world, and every gameplay row
carries `world_id`. Forensics exist from day one (D11) — v1 launched with zero and its
audit called that the highest-leverage single gap.

v1's schema ([`apps/server/prisma/schema.prisma`](../apps/server/prisma/schema.prisma))
made several decisions that earned their keep and are carried into v2 deliberately:

| Kept from v1 | Why it earned it |
|---|---|
| `User` vs `Player` split, unique `(user_id, world_id)` | one account, one character per world; world isolation falls out of auth |
| Nullable `player_id` on `village` = barbarian | every village code path handles barbarians with no special entity |
| Support stacks keyed `(village_id, unit_type, support_from_village_id)` | battle losses attributable to the right owner; expel-on-capture is a `DELETE` |
| Denormalized `command.owner_player_id` | a marching army's owner must survive its origin village changing hands |
| Reports as immutable JSON snapshots | history never rewritten by balance changes; support can audit forever |

What v2 *re-shapes* is everything the timing engine touches: v1 scattered WHEN across
six `completesAt`/`arrivesAt` columns plus mirrored Redis jobs; v2 has one spine.

The 2026-08 fix waves retrofitted several of this document's constraints into live v1 —
case-insensitive functional uniques (migration `20260806120000_ci_unique_names`), two
hot-path indexes (`20260807102359_perf_indexes_alliance_shipment`), a bounded retention
prune, and a hardened deletion flow. Each is noted in place below: where v1 has already
paid for a rule, this schema records the receipt.

## 3. Conventions

- **`snake_case`, singular table names** (00 §7). One deviation: the users table is
  `app_user`, because `user` is a reserved word in Postgres and quoting it forever is a
  tax on every query and every tool.
- **Timestamps:** `timestamptz(3)` everywhere — UTC, millisecond precision (the grid is
  100 ms; ms is ample). Never bare `timestamp`.
- **Ids:**
  - `uuid` for rows that are *created under an idempotency key* or referenced by
    `scheduled_event.ref_id`: `command`, `build_queue_item`, `train_batch`,
    `trade_shipment`, `trade_offer`, `world_event`, `report`, and all identity-side rows
    (`app_user`, `device`, …). The client (or intake path) can mint the id before
    insert, which makes retries naturally idempotent, and uuids leak no counts.
  - `bigint generated always as identity` for map-scale, join-heavy entities:
    `village`, `player`, `alliance`, plus append-only logs. 8 bytes vs 16 in every
    index and every event's `target_id`; ordered, cache-friendly.
  - `world.id` is `int` — there will never be 2^31 worlds, and it rides in every
    compound index.
- **Enumerated values:** `text` + `CHECK`, never native `ENUM` types (adding an enum
  value is DDL with lock and ordering headaches; a `CHECK` swap is an expand/contract
  step). Tokens owned by `packages/rules` keep the rules spelling verbatim
  (`'HQ'`, `'SPEAR'`, `'ATTACK'`, `'LOOT_RACE'`) — no case-mapping layer to get wrong.
  Row-lifecycle statuses are lowercase (`'pending'`, `'open'`).
- **Money-equivalent counts** (`count`, loot, offers, prizes) are integers with
  `CHECK (x >= 0)`. **Continuous anchors** (village resources) are
  `double precision` — they are lines, not amounts (03 §6), and their fractional accrual
  is the point. Rules round only at display and spend boundaries
  ([05](05-rules-engine.md) §6.6).
- **FK deletion policy: `ON DELETE RESTRICT` is the default and is written nowhere**
  (it is Postgres's default). Gameplay rows are never deleted by cascade; deletion flows
  are explicit, audited scripts (§13). The only `CASCADE` edges are pure identity
  children of `app_user`: `refresh_token`, `device`, `push_token`, `idempotency_key`.

## 4. The WHAT-vs-WHEN principle

**Domain tables hold WHAT.** A `command` row says which units march from where to
where. A `build_queue_item` says HQ is going to level 8 and how long that takes. A
`train_batch`, a `trade_shipment`, a `world_event` — same.

**`scheduled_event` holds WHEN and ORDER.** Every future occurrence is exactly one row
in one table: its slot (`resolve_at`), its tiebreak (`seq`), its target's serialization
key, its claim state. The dispatcher reads *only* this table. There is no
`completes_at` on `build_queue_item`, no `arrives_at` on `command` — v1 had six "due"
columns with six indexes plus a mirrored job queue, and needed three recovery layers to
keep the copies agreeing. One copy, nothing to reconcile (D3).

Two refinements, stated precisely because juniors overcorrect in both directions:

- A domain row MAY carry timestamps that are **facts about it**, not dispatch data:
  `departed_at`, `created_at`, and `world_event.starts_at/ends_at` (the scoring window
  is a game-rule input read by the battle handler, not something the dispatcher scans).
  The test: *if this timestamp were wrong, would anything fire at the wrong time?* If
  yes, it belongs to `scheduled_event` alone.
- Display needs the WHEN too ("arrives in 4:31"). Reads **join** to the spine via the
  `(kind, ref_id)` unique — they do not copy `resolve_at` onto domain rows. Exercise 2
  proves the join is cheap when indexed right.

## 5. The spine: `scheduled_event` and `event_result`

Presented as given; [08-timing-engine.md](08-timing-engine.md) owns claim protocol,
sharding, ordering, and recovery semantics. This is the logical shape (see §9 for the
one physical adjustment partitioning forces):

```sql
create table scheduled_event (
  id          uuid primary key,
  world_id    int      not null,
  shard       smallint not null,        -- hash(target_id) % shard_count, frozen at insert
  target_id   bigint   not null,        -- village owning resolution order; 0 = world-scoped
  resolve_at  timestamptz(3) not null,  -- always on a 100 ms slot boundary (R2/D4)
  seq         bigint   not null,        -- global sequence assigned at insert (R3 tiebreak)
  kind        text     not null,
  ref_id      uuid,                     -- the domain row this event fires for
  payload     jsonb    not null default '{}',
  status      text     not null default 'pending'
              check (status in ('pending','claimed','resolved','cancelled')),
  claimed_by  text,
  claimed_at  timestamptz(3),
  resolved_at timestamptz(3),
  unique (kind, ref_id)
);

-- THE index. The dispatch loop's claim query is an index-only range scan over
-- exactly the rows that can ever be due; resolved/cancelled rows cost nothing.
create index scheduled_event_due_idx
  on scheduled_event (world_id, shard, resolve_at, seq)
  where status = 'pending';
```

```sql
create table event_result (
  event_id    uuid not null,            -- scheduled_event.id
  resolve_day date not null,            -- date_trunc('day', event.resolve_at): immutable input,
                                        -- so a crash-retry recomputes the SAME value (§9)
  report_id   uuid,                     -- primary report produced, if any
  rules_version text not null,
  resolved_at timestamptz(3) not null default now(),
  primary key (event_id, resolve_day)
) partition by range (resolve_day);
```

`event_result` is R5's **idempotency proof**: resolution inserts it in the same
transaction that writes state; a retry after a crash conflicts on the primary key and
becomes a no-op. Deliberately **no FK** to `scheduled_event` — both tables are
partitioned and their partitions detach independently (§9).

Kind catalog (the closed set at launch; adding a kind is a reviewed change):

| `kind` | `ref_id` → table | `target_id` |
|---|---|---|
| `command.launch` | `command` (scheduled send, D8) | origin village |
| `command.arrive` | `command` | target village |
| `command.return` | `command` | home village |
| `build.complete` | `build_queue_item` | village |
| `train.complete` | `train_batch` | village |
| `trade.arrive` | `trade_shipment` | destination village |
| `trade.return` | `trade_shipment` | home village |
| `event.start`, `event.end` | `world_event` | 0 (world-scoped) |

## 6. The table catalog

Every `create table` below is normative: columns, types, defaults, checks, FKs, uniques.
Index comments name the query the index serves — an index with no named query does not
ship (lesson from v1's `20260723220355_perf_indexes` migration, which had to be
retrofitted under load).

### 6.1 Identity and global (no `world_id`)

```sql
create table app_user (
  id                uuid primary key,
  email             text not null,
  password_hash     text not null,             -- argon2id
  email_verified_at timestamptz(3),            -- unverified users cannot mutate (15 §5)
  role              text not null default 'user' check (role in ('user','support','admin')),
  premium_until     timestamptz(3),
  banned_at         timestamptz(3),
  ban_reason        text,
  last_world_id     int,                       -- active character selector; FK added after world
  created_at        timestamptz(3) not null default now(),
  deleted_at        timestamptz(3)             -- tombstone during the §13 grace window
);
create unique index app_user_email_idx on app_user (lower(email));  -- login; case-insensitive uniqueness

create table refresh_token (                   -- rotation + reuse detection (v1 GAP §7.2)
  jti             uuid primary key,
  user_id         uuid not null references app_user(id) on delete cascade,
  family_id       uuid not null,               -- reuse of a replaced jti revokes the family
  device_id       uuid,
  issued_at       timestamptz(3) not null default now(),
  expires_at      timestamptz(3) not null,
  revoked_at      timestamptz(3),
  replaced_by_jti uuid
);
create index refresh_token_family_idx on refresh_token (family_id);  -- revoke-family on reuse
create index refresh_token_user_idx   on refresh_token (user_id);    -- logout-all / password change

create table device (                          -- ban clustering + forensics (v1 GAP §5.2)
  id         uuid primary key,
  user_id    uuid not null references app_user(id) on delete cascade,
  platform   text not null check (platform in ('ios','android')),
  install_id text not null,                    -- spoofable, still clusters the lazy cases
  first_seen timestamptz(3) not null default now(),
  last_seen  timestamptz(3) not null default now(),
  last_ip    inet
);
create index device_install_idx on device (install_id);  -- "all accounts on this device"

create table push_token (
  id         uuid primary key,
  user_id    uuid not null references app_user(id) on delete cascade,
  device_id  uuid references device(id) on delete cascade,
  token      text not null,
  created_at timestamptz(3) not null default now(),
  last_ok_at timestamptz(3),
  revoked_at timestamptz(3),
  unique (token)   -- one owner per token: re-registration steals it from the old owner,
                   -- closing the notification-hijack hole (v1 GAP §7.4)
);

create table purchase (                        -- D15: receipts validated server-side
  id             uuid primary key,
  user_id        uuid not null references app_user(id),   -- RESTRICT: financial record (§13)
  platform       text not null check (platform in ('apple','google')),
  product_id     text not null,
  transaction_id text not null,
  price_cents    int check (price_cents >= 0),
  currency       text,
  purchased_at   timestamptz(3) not null,
  validated_at   timestamptz(3) not null default now(),
  raw            jsonb not null,
  unique (transaction_id)  -- a receipt credits exactly once; replayed receipts conflict
);

create table idempotency_key (                 -- D9: every mutation carries one
  key          text not null,                  -- client-generated, per intent
  user_id      uuid not null references app_user(id) on delete cascade,
  route        text not null,
  request_hash text not null,                  -- same key + different hash = client bug → 422
  response     jsonb,                          -- replayed verbatim on retry
  expires_at   timestamptz(3) not null,
  primary key (user_id, key)                   -- scoped per user: keys cannot collide across accounts
);
create index idempotency_expiry_idx on idempotency_key (expires_at);  -- TTL sweep
```

### 6.2 World scaffolding

```sql
create table world (
  id         int generated always as identity primary key,
  name       text not null unique,
  seed       bigint not null,      -- D7 replay root. SERVER SECRET: never serialized outward
  speed      numeric(4,2) not null default 1.0 check (speed > 0),
  size       int not null default 500 check (size between 100 and 2000),
  status     text not null default 'open' check (status in ('open','closed','archived')),
  config     jsonb not null default '{}',  -- night window, morale mode, grid ms, caps, endgame
  created_at timestamptz(3) not null default now()
);

create table player (
  id                bigint generated always as identity primary key,
  world_id          int    not null references world(id),
  user_id           uuid   references app_user(id),   -- NULL = anonymized ghost (§13)
  name              text   not null,
  points            int    not null default 0 check (points >= 0),
  protection_until  timestamptz(3) not null,
  coins_minted      int    not null default 0 check (coins_minted >= 0),
  rimmed_count      int    not null default 0 check (rimmed_count >= 0),
  tutorial_step     smallint not null default 0,
  muted_until       timestamptz(3),
  alliance_cooldown_until   timestamptz(3),   -- 24 h rejoin cooldown
  last_alliance_created_at  timestamptz(3),   -- 1 creation per 7 days
  deleted_at        timestamptz(3),
  unique (user_id, world_id)                  -- one character per world (kept from v1;
                                              -- NULLs pass, which is exactly right for ghosts)
);
create unique index player_name_idx    on player (world_id, lower(name)); -- names unique per world, case-insensitively.
  -- v1 proved this the hard way (2026-08, migration ci_unique_names): the app-level
  -- insensitive pre-check ran outside the insert transaction, so two concurrent
  -- "Bob"/"bob" registrations could both commit — the visual-impersonation vector the
  -- check documented. The DB index is the only real gate; app checks are UX.
create index        player_ranking_idx on player (world_id, points desc); -- rankings page (v1 perf index, kept)

-- D11: the forensic record. Append-only, partitioned by day (§9), written by an
-- api onResponse hook for every mutating route and by admin actions.
create table action_log (
  id        bigint generated always as identity,
  world_id  int,
  player_id bigint,
  user_id   uuid not null,
  ip        inet,
  device_id uuid,
  action    text not null,        -- 'command.send' | 'build.queue' | 'admin.ban' | ...
  subject   text,                 -- id of the thing acted on
  detail    jsonb not null default '{}',
  at        timestamptz(3) not null default now(),
  primary key (at, id)
) partition by range (at);
create index action_log_player_idx on action_log (player_id, at desc); -- player timeline (support)
create index action_log_ip_idx     on action_log (ip, at desc);        -- clustering, ban-evasion queries
-- Append-only is a GRANT, not a habit:
--   revoke update, delete on action_log from warband_app;
```

No FKs on `action_log` (by design): it must accept rows about deleted things, and its
partitions drop on retention without dependency ordering.

### 6.3 Village domain

```sql
create table village (
  id         bigint generated always as identity primary key,
  world_id   int    not null references world(id),
  player_id  bigint references player(id),   -- NULL = barbarian (kept from v1)
  name       text   not null,
  x          int    not null,
  y          int    not null,
  points     int    not null default 26 check (points >= 0),
  -- Continuous state: ANCHORS, never ticked (03 §6). The pair (value, updated_at)
  -- defines a line; rules settle it on demand (05 §6.6).
  wood       double precision not null default 500 check (wood >= 0),
  clay       double precision not null default 500 check (clay >= 0),
  iron       double precision not null default 400 check (iron >= 0),
  resources_updated_at timestamptz(3) not null default now(),
  loyalty    smallint not null default 100 check (loyalty between 0 and 100),
  loyalty_updated_at   timestamptz(3) not null default now(),
  unique (world_id, x, y)                    -- one village per tile; also the map lookup index
);
create index village_owner_idx on village (world_id, player_id); -- "my villages", profiles, conquest cascades

create table building (
  village_id bigint not null references village(id),
  type       text   not null check (type in
             ('HQ','TIMBER','CLAY','IRON','FARM','WAREHOUSE','BARRACKS','WALL','MARKET','ACADEMY')),
  level      smallint not null default 0 check (level between 0 and 30),
  primary key (village_id, type)             -- no surrogate id; the pair IS the identity
);

create table build_queue_item (
  id            uuid primary key,
  village_id    bigint not null references village(id),
  position      int    not null check (position >= 0),   -- 0 = head (under construction)
  building_type text   not null,
  target_level  smallint not null check (target_level between 1 and 30),
  duration_ms   int    not null check (duration_ms > 0), -- WHAT: how long it takes.
                                                         -- WHEN it finishes = scheduled_event.
  queued_at     timestamptz(3) not null default now(),
  unique (village_id, position)              -- the queue's order is a constraint, not a sort hope
);

create table train_batch (
  id          uuid primary key,
  village_id  bigint not null references village(id),
  position    int    not null check (position >= 0),
  unit_type   text   not null check (unit_type in ('SPEAR','SWORD','AXE','SCOUT','LIGHT_CAV','NOBLE')),
  count       int    not null check (count > 0),
  duration_ms bigint not null check (duration_ms > 0),
  queued_at   timestamptz(3) not null default now(),
  unique (village_id, position)
);

create table village_unit (
  id         bigint generated always as identity primary key,
  village_id bigint not null references village(id),
  unit_type  text   not null,
  support_from_village_id bigint references village(id),  -- NULL = the owner's own troops
  count      int not null check (count >= 0),             -- app deletes rows at zero
  unique nulls not distinct (village_id, unit_type, support_from_village_id)
);
create index village_unit_support_idx on village_unit (support_from_village_id); -- recall/expel "my support elsewhere"
```

**`NULLS NOT DISTINCT` matters.** v1 declared the same unique via Prisma — and in
Postgres, ordinary unique treats NULLs as distinct, so *nothing* stopped two identical
own-troop stacks `(v, 'SPEAR', NULL)` from coexisting; only the application's
find-then-update discipline held the line. v2 makes the database hold it (Postgres 15+).
Exercise 4 demonstrates the v1 failure.

Only the **head** of each queue (`position = 0`) has a pending `scheduled_event`; when
it resolves, the handler promotes the next item and inserts its event. Cancel/reprice
(v1's subtle `cancelBuild` refund logic, kept) rewrites `duration_ms`/`position` and
cancels + reinserts the head event in the same transaction.

### 6.4 Military

```sql
create table command (
  id                uuid primary key,
  world_id          int    not null references world(id),
  kind              text   not null check (kind in ('ATTACK','SUPPORT','SCOUT','RETURN')),
  origin_village_id bigint not null references village(id),
  target_village_id bigint not null references village(id),
  owner_player_id   bigint references player(id),  -- DENORMALIZED at creation (kept from v1):
                                                   -- origin may change hands mid-march
  units             jsonb  not null,               -- {"SPEAR":120,"NOBLE":1} — immutable snapshot
  loot_wood         int    not null default 0 check (loot_wood >= 0),
  loot_clay         int    not null default 0 check (loot_clay >= 0),
  loot_iron         int    not null default 0 check (loot_iron >= 0),
  is_scheduled      boolean not null default false, -- D8: scheduled send
  launch_at         timestamptz(3),                 -- departure the server computed (05 §10)
  departed_at       timestamptz(3),                 -- set when it actually launches
  status            text not null default 'marching'
                    check (status in ('scheduled','marching','resolved','cancelled')),
  created_at        timestamptz(3) not null default now(),
  check (is_scheduled = (launch_at is not null)),
  check (origin_village_id <> target_village_id),
  check (jsonb_typeof(units) = 'object')
);
-- Incoming attacks / war room: "everything marching at these villages", joined to
-- scheduled_event (kind='command.arrive') for arrival slots. Partial: resolved
-- history never bloats it.
create index command_incoming_idx on command (target_village_id) where status = 'marching';
-- Outgoing view + the per-village scheduled-send cap count (D8).
create index command_outgoing_idx on command (origin_village_id) where status in ('scheduled','marching');
-- "All my armies" + the living-noble cap query (sums units->'NOBLE' over my active commands).
create index command_owner_idx    on command (owner_player_id)   where status in ('scheduled','marching');
```

**Units payload vs `command_unit` rows — decided: `jsonb` payload.** v1 used child rows
and paid 1+N inserts per command, an extra index, and a join on every resolution — for a
roster of six fixed unit types on a row that is *immutable after creation* (survivor
counts live on the RETURN command and in reports, never mutated in place). The one query
that liked child rows — the noble-cap aggregate — is served by `command_owner_idx`
scanning a player's few dozen active commands. Costs accepted: no per-unit FK, and unit
counts are validated by the protocol schema + rules, not by `CHECK`. If the roster ever
becomes player-extensible, revisit.

**Scheduled sends** (D8): row created with `status='scheduled'`, troops already moved
out of `village_unit` into the command's `units` (a unit exists in exactly one place —
that is the anti-dupe invariant, [09](09-api-and-command-pipeline.md)). A
`command.launch` event fires at `launch_at`, flips it to `'marching'`, sets
`departed_at`, and inserts the `command.arrive` event. Cancel before launch returns the
troops instantly.

### 6.5 Social

```sql
create table alliance (
  id           bigint generated always as identity primary key,
  world_id     int  not null references world(id),
  tag          text not null check (char_length(tag) between 2 and 5),
  name         text not null,
  description  text not null default '',
  created_at   timestamptz(3) not null default now(),
  disbanded_at timestamptz(3)
);
create unique index alliance_tag_idx on alliance (world_id, lower(tag))
  where disbanded_at is null;                -- live tags unique; dead alliances free their tag
  -- (v1: Alliance_worldId_tag_ci_key since 2026-08, same lesson as player_name_idx)

create table alliance_member (
  player_id   bigint not null references player(id),
  alliance_id bigint not null references alliance(id),
  rank        text   not null default 'member' check (rank in ('leader','officer','member')),
  share_incoming_attacks boolean not null default false,  -- war-room opt-in
  joined_at   timestamptz(3) not null default now(),
  primary key (player_id)                    -- "one alliance per player" as a constraint
);
create index alliance_member_roster_idx on alliance_member (alliance_id); -- roster, member count (locked count at 40).
  -- v1 ran membership on player.alliance_id and shipped without this index; member
  -- counts, rosters, directory joins, and war-room membership resolution all scanned
  -- until Player_allianceId_idx landed (2026-08, perf_indexes_alliance_shipment).

create table alliance_invite (
  id          uuid primary key,
  alliance_id bigint not null references alliance(id),
  player_id   bigint not null references player(id),
  kind        text   not null check (kind in ('invite','application')),
  created_at  timestamptz(3) not null default now(),
  expires_at  timestamptz(3) not null,       -- 72 h
  unique (alliance_id, player_id)            -- one open thread per pair
);

create table alliance_message (
  id          bigint generated always as identity primary key,
  alliance_id bigint not null references alliance(id),
  player_id   bigint not null references player(id),
  body        text not null check (char_length(body) between 1 and 500),
  created_at  timestamptz(3) not null default now(),
  deleted_at  timestamptz(3),                -- officer soft-delete
  deleted_by  bigint
);
create index alliance_message_feed_idx on alliance_message (alliance_id, id desc); -- keyset pagination by id

create table sitter_grant (                  -- account sitting / vacation (13 §)
  id               uuid primary key,
  world_id         int    not null references world(id),
  owner_player_id  bigint not null references player(id),
  sitter_player_id bigint not null references player(id),
  created_at       timestamptz(3) not null default now(),
  expires_at       timestamptz(3) not null,
  revoked_at       timestamptz(3),
  check (owner_player_id <> sitter_player_id)
);
create unique index sitter_active_idx on sitter_grant (owner_player_id, sitter_player_id)
  where revoked_at is null;                  -- one live grant per pair
```

The 40-member cap is enforced in the application under the alliance row lock (v1's
`joinAlliance` lesson) — a `CHECK` cannot count rows.

### 6.6 Economy

```sql
create table trade_offer (
  id         uuid primary key,
  world_id   int    not null references world(id),
  village_id bigint not null references village(id),  -- offering village; goods ESCROWED
  offer_wood int not null default 0 check (offer_wood >= 0),
  offer_clay int not null default 0 check (offer_clay >= 0),
  offer_iron int not null default 0 check (offer_iron >= 0),
  ask_wood   int not null default 0 check (ask_wood >= 0),
  ask_clay   int not null default 0 check (ask_clay >= 0),
  ask_iron   int not null default 0 check (ask_iron >= 0),
  status     text not null default 'open' check (status in ('open','accepted','cancelled')),
  created_at timestamptz(3) not null default now(),
  check (offer_wood + offer_clay + offer_iron > 0),
  check (ask_wood  + ask_clay  + ask_iron  > 0),
  -- Anti-pushing ratio cap (3:1 both directions) AS A CONSTRAINT. v1 enforced it in
  -- one route and forgot the other (direct send) — a HOLE in the audit. A constraint
  -- cannot be forgotten by the next endpoint.
  check ((offer_wood + offer_clay + offer_iron) <= 3 * (ask_wood + ask_clay + ask_iron)
     and (ask_wood  + ask_clay  + ask_iron)  <= 3 * (offer_wood + offer_clay + offer_iron))
);
create index trade_offer_browse_idx on trade_offer (world_id, created_at desc)
  where status = 'open';                     -- the market screen only ever lists open offers

create table trade_shipment (
  id              uuid primary key,
  world_id        int    not null references world(id),
  from_village_id bigint not null references village(id),
  to_village_id   bigint not null references village(id),
  home_village_id bigint not null references village(id), -- whose merchants carry it (they come home)
  merchant_count  int not null check (merchant_count > 0),
  wood            int not null default 0 check (wood >= 0),
  clay            int not null default 0 check (clay >= 0),
  iron            int not null default 0 check (iron >= 0),
  status          text not null default 'outbound'
                  check (status in ('outbound','returning','done')),
  departed_at     timestamptz(3) not null default now()
);
create index trade_shipment_home_idx    on trade_shipment (home_village_id) where status <> 'done';
  -- availableMerchants(): capacity − merchants out; v1 forgot open offers in this
  -- arithmetic (audit §3.3) — v2 counts reserved merchants on offers too (14 §)
create index trade_shipment_inbound_idx on trade_shipment (to_village_id) where status = 'outbound';
```

**Escrow semantics** (normative, kept from v1 and hardened): offered goods leave the
warehouse in the same transaction that inserts the `trade_offer` row — an open offer's
goods exist *only* in the offer row, so they cannot be double-spent or double-shipped.
Cancel redeposits in one transaction. Accept is an atomic claim
(`update trade_offer set status='accepted' where id=$1 and status='open'`, exactly one
winner) before any shipment is created. The pushing-cap ledger (`resource_transfer`)
that closes the audit's HOLE §3.2 is specified in
[14-market-events-economy.md](14-market-events-economy.md).

**Anti-pushing needs an index and a discriminator — v1's receipt (2026-08).** v1 enforces
the 24 h direct-send cap (and, since wave 3, the *net-imbalance* cap on accepted offers)
by aggregating shipments per player pair over a rolling day. That required two schema
facts this spec must not lose: a `kind` discriminator on the shipment (`SEND` vs `OFFER`
legs are capped differently — the 3:1 ratio already bounds balanced offers), and the
covering index `TradeShipment(fromVillageId, kind, departedAt)` — without it the cap
check was an unindexed history scan *held under the sender's player row lock*
([09 §3.4](09-api-and-command-pipeline.md)), growing with every trade ever made. v2's
`resource_transfer` ledger inherits both: the `source` discriminator and a
`(world_id, from_player_id, to_player_id, created_at)` index from day one
([14 §3.2](14-market-events-economy.md)), plus the retention row in §9
(the cap aggregates look back 24 h and 7 d — 14 §3.3 — so ledger retention is
measured in days, not months).

### 6.7 Events and meta

```sql
create table world_event (
  id         uuid primary key,
  world_id   int  not null references world(id),
  type       text not null check (type in ('LOOT_RACE','BARB_HUNT','POINTS_SPRINT')),
  title      text not null,
  starts_at  timestamptz(3) not null,   -- scoring window: rule input, not dispatch data (§4)
  ends_at    timestamptz(3) not null,
  status     text not null default 'scheduled'
             check (status in ('scheduled','active','finished')),
  prize_wood int not null default 0 check (prize_wood >= 0),
  prize_clay int not null default 0 check (prize_clay >= 0),
  prize_iron int not null default 0 check (prize_iron >= 0),
  created_at timestamptz(3) not null default now(),
  check (ends_at > starts_at)
);
create index world_event_active_idx on world_event (world_id) where status = 'active';
  -- the battle handler's "is an event running?" probe — one hot row, tiny partial index

create table event_score (
  world_event_id uuid   not null references world_event(id),
  player_id      bigint not null references player(id),
  score          double precision not null default 0 check (score >= 0),
  baseline       double precision not null default 0,  -- POINTS_SPRINT snapshot at start
  primary key (world_event_id, player_id)
);
create index event_score_standings_idx on event_score (world_event_id, score desc); -- live standings
-- Written ONLY via INSERT ... ON CONFLICT DO UPDATE (raw SQL, §11): Prisma upsert's
-- find-then-insert race aborts the whole battle transaction (v1 lesson, kept).

create table player_badge (
  id             uuid primary key,
  player_id      bigint not null references player(id),
  kind           text not null,
  label          text not null,
  world_event_id uuid references world_event(id),
  awarded_at     timestamptz(3) not null default now(),
  revoked_at     timestamptz(3)             -- clawback path existed on day one (audit GAP §6.2)
);
create index player_badge_profile_idx on player_badge (player_id) where revoked_at is null;

create table report (
  id            uuid   primary key,
  world_id      int    not null references world(id),
  player_id     bigint not null references player(id), -- recipient. RESTRICT — see exercise 3
  type          text   not null check (type in ('BATTLE','SCOUT','SUPPORT','TRADE','CONQUEST','SYSTEM')),
  rules_version text   not null,           -- which rules produced it (05 §12)
  payload       jsonb  not null,           -- IMMUTABLE snapshot incl. the replay EventSnapshot (05 §11)
  read_at       timestamptz(3),
  created_at    timestamptz(3) not null default now()
);
create index report_inbox_idx  on report (player_id, created_at desc); -- inbox, keyset-paginated
create index report_unread_idx on report (player_id) where read_at is null; -- badge count: index-only
-- Immutability is a GRANT: the app role gets INSERT, SELECT, and column-level
-- UPDATE (read_at) — nothing else. UPDATE report SET payload=... is a permissions
-- error, not a code-review catch.

create table world_message (
  id         bigint generated always as identity primary key,
  world_id   int    not null references world(id),
  player_id  bigint not null references player(id),
  body       text not null check (char_length(body) between 1 and 500),
  created_at timestamptz(3) not null default now(),
  deleted_at timestamptz(3),               -- moderation soft-delete: an endpoint SETS this in v2
  deleted_by bigint                        -- (v1 had the column and no endpoint — audit §9.2)
);
create index world_message_feed_idx on world_message (world_id, id desc); -- keyset pagination
```

## 7. Invariants as constraints

The principle this schema teaches: **a game invariant that can be written as a
constraint MUST be a constraint.** Application code enforces rules *first* and returns
friendly errors; the constraint is the backstop that turns the next concurrency bug into
a rolled-back transaction instead of a duped world. The table below is the checklist —
each row names the disaster it converts into an error:

| Constraint | Invariant | The bug it stops |
|---|---|---|
| `village.wood/clay/iron >= 0` | resources are non-negative | over-spend race → negative balance → free goods |
| `village_unit.count >= 0` | troops are non-negative | double-march race → negative garrison → troop dupe |
| `village.loyalty between 0 and 100` | loyalty bounded | runaway hit/regen writes |
| `unique nulls not distinct (village_id, unit_type, support_from_village_id)` | one stack per identity | silent stack duplication (v1's NULL hole) |
| `unique (world_id, x, y)` | one village per tile | double-spawn on the same coordinates |
| `unique (kind, ref_id)` on the spine | one pending event per obligation | double-scheduling → double resolution |
| `event_result` PK | resolve-once (R5) | crash-retry applying a battle twice |
| `unique (user_id, world_id)` | one character per world | multi-character farming inside one account |
| `unique (transaction_id)` | receipt credits once | purchase replay |
| `unique (token)` on push_token | one owner per push token | notification hijack |
| trade ratio `CHECK` | 3:1 pushing cap | the "forgot it on this endpoint" hole |
| `check (origin <> target)` | no self-targeted commands | self-loot shuttle's simplest form |
| queue `unique (village_id, position)` | queues are total orders | two heads, ambiguous next event |

What CHECKs deliberately do **not** try to do: cross-row math (farm capacity, noble cap,
alliance cap, merchant availability) — those live in services under the canonical lock
order (village → player → alliance), inherited from v1 and specified in
[09](09-api-and-command-pipeline.md).

## 8. Indexing

Rules of the house, distilled from v1's retrofit migration:

- **Every index names its query** (see comments above). v1 shipped, then added nine
  indexes under load; the ones it added are all represented here from day one, reshaped
  for the spine: v1's `(status, arrivesAt)` scans across three tables collapse into the
  single `scheduled_event_due_idx`.
- **Partial indexes for status-bearing tables.** `command`, `trade_offer`,
  `trade_shipment`, `report`(unread), `scheduled_event`: the hot queries only ever want
  a tiny live subset; excluding terminal rows keeps the index a constant size while the
  table grows forever. Named concept: **partial index** — learn it here, use it
  everywhere.
- **Compound indexes lead with `world_id`** wherever a world-scoped list is served
  (D10) — one world's scan never pages through another's rows.
- **Keyset pagination over OFFSET** for feeds (`(alliance_id, id desc)`,
  `(world_id, id desc)`): identity ids are monotonic, so `where id < $cursor` resumes
  exactly, and the index serves it without counting skipped rows.

## 9. Partitioning

`scheduled_event`, `event_result`, and `action_log` are **range-partitioned by day**
(`resolve_at` / `resolve_day` / `at`).

**Why: churn kills autovacuum.** The spine writes 1–5 M rows/day at target scale
(03 §13), and every row goes terminal within seconds-to-days. As one monolithic table,
that is millions of dead tuples per day; autovacuum falls behind exactly during spikes
(when you can least afford it), the table and its indexes bloat, the "what is due" scan
slows, lag grows, and the death spiral is self-reinforcing. Partitions convert deletion
into DDL: **detach and drop** a day's partition is O(1), reclaims space instantly, and
generates zero dead tuples. This is the one piece of operational complexity D3 costs,
and it is cheap: a scheduled job creates partitions N days ahead and detaches+drops
partitions past retention (verified empty of pending rows first, alerting if not).

| Table | Partition key | Retention |
|---|---|---|
| `scheduled_event` | day(`resolve_at`) | drop 14 days after the day ends (all rows terminal) |
| `event_result` | `resolve_day` | 14 days (its job is crash-retry proof; long-term proof is the report) |
| `action_log` | day(`at`) | 90 days, then drop (forensics window; 15 §) |
| `idempotency_key` | not partitioned | `expires_at` sweep, 48 h |
| `report` | not partitioned | visible 60 d, pruned at 180 d by batched delete (config) |
| `resource_transfer` | day(`created_at`) | 14 days (cap windows look back ≤ 7 d — 14 §3.3 — plus dispute/detection margin) |
| chat messages | not partitioned | pruned at 90 d by batched delete |

**v1 status (2026-08): retention exists now, without partitions.** Live v1 grew the same
policy as an hourly bounded prune inside the reconcile sweep
(`apps/server/src/reconcile.ts`): reports > 30 d, resolved/cancelled commands > 7 d, DONE
shipments > 25 h (the pushing aggregate looks back 24 h — one hour of slack), each capped
at 5,000 rows per sweep so the first prune on a months-old world is not a minutes-long,
lock-heavy DELETE. Before that, *nothing* had ever deleted historical rows, and reports
plus resolved commands were on track to dominate every table within months. Two notes:
the 30-day report retention is flagged for product sign-off — this doc's 60 d visible /
180 d prune supersedes it if approved; and batched deletes are fine at v1's scale — the
partition design above exists so v2 never pays the dead-tuple bill at 10×.

**The unique-constraint rule** (the lesson of this section): Postgres requires every
unique constraint on a partitioned table to **include the partition key**. So the
physical DDL differs from §5's logical shape in exactly one place:

- Physical PK: `(id, resolve_at)`; physical unique: `(kind, ref_id, resolve_at)`.
- The *logical* guarantee "one event per `(kind, ref_id)`" is preserved by protocol,
  not by the physical index: an event is inserted in the same transaction that creates
  its domain row (or, for reschedules, cancel-then-insert while holding the domain
  row's lock) — there is no code path that can insert a second live event for the same
  obligation at a different `resolve_at`. This weakening is real and MUST be stated in
  the code next to the insert; the chaos suite tests double-schedule attempts.
- `event_result` avoids the weakening entirely with the `resolve_day` trick: the
  partition key is *derived from an immutable input* (`resolve_at` never changes once
  assigned), so a crash-retry recomputes the same key and the PK conflict fires exactly
  as the logical spec demands.

FKs into partitioned tables are avoided (they would fight detach); the spine and logs
reference domain rows by id without FK, and domain rows never reference the spine.

## 10. Migration discipline

Migrations are **hand-written SQL**, reviewed like code, applied by the migrator on
deploy. Zero-downtime is the default posture from day one, because a game cannot take
Tuesdays off:

**Expand → migrate → contract**, always in separate deploys:

1. **Expand** (deploy N): add the new nullable column / new table / new index
   (`CREATE INDEX CONCURRENTLY`). Old code ignores it, new code writes both.
2. **Migrate** (background): backfill in batches (≤ 5k rows, sleep between), then
   `ALTER TABLE ... ADD CONSTRAINT ... NOT VALID` followed by `VALIDATE CONSTRAINT`
   (validation scans without blocking writes).
3. **Contract** (deploy N+1 or later): flip reads, drop the old column/path. **Never
   destructive in the same deploy that stops writing** — rollback must always be
   possible with data intact.

Review checklist (every migration PR answers all of these in its description):

- [ ] Which locks does each statement take, and for how long on a production-sized table?
- [ ] Any full-table rewrite? (type changes, `SET NOT NULL` without prior validation,
      non-concurrent index) — if yes, why is it safe *here*?
- [ ] Is it reversible? What is the rollback statement?
- [ ] Backfill batched and resumable?
- [ ] Does it run green against the production-size snapshot in CI (D14)?
- [ ] Expand or contract? If contract: link the expand PR that preceded it.

## 11. Prisma usage notes

Prisma is the *client*, not the *authority*:

- **Schema authority is SQL.** Migrations are SQL files; `schema.prisma` is kept in
  sync via `prisma db pull` + generate, and CI fails on drift. Prisma cannot express
  `NULLS NOT DISTINCT`, partial indexes, partitioning, column-level grants, or most of
  §7 — the schema's load-bearing parts would silently vanish if Prisma owned it.
- **Prisma is fine for:** typed CRUD, world/admin/api reads, simple transactional
  writes, the ergonomic 90%.
- **Raw SQL is required for:** the dispatcher's claim loop
  (`FOR UPDATE SKIP LOCKED` — no Prisma equivalent; [08](08-timing-engine.md));
  `SELECT ... FOR UPDATE` row locks in settlement (v1 did this raw too);
  `INSERT ... ON CONFLICT` (Prisma `upsert` is find-then-insert and its race aborts the
  enclosing transaction — v1 lesson, pinned by the `event_score` comment);
  partition create/detach DDL; the forensic window-function queries (15 §).
- Never run `prisma migrate dev` against a shared database; never let Prisma generate a
  migration that touches a partitioned table.

## 12. Relationship diagram

```mermaid
erDiagram
  app_user ||--o{ player : "user_id (null = ghost)"
  app_user ||--o{ refresh_token : cascade
  app_user ||--o{ device : cascade
  app_user ||--o{ purchase : restrict
  device   ||--o{ push_token : cascade
  world    ||--o{ player : ""
  world    ||--o{ village : ""
  world    ||--o{ alliance : ""
  world    ||--o{ world_event : ""
  player   |o--o{ village : "owner (null = barbarian)"
  player   ||--o| alliance_member : "at most one"
  alliance ||--o{ alliance_member : roster
  alliance ||--o{ alliance_invite : ""
  alliance ||--o{ alliance_message : ""
  player   ||--o{ report : recipient
  player   ||--o{ player_badge : ""
  player   ||--o{ event_score : ""
  world_event ||--o{ event_score : standings
  village  ||--o{ building : ""
  village  ||--o{ build_queue_item : ""
  village  ||--o{ train_batch : ""
  village  ||--o{ village_unit : "garrison + support stacks"
  village  ||--o{ command : "origin / target"
  village  ||--o{ trade_offer : escrow
  village  ||--o{ trade_shipment : "from / to / home"
  scheduled_event }o..o| command : "(kind, ref_id) — no FK"
  scheduled_event }o..o| build_queue_item : "(kind, ref_id)"
  scheduled_event }o..o| train_batch : "(kind, ref_id)"
  scheduled_event }o..o| trade_shipment : "(kind, ref_id)"
  scheduled_event }o..o| world_event : "(kind, ref_id)"
  event_result |o..|| scheduled_event : "event_id — no FK (partitions)"
```

Dotted edges are id-references without FK constraints (§9). `action_log` and
`idempotency_key` reference by id only and are omitted for legibility.

## 13. Data retention and GDPR

Account deletion is a **flow**, not a `DELETE CASCADE` — because in an MMO your history
is *other players' history*. The flow: request → 30-day grace (`deleted_at` tombstone,
login disabled) → execution:

| Data | On account deletion | Why |
|---|---|---|
| `app_user` row | hard-deleted after grace | the identity itself |
| `refresh_token`, `device`, `push_token`, `idempotency_key` | cascade-deleted immediately at request | pure identity children; nothing references them |
| `purchase` | retained with `user_id` | financial/tax record; separate legal basis and clock |
| `player` (per world) | **anonymized**: `user_id → NULL`, `name → 'Ghost #<id>'` | rankings, reports, battle history stay coherent for everyone else |
| `village` | `player_id → NULL` (becomes barbarian) | v1's rule, kept — the map keeps working |
| active `command`, queues, shipments | resolve or cancel naturally | events already scheduled fire against barbarian state |
| `report` (their inbox) | deleted with the retention prune, or immediately on request | recipient-owned copies |
| `report` (in *others'* inboxes mentioning them) | retained; attacker name renders as the ghost name | it is the other player's history — see exercise 3 |
| chat messages | body retained under ghost name, or bulk-redacted on explicit request | others' conversation context |
| `event_score`, `player_badge` | retained under ghost player | leaderboard history integrity |
| `action_log` | retained until the normal 90-day partition drop | fraud/abuse legitimate-interest window (D11); never extended for deleted users |

The deletion script implements exactly this table, runs inside `gameTx`, writes its own
`action_log` entry (subject: the deleted user id), and is idempotent. A restore inside
the grace window flips `deleted_at` back.

v1's implemented flow (hardened 2026-08, `apps/server/src/routes/misc.ts`) earned three
ordering rules the script inherits:

- **Delete the player's support stationed elsewhere BEFORE barbarianizing their
  villages.** Support-stack ownership is *derived* through the source village's
  `player_id`; null that first and the filter matches nothing — the stacks sit in allies'
  villages forever as unrecallable ghost defense (and ghost population).
- **Cancel in-flight SUPPORT commands** — they would recreate exactly such stacks on
  arrival. Attacks and returns resolve naturally and disband at the now-barbarian home.
- **Settle alliance bookkeeping like a leave, per world:** a sole-member alliance
  disbands; a departing leader promotes a successor (officers first, then points, then id
  as the deterministic tiebreak) so no alliance is ever leaderless; dangling invites and
  applications are deleted. Live sockets are then disconnected in *every* world the
  account plays in — the handshake rejects the tombstoned user thereafter.

## 14. Design notes

- **Why one spine table and not per-kind due columns?** v1 had six due columns, six
  indexes, a mirrored job per row, and three recovery layers. Every new timed feature
  re-implemented scheduling. In v2 a new timed mechanic is: one domain table + one
  `kind` string. The dispatcher, ordering, idempotency, and recovery are inherited, not
  rebuilt.
- **Why `target_id bigint` (and therefore bigint villages)?** The spine is the hottest
  table in the system; its rows and its partial index carry `target_id` in every entry.
  8-byte ordered keys halve that footprint vs uuid and hash cleanly into `shard`.
  Villages never need client-mintable ids — they are born server-side.
- **Why uuid for `command` and friends?** They are created by client intents under
  idempotency keys (D9); a pre-minted uuid makes retry-safe creation natural, and
  `ref_id uuid` gives the spine one uniform reference type.
- **Why no `arrives_at` on `command`?** The moment two copies of a time exist, one of
  them is wrong after the first reschedule bug — v1's entire reconciliation apparatus
  existed to reconcile such copies. One copy; reads join (§4).
- **Why `double precision` anchors instead of integer resources?** Anchors are lines
  (03 §6): `value + rate × Δt` with fractional rates. Integer storage forces the
  fractional-anchor dance everywhere (v1 needed it for loyalty's `Int` column — we keep
  it *only* there, as the rules-level contract in [05 §6.6](05-rules-engine.md)).
  Floats never accumulate error here because every write is `anchor + rate × Δt` from a
  fresh anchor, and every game-visible amount rounds through rules.
- **Why `text + CHECK` over Postgres enums?** Enum DDL takes exclusive locks and cannot
  drop values; `CHECK` swaps ride the normal expand/contract train.
- **Rejected: EAV / generic `entity` tables.** Ten well-typed tables with real
  constraints beat one flexible table with none — §7 *is* the argument.
- **Rejected: soft-delete everywhere.** Only moderated content (chat) soft-deletes.
  Gameplay rows have real lifecycles (`status`) instead; "deleted but still here" rows
  poison every index and every count.

## 15. Common mistakes

- **`ON DELETE CASCADE` on gameplay FKs.** One admin delete of a player silently
  eating reports, badges, and battle history — the schema equivalent of `rm -rf`.
  RESTRICT by default; deletion is a flow (§13).
- **Trusting the app to maintain what a constraint could.** "The service always checks
  first" is true until the second call site. If it can be a `CHECK` or a partial
  unique, make it one (§7).
- **Nullable columns inside unique constraints** without `NULLS NOT DISTINCT` — v1's
  silent stack-duplication hole (§6.3). Postgres treats NULL ≠ NULL; know when you
  want that (`player.user_id` ghosts: yes) and when you absolutely do not
  (`village_unit`: no).
- **Statuses without a state machine.** Every `status` column here has a closed CHECK
  set and, in its owning doc, a legal-transition table; updates always guard on the
  expected prior status (`where status = 'open'`) — that guard *is* the atomic claim.
- **Indexing everything, naming nothing.** Unnamed-purpose indexes accrete, slow every
  write, and nobody dares drop them. Every index in this doc names its query; keep it
  that way.
- **Partitioning as an afterthought.** Retro-partitioning a 500 GB live table is a
  migration project measured in weeks. The churn tables are partitioned in their first
  migration, before they contain a single row.
- **Letting Prisma own the schema.** `prisma migrate dev` on a shared database, or a
  schema.prisma "cleanup" that quietly drops a partial index — the §11 division of
  authority exists because both have happened to real teams.
- **Timestamps without time zones.** `timestamp` (no tz) stores a local-time lie that
  works until the first server in another region. `timestamptz(3)`, always, everywhere.

## 16. Exercises

1. **Market escrow, dupe-proof.** Write the full SQL sequence for create-offer,
   cancel-offer, and accept-offer under two concurrent accepters. Expected outcome: you
   produce (a) the escrow decrement inside the create transaction, (b) the atomic claim
   `update trade_offer set status='accepted' where id=$1 and status='open'` returning
   row-count 1 for exactly one session, and (c) a two-terminal psql transcript showing
   the loser's transaction observing zero rows and rolling back — no resource created
   or destroyed under any interleaving. Then answer: which §7 constraint backstops you
   if the claim is forgotten?
2. **The war-room incoming query.** Spec: "all `ATTACK` commands marching toward any
   village of any member of alliance A who has `share_incoming_attacks`, with arrival
   slots, soonest first." Write the query (it joins `alliance_member → village →
   command → scheduled_event`) and design its indexes. Expected: `EXPLAIN ANALYZE` on a
   seeded 1M-command dataset shows `command_incoming_idx` per village plus the spine's
   `(kind, ref_id)` unique for each arrival — no seq scan, and cost independent of how
   many *resolved* commands history holds (that independence is what the partial index
   buys).
3. **Why must `report` never cascade-delete with `player`?** Half a page. Expected
   points: a report is evidence about *two* parties (deleting the attacker would erase
   the defender's history); D11 forensics — cascade would let a cheater self-destruct
   the evidence trail; and the correct alternative (RESTRICT + §13 anonymization).
4. **Reproduce v1's NULL hole.** Against v1's schema, insert two identical
   `(village, 'SPEAR', NULL)` stacks and show both battles' loss math would count them.
   Against v2's `unique nulls not distinct`, show the second insert fails. Expected: a
   psql transcript of both, and one sentence on why Prisma's `@@unique` did not protect
   v1.
5. **Partition drill.** Write the DDL to create tomorrow's `scheduled_event` partition,
   and the detach-and-drop for a 15-day-old one, including the "verify no pending rows"
   guard query. Expected: `DETACH PARTITION ... CONCURRENTLY`, and an explanation of
   why the guard must run *after* detach as well as before.

## 17. Definition of done

- [ ] The full schema applies from an empty database through the migration chain; a CI
      job proves it on every commit (D14).
- [ ] Every constraint and index in this document exists in the applied schema; a
      schema-diff test fails on drift (including the ones Prisma cannot see).
- [ ] Partition automation (create-ahead, detach-and-drop with guards) exists and is
      exercised in CI against a seeded spine.
- [ ] Append-only grants verified by test: the app role cannot `UPDATE`/`DELETE`
      `action_log`, and can update only `report.read_at`.
- [ ] The five hot queries (claim scan, incoming/war-room, inbox, rankings, open
      offers) have `EXPLAIN` checks pinned to their intended indexes.
- [ ] The §13 deletion script exists, is idempotent, matches the table row-for-row, and
      is covered by an integration test that deletes a user mid-battle.
- [ ] Exercises 1–5 completed and reviewed; the transcripts live next to the schema
      tests.

---

*Next: [08-timing-engine.md](08-timing-engine.md) — the heart: how the spine dispatches,
orders, and survives.*
