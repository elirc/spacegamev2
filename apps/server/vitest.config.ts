import { configDefaults, defineConfig } from "vitest/config";
import { configureIsolatedTestEnvironment } from "./scripts/test-isolation";

const integration = process.env.RUN_INTEGRATION_TESTS === "1";
if (integration) configureIsolatedTestEnvironment();

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    // Exclude before collection: even importing a DB suite connects Redis.
    exclude: [
      ...configDefaults.exclude,
      ...(integration ? [] : ["tests/integration.test.ts", "tests/**/*.integration.test.ts"]),
    ],
    setupFiles: ["./tests/support/test-environment.ts"],
    globalSetup: integration ? ["./tests/support/integration-global-setup.ts"] : [],
    // Integration suites share only the explicitly isolated test database.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
