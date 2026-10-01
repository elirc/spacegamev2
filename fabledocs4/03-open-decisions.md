# Open Decisions — after the three fix waves

The product/design decisions the August 2026 fix waves deliberately left
open. Everything here is *working and tested* in its current form — these
are sign-offs and direction calls, not bugs. Companions:
`02-session-report-fix-waves.md` (what was done), `01-project-state.md`
(current state).

---

## 1. Offer-cap rule change (needs product sign-off)

**Context.** Accepted market offers now count their NET resource imbalance
between the two players against the same 24h `DIRECT_SEND_DAILY_CAP`
(100k, `packages/shared/src/config/market.ts`), enforced in
`apps/server/src/services/market.ts` `acceptOffer` with the same
`PUSHING_CAP` error as direct sends. Without it, lopsided offers were an
uncapped pushing channel (post 3000-for-1000 all day, an accomplice
snipes each one → 2,000 net per round-trip) — recreating exactly the hole
the SEND cap closed. Balanced trades net ~0 and are unaffected; own
villages are exempt.

**This is a game-rule change**: a deliberately generous trade between two
consenting players is now capped, where before only direct sends were.

**Options.**
- (a) Keep as implemented — one shared 100k/24h net-transfer budget per
  player pair, covering sends and offers uniformly.
- (b) Separate (larger) budget for offer imbalance, on the theory that
  offers are public and sniping is at least contestable.
- (c) Bound offers structurally instead (tighten the existing 3:1 ratio
  and drop the net accounting).

**Recommendation.** (a). One number is explainable, the pair-wise *net*
accounting already forgives ordinary market activity, and (c) still leaks
(a 3:1 offer transfers 2/3 of its face value per round-trip). Revisit the
100k constant, not the mechanism, if legitimate players hit it.

## 2. Report retention: 30 days (needs product sign-off)

**Context.** Reports were kept forever; on an active world Report becomes
the dominant table within months. The reconcile sweep now prunes reports
older than 30 days (bounded 5,000/sweep, `apps/server/src/reconcile.ts`).
Engineering picked 30d unilaterally — the *number* is product's call.
(Command 7d / shipment 25h retention is pure mechanics history with no
player-facing value and needs no sign-off.)

**Options.**
- (a) Ratify 30 days flat.
- (b) Tiered: battle/conquest reports 90d, scout/trade/system 14-30d —
  players care about their war history far longer than trade receipts.
- (c) Archive instead of delete (cold table or object storage) — keeps
  forensics for moderation/anticheat at storage cost.
- (d) Extended retention as a premium perk (fits the documented
  monetization stack in `fabledocs3/feature-ideas-research.md`).

**Recommendation.** (a) now to stop the bleeding, with (b) as the fast
follow once report `type` is worth splitting on — it's a one-line change
to the prune's `where`. Note (d) touches the EU Digital Fairness Act
analysis before shipping.

## 3. Standings/rankings TTL cache (deliberately not built)

**Context.** Event standings and rankings are computed DB-side per
request (SQL aggregates — already the wave-1 fix for the old O(players)
JS version). There is still no cache, so every poll recomputes. This was
an explicit product decision: freshness of a live leaderboard is a
product property, not an engineering default.

**Options.**
- (a) Status quo: always fresh, cost grows with world size × poll rate.
- (b) Short Redis TTL (15-60s) per (world, event) key — bounded staleness,
  ~free to implement, single-process-safe.
- (c) Precomputed standings on a schedule (materialized or event-end
  only), with live "your own score" reads.

**Recommendation.** Stay at (a) until a world approaches ~1k active
players or standings show up in slow-query logs, then (b) at 30s. A
sprint leaderboard that lags 30s is indistinguishable to players; do not
build (c) speculatively.

## 4. ABBA lock-order quirk (engineering debt, low urgency)

**Context.** Queue-item handlers and capture paths acquire village/player
row locks in different orders, so a rare interleaving can deadlock. The
wave-3 `gameTx` fix (unwrapping Prisma's `P2010`-wrapped `40P01`) means
the victim now genuinely retries and the interleaving self-resolves —
the quirk is *neutralized, not removed*.

**Options.**
- (a) Accept: deadlock-retry is the designed recovery path; frequency is
  negligible.
- (b) Canonical lock-ordering pass (always village-before-player, sorted
  by id) across `workers/handlers.ts`, `services/market.ts`,
  `services/commands.ts`.

**Recommendation.** (a) for v1 — the retry is now tested and every lock
site is raw SQL where ordering is auditable later. Schedule (b) into the
v2 rebuild (`fabledocs2/`) where the transaction layer is being redesigned
anyway. Monitor: retry-exhaustion errors in logs would reopen this.

## 5. Commit the working tree (process, not product)

**Context.** All three waves — 53 modified code files (+2,209/−377) plus 7
new files (two migrations, two test files, three mobile modules), migrations
`ci_unique_names` + `perf_indexes_alliance_shipment`, tests at
shared 44 / server 70 / mobile 19, live smoke test passed — are sitting
uncommitted on top of `11522fe`.

**Recommendation.** Commit as three logical commits (one per wave) or one
squash, and let CI re-confirm on the runner. The migrations make the
working tree the only place the DB schema and code agree — an accidental
`git checkout .` currently loses ~60 verified fixes.
