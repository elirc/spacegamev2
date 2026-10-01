# 04 — Monorepo and Tooling

**Governs:** the workspace every other document builds inside. **Governed by:**
[D1, D2, D12, D14](00-START-HERE.md#4-decision-register).
**Read first:** [03-architecture-overview.md](03-architecture-overview.md) §5 (the dependency wall).
**Siblings:** [05-rules-engine.md](05-rules-engine.md) (what the golden gate protects),
[16-testing-strategy.md](16-testing-strategy.md) (the tests CI runs), [18-build-order-and-curriculum.md](18-build-order-and-curriculum.md) (M1).

---

## 1. What you will learn

- **Workspace mechanics:** what a pnpm workspace actually is, why strict `node_modules`
  layout kills the *phantom dependency* bug class, and what `workspace:*` means.
- **Task graphs:** how Turborepo turns "build the things my dependencies need first" into a
  cached, parallel schedule — the `dependsOn: ["^build"]` idiom and when caching is a lie.
- **TypeScript configuration as policy:** one base config, per-package overlays, and what
  each strict flag catches in *this* codebase, not in the abstract.
- **Module boundaries as lint rules:** turning 03 §5's dependency wall from a diagram into a
  CI failure. The transferable concept is *architecture enforced by machines, not memory*.
- **Reproducible dev environments:** docker-compose services, typed fail-fast env parsing.
- **CI as the spec's enforcement arm** (D14): what runs when, and the mechanics of the
  golden-file review gate.
- **Expand/contract migrations** as a release discipline, named and defined.

## 2. Context

D2 fixes the shape: pnpm + Turborepo, packages `rules` / `protocol` / `client-core`, apps
`api` / `resolver` / `mobile` / `admin`, with `api` and `resolver` separate deployables from
the first commit. D1 fixes the language (TypeScript everywhere, Node 22). D12's honesty rule
is why the dev environment boots *both* server deployables even on a laptop. D14 makes CI
normative: a red gate blocks the phase, and nobody merges around it.

v1's tooling was minimal and mostly honest — pnpm workspaces, a four-task `turbo.json`, tsx
everywhere — but it had no lint wall (purity of `packages/shared` was enforced by nothing),
its server `build` script was secretly `tsc --noEmit` (a typecheck wearing a build's name),
env parsing was hand-rolled string plucking, and CI did not exist until the August 2026
waves. Those waves retrofitted a lint toolchain and a real CI
(`.github/workflows/ci.yml`: one job, every push to `main` and every PR, tests against genuine Postgres 16
and Redis 7 service containers — so v1's suite can no longer pass vacuously in CI, closing
F24's worst face). That single job is the floor v2 starts from, not the spec: it has no
dependency wall, no golden gate, no resolver gates, no nightly/weekly suites. This document
is the v2 replacement, and it is Milestone M1's first deliverable: an empty-but-enforced
skeleton in which every later document's code lands.

## 3. The spec

### 3.1 Repository layout

The tree below is normative. Names are the real names (00 §7).

```
warband/
  package.json               # root: scripts, turbo, pinned packageManager
  pnpm-workspace.yaml        # packages: ["apps/*", "packages/*"]
  pnpm-lock.yaml
  turbo.json
  tsconfig.base.json         # the strictness contract (§3.4)
  eslint.config.mjs          # flat config incl. the dependency wall (§3.5)
  .prettierrc.json
  docker-compose.yml         # Postgres 16 + Redis 7 (§3.7)
  .env.example               # every var every app reads, with dev values
  db/                        # NOT a workspace package — schema + migrations
    schema.prisma            # DDL owned by 07-data-model.md / 08-timing-engine.md
    migrations/
  tooling/
    vitest.integration.setup.ts
  packages/
    rules/                   # PURE (D7). src/, goldens/, package.json, tsconfig.json
    protocol/                # contracts (06). src/schemas, src/routes, src/socket, src/errors
    client-core/             # platform-neutral client logic (11). No React.
  apps/
    api/                     # Fastify (09). src/{plugins,routes,services,db,lib}
    resolver/                # dispatch + handlers (08). NO Fastify.
    mobile/                  # Expo (11, 12)
    admin/                   # web panel
```

Rules:

- `db/` is deliberately **not** a workspace package. The Prisma schema is shared truth for
  `api` and `resolver`; the generated client is an artifact both apps consume as an ordinary
  dependency (`@prisma/client`). Making it a package would add an edge 03 §5 does not list.
- Every workspace has exactly one `package.json` and one `tsconfig.json` extending the base.
- The root `package.json` MUST pin `"packageManager": "pnpm@<exact>"` (Corepack enforces it)
  and `"engines": { "node": ">=22" }`.

### 3.2 pnpm workspace

`pnpm-workspace.yaml` declares `apps/*` and `packages/*`. Internal dependencies are declared
as `"@warband/rules": "workspace:*"` — resolved to the local folder in dev, and an exact
version if ever published (we never publish; the protocol is the wire, not npm).

Why pnpm specifically: its `node_modules` is a strict, symlinked layout in which a package
can only resolve dependencies it *declares*. With npm/yarn hoisting, `apps/api` could
`import` anything any other workspace happened to install — a **phantom dependency** that
works until an unrelated package bumps a version. Under pnpm that import throws at resolve
time. This is the same idea as the dependency wall, one level down: undeclared edges fail.

Install is always `pnpm install --frozen-lockfile` in CI. A PR that changes behavior without
changing `pnpm-lock.yaml` cannot have added a dependency; a lockfile diff with no
`package.json` diff is a review flag.

### 3.3 Turborepo task graph

`turbo.json`:

```jsonc
{
  "$schema": "https://turbo.build/schema.json",
  "globalEnv": ["NODE_ENV", "CI"],
  "tasks": {
    "build":            { "dependsOn": ["^build"], "outputs": ["dist/**"] },
    "typecheck":        { "dependsOn": ["^build"] },
    "lint":             {},
    "test":             { "dependsOn": ["^build"] },
    "test:integration": { "dependsOn": ["^build"], "cache": false },
    "dev":              { "cache": false, "persistent": true }
  }
}
```

For the learner, the semantics precisely:

- A *task* is a `(workspace, script)` pair. `turbo run build` schedules `build` in every
  workspace that defines it.
- `"dependsOn": ["^build"]` — the caret means *my workspace dependencies'* `build` must
  finish before mine starts. `api` depends on `protocol` and `rules`, so their `dist/` exists
  before `api` typechecks against it. A plain `"build"` (no caret) would mean "this same
  workspace's build task", used when e.g. `test` needs the local bundle.
- Caching: Turborepo hashes each task's inputs (source files, the resolved dependency graph,
  `globalEnv` values) and stores declared `outputs`. A cache hit replays `dist/**` and the
  log without running anything. This is why `outputs` MUST list everything a task writes —
  an undeclared output is silently missing on replay.
- `test:integration` is `cache: false` because its inputs include Postgres and Redis state
  the hash cannot see. Caching it would produce green replays of stale runs.
- `dev` is `persistent` (long-running watchers) and uncached. One terminal, `pnpm dev`, runs
  package `tsc --watch` plus all four app dev servers — the 03 §4 promise that the dev
  experience is one command while the production topology stays honest.

| Root script | Expands to |
|---|---|
| `pnpm services` | `docker compose up -d --wait` (healthchecks gate readiness) |
| `pnpm services:down` | `docker compose down` |
| `pnpm dev` | `turbo run dev` |
| `pnpm build` / `test` / `test:integration` / `typecheck` / `lint` | `turbo run <task>` |
| `pnpm format` | `prettier --write .` |
| `pnpm db:generate` | `prisma generate --schema db/schema.prisma` |
| `pnpm db:migrate` | `prisma migrate dev --schema db/schema.prisma` (dev only) |
| `pnpm db:deploy` | `prisma migrate deploy` (CI/prod; never `migrate dev`) |
| `pnpm bench:wave` | wave benchmark in `apps/resolver` ([16-testing-strategy.md](16-testing-strategy.md)) |
| `pnpm sim` | deterministic world simulation harness ([16-testing-strategy.md](16-testing-strategy.md)) |
| `pnpm golden:update` | regenerate `packages/rules/goldens/**` (then commit the diff — §3.9) |

### 3.4 TypeScript configuration

One `tsconfig.base.json` carries the strictness contract; every workspace extends it and
overlays only what its runtime requires.

```jsonc
// tsconfig.base.json
{
  "compilerOptions": {
    "target": "ES2023",
    "lib": ["ES2023"],
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "exactOptionalPropertyTypes": true,
    "noImplicitOverride": true,
    "noFallthroughCasesInSwitch": true,
    "verbatimModuleSyntax": true,
    "isolatedModules": true,
    "forceConsistentCasingInFileNames": true,
    "skipLibCheck": true,
    "noEmit": true
  }
}
```

What each non-default flag catches, in this codebase:

| Flag | The bug it catches here |
|---|---|
| `strict` | The umbrella: implicit `any`, unchecked `null`. Non-negotiable everywhere. |
| `noUncheckedIndexedAccess` | `unitCounts["SPEAR"]` is `number \| undefined`, not `number`. Troop tables, building-level records, and resource maps are exactly the shapes this flag exists for; v1 papered over it with `?? 0` at call sites it remembered. |
| `exactOptionalPropertyTypes` | Distinguishes "field absent" from "field explicitly `undefined`" — the difference between *don't change the loot* and *clear the loot* in a patch payload. |
| `noImplicitOverride` | Resolver handler hierarchies: renaming a base method silently orphans overriders without this. |
| `noFallthroughCasesInSwitch` | Every `command.kind` switch. A new kind added to the enum falls through to ATTACK handling without it. |
| `verbatimModuleSyntax` + `isolatedModules` | Type-only imports must say `import type`. Required because tsx/esbuild/Metro transform files one at a time and cannot know which imports are erasable. |
| `module: NodeNext` | Real ESM under Node 22: explicit `.js` extensions on relative imports, no CJS/ESM ambiguity. The single most common source of "works in dev, breaks in prod" module bugs. |

Per-workspace overlays:

| Workspace | Extends base with | Why |
|---|---|---|
| `rules`, `protocol`, `client-core` | `"noEmit": false, "declaration": true, "declarationMap": true, "outDir": "dist", "rootDir": "src"` | Packages **emit**: consumers resolve `dist/` via the `exports` field, so the compiled artifact — not the source tree — is the contract. `declarationMap` makes go-to-definition land in source. |
| `api`, `resolver` | `"types": ["node"]` (stays `noEmit`) | Apps **do not emit**. They run under `tsx` in dev and deploy; their `build` task is the typecheck. A bundling step MAY be added later without changing the task graph. |
| `mobile` | extends `expo/tsconfig.base`, then the base overlay (`jsx`, `Bundler` resolution from Expo) | Metro resolves the same package `exports` entries; strictness flags still apply. |
| `admin` | `"lib": ["ES2023", "DOM"]` + bundler settings | Browser runtime. |

The asymmetry is deliberate and worth internalizing: **packages emit because they are
consumed; apps don't because they are executed.** v1 named a typecheck `build`, which meant
"the build passed" asserted nothing about artifacts. v2 names things what they are.

### 3.5 The dependency wall as lint config

03 §5's edge list, verbatim, as `eslint-plugin-boundaries` configuration. This block is the
wall; a PR that edits it is an architecture change and MUST cite the register.

```js
// eslint.config.mjs (root) — the edges from 03 §5, machine-enforced
import boundaries from "eslint-plugin-boundaries";

export default [
  {
    plugins: { boundaries },
    settings: {
      "boundaries/elements": [
        { type: "rules",       pattern: "packages/rules/**" },
        { type: "protocol",    pattern: "packages/protocol/**" },
        { type: "client-core", pattern: "packages/client-core/**" },
        { type: "api",         pattern: "apps/api/**" },
        { type: "resolver",    pattern: "apps/resolver/**" },
        { type: "mobile",      pattern: "apps/mobile/**" },
        { type: "admin",       pattern: "apps/admin/**" },
      ],
    },
    rules: {
      "boundaries/element-types": ["error", {
        default: "disallow",
        rules: [
          { from: "rules",       allow: [] },
          { from: "protocol",    allow: ["rules"] },
          { from: "client-core", allow: ["protocol", "rules"] },
          { from: "api",         allow: ["protocol", "rules"] },
          { from: "resolver",    allow: ["protocol", "rules"] },
          { from: "mobile",      allow: ["client-core", "protocol", "rules"] },
          { from: "admin",       allow: ["protocol"] },
        ],
      }],
    },
  },
  {
    // D7 purity guard: the rules package may not touch clocks, ambient
    // randomness, or I/O. Purity enforced by review decays; this does not.
    files: ["packages/rules/**"],
    rules: {
      "no-restricted-globals": ["error", "fetch", "process"],
      "no-restricted-properties": ["error",
        { object: "Date", property: "now" },
        { object: "Math", property: "random" },
      ],
      "no-restricted-imports": ["error", {
        patterns: [{ group: ["node:*", "fs", "path", "http*"], message: "rules is pure (D7)" }],
      }],
    },
  },
];
```

Two layers of enforcement, both required: pnpm's strict layout stops *undeclared* package
imports; the boundaries rule stops *declared-but-forbidden* ones (nothing prevents `admin`
from adding `@warband/rules` to its `package.json` — the lint rule does). `import/no-restricted-paths`
is an acceptable substitute implementation; the edge list is the spec, not the plugin.

### 3.6 Prettier

`.prettierrc.json`: `{ "printWidth": 100, "singleQuote": false, "trailingComma": "all" }`.
Formatting is Prettier's job alone — ESLint carries no stylistic rules, so the two tools
cannot fight. `pnpm format` writes; CI runs `prettier --check`. Format debates are hereby
concluded.

### 3.7 docker-compose dev environment

```yaml
# docker-compose.yml
services:
  postgres:
    image: postgres:16
    environment: { POSTGRES_USER: warband, POSTGRES_PASSWORD: warband, POSTGRES_DB: warband }
    ports: ["5432:5432"]
    volumes: ["pgdata:/var/lib/postgresql/data"]
    healthcheck: { test: ["CMD-SHELL", "pg_isready -U warband"], interval: 2s, retries: 15 }
  redis:
    image: redis:7
    ports: ["6379:6379"]
    healthcheck: { test: ["CMD", "redis-cli", "ping"], interval: 2s, retries: 15 }
volumes:
  pgdata:
```

`pnpm services && pnpm db:migrate && pnpm dev` MUST take a new machine from clone to a
running api + resolver + Postgres + Redis (03 §19's checkbox). `--wait` blocks on the
healthchecks, so `db:migrate` never races the database's boot. No local Postgres/Redis
installs are supported or documented; the compose file is the environment.

### 3.8 Typed environment

Each app owns one `env.ts`, parsed with Zod at module load — the first import that touches
config crashes the boot with a complete list of what is missing, not the first `undefined`
three requests in. This keeps v1's two good instincts (fail-fast, prod refuses dev secrets —
and, since August 2026, numeric vars like `PORT`/`WORLD_SPEED`/`WORLD_SIZE` dying on NaN at
boot instead of leaking `NaN` into arithmetic) and replaces its hand-rolled parsing wholesale:
`z.coerce.number()` gives every numeric var the NaN check for free.

```ts
// apps/api/src/env.ts
import { z } from "zod";

const PROD = process.env.NODE_ENV === "production";
// Dev/test get defaults so `pnpm dev` works from a bare clone.
// Production gets NO defaults: every var explicit, or the boot dies.
const dev = <T extends z.ZodTypeAny>(schema: T, value: z.infer<T>) =>
  PROD ? schema : schema.default(value);

const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().default(3001),
  DATABASE_URL: dev(z.string().url(), "postgresql://warband:warband@localhost:5432/warband"),
  REDIS_URL: dev(z.string().url(), "redis://localhost:6379"),
  JWT_SECRET: dev(z.string().min(32), "dev-secret-dev-secret-dev-secret-00"),
  JWT_REFRESH_SECRET: dev(z.string().min(32), "dev-refresh-dev-refresh-dev-ref-00"),
});

export const env = EnvSchema.parse(process.env);

// Belt and suspenders (v1 pattern, kept): even a misconfigured NODE_ENV must
// not let the well-known dev literals reach production.
if (PROD && [env.JWT_SECRET, env.JWT_REFRESH_SECRET].some((s) => s.startsWith("dev-"))) {
  throw new Error("Production is running on dev secrets — refusing to boot");
}
```

Rules: apps MUST read configuration only through their `env` module (`process.env` elsewhere
is a lint error outside `env.ts`); every variable MUST appear in `.env.example` with its dev
value; secrets MUST have `min(32)` or stronger shape checks so a truncated paste fails loudly.

### 3.9 Vitest workspace

Root `vitest.workspace.ts` defines two projects:

| Project | Includes | Needs services | Runs |
|---|---|---|---|
| `unit` | `**/src/**/*.test.ts` | No | Everywhere, always. Pure functions, contracts, formulas, goldens. |
| `integration` | `**/tests/**/*.int.test.ts` | Postgres + Redis | Locally when services are up; unconditionally in CI. |

Detection and skip, mechanically (keeping v1's "skip themselves cleanly" behavior but making
it impossible to skip in CI):

```ts
// tooling/vitest.integration.setup.ts (globalSetup for the integration project)
export default async function setup() {
  const reachable = await probeServices({ timeoutMs: 1500 }); // TCP dial Postgres + Redis
  if (!reachable) {
    if (process.env.CI) throw new Error("Postgres/Redis unreachable in CI — refusing to skip");
    process.env.SKIP_INTEGRATION = "1"; // suites use describe.skipIf(...)
  }
}
```

A skipped integration suite on a laptop is a convenience; a skipped integration suite in CI
is a green light lying about coverage, and the setup file makes it structurally impossible.
Integration tests MUST create their own world rows and clean up after themselves so suites
can run concurrently against one database.

### 3.10 CI pipeline (D14)

Tool-agnostic stage spec (the reference implementation is GitHub Actions; the stages are the
contract, not the YAML):

| Stage | Trigger | What runs | Merge-blocking |
|---|---|---|---|
| setup | every PR | `pnpm install --frozen-lockfile`, restore turbo cache | yes |
| static | every PR | `turbo lint` (includes the wall §3.5 and purity guard), `prettier --check`, `turbo typecheck` | yes |
| build + unit | every PR | `turbo build`, `turbo test` | yes |
| integration | every PR | Postgres 16 + Redis 7 service containers, `pnpm db:deploy`, `turbo test:integration` (CI=1 ⇒ skip is failure) | yes |
| **rules gate** | PR touching `packages/rules/**` | golden-file review gate, mechanics below | yes |
| **resolver gate** | PR touching `apps/resolver/**` or `packages/rules/**` | the wave test and the lag-invariance test from [16-testing-strategy.md](16-testing-strategy.md) | yes |
| nightly | schedule | `pnpm bench:wave` against recorded thresholds, long-run `pnpm sim`, dependency audit | red = phase gate ([18-build-order-and-curriculum.md](18-build-order-and-curriculum.md)) |
| weekly | schedule | chaos suite (kill resolvers mid-battle, drop Redis, partition shards — [16-testing-strategy.md](16-testing-strategy.md)) | red = phase gate |

**Golden-file review gate, mechanically.** `packages/rules/goldens/` holds committed JSON
snapshots: recorded scenario inputs (armies, walls, seeds, event ids) and their complete
outcomes (losses, loot, loyalty, RNG draws). The gate job:

1. Runs the golden suite. Outputs differing from committed goldens ⇒ **fail** ("your change
   altered balance and the snapshot does not admit it").
2. If the PR's diff includes changes under `goldens/`, the job **fails unless** the PR
   carries the `rules-change-approved` label — which only a second human may apply, after
   reading the golden diff the job posts as a PR comment.
3. Unchanged goldens + green suite ⇒ pass without ceremony (refactors that provably change
   nothing cost nothing).

The point: a balance change is a *product decision*, and this gate converts "someone tweaked
a formula" from a silent diff into a reviewed artifact. No process document enforces this —
the pipeline does (D14).

### 3.11 Commit and PR conventions

- **Conventional Commits:** `type(scope): subject` — types `feat` `fix` `refactor` `test`
  `docs` `chore` `perf`; scope is the workspace directory name (`api`, `rules`, `mobile`).
  Squash-merge; the PR title becomes the commit.
- One logical change per PR; SHOULD stay under ~400 changed lines excluding goldens and
  lockfile. Contracts land in `packages/protocol` in the same PR as (or before) the first
  implementation, never after.
- **Migrations follow expand/contract.** Named for the learner: schema changes ship in two
  phases — *expand* (additive: new nullable/defaulted column or table, dual-write, backfill)
  deployed while old code still runs, then *contract* (drop the old shape) only after every
  reader has cut over, in a later release. One migration per PR; a migration and the code
  cutover that depends on it MUST NOT require simultaneous deploy of `api` and `resolver` —
  they are separate deployables (D2) and deploy at different moments.
- A PR adding an env var MUST touch `.env.example` and the app's `env.ts` in the same diff.

## 4. Design notes

**Why pnpm over npm/yarn.** Strict resolution (phantom-dependency elimination) is the
architectural feature; disk-efficient installs are a bonus. v1 already chose pnpm; v2 keeps
it and starts *relying* on the strictness.

**Why Turborepo over Nx or Bazel.** Four packages and four apps need task ordering and
caching, not a build platform. Turborepo is a thin scheduler over `package.json` scripts —
everything remains runnable without it (`pnpm --filter @warband/api test` works), which is
the property that keeps the toolchain debuggable by a junior. Bazel's hermeticity would be
paying enterprise costs for a problem this repo does not have. Rejected.

**Why packages emit and apps consume `dist/`.** The alternative — resolving package *source*
via tsconfig `paths` — is popular and was rejected deliberately: `paths` bypasses the
`exports` field, lets apps deep-import package internals (`@warband/rules/src/combat`), and
makes every app's compile re-typecheck every package. Emitting turns the package boundary
into a real artifact boundary; deep imports fail at resolve time.

**Why the wall is ESLint and not review.** v1's `packages/shared` purity survived on
discipline and decayed anyway (stateful logic leaked into server services — see
[01-v1-postmortem.md](01-v1-postmortem.md)). 03 §5 is explicit that purity enforced by the
module graph and a lint rule does not decay. The lint config is the diagram, executable.

**Why `db/` is not a package.** The generated Prisma client is already the shareable
artifact; wrapping the schema in a workspace package would create a new node in the
dependency wall that D2 does not name, and tempt `mobile` to depend on it. Schema truth
lives in one directory, generation is a build step, and the wall table stays closed.

**Why the golden gate instead of "be careful."** v1 pinned formulas with snapshot tests —
the right instinct, kept — but nothing distinguished *intended* balance changes from
accidents beyond reviewer vigilance. Binding the diff to a second-human label makes the
distinction mechanical (D14).

## 5. Common mistakes

- **Phantom imports.** Importing a package you never declared. pnpm blocks cross-package
  phantoms; declaring a forbidden edge "just for one helper" is the same disease and the
  boundaries rule exists precisely for the day it seems harmless.
- **Missing `dependsOn`.** A task that reads a dependency's `dist/` without `^build` passes
  locally (stale dist exists) and fails cold in CI — or worse, passes on stale output.
- **Undeclared task outputs.** Turborepo replays only declared `outputs`; a codegen step
  writing outside them "succeeds" from cache with the artifact missing.
- **tsconfig `paths` shortcuts.** They bypass `exports`, defeat the wall, and produce
  imports that work under `tsc` and die under Node/Metro. Banned.
- **Editing `dist/` or committing it.** `dist/**` is git-ignored, always generated.
- **Integration tests that skip in CI.** "Skip when services are down" is a laptop courtesy.
  In CI it is a lie; §3.9's setup throws instead. Verify the throw path once, on purpose.
- **`prisma migrate dev` against anything shared.** `migrate dev` can drift-reset a
  database. CI and production use `migrate deploy` exclusively.
- **Reading `process.env` outside `env.ts`.** The typo `JWT_SECERT` returns `undefined` and
  boots anyway. Parsed env makes the typo a crash with a name in it.
- **Contract-phase migrations shipped with the cutover.** Dropping a column in the same
  release that stops reading it works until the rollback, which now reads a dropped column.
  Expand/contract exists for the rollback path, not the happy path.

## 6. Exercises

1. From a clean clone with only Node 22 + pnpm + Docker installed, run
   `pnpm services && pnpm db:migrate && pnpm dev`. Time it. Anything beyond those three
   commands that you had to do by hand is a bug in this document's implementation — file it.
2. Add a deliberate `import { resolveBattle } from "@warband/rules"` to `apps/admin`.
   Confirm `turbo lint` fails, and confirm *where* the failure message points. Revert.
3. Add `Date.now()` inside `packages/rules/src/combat.ts`. Confirm the purity guard fails
   lint before any test runs. Revert.
4. Delete `packages/protocol/dist` and run `turbo test --filter=@warband/api`. Explain,
   from the task graph alone, why the build ran first. Then break `dependsOn` and watch it
   fail cold.
5. Change a constant in `packages/rules` (e.g. a unit's carry capacity). Walk the golden
   gate end to end: red suite → `pnpm golden:update` → read the diff CI posts → have a
   second person apply `rules-change-approved`. Count the human decisions involved (answer:
   exactly one, which is the design).
6. Write the expand and contract migrations for renaming `village.loyalty` to
   `village.allegiance` with zero downtime across `api` and `resolver` deploying at
   different times. List the deploy order.

## 7. Definition of done

- [ ] Clean clone → `pnpm services && pnpm db:migrate && pnpm dev` boots api + resolver +
      Postgres + Redis; `pnpm test` is green with zero services running (unit only).
- [ ] All seven workspaces exist with `package.json` + `tsconfig.json` extending the base;
      `turbo build` emits `dist/` for the three packages and nothing for the apps.
- [ ] Every edge in 03 §5 has a passing allow-rule and at least one failing counter-example
      test (exercise 2 automated as a lint fixture).
- [ ] The purity guard fails on `Date.now()`, `Math.random()`, and any `node:*` import
      inside `packages/rules`.
- [ ] `env.ts` in each app: bare-clone dev boot works; production boot with a missing or
      dev-valued secret dies with the variable named.
- [ ] CI runs the §3.10 PR stages on a test PR; the integration stage fails (not skips) when
      its services are removed; the rules gate blocks an unlabeled golden diff.
- [ ] `.env.example` lists every variable any app's `env.ts` parses. CI greps to verify.
