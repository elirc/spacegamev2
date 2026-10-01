import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { expect, it } from "vitest";

function boot(secret: string, refreshSecret: string, nodeEnv = "production", database = "postgresql://u:p@127.0.0.1:5432/test") {
  return spawnSync(process.execPath, ["--import", "tsx", "-e", "import('./src/lib/env.ts')"], {
    cwd: process.cwd(), encoding: "utf8", timeout: 15000,
    env: { ...process.env, NODE_ENV: nodeEnv, JWT_SECRET: secret, JWT_REFRESH_SECRET: refreshSecret, DATABASE_URL: database },
  });
}
it("production rejects documented placeholders, weak keys and reused keys", () => {
  for (const [access, refresh] of [["change-me-in-production", "change-me-too-in-production"], ["", ""], ["x".repeat(64), "y".repeat(64)]]) {
    const result = boot(access, refresh);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("must be distinct, random secrets");
  }
  const same = randomBytes(48).toString("hex");
  expect(boot(same, same).status).not.toBe(0);
}, 60000);
it("deployment requires strong keys even if NODE_ENV was left at development", () => {
  expect(boot("dev-secret-change-me", "dev-refresh-secret-change-me", "development", "postgresql://u:p@db.example:5432/test").status).not.toBe(0);
  expect(boot(randomBytes(48).toString("hex"), randomBytes(48).toString("hex")).status).toBe(0);
}, 30000);
