# Live-Ops Calendar — An 8-Week Rotation on the Existing Event Engine

**Status: proposed operating plan.** This turns Part 2 of
`feature-ideas-research.md` ("cadence discipline") into a concrete,
repeating 8-week calendar, built as directly as possible on the event
engine we already run. Companion docs: `pm-onboarding.md` §9 (what the
engine does today), `roadmap-proposals.md` (features some weeks assume).

---

## 1. What the engine gives us for free (verified against the code)

From `apps/server/src/services/events.ts` and the August fix waves:

- **Scheduler**: `ensureUpcomingEvents()` keeps exactly **one** event
  SCHEDULED or ACTIVE per open world, rotating `LOOT_RACE → BARB_HUNT →
  POINTS_SPRINT` (`count % EVENT_TYPES.length`), 60-min lead, 48h
  duration, 20k/20k/20k prize.
- **Arbitrary events**: `createEvent()` already takes any type, start
  offset, duration, and prize — admins can hand-schedule today. A
  calendar is "replace the rotation formula with a table," not a new
  engine.
- **Scoring**: `recordEventProgress(worldId, playerId, kind, amount, tx)`
  with `ProgressKind = "LOOT" | "BARB_WIN"`, called from the battle
  worker inside its transaction, race-free `ON CONFLICT` upsert.
  POINTS_SPRINT instead diffs live points against a baseline snapshot —
  transactional at start, and mid-event joiners get baselines seeded
  (`seedSprintBaselines`) since the August wave.
- **Payouts**: atomic (claim + prizes + badge + reports in one tx),
  50/30/20 over the top 3, permanent winner badge, results pushed.
- **Type extensibility is cheap**: `Event.type` is a plain `String`
  column (confirmed in `schema.prisma`), so new types are a
  `packages/shared` change (`EVENT_TYPES`, `EVENT_LABELS`, zod enum) +
  a progress hook — **no DB migration**.

What it does *not* give us (the engine asks in §4): two concurrent
events (solo + alliance track), alliance-level scoring, per-target
distinct counting, and world modifiers (double-loot style).

---

## 2. The 8-week rotation

Slots per week: **Major** (48h, starts Mon 18:00 UTC), **Minor** (48h,
starts Thu 18:00 UTC), and on alternating weeks an **Alliance track**
event (72h, starts Fri 17:00 UTC — deliberately overlapping the weekend).
All times shift by world; fast worlds keep wall-clock cadence (events are
wall-clock, only game timers scale with speed).

| Week | Major (Mon, 48h) | Minor (Thu, 48h) | Alliance track (Fri, 72h) |
|---|---|---|---|
| 1 | Loot Race | Architect Sprint * | — |
| 2 | Points Sprint | Defense Day * | Alliance Mobilization * |
| 3 | Barb Hunt | Scout Week * | — |
| 4 | Loot Race | Trade Baron * | Alliance Mobilization * |
| 5 | Points Sprint | Architect Sprint * | — |
| 6 | Barb Hunt | Defense Day * | Alliance vs. Alliance War * |
| 7 | Loot Race | Scout Week * | — |
| 8 | Points Sprint | **King of the Derelict** * (weekend marquee, replaces Minor) | — |

\* = new event type, specced in §3. The three shipped types anchor every
Major slot, so the calendar degrades gracefully: any new type that isn't
ready simply leaves its slot empty and the world still runs the v1
cadence (one event always live).

Why this shape: research Part 2's target state is (1) a solo event
always live, (2) an alliance event live or imminent, (3) a visible
calendar landmark. Majors + Minors give ~4 days/week of live solo
events with breathing gaps (fatigue is a genre killer — deliberate dead
air on Wed/Sun); the alliance track lands bi-weekly; week 8's marquee is
the landmark that makes the cycle legible ("Derelict week is coming").

### Prize curves (consistent with today's 20k scale)

| Slot | Prize pool (wood/clay/iron each) | Split |
|---|---|---|
| Major | 20,000 (today's standard) | 50/30/20 top 3 |
| Minor | 10,000 | 50/30/20 top 3 |
| Alliance Mobilization | tiered, no ranking: 2k → 5k → 10k per member at 3 alliance milestones | every member of any alliance that hits the tier |
| Alliance vs. Alliance War | 15,000 per member of the winning side (cap: 40 members) | winner takes it; loser gets reports + a participation badge |
| King of the Derelict | 40,000 per member of the holding alliance (cap: 40) + a unique badge | holder at deadline |

Rationale: Majors stay the familiar number; Minors at half keep new
types low-stakes while they're being tuned; alliance payouts are
*per-member with a cap* so the reward can't push mega-alliance
snowballing (a 200-member blob gets the same per-capita prize as a
40-member alliance — research Part 0 §3's killer #2 respected).
Milestone tiers instead of top-3 ranking on Mobilization deliberately
remove the inter-alliance arms race from the one event meant to be
about internal participation.

---

## 3. New event types — spec sketches

Each entry: scoring, `ProgressKind` hook + call site, new server pieces,
anti-collusion. The general anti-collusion posture inherited from
August: self-attacks are impossible (`BAD_TARGET`), direct sends and
lopsided offers are net-capped per player-pair (`PUSHING_CAP`), so
resource-feeding a scorer is already rate-limited at the economy layer.
Event rules below only need to close what's left.

### ARCHITECT_SPRINT — "most building points completed" (Minor)
- **Score**: `basePoints`-weighted building levels completed while the
  event is ACTIVE (a WAREHOUSE level = 3, an HQ level = 10 — reuses the
  points config, so score ≈ points gained from construction).
- **Hook**: new `ProgressKind` `"BUILD"`, one `recordEventProgress` call
  in the `build.complete` handler (`workers/handlers.ts`), which is
  already inside the claim transaction.
- **New pieces**: enum/label entries only. The cheapest new type — build
  first, validate the extension path.
- **Anti-collusion**: construction is self-funded; the pushing caps
  bound outside funding. No special rule.

### DEFENSE_DAY — "most attacker population destroyed defending" (Minor)
- **Score**: population value of attacking units killed while defending —
  at home or as stationed support (supporters already get per-origin
  loss attribution, so credit splits correctly).
- **Hook**: `ProgressKind` `"DEF_KILL"` recorded in the battle worker
  where defender-side losses are computed; support contributors each get
  their share inside the same tx.
- **New pieces**: enum/labels + the hook + pop-weighting helper.
- **Anti-collusion**: the riskiest type — a friend can throw axes at
  your wall all night. Two rules: (1) kills credited from any single
  attacking **player** cap at **25% of your final score** (needs a
  per-(event, scorer, attacker) tally — small `EventScoreContrib` table,
  pruned with the event); (2) attacks from your own alliance never
  score. Barbarians never attack, so there's no PvE inflation path.

### SCOUT_WEEK — "successful scouts on distinct targets" (Minor)
- **Score**: +1 per successful scout per **distinct** target village;
  repeat scouts on the same target don't add.
- **Hook**: `ProgressKind` `"SCOUT"` at scout resolution in the battle
  worker.
- **New pieces**: distinctness needs `EventScoreTarget` (eventId,
  playerId, targetVillageId, `@@unique` on the triple) — insert with
  `ON CONFLICT DO NOTHING`; score increments only on a fresh row.
  Pruned when the event's scores prune.
- **Anti-collusion**: scouts cost resources and die to scout defense,
  so spam self-limits; own-alliance targets don't score. Note the
  pleasant side effect: Scout Week floods the world with intel the week
  before the alliance war (week 6) — that adjacency is intentional.

### TRADE_BARON — "most offer volume with distinct partners" (Minor)
- **Score**: total resources moved through **accepted market offers**
  (both legs), with each counter-party contributing at most **20%** of
  your final score (diversity requirement — the research doc's own
  anti-collusion note).
- **Hook**: `ProgressKind` `"TRADE"` at offer-acceptance commit in
  `services/market.ts` (the same tx that now runs the net-imbalance
  cap — the hook rides a path that's already collusion-aware).
- **New pieces**: enum/labels + per-partner tally (reuses
  `EventScoreContrib` from Defense Day — build that table once, share
  it).
- **Anti-collusion**: three stacked layers — 3:1 ratio, `PUSHING_CAP`
  net-imbalance cap, and the 20% diversity cap. Direct SENDs
  deliberately don't score (they're logistics, not trading, and they're
  the historical pushing channel).

### ALLIANCE_MOBILIZATION — shared milestone meter (Alliance track)
- **Score**: alliance-level meter filled by member actions, quota-
  weighted: barb wins ×10, building points ×1, units trained (pop) ×2,
  offer volume ÷100. Three milestones (e.g. 10k / 30k / 60k meter
  points for a 20-member alliance — scale by member count at start).
- **Hooks**: reuses `"BARB_WIN"`, `"BUILD"`, `"TRADE"` plus new
  `"TRAIN"` in the `train.complete` handler.
- **New pieces**: the big one — **alliance-level scoring**. Add
  `EventScore.allianceId` (nullable; set for alliance events) and
  snapshot each player's alliance **at event start** (mid-event
  alliance-hoppers keep scoring for their original team — kills
  mercenary hopping). Standings aggregate by that snapshot. Payout
  iterates members (tenure ≥ 7 days at event start — requires the
  `Player.allianceJoinedAt` migration from roadmap proposal 4; tenure is not
  derivable from existing rows) inside the existing atomic end-transaction,
  capped at 40 payouts.
- **Anti-collusion**: milestones-not-rankings removes inter-alliance
  incentive entirely; per-member contribution to the meter caps at 15%
  so one whale can't solo the tiers (participation is the point).

### ALLIANCE_WAR — matched 1v1 alliance scored war (Alliance track)
- **Score**: offense + defense **only against the paired rival**:
  village captures ×500, attacker-pop killed ×1 defending, ×0.5
  attacking.
- **Matchmaking**: pair alliances by rank (1v2, 3v4…) among alliances
  that opt in during a 48h signup window; unpaired alliances sit out.
- **New pieces**: pairing metadata on the Event row (JSON: pairs),
  signup route, and rival-filtered hooks in the battle/conquest paths.
  The diplomacy feature (`roadmap-proposals.md` #5) makes this dramatic
  (auto-declares WAR for the duration) but is not a hard dependency.
- **Anti-collusion**: the pair is the containment — third parties can't
  feed score, and thrown matches cost real villages and re-summed
  points (August conquest fixes made capture-count unfakeable without
  real loss). Signup is opt-in, so farm-alliances simply don't queue.

### KING_OF_THE_DERELICT — hold the special village (marquee, week 8)
- **Score**: none during — the winner is the alliance whose members'
  **support is stationed** in the special village at the deadline
  (mechanics literally exist: support stacking with per-origin
  attribution).
- **Flow**: at event start, spawn one high-wall barbarian village at the
  world's center-most free tile (`findFreeTileNear` — the August
  worldgen helper does exactly this probe efficiently). It's visible,
  marked on the map, attackable and supportable like any barb, but
  **not capturable** (nobles bounce — one check in the conquest path).
  At the deadline, the end-handler reads its `VillageUnit` support
  rows, groups by the supporters' alliance snapshot, and the plurality
  holder wins.
- **New pieces**: spawn/despawn in start/end handlers, the
  no-capture flag (`Village.isEventSite` boolean — one migration, the
  only one this whole calendar needs besides the small score tables),
  map badge, payout iteration. The biggest build in this doc: size M
  on its own.
- **Anti-collusion**: collusion *is* the event (alliances teaming on a
  hold) — that's diplomacy, allowed. Real risks: (1) the strongest
  alliance stomps — accept for v1, it's a world-politics generator, and
  the week-6 war event gives challengers a sharpening stone; (2) a
  last-second support snipe — arrival timing is server-authoritative
  and the deadline is exact, so sniping is skill, not abuse; (3) push
  spam from the world-visible battle — existing 30s per-player+title
  throttle covers it.

---

## 4. Engine changes the calendar needs (one-time, ordered)

1. **Rotation table instead of `count % 3`** — a `CALENDAR` config array
   in `packages/shared` (slot, weekday, hour, type, duration, prizes);
   `ensureUpcomingEvents()` walks it per world. Solo-only calendar works
   with today's one-event invariant relaxed to **one per track**. (S)
2. **Two tracks** — the "exactly one scheduled-or-active" check becomes
   per-track (`Event.track: "SOLO" | "ALLIANCE"` — string column, no
   enum migration needed; default SOLO). (S)
3. **Shared score plumbing** — `EventScoreContrib` (per-source tallies
   for Defense Day + Trade Baron caps), `EventScoreTarget` (Scout Week
   distinctness), `EventScore.allianceId` snapshot. All pruned by the
   reconcile sweep's retention family, bounded per pass like everything
   else. (S–M)
4. **New ProgressKinds + hooks** — `BUILD`, `TRAIN`, `DEF_KILL`,
   `SCOUT`, `TRADE` at the call sites named in §3; each hook is a few
   lines inside an existing transaction, mirroring the two shipped
   hooks at `workers/handlers.ts:394` and `:402`. (S each)
5. **Event-site village flag** — for King of the Derelict only. (S)

Rollout that de-risks itself: ship 1+2 with **Architect Sprint** alone
(zero new tables) → add Defense Day + Trade Baron (Contrib table) →
Scout Week (Target table) → Mobilization (alliance scoring) → War
(pairing) → Derelict (marquee). Each step is independently shippable
and the calendar table makes un-shipping a config edit.

## 5. Operating notes

- **Measure before tuning**: standings endpoints are uncached by
  explicit product decision (see `pm-onboarding.md` §15) — if calendar
  traffic changes that math, the TTL-cache decision reopens with data.
- **Prize inflation watch**: this calendar roughly triples weekly prize
  outflow vs. today's single rotating event (~60k/week → ~190k/week per
  world in Major+Minor pools). That's still small against mid-game
  production, but it's the number to watch in the economy dashboard we
  don't have yet — the analytics prerequisite, one more time.
- **Copy**: every new type needs `EVENT_LABELS` copy; if the space
  re-theme lands, names come from `naming-review.md` §9 (Derelict Sweep
  et al. — King of the Derelict was named to fit either theme).
