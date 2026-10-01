# Warband app review and test report

**Review date:** September 4, 2026  
**Version reviewed:** working tree on commit `11522fe`, including the existing uncommitted changes.  
**Environment:** Windows, Node 22.16.0, pnpm 9.12.3, disposable PostgreSQL 16 and Redis 7 containers.

The app has a substantial working game loop and useful regression coverage: **134 existing tests passed**. The highest-priority findings are predictable deployment secrets, alliance concurrency failures, session refresh races, and unbounded waits on Redis. The Android bundle is also blocked by a broken local dependency installation. Passing the existing tests does not cover these failures: additional review probes and a bundle export reproduced them.

Application code was reviewed without implementing fixes. The report and reproduction artifacts are the deliverables; the pre-existing working-tree changes were preserved.

## Coverage and results

| Check | Result |
| --- | --- |
| Typecheck across shared, server, and mobile | Passed; shared build also completed |
| Root ESLint check | Passed |
| Shared rules, formulas, combat, and schemas | 44/44 passed |
| Existing mobile session, API client, and socket mapping tests | 19/19 passed |
| All seven migrations on a fresh review database | Passed |
| Server suite against real PostgreSQL and Redis | 71/71 passed in six files; no skipped tests |
| Additional mobile refresh-race probes | 3/3 reproduced the defects described in finding 3 |
| Additional server probes | Reproduced alliance creation/leadership races, changing finished-event scores, and retained push-token association |
| Authorization spot checks | Unauthenticated `/me`: 401; another player's village: 403; non-admin ban attempt: 403 |
| Production environment guard probe | Accepted the example file's public placeholder secrets |
| Redis unavailable probe | Scheduling promise still pending after 2 seconds; rejection handler never ran |
| Database unavailable probe | Both authenticated read and refresh returned 401 instead of an infrastructure error |
| Expo web export | Blocked: required `react-native-web` dependency is missing |
| Expo Android JavaScript export | Failed after processing 1,152 modules: cannot resolve `react-native-screens`; its installed junction points to missing package content |
| Live HTTP, Socket.IO, and BullMQ smoke | Passed: health 200, registration 201, village read 200, authenticated socket connected, build 201, real timer upgraded Timber 1→2, completion event received, queue emptied |
| Interactive browser inspection | Blocked by browser tooling initialization error: `Cannot redefine property: process` |

The review covered the server route groups, auth and token lifecycle, resource/build/train/march/conquest/trading services, events, workers and reconciliation, Prisma schema/migrations, client routes and state/query/socket/notification layers, shared game rules, package scripts, CI, and project documentation. Particular attention went to ownership changes, concurrent requests, offline recovery, and client/server agreement.

**Limits:** No physical Android/iOS device testing, iOS native build, app-store signing, real push delivery, screen-reader exercise, visual layout inspection, soak/load test, dependency vulnerability audit, or production deployment test. The local integration timings should not be treated as performance benchmarks. Fresh migrations were tested; upgrading a populated legacy database with conflicting case-insensitive names was not.

## Prioritized issues

### 1. High — production accepts the example file's predictable JWT secrets

**Evidence:** [`.env.example`](../../.env.example), lines 6–7; [`env.ts`](../../apps/server/src/lib/env.ts), lines 50–62. The example uses `change-me-in-production` and `change-me-too-in-production`, while the guard rejects only the different `dev-secret-change-me` / `dev-refresh-secret-change-me` defaults.

**Reproduction:** Set `NODE_ENV=production` and the example values, then import the environment module. The probe printed `{"acceptedProductionExampleSecrets":true}` and exited successfully.

**Impact:** A deployment made from the documented setup can accept publicly known signing keys. Anyone with those keys and a known user ID could forge that user's access token. This is a conditional deployment vulnerability; this review did not establish that any deployed instance uses these values.

**Suggested fix:** Reject every documented placeholder and empty/weak secrets in deployment environments, make the example clearly fail until secrets are generated, and add a production startup test. If a real deployment used these placeholders, rotate its keys.

### 2. High — concurrent alliance mutations break membership and leadership invariants

**Evidence:** [`alliances.ts`](../../apps/server/src/routes/alliances.ts), creation around line 159 and leadership transfer around lines 448–460. Both operations read membership/role before taking a lock that protects those decisions.

**Reproduction:** Two simultaneous create requests by one player, with different tags, both returned 201. One resulting alliance had zero members. Two simultaneous transfers from the same leader to different members both returned 200 and left **two leaders** in the alliance. Raw results are in [`server-probe-results.json`](server-probe-results.json).

**Impact:** Bypasses the one-alliance creation/cooldown intent, reserves orphaned tags, and gives multiple players leader authority.

**Suggested fix:** Serialize membership changes on the relevant player and alliance rows, re-read authorization under those locks, and make transfers conditional on the actor still being leader. Add database enforcement for at most one leader per alliance where practical. Test create/create, transfer/transfer, join/join, and leave/join interleavings with consistent lock ordering.

### 3. High — an in-flight refresh can restore or replace the wrong session

**Evidence:** [`client.ts`](../../apps/mobile/src/api/client.ts), lines 15–40; [`session.ts`](../../apps/mobile/src/stores/session.ts). The shared refresh promise captures a token but applies its result to whatever session exists when the response arrives.

**Reproduction:** Three isolated mobile probes passed by asserting the incorrect behavior:

1. Start refreshing account A, log out, then complete the refresh: A becomes signed in again.
2. Start refreshing A, log out, sign in as B, then complete A's refresh: A's tokens overwrite B's tokens while the stored player ID remains B's.
3. Repeat the account switch but reject A's old refresh with 401: B is logged out.

**Impact:** Logout and account isolation are unreliable during slow network responses. Requests can run under an account different from the one the user just selected.

**Suggested fix:** Track a session generation/version, apply refresh responses only if the originating session is still current, and invalidate or abort old requests on logout/account change. Guard both token writes and logout-on-refresh-rejection. Convert the supplied probes into regression tests asserting that the new/current session remains unchanged.

### 4. High — Redis outages still leave game requests and recovery waiting indefinitely

**Evidence:** [`redis.ts`](../../apps/server/src/lib/redis.ts), lines 4–9; [`queues.ts`](../../apps/server/src/lib/queues.ts), line 41; [`villages.ts`](../../apps/server/src/routes/villages.ts), post-commit build/train scheduling; [`index.ts`](../../apps/server/src/index.ts), lines 17 and 51–53; [`handlers.ts`](../../apps/server/src/workers/handlers.ts), lines 35–43.

**Reproduction:** Point the scheduling connection at an unused loopback Redis port and call `scheduleGameJob`. After 2 seconds the promise was still pending and its catch handler had not run. The connection is configured for unlimited retries and an offline queue.

**Impact:** The route's `.catch(...)` handles rejection, but not a promise that never settles. A build, march, or trade can commit to PostgreSQL and leave the HTTP request hanging; a user retry can create another action. Startup can wait on event scheduling before listening, or wait on reconciliation before starting the recurring recovery sweep. Worker scheduling also precedes notification emission, so the same outage can withhold updates after a successful database commit.

**Suggested fix:** Give producer operations a bounded failure policy separate from the worker's persistent connection. Prefer a transactional outbox for durable scheduling and notification work. Return a successful committed action independently of Redis availability, and ensure the recovery sweep starts even when initial scheduling stalls. Add outage tests for the actual routes and process boot; the probe here verifies the underlying scheduling behavior.

### 5. Build blocker — Android export fails because a local dependency link is broken

**Evidence:** `pnpm --filter @warband/mobile exec expo export --platform android --output-dir .review-android-export` failed after processing 1,152 modules. Metro could not resolve `react-native-screens` imported by React Navigation native-stack. The mobile manifest declares the dependency, but the installed `apps/mobile/node_modules/react-native-screens` junction points to a pnpm package location whose `package.json` is missing.

**Impact:** The current installation cannot produce the Android JavaScript bundle through this export path. This is a confirmed local installation problem, not proof of a source-code or lockfile defect. Typechecking and existing tests do not exercise Metro's dependency graph. The root build pipeline also has no mobile build task.

**Suggested fix:** Repair dependencies with a frozen-lockfile installation, verify the pnpm links, then rerun native export and add a bundle check to CI. If resolution still fails in a clean installation, investigate Metro's monorepo configuration and peer compatibility. A clean-clone or signed-device build was not performed in this review.

### 6. Medium — completed Points Sprint standings keep changing

**Evidence:** [`events.ts`](../../apps/server/src/services/events.ts), lines 110–126 and 150–162; [`community.ts`](../../apps/server/src/routes/community.ts), lines 324–335. Sprint standings always calculate `current player points - baseline`, including after the event is finished.

**Reproduction:** Finish a sprint with a score of 100, increase the player's points afterward, then request standings. The event remained `FINISHED`, but the reported score changed to **200**.

**Impact:** Historical rankings can disagree with prizes, winner badges, and result reports. A late event-end worker can also include points earned after the advertised deadline.

**Suggested fix:** Persist final scores and ranking when an event ends, serve those values for finished events, and define event-boundary accounting using authoritative timestamps. Test both post-event changes and delayed processing.

### 7. Medium — push registrations survive logout and can belong to multiple accounts

**Evidence:** [`auth.ts`](../../apps/server/src/routes/auth.ts), line 185; [`villages.ts`](../../apps/server/src/routes/villages.ts), push registration around line 321; [`schema.prisma`](../../apps/server/prisma/schema.prisma), `User.expoPushToken`; [`push.ts`](../../apps/server/src/lib/push.ts).

**Reproduction:** A successful logout returned 204 while the user's stored device token remained. The schema allowed two fixture accounts to retain the same token. The probe deliberately used an invalid Expo token and sent no real push notification.

**Impact:** A shared device can keep receiving the previous account's battle alerts or alliance mention text after logout/account change. Conversely, one token per user means signing in on a second device replaces the first device's registration.

**Suggested fix:** Store device/session registrations separately, enforce token ownership, transfer a registration on account change, and remove the relevant registration on logout. Include world identity in push payloads so a notification from another world can navigate to the correct context.

### 8. Medium — database outages are misreported as invalid credentials

**Evidence:** [`auth plugin`](../../apps/server/src/plugins/auth.ts), line 67; [`auth routes`](../../apps/server/src/routes/auth.ts), line 179; client refresh rejection handling at [`client.ts`](../../apps/mobile/src/api/client.ts), line 31.

**Reproduction:** With a validly signed token and PostgreSQL pointed at an unavailable local port, `/me` and `/auth/refresh` both returned 401 with invalid-token messages.

**Impact:** The mobile client interprets a transient database failure as session revocation and deletes the user's credentials. An infrastructure incident can force users to sign in again.

**Suggested fix:** Separate JWT verification failures from database exceptions. Return an appropriate 5xx/503 for infrastructure failures, preserve the session on those responses, and log the actual failure.

### 9. Medium — map-prefilled attacks lose the alliance warning

**Evidence:** [`map.tsx`](../../apps/mobile/app/(game)/map.tsx), prefill around line 53; [`game.ts`](../../apps/mobile/src/stores/game.ts), `RallyPrefill`; [`rally.tsx`](../../apps/mobile/app/(game)/village/rally.tsx), lines 35, 55, and 128.

**Code-confirmed behavior:** Map selections know their relation, but the prefill does not carry it. Rally reconstructs every prefilled target with `relation: "enemy"`. The warning only appears when the relation is `"alliance"`.

**Impact:** Selecting an ally on the map and pressing Attack bypasses the intended friendly-fire warning. Coordinate lookup can show it, so the behavior depends on how the user selected the target. This was traced in source, not clicked in a browser.

**Suggested fix:** Preserve target identity/relation in the prefill, refresh the target's current ownership before confirmation, and test map-to-rally navigation for allies and enemies.

### 10. Medium — the mobile client omits command cancellation and support recall

**Evidence:** [`commands.ts`](../../apps/server/src/routes/commands.ts), lines 111–149, exposes command cancellation and support recall. [`hooks.ts`](../../apps/mobile/src/api/hooks.ts) has no corresponding mutations, and the Village movements/garrison views provide no controls for them.

**Impact:** The server's 60-second march cancellation window is unavailable to normal mobile users. Players can send support but cannot deliberately bring it home through the app.

**Suggested fix:** Add cancellation with a visible deadline and returning-army state, plus a list of support stationed elsewhere with full/partial recall. Include the sending village and counts in the relevant read response.

### 11. Medium — failed actions and failed loads can appear as no response or empty data

**Evidence:** [`buildings.tsx`](../../apps/mobile/app/(game)/village/buildings.tsx), lines 16 and 78; [`profile.tsx`](../../apps/mobile/app/(game)/profile.tsx), lines 36 and 106; Reports, Compete, and alliance lists also commonly default absent query data to empty lists.

**Code-confirmed examples:** Queue Build does not render its mutation error. Mint Coin has no displayed error, including insufficient resources. Several detail screens return `null` when data is absent, without distinguishing loading from failure. Reports can display “No reports yet” when loading failed.

**Impact:** Users cannot tell whether to wait, retry, obtain resources, or reconnect. Silent failures encourage duplicate submissions.

**Suggested fix:** Add consistent loading/error/retry states and visible mutation errors. Keep stale data visible with a connection/error indicator. Make disabled actions explain the actual constraint and prevent duplicate submissions while pending.

### 12. Low / platform decision — browser delivery is incomplete

**Evidence:** `pnpm --filter @warband/mobile exec expo export --platform web --output-dir .review-web-export` failed because `react-native-web` is not installed. The manifest contains `react-dom` but lacks the required web dependency.

**Impact:** The app cannot currently be exported for a browser with the checked-in dependency setup. This is a release blocker only if web is an intended platform.

**Suggested fix:** Decide whether web is supported. If yes, add the framework-compatible dependency and verify secure storage, notifications, confirmation dialogs, navigation, and responsive layouts on web. If native-only, declare the intended platforms and document that browser preview is unsupported.

## Improvements worth prioritizing

| Area | Suggested improvement | Reason |
| --- | --- | --- |
| Release gate | Add the demonstrated race/outage cases, an Expo bundle check, and one native end-to-end happy path to CI | Existing green checks did not detect these failures; mobile has no build task in the root build pipeline |
| Runtime visibility | Enable structured production request/error logs, add dependency readiness and worker-lag signals | `buildApp` defaults logging on only in development; `/health` always reports OK without checking dependencies |
| Account recovery | Add password reset and a clear account-recovery flow | Losing credentials currently has no self-service recovery path |
| World selection | Let users choose which open world to join; make world context explicit per session/request | The Join button selects the first open unjoined world via `worlds.find`; global `User.lastWorldId` also couples multiple devices |
| Army planning | Use the shared corrected clock for the rally arrival preview; cap “max train” by both resources and population | Rally still uses `Date.now()`; barracks max currently means population capacity only |
| Accessibility | Give shared buttons roles, labels, busy/disabled state; label numeric fields and map controls; verify touch sizes and large text | Many controls are bare Pressables or small symbol/text actions; screen-reader and device testing is absent |
| Realtime recovery | Audit invalidation for market shipments, event results, applications, and world/account changes | Current mappings cover important village paths, but other screens rely on polling or unrelated identity refetches |
| Retention and indexing | Define retention for completed offers and chat, and index/measure global cleanup scans | Current pruning covers reports/commands/shipments but not every accumulating table |
| Fairness and operations | Add an action audit trail and basic queue/economy anomaly metrics before expanding competitive systems | Useful for diagnosing disputes, exploit attempts, and timer incidents |
| Product clarity | Choose one theme/name, improve onboarding around support/trading/conquest, and record the open trade-cap/report-retention decisions | The repository name, game identity, and multiple generations of design documentation differ |

Suggested order: repair findings 1–4, then final event accounting and session/notification failure handling, then restore the missing army controls and consistent error states. Confirm the intended platforms before investing in browser delivery. Re-test a full native loop: register → build → train → scout → attack → report → alliance/support → recall → trade → switch world → logout/login.

## Reproduction artifacts and test notes

- [`server-probes.ts`](server-probes.ts) and [`server-probe-results.json`](server-probe-results.json): guarded fixture probes against the isolated database. Tests exercised both real routes and service functions; fixtures use direct database setup for speed.
- [`mobile-session-probes.test.ts.txt`](mobile-session-probes.test.ts.txt): the three temporary mobile tests, preserved as evidence. They assert the observed defects and are **not** passing correctness regressions. The temporary test file was removed from the app after execution.
- [`env-probe.ts`](env-probe.ts): imports the actual environment module under production settings.
- [`redis-probe.ts`](redis-probe.ts): bounded unavailable-Redis test; exits after two seconds rather than leaving unlimited retries running.
- [`auth-outage-probe.ts`](auth-outage-probe.ts): tests actual authentication error mapping with an unavailable local database port.
- [`live-smoke.ts`](live-smoke.ts) and [`live-smoke-results.json`](live-smoke-results.json): successful real HTTP + Socket.IO + BullMQ smoke, run after the integration suite. This exercises assembled server components, not the separate `src/index.ts` startup/shutdown entrypoint.
- [`server-tests.log`](server-tests.log): server suite output. PowerShell wraps some stderr warnings as `NativeCommandError`; assess the Vitest assertions and final exit/result summary, not that wrapper alone.
- [`verification-results.json`](verification-results.json): machine-readable summary of checks, additional probes, and platform blockers.

For a repeat run, provision disposable PostgreSQL/Redis services and set `DATABASE_URL=postgresql://warband_review:review-local-only@127.0.0.1:55432/warband_review`, `REDIS_URL=redis://127.0.0.1:56379`, and `NODE_ENV=test` for the review process. Apply migrations, run the server tests, then run `pnpm --filter @warband/server exec tsx ../../reports/review-2026-09-04/server-probes.ts` or `live-smoke.ts`. The unavailable-service probes intentionally require unused ports 55433 (PostgreSQL) and 56380 (Redis). Run the environment probe separately with `NODE_ENV=production` and the two public example secret values. To repeat the mobile probes, temporarily copy the supplied text file to `apps/mobile/tests/review-session.probe.test.ts`, run it through that package's Vitest, and remove the temporary copy afterward.

Integration tests used a fresh database named `warband_review` on loopback port 55432 and Redis on 56379, separate from existing application services. Review containers and temporary export files are removed at the end of the review. No external messages, pushes, production data changes, commits, or deployments were made.
