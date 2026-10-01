# Review upgrade and operations

The September 4 upgrade addresses the app review in `reports/review-2026-09-04`. Warband is the product name and medieval setting; the existing workspace directory name is retained as a development path.

## Apply the upgrade

1. Install with `pnpm install --frozen-lockfile`. The checked-in lockfile now includes the mobile tests and web runtime. A damaged installation may require `pnpm install --force --frozen-lockfile` after stopping processes that load native modules.
2. Generate **two different random** JWT secrets using `node -e "console.log(require('node:crypto').randomBytes(48).toString('base64url'))"`. Deployment startup rejects placeholders, short keys, low-diversity keys, and identical access/refresh keys.
3. Back up the application database and run `pnpm --filter @warband/server exec tsx scripts/upgrade-preflight.ts`. This read-only check identifies orphan alliances or invalid leadership left by older concurrency bugs. Resolve any reported membership conflicts before applying the unique leader index.
4. Run `pnpm --filter @warband/server db:deploy`. Migration `20260904120000_review_upgrade` adds sessions/devices, recovery codes, point history, final standings, the worker effect outbox, request audit, and cleanup indexes.
5. Configure `EXPO_PUBLIC_API_URL` before exporting the client. Set `CORS_ORIGINS` to your browser deployment origins. Native clients also need a reachable API address; `localhost` on a phone is the phone itself.
6. Run `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm --filter @warband/mobile build`, and `pnpm --filter @warband/mobile build:ios`.

Deploy the migration before the new server. Existing refresh tokens upgrade to stable sessions on their next refresh. The migration clears legacy push-token associations because their owning device sessions are unknown; the client registers again with a new session. Existing JWTs without a session claim retain their original short lifetime. New session-bound tokens are revoked immediately by logout, account deletion, ban, and password reset.

## Account recovery mail

Set `RECOVERY_EMAIL_WEBHOOK_URL` and `RECOVERY_EMAIL_WEBHOOK_SECRET` when a mail gateway is ready. The server sends HTTPS JSON `{ "to", "subject", "text" }` with a bearer secret. The gateway must send that email and return a successful HTTP status. No provider credentials are checked in and delivery is not enabled by default.

Recovery codes contain 256 random bits, expire after 30 minutes, and are stored only as SHA-256 hashes. Successful use consumes all outstanding codes and revokes the account's sessions and device registrations. Requests use a generic account-existence response, a per-IP limit, and a three-code-per-account-per-hour limit. Failed gateway delivery is logged; a user can request another code. Production email delivery still requires configuration and a real delivery test.

## Time, history and membership decisions

- Points Sprint uses point changes **applied by the server during the advertised window**. A late build or conquest worker applying changes after the deadline does not earn points for that sprint. Database point-history triggers and a world lock let delayed event-start/end handlers reconstruct boundaries. Final scores, rank and display name are persisted.
- Before this upgrade there was no historical point ledger. Already-finished legacy standings are frozen at their best available values during migration; their original deadline scores cannot be reconstructed exactly.
- Alliance membership mutations acquire a world-scoped advisory lock before reading role/membership or locking villages. Account deletion acquires the same world locks in sorted order. A partial database unique index enforces at most one leader. This deliberately favors simple correctness; measure contention before replacing it with finer locking.
- Direct resource transfers retain the existing **100,000-resource net cap over a rolling 24 hours**. This upgrade does not rebalance it.
- Reports retain **30 days** of history; resolved/cancelled commands retain 7 days; completed shipments retain 25 hours. Completed offers, chat and request audits retain 90 days. Point-history cleanup protects unfinished events. Cleanup runs hourly in bounded batches.

## Runtime visibility and recovery

`GET /health` is liveness. `GET /ready` checks PostgreSQL and Redis with bounded waits and returns 503 if either is unavailable. `GET /admin/metrics` requires an admin account and returns overdue timers, oldest timer lag, pending outbox count/age and invalid economy-village count. The reconciliation sweep logs these metrics as JSON. Request/error logs are enabled outside tests; authorization and cookie headers are redacted.

Producer queue operations have a 2.5-second deadline and a separate Redis connection; workers keep reconnecting. PostgreSQL timer rows remain authoritative. Committed HTTP actions survive a scheduling failure and reconciliation resolves missed timers. Worker side effects are saved transactionally in `GameOutbox`, with a fresh buffer on every transaction retry. Delivery is retried by the sweep. Realtime invalidations can be duplicated; clients refetch authoritative state. Reports remain the durable user inbox. Expo delivery itself is best effort, including the final push-service handoff.

`ActionAudit` records authenticated mutation route, caller, world, response status and request ID, never bodies or credentials. It is a request-outcome trail, not a complete transactional resource ledger. Existing atomic admin audit records are retained. Sustained load testing and alert thresholds must be measured for the chosen deployment size.

## Browser and native checks

CI runs the full server/shared/mobile suites, exports Android/web/iOS JavaScript bundles, and runs Playwright browser flows. To repeat browser checks, use a disposable migrated database, set `EXPO_PUBLIC_API_URL=http://127.0.0.1:3301`, export with `pnpm --filter @warband/mobile build`, install Playwright Chromium, then run `pnpm --filter @warband/mobile test:e2e`. The test runner starts the normal API plus workers on 3301 and serves the export on 8085. Its server requires `NODE_ENV=test` and `E2E_ALLOW_TEST_DATABASE=1` and creates synthetic worlds/accounts. Never point it at application data.

Browser credentials use per-tab session storage; native credentials continue to use SecureStore. Notifications are native-only. Browser confirmations use native browser dialogs. Each account/world gets a separate query cache; world identity is passed explicitly in HTTP and socket requests.

The manual GitHub Actions workflow `.github/workflows/native-smoke.yml` generates and builds Android, launches an emulator with a disposable API, and runs `apps/mobile/e2e/native-happy-path.yaml`. HTTP is enabled only in its generated test manifest so the emulator can reach the local API. For a local Maestro run, supply `EMAIL`, `PASSWORD` and `COMMANDER`. The flow covers register, queue construction, logout and login. This workflow was added but could not be run in the review environment, which has no Android SDK/emulator. Bundle export does not validate device permissions, native compilation, signing, push delivery, screen-reader behavior or every screen size. Those checks remain release requirements for a device build.

Reference: [Maestro installation](https://docs.maestro.dev/maestro-cli/how-to-install-maestro-cli) and [Android emulator runner configuration](https://github.com/ReactiveCircus/android-emulator-runner).
