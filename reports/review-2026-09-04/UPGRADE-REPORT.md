# Warband review upgrade report

**Date:** September 4, 2026  
**Scope:** The existing working tree on commit `11522fe`, following the [original app review](APP-REVIEW.md). Existing uncommitted work was preserved. Changes are local; no commit or deployment was made.

The upgrade implements fixes for all 12 original findings and development work across the 10 suggested improvement areas. It adds browser delivery, account recovery, army controls, session isolation, durable worker effects, operational visibility, and regression coverage. Production mail configuration and native/device release validation remain outstanding; their exact limits are recorded below.

## Original findings and implemented changes

| Finding | Upgrade | Verification and limits |
| --- | --- | --- |
| 1. Predictable deployment JWT secrets | Deployment startup rejects documented placeholders, short/low-diversity keys and identical access/refresh secrets. The environment example explains generating two independent random keys. Numeric operational settings must be positive. | Subprocess environment tests exercise production placeholders, weak/reused keys, and a non-local deployment accidentally left in development mode. See [env.ts](../../apps/server/src/lib/env.ts). |
| 2. Alliance concurrency failures | Membership operations now acquire a world advisory lock before making authorization/membership decisions. Account deletion follows the same lock order. A partial unique database index allows at most one leader per alliance. A read-only upgrade preflight identifies legacy orphaned or invalid alliances. | Concurrent create requests produce one success and one conflict; concurrent leadership transfers produce one success and one forbidden response, with exactly one leader. Existing alliance/support tests pass. Separate join/join and leave/join permutations were not exhaustively tested. See [allianceLock.ts](../../apps/server/src/services/allianceLock.ts), [routes](../../apps/server/src/routes/alliances.ts), and [preflight](../../apps/server/scripts/upgrade-preflight.ts). |
| 3. Refresh replaces/restores the wrong session | Account changes advance a session generation. Refresh success and rejection apply only to their originating session. Storage writes are serialized; hydration is guarded. Account/world changes create a new query cache and discard late API responses. Refresh within the same session preserves current world selection. | Five new mobile race/context tests cover late success after logout, account replacement, rejection of an old account, responses from a previous world, and world switching during refresh. See [session store](../../apps/mobile/src/stores/session.ts) and [API client](../../apps/mobile/src/api/client.ts). |
| 4. Redis outages leave work waiting indefinitely | Producers use a separate Redis connection with bounded retries and a 2.5-second operation deadline. The recurring recovery sweep starts independently of startup reconciliation. Worker effects are saved with the database transaction, with a fresh buffer per retry, and delivered from an outbox. Realtime delivery is attempted before scheduling. | A real disconnected producer test confirms a committed build returns successfully, failed scheduling remains recoverable, readiness degrades, and reconnecting delivers the queued job. A separate live worker/socket test verifies normal completion. PostgreSQL timer rows remain authoritative. See [queues](../../apps/server/src/lib/queues.ts), [outbox](../../apps/server/src/lib/outbox.ts), and [startup](../../apps/server/src/index.ts). |
| 5. Broken Android dependency installation | Repaired the installation with the frozen lockfile, including a forced reinstall after stopping processes holding native modules. Added mobile build scripts and CI exports. | Android JavaScript/Hermes export passes. This validates Metro resolution, not a compiled or signed Android application. |
| 6. Finished event standings change | Point changes have a database timestamped ledger. Delayed sprint start/end processing reconstructs the advertised window; final score, rank and name are persisted. Finished reads use that snapshot. Incremental battle scoring also locks/rechecks the event before updating. | Tests cover delayed start, delayed end, changes/renames after completion, and an in-flight battle racing finalization. Already-finished pre-upgrade events cannot recover history that was never recorded. See [events.ts](../../apps/server/src/services/events.ts) and the [migration](../../apps/server/prisma/migrations/20260904120000_review_upgrade/migration.sql). |
| 7. Push registrations survive logout/account change | Stable sessions own device registrations; a device token has a unique owner and can transfer to the current account. Logout, reset, ban and deletion revoke the appropriate sessions/devices. Push payloads include world identity; native taps switch world before navigating. | Integration tests cover rotation/revocation and device ownership transfer. Stubbed push tests cover dead-token pruning and payloads. Real Expo delivery, permissions and notification taps require a device test. See [push.ts](../../apps/server/src/lib/push.ts). |
| 8. Database outages look like invalid credentials | JWT validation is separated from database access. Infrastructure exceptions during authenticated reads and refresh return 503, while rejected credentials return 401. The client retains credentials on transient failures. | Both regression fault injection and a separate probe against an unavailable PostgreSQL port return 503 for `/me` and `/auth/refresh`. See [auth plugin](../../apps/server/src/plugins/auth.ts) and [outage probe](upgrade-auth-outage-probe.ts). |
| 9. Map attacks lose the alliance warning | Rally prefill preserves relation and target identity. Sending re-fetches current target ownership before showing the friendly-fire warning. | Source/data flow reviewed; map navigation passes in Chrome. An automated ally-to-rally confirmation scenario and device confirmation exercise remain useful coverage additions. See [map](../../apps/mobile/app/(game)/map.tsx) and [rally](../../apps/mobile/app/(game)/village/rally.tsx). |
| 10. Missing march cancellation/support recall | Village movements expose the 60-second cancellation countdown and returning state. Village reads include stationed support by destination and counts. The client supports full or selected-count recall. | Browser test clicks march cancellation, confirms it, recalls 3 of 8 spearmen, then recalls the remaining 5, checking database results. Existing integration tests cover arrival/recall semantics. See [SupportRecall](../../apps/mobile/src/components/SupportRecall.tsx) and [Village](../../apps/mobile/app/(game)/index.tsx). |
| 11. Silent errors and false empty screens | Shared loading/error/retry UI and a background-failure banner expose query failures. Build, mint, training and other mutation failures are visible. Requests have a 30-second client timeout. Pending controls prevent repeat submission where applied. | Browser fault injection verifies failed report loading shows an error/retry instead of an empty inbox, and retry recovers. Main screens were navigated in Chrome; not every failure path was individually injected. See [shared UI](../../apps/mobile/src/components/ui.tsx) and [NetworkFeedback](../../apps/mobile/src/components/NetworkFeedback.tsx). |
| 12. Incomplete browser support | Added compatible `react-native-web`, per-tab browser session storage, native-only notification guards, browser confirmation dialogs, bounded map layout and a centered desktop layout. | Web export and three real Chrome flows pass. Phone-size and desktop screenshots were inspected. Browser storage lasts for the tab session; native uses SecureStore. See [browser tests](../../apps/mobile/e2e/app.spec.ts). |

## Additional bugs found during upgrade testing

- **Bodyless actions were rejected by Fastify.** The client always sent `Content-Type: application/json`, even for requests without a body. It now adds that header only when a JSON body exists. A client regression and the browser construction/march cancellation flows cover the fix.
- **Tab labels were clipped.** Phone and desktop screenshot inspection exposed an undersized tab bar. Its height, padding and label line height now leave room for the full labels and device safe area.
- **A battle could update a finalized incremental event.** Event scoring now locks the event and rechecks its status/deadline before writing. A controlled concurrent integration test verifies the frozen result remains unchanged.

## Broader improvements delivered

| Area | Result |
| --- | --- |
| Release checks | Added the race/outage regressions, Android/web/iOS exports, and Playwright flows to [CI](../../.github/workflows/ci.yml). Added a separate manually triggered [Android/Maestro workflow](../../.github/workflows/native-smoke.yml), which has not been executed here. |
| Runtime visibility | Structured request/error logs outside tests, credential-header redaction, dependency readiness, overdue timer/lag, outbox lag and basic invalid-economy metrics. Admin metrics require admin authorization. |
| Account recovery | Added request/reset endpoints and an accessible recovery screen. Codes are random, hashed at rest, time-limited and single use; successful reset revokes sessions. A configurable HTTPS mail gateway contract is documented. No mail provider has been configured or contacted. |
| World selection | Profile offers explicit per-world join/switch actions. HTTP and socket requests carry world identity independently of other devices. Tests verify two clients can keep different worlds on one account. |
| Army planning | Rally arrival uses the shared corrected clock. Maximum training respects resources, population, batch size and noble capacity. Unit coverage checks the calculation. |
| Accessibility/layout | Shared button roles, labels, busy/disabled states and minimum touch height; labels for numeric fields and map controls; visible errors and headings; map scrolling and phone/desktop layouts. Screen-reader and large-text device validation are still required. |
| Realtime recovery | Expanded invalidation for event results, applications, reports, market/resource changes and reconnect. Account/world switches discard prior query state and reconnect with current identity. |
| Retention/indexing | Added cleanup indexes and bounded hourly pruning for sessions, reset codes, offers, chat, request audit and point history. Unfinished sprint history is protected from pruning. |
| Fairness/operations | Authenticated mutation outcomes record route, actor, world, status and request ID without request bodies. Basic timer/economy metrics support diagnosis. This is not a full transaction-level resource ledger. |
| Product clarity | Warband and its medieval setting are the documented product identity. Added an in-app field guide covering support, trade, conquest, events and accounts. Recorded the existing trade cap and retention policy in the [operations guide](../../fabledocs4/04-upgrade-and-operations.md). |

## Verification

The final verification record is [upgrade-verification-results.json](upgrade-verification-results.json). The historical review results remain unchanged.

| Check | Result |
| --- | --- |
| Server tests with real PostgreSQL/Redis | **83/83 passed**, eight files, no skips |
| Mobile unit/regression tests | **26/26 passed**, five files |
| Shared formulas/rules/schema tests | **44/44 passed** |
| Automated unit/integration total | **153 passed**; 19 more than the original review |
| Chrome end-to-end | **3/3 passed**: registration/build cancellation/navigation/logout/login; march cancellation and partial/full recall; report outage and retry |
| Monorepo typecheck / ESLint | Passed |
| Prisma schema and migrations | Schema validates; all **8 migrations** applied to fresh disposable databases |
| Upgrade preflight | Passed on the disposable browser database; no invalid alliances found |
| Android / iOS / web export | All three JavaScript bundles pass; native bundles use Hermes |
| Real HTTP + Socket.IO + BullMQ | Health 200; registration 201; authenticated village read and socket connection; a real timer upgrades Timber 1→2; completion event arrives and the queue empties |
| Unavailable PostgreSQL | `/me` and `/auth/refresh` both return 503 |
| Redis outage | Committed build/outbox recovery regression passes; actual `src/index.ts` reaches health 200 in 4.6 seconds with Redis unavailable and returns readiness 503 with PostgreSQL healthy |
| Visual review | Chrome at 390×844 and 1440×1000; village and map screenshots inspected |

Browser tests run an exported client against normal API routes and workers. The army test uses synthetic database fixtures to avoid waiting through progression; its user actions go through the actual UI and API. Recovery email and Expo delivery are stubbed in tests. Performance timings on this local environment are not production benchmarks.

Evidence: [server regressions](../../apps/server/tests/review-upgrade.integration.test.ts), [environment tests](../../apps/server/tests/env.unit.test.ts), [mobile races](../../apps/mobile/tests/session-races.test.ts), [browser flows](../../apps/mobile/e2e/app.spec.ts), [live smoke result](upgrade-live-smoke-results.json), and [startup outage result](upgrade-startup-outage-results.json). Captured screenshots: [village on phone](village-phone.png), [map on phone](map-phone.png), [village on desktop](village-desktop.png).

## Deployment and remaining validation

Follow the [upgrade/operations guide](../../fabledocs4/04-upgrade-and-operations.md) for commands and configuration.

1. Back up the intended database, run the alliance preflight, resolve any legacy conflicts, then apply migrations before starting the new server. Earlier case-insensitive name migrations may also expose conflicting legacy names. No populated production database was migrated during this work.
2. Generate two different random JWT secrets. Set the actual API address and browser CORS origins before building for deployment. Current local export files target a disposable test API.
3. Configure and exercise the recovery email gateway. Until configured, the recovery request endpoint clearly reports that the service is unavailable. Test real native push registration, delivery, account switching and notification navigation.
4. Run the new Android emulator workflow, compile/sign release builds, and test iOS and Android devices. No Android SDK/emulator or iOS native build environment was available here. Bundle success does not establish native compilation, permissions, signing or app-store readiness.
5. Exercise screen readers, enlarged text, keyboard behavior, offline reconnection and the complete native gameplay loop. Browser flows cover useful paths, not every gameplay permutation or native behavior.
6. Run sustained load/backlog tests at the planned world size, measure advisory-lock contention and cleanup/metrics costs, and set operational alerts. A dependency vulnerability audit and production deployment test were not performed.

Points Sprint scores use server-applied changes within the event window. Late workers applying changes after the deadline do not earn sprint points. Pre-upgrade final scores are frozen from the best available current values because the original history does not exist. Legacy access tokens without a session claim retain their short original lifetime; new tokens support immediate session revocation.

Worker effects are durable up to outbox delivery, with possible duplicate realtime invalidations. The final Expo handoff remains best effort; reports are the durable inbox. Logs and request audit improve diagnosis but do not provide exactly-once notification delivery or a complete economic ledger.

Testing used isolated local PostgreSQL 16 and Redis 7 services and synthetic accounts. Test listeners were stopped, and the disposable containers and volumes were removed. Unrelated services were preserved. No real emails/pushes, production data mutations, commits or deployments were performed.
