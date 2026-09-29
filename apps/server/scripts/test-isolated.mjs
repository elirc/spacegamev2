/**
 * node scripts/test-isolated.mjs [--bench | --bots | Vitest filters/options...]
 * Creates disposable containers; never uses the project's normal DB/Redis.
 */
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runId = randomUUID().replaceAll("-", "");
const namespace = `warband_test_${runId}`;
const containers = [];
let activeChild;

function command(file, args, { capture = false, allowFailure = false, env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      cwd: serverRoot, env, windowsHide: true,
      stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
    });
    activeChild = child;
    let output = "";
    let errorOutput = "";
    child.stdout?.on("data", (chunk) => { output += chunk; });
    child.stderr?.on("data", (chunk) => { errorOutput += chunk; });
    child.once("error", reject);
    child.once("close", (code) => {
      if (activeChild === child) activeChild = undefined;
      if (code !== 0 && !allowFailure) {
        reject(new Error(`${path.basename(file)} ${args[0] ?? ""} failed (${code}): ${errorOutput.trim()}`));
      } else resolve({ code, output: output.trim() });
    });
  });
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitHealthy(name, probe) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const result = await command("docker", ["exec", name, ...probe], { capture: true, allowFailure: true });
    if (result.code === 0) return;
    await wait(500);
  }
  throw new Error(`Isolated container ${name} did not become ready within 60 seconds`);
}

async function container(name, args) {
  await command("docker", ["run", "--detach", "--rm", "--name", name, ...args], { capture: true });
  containers.push(name);
}

async function mappedPort(name, port) {
  const result = await command("docker", ["port", name, `${port}/tcp`], { capture: true });
  const match = /^127\.0\.0\.1:(\d+)$/.exec(result.output);
  if (!match) throw new Error("Isolated container port was not bound exclusively to loopback");
  return Number(match[1]);
}

async function cleanup() {
  for (const name of containers.splice(0).reverse()) {
    // Names are generated in this process, recorded only after successful run.
    await command("docker", ["rm", "--force", name], { capture: true, allowFailure: true });
  }
}

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    activeChild?.kill();
    void cleanup().finally(() => process.exit(130));
  });
}

async function main() {
  if (process.env.NODE_ENV === "production") throw new Error("Refusing isolated tests in production mode");
  await command("docker", ["info", "--format", "{{.ServerVersion}}"], { capture: true });
  const postgres = `warband-test-pg-${runId}`;
  const redis = `warband-test-redis-${runId}`;
  try {
    console.log(`Provisioning disposable integration infrastructure (${namespace}).`);
    await container(postgres, [
      "--env", "POSTGRES_USER=warband_test", "--env", "POSTGRES_PASSWORD=warband_test",
      "--env", `POSTGRES_DB=${namespace}`, "--publish", "127.0.0.1::5432",
      "--tmpfs", "/var/lib/postgresql/data", "postgres:16-alpine",
    ]);
    await container(redis, ["--publish", "127.0.0.1::6379", "redis:7-alpine", "redis-server", "--save", "", "--appendonly", "no"]);
    await waitHealthy(postgres, ["pg_isready", "-U", "warband_test", "-d", namespace]);
    await waitHealthy(redis, ["redis-cli", "ping"]);
    const pgPort = await mappedPort(postgres, 5432);
    const redisPort = await mappedPort(redis, 6379);
    const databaseUrl = `postgresql://warband_test:warband_test@127.0.0.1:${pgPort}/${namespace}?connection_limit=20`;
    const redisUrl = `redis://127.0.0.1:${redisPort}/15`;
    const env = {
      ...process.env, NODE_ENV: "test", RUN_INTEGRATION_TESTS: "1",
      TEST_DATABASE_URL: databaseUrl, TEST_REDIS_URL: redisUrl, TEST_QUEUE_NAMESPACE: namespace,
      DATABASE_URL: databaseUrl, REDIS_URL: redisUrl, QUEUE_NAMESPACE: namespace,
    };
    console.log("Applying checked-in migrations to the disposable database.");
    await command(process.execPath, [path.join(serverRoot, "node_modules/prisma/build/index.js"), "migrate", "deploy"], { env });
    console.log("Checking migrated schema matches the checked-in Prisma model.");
    await command(process.execPath, [path.join(serverRoot, "node_modules/prisma/build/index.js"), "migrate", "diff",
      "--from-url", databaseUrl, "--to-schema-datamodel", "prisma/schema.prisma", "--exit-code"], { env });
    const args = process.argv.slice(2);
    if (args[0] === "--bots") {
      await command(process.execPath, [path.join(serverRoot, "node_modules/tsx/dist/cli.mjs"), "scripts/bench-bots.ts", ...args.slice(1)], { env });
    } else if (args[0] === "--bench") {
      await command(process.execPath, [path.join(serverRoot, "node_modules/tsx/dist/cli.mjs"), "scripts/bench-wave.ts", ...args.slice(1)], { env });
    } else {
      await command(process.execPath, [path.join(serverRoot, "node_modules/vitest/vitest.mjs"), "run", ...args], { env });
    }
  } finally {
    await cleanup();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : "Isolated integration failed");
  process.exitCode = 1;
});
