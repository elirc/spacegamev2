import { configureIsolatedTestEnvironment } from "./test-isolation";

async function main() {
  // Validation executes before any module can connect to the regular DB/Redis.
  configureIsolatedTestEnvironment();
  const { runWaveBenchmark } = await import("./bench-wave-run");
  await runWaveBenchmark();
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : "Wave benchmark failed");
  process.exitCode = 1;
});
