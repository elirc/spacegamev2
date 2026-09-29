import { describe, expect, it } from "vitest";
import {
  configureIsolatedTestEnvironment,
  requireConfiguredIntegrationEnvironment,
  validateIsolatedTestEnvironment,
} from "../scripts/test-isolation";

const isolated = () => ({
  RUN_INTEGRATION_TESTS: "1",
  TEST_DATABASE_URL: "postgresql://test:test@localhost:15432/warband_test_run42",
  TEST_REDIS_URL: "redis://localhost:16379/15",
  TEST_QUEUE_NAMESPACE: "warband_test_run42",
});

describe("integration infrastructure isolation", () => {
  it("rejects accidental default infrastructure without explicit opt-in", () => {
    expect(() => validateIsolatedTestEnvironment({
      DATABASE_URL: "postgresql://warband:warband@localhost:5432/warband",
      REDIS_URL: "redis://localhost:6379",
    })).toThrow("RUN_INTEGRATION_TESTS=1");
    expect(() => validateIsolatedTestEnvironment({ RUN_INTEGRATION_TESTS: "1" }))
      .toThrow("TEST_DATABASE_URL is required");
  });

  it("rejects the ordinary database even with a different schema", () => {
    expect(() => validateIsolatedTestEnvironment({
      ...isolated(), TEST_DATABASE_URL: "postgresql://test:test@localhost/warband?schema=warband_test_run42",
    })).toThrow("dedicated warband_test_*");
  });

  it.each(["redis://localhost", "redis://localhost/0", "redis://localhost/16", "https://localhost/15"])(
    "rejects an unsafe Redis URL: %s", (TEST_REDIS_URL) => {
      expect(() => validateIsolatedTestEnvironment({ ...isolated(), TEST_REDIS_URL }))
        .toThrow("dedicated Redis database");
    },
  );

  it.each([undefined, "game", "warband_test_x:game", "warband_test_*"])(
    "requires an explicit valid queue namespace: %s", (TEST_QUEUE_NAMESPACE) => {
      expect(() => validateIsolatedTestEnvironment({ ...isolated(), TEST_QUEUE_NAMESPACE }))
        .toThrow("TEST_QUEUE_NAMESPACE");
    },
  );

  it("never configures infrastructure in production", () => {
    expect(() => configureIsolatedTestEnvironment({ ...isolated(), NODE_ENV: "production" }))
      .toThrow("production");
  });

  it("sets all infrastructure before imports and rejects a later override", () => {
    const source: Record<string, string | undefined> = {
      ...isolated(),
      DATABASE_URL: "postgresql://warband:warband@localhost/warband",
      REDIS_URL: "redis://localhost:6379/0",
    };
    configureIsolatedTestEnvironment(source);
    expect(() => requireConfiguredIntegrationEnvironment(source)).not.toThrow();
    expect(source.NODE_ENV).toBe("test");
    expect(source.QUEUE_NAMESPACE).toBe("warband_test_run42");
    source.DATABASE_URL = "postgresql://warband:warband@localhost/warband";
    expect(() => requireConfiguredIntegrationEnvironment(source)).toThrow("before importing");
  });

  it("does not expose secrets in validation errors", () => {
    expect(() => validateIsolatedTestEnvironment({
      ...isolated(), TEST_DATABASE_URL: "a-secret-password-is-not-a-url",
    })).toThrow(/^TEST_DATABASE_URL must be a valid connection URL$/);
  });
});
