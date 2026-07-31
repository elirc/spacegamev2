import { defineConfig } from "vitest/config";

// Node-environment smoke tests for the pure-logic layers (api client, session
// store, socket mapping). Native modules (expo-*) are vi.mock'ed per test.
export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
  },
});
