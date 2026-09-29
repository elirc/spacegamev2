import { configureIsolatedTestEnvironment } from "./test-isolation";

configureIsolatedTestEnvironment();
void (process.env.BOT_BENCH_SPAWN_ONLY === "1"
  ? import("./bench-bots-spawn-run").then(module => module.runBotSpawnBenchmark())
  : import("./bench-bots-run").then(module => module.runBotBenchmark())).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
