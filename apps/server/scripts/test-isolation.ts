/** Pure validation: call before importing Prisma, Redis, or any game module. */
export interface IsolatedTestEnvironment {
  databaseUrl: string;
  redisUrl: string;
  queueNamespace: string;
}

type Environment = Record<string, string | undefined>;

function parseUrl(value: string | undefined, label: string): URL {
  if (!value) throw new Error(`${label} is required for integration tests`);
  try {
    return new URL(value);
  } catch {
    // Connection strings may contain credentials; never echo them.
    throw new Error(`${label} must be a valid connection URL`);
  }
}

export function validateIsolatedTestEnvironment(source: Environment): IsolatedTestEnvironment {
  if (source.RUN_INTEGRATION_TESTS !== "1") {
    throw new Error("Integration tests require RUN_INTEGRATION_TESTS=1 and explicit isolated infrastructure");
  }
  if (source.NODE_ENV === "production") {
    throw new Error("Integration tests and benchmarks cannot run in production mode");
  }
  const database = parseUrl(source.TEST_DATABASE_URL, "TEST_DATABASE_URL");
  if (!["postgres:", "postgresql:"].includes(database.protocol)) {
    throw new Error("TEST_DATABASE_URL must use PostgreSQL");
  }
  // A schema in the ordinary database is not sufficient isolation: fixtures
  // and reconciliation walk whole tables and future migrations may use SQL.
  if (!/^\/warband_test_[a-z0-9_]+$/.test(database.pathname)) {
    throw new Error("TEST_DATABASE_URL must name a dedicated warband_test_* database");
  }
  const redis = parseUrl(source.TEST_REDIS_URL, "TEST_REDIS_URL");
  if (!["redis:", "rediss:"].includes(redis.protocol) || !/^\/(?:[1-9]|1[0-5])$/.test(redis.pathname)) {
    throw new Error("TEST_REDIS_URL must select a dedicated Redis database numbered 1 through 15");
  }
  const queueNamespace = source.TEST_QUEUE_NAMESPACE;
  if (!queueNamespace || !/^warband_test_[a-z0-9_]+$/.test(queueNamespace)) {
    throw new Error("TEST_QUEUE_NAMESPACE must be a unique warband_test_* namespace");
  }
  return {
    databaseUrl: database.toString(),
    redisUrl: redis.toString(),
    queueNamespace,
  };
}

export function configureIsolatedTestEnvironment(source: Environment = process.env) {
  const isolated = validateIsolatedTestEnvironment(source);
  source.DATABASE_URL = isolated.databaseUrl;
  source.REDIS_URL = isolated.redisUrl;
  source.QUEUE_NAMESPACE = isolated.queueNamespace;
  source.NODE_ENV = "test";
  return isolated;
}

/** Defense in depth for suites executed through a custom Vitest config. */
export function requireConfiguredIntegrationEnvironment(source: Environment = process.env) {
  const isolated = validateIsolatedTestEnvironment(source);
  if (
    source.DATABASE_URL !== isolated.databaseUrl ||
    source.REDIS_URL !== isolated.redisUrl ||
    source.QUEUE_NAMESPACE !== isolated.queueNamespace ||
    source.NODE_ENV !== "test"
  ) {
    throw new Error("Integration environment was not configured before importing game infrastructure");
  }
}
