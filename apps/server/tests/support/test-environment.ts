import { configureIsolatedTestEnvironment } from "../../scripts/test-isolation";

// Vitest pools need their own environment initialized before test imports.
if (process.env.RUN_INTEGRATION_TESTS === "1") configureIsolatedTestEnvironment();
