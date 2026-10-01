import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { writeFileSync } from "node:fs";

async function main() {
  const db = new URL(process.env.DATABASE_URL ?? "");
  if (db.hostname !== "127.0.0.1" || db.port !== "55432" || db.pathname !== "/warband_smoke") throw new Error("Disposable smoke database only");
  const began = Date.now();
  const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
    cwd: resolve(__dirname, "../../apps/server"), windowsHide: true,
    env: { ...process.env, NODE_ENV: "test", REDIS_URL: "redis://127.0.0.1:56380", HOST: "127.0.0.1", PORT: "53001" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output = (output + String(chunk)).slice(-10000); });
  child.stderr.on("data", (chunk) => { output = (output + String(chunk)).slice(-10000); });
  try {
    let health = 0;
    while (Date.now() - began < 30000) {
      try { health = (await fetch("http://127.0.0.1:53001/health", { signal: AbortSignal.timeout(1000) })).status; } catch { /* starting */ }
      if (health === 200) break;
      if (child.exitCode !== null) throw new Error(`Server exited ${child.exitCode}: ${output}`);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const bootMs = Date.now() - began;
    if (health !== 200) throw new Error(`Startup timed out: ${output}`);
    const ready = await fetch("http://127.0.0.1:53001/ready", { signal: AbortSignal.timeout(6000) });
    const result = { unavailableRedis: true, actualEntrypoint: "src/index.ts", health, readiness: ready.status, dependencies: await ready.json(), bootMs };
    writeFileSync(resolve(__dirname, "upgrade-startup-outage-results.json"), JSON.stringify(result, null, 2) + "\n");
    console.log(JSON.stringify(result));
    if (ready.status !== 503) throw new Error("Readiness must fail while Redis is unavailable");
  } finally {
    child.kill();
    if (child.exitCode === null) await new Promise<void>((resolve) => child.once("exit", () => resolve()));
  }
}
main().catch((err) => { console.error(err); process.exitCode = 1; });
