# Session Report — Audit, Hardening, Quality Infrastructure & Docs

What was done across this working session, in order. Companion:
`01-project-state.md` is the resulting state of the project with diagrams.

---

## 1. Ten-agent audit

Ten parallel agents tested and reviewed the app: codebase/feature inventory,
server build+tests, auth, trading, worlds/chat, events/profiles, mobile,
shared package, DB/infra, and a security+perf review. Combined they produced
~40 findings ranging from a confirmed merchant-capacity exploit (measured:
6-merchant village driven to 30 merchants in flight) to N+1 query bombs, a
prize-payout atomicity hole, cross-package drift, and the discovery that the
integration suites had been **silently self-skipping** (no `.env`, and
`PrismaClient` ignored the code's own URL fallback) — meaning "tests pass"
had been partially hollow.

## 2. Fix wave (commit `7bf152b`, 42 files, +1,210/−227)

Every finding fixable at code level was fixed:

- **Auth**: jti-based refresh-token rotation (one redemption per token) + a
  `RefreshToken` table, `POST /auth/logout` (single/everywhere), revocation
  on ban/delete, HS256 pinning, hardened dev-secret boot guard (staging +
  non-local DB covered), deleted-account login 500→401, deletion now
  anonymizes every player row across worlds.
- **Abuse surface**: global Redis-backed per-IP rate limit + stricter
  per-route overrides (world join), opt-in `trustProxy`, socket handshake
  rate limit + 5-sockets-per-player cap, socket/REST world-resolution
  alignment, input length/bounds everywhere (email, tokens, chat, map).
- **Economy exploits**: merchants now *reserved* by open offers (closes the
  oversubscription exploit), 10-open-offers-per-village cap, warehouse-cap
  losses reported on trade deliveries, negative-cost spend guard.
- **Correctness**: event-end claim+payout+badge+reports in ONE transaction
  (crash can no longer eat prizes), event standings world-scoped, per-type
  battle losses apportioned by largest remainder so applied losses exactly
  match reports, `LUCK_RANGE` imported instead of copied.
- **Perf**: POINTS_SPRINT standings computed DB-side (was O(world-players)
  in JS — the cheapest DoS in the app), alliance rankings/directory as SQL
  aggregates, `GET /villages` parallelized, 3 new indexes.
- **Moderation/UX**: admin world-chat deletion (audited), profanity parity
  across both chats, chat body trim/control-char rules, case-insensitive +
  padding-proof player names, WORLD_FULL as a clean 4xx.
- **Mobile**: 4 missing alliance socket listeners, chat polling fallback,
  dead state removed, best-effort server-side logout.
- **Infra**: compose ports loopback-only, ioredis error listener, BullMQ
  age+count retention, bench script requires `BENCH=1` + localhost DB,
  limiter eviction and push-throttle fixes.

## 3. Test expansion (same commit)

- `packages/shared/tests/schemas.test.ts` — 11 unit tests for the new
  validation rules.
- `apps/server/tests/hardening.integration.test.ts` — 15 integration tests
  locking the fixes as regressions: rotation/replay/logout, merchant
  reservation (the exact exploit), offer cap, standings scoping +
  correctness, chat moderation, name impersonation, economy guards,
  rankings.

Result at push time: shared 44/44, server 57/57, typecheck clean ×3
packages. Pushed to `github.com/elirc/spacegamev2` as `7bf152b`.

## 4. Documentation packs

- **fabledocs3/** (local, unpushed):
  - `pm-onboarding.md` — game explainer + complete 15-system feature
    inventory + PM orientation (open product questions, vocabulary,
    reading order).
  - `naming-review.md` — critique of every player-facing name + full
    coherent space-theme mapping ("Starhold": Colonies, Derelicts,
    Alloy/Silicate/Plasma, Envoys, exile to the Outer Rim…), with a
    config-only re-skin feasibility note.
  - `feature-ideas-research.md` — web-research-backed brainstorm (Tribal
    Wars/Travian/OGame monetization archaeology, Last War/Whiteout
    Survival live-ops lessons, Neptune's Pride async-diplomacy design, EU
    Digital Fairness Act constraints) → feature/event ideas + a
    three-layer, regulation-clean monetization stack + top-5 picks.

## 5. Quality-infrastructure wave (this final block)

### CI pipeline — `.github/workflows/ci.yml`
GitHub Actions on push/PR: pnpm + Node 22, Postgres 16 + Redis 7 service
containers, migrations applied, typecheck ×3, **lint**, shared tests,
server tests with an explicit **anti-hollow-green guard** (the job fails if
the integration suites report "skipped" — the exact failure mode the audit
found), mobile tests.

### Anti-pushing cap on direct sends (the anticheat doc's top HOLE)
- `TradeShipment.kind` column (`SEND` | `OFFER`; migration
  `shipment_kind_for_send_cap`) so ratio-compensated offer legs are exempt.
- `DIRECT_SEND_DAILY_CAP = 100_000` (shared config): max resources one
  player can direct-send another per rolling 24h, all villages pooled;
  own-village logistics exempt. Enforced in `sendResources` with a clear
  remaining-quota error; locked by a new integration test (cap exhaustion,
  `PUSHING_CAP` rejection, per-recipient bucket isolation).

### Expired refresh-token cleanup
Hourly purge wired into the existing 60s reconcile sweep (was only cleaned
opportunistically per-user on refresh; abandoned accounts accumulated rows).

### Lint/format toolchain
ESLint 10 flat config (typescript-eslint recommended, non-type-checked) +
Prettier at the workspace root; `pnpm lint` / `format` / `format:check`.
First full run found only 8 problems — all fixed (2 genuinely useless
assignments, an unused import left by the fix wave, a disable-comment for an
uninstalled rule, CJS config false-positives now scoped). **Lint is clean**
and runs in CI.

### Mobile test suite (was: zero tests)
Vitest (node env, expo modules mocked) — 17 tests / 3 files:
- `session.test.ts` — secure-store persistence, hydration, logout
  semantics incl. best-effort revocation and network-failure safety.
- `client.test.ts` — bearer auth, 401 → single-flight refresh → exactly
  one retry, session-ending vs. session-preserving refresh failures,
  ApiError mapping.
- `socket.test.ts` — every server event has a registered handler
  (including the 4 added in the fix wave), event→invalidation mappings,
  token refresh reuses the live socket.

### Live boot verification (end-to-end, real process)
`pnpm start` on the real DB/Redis:
- Boot reconcile drained 10 overdue timers (recovery net observed live)
- `GET /health` 200
- Register over HTTP → real village spawned; **Redis-backed rate limiter
  live** (x-ratelimit headers with the per-route limit)
- Authed `GET /villages` → correct village state
- `POST /auth/refresh` → new pair; **replaying the consumed token → 401**
  (rotation verified against the live server, not just tests)
- Socket.io handshake without a token → `44 {"message":"unauthorized"}`
  (auth middleware verified at the namespace-connect step)
- Clean shutdown.

## 6. Verification totals (end of session)

| Check | Result |
|---|---|
| Typecheck (shared / server / mobile) | clean ×3 |
| Lint (whole monorepo) | clean |
| Shared tests | 44/44 |
| Server tests (live Postgres/Redis) | 58/58 |
| Mobile tests | 17/17 |
| Live boot round-trip | all steps verified |

## Known items deliberately not done

- Password reset / email verification (needs an email provider)
- Report/message archival strategy (design decision)
- Mobile UI for cancel-command, recall-support, news, rename (feature work)
- Remaining anticheat HOLEs deferred to v2 by the repo itself (botting,
  self-attack shuttle, event-score farming — the *pushing* HOLE is now
  closed)
- fabledocs3/, fabledocs4/, and the quality-infrastructure wave are **not
  yet committed/pushed** — awaiting the word.
