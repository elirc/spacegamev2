import { defineConfig } from "@playwright/test";
import { resolve } from "node:path";
export default defineConfig({
  testDir: ".", testMatch: "*.spec.ts", workers: 1, timeout: 60000,
  use: { baseURL: "http://127.0.0.1:8085", viewport: { width: 390, height: 844 }, trace: "retain-on-failure", screenshot: "only-on-failure",
    launchOptions: process.env.PLAYWRIGHT_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH } : {} },
  webServer: [
    { command: "pnpm --filter @warband/server exec tsx scripts/e2e-server.ts", url: "http://127.0.0.1:3301/health", timeout: 120000,
      cwd: resolve(__dirname, ".."), env: { NODE_ENV: "test", E2E_ALLOW_TEST_DATABASE: "1" } },
    { command: "node e2e/serve.mjs", url: "http://127.0.0.1:8085", cwd: resolve(__dirname, ".."), timeout: 60000 },
  ],
  reporter: [["list"], ["html", { outputFolder: "playwright-report", open: "never" }]],
});
