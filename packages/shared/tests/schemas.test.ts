/**
 * Schema hardening tests — the validation rules added in the hardening wave.
 * Pure unit tests, no infra.
 */
import { describe, expect, it } from "vitest";
import {
  MAX_OPEN_OFFERS_PER_VILLAGE,
  chatBodySchema,
  loginSchema,
  logoutSchema,
  mapQuerySchema,
  playerNameSchema,
  pushTokenSchema,
  refreshSchema,
  registerSchema,
  worldMessageSchema,
} from "../src";

describe("playerNameSchema (impersonation hardening)", () => {
  it("accepts normal names, including single internal spaces", () => {
    expect(playerNameSchema.safeParse("Bob").success).toBe(true);
    expect(playerNameSchema.safeParse("Bob the_Great").success).toBe(true);
    expect(playerNameSchema.safeParse("a_b 9").success).toBe(true);
  });

  it("rejects leading/trailing/consecutive spaces (visual impersonation)", () => {
    expect(playerNameSchema.safeParse(" Bob").success).toBe(false);
    expect(playerNameSchema.safeParse("Bob ").success).toBe(false);
    expect(playerNameSchema.safeParse("Bob  x").success).toBe(false);
    expect(playerNameSchema.safeParse("   ").success).toBe(false);
  });

  it("keeps the existing length and charset rules", () => {
    expect(playerNameSchema.safeParse("ab").success).toBe(false); // < 3
    expect(playerNameSchema.safeParse("a".repeat(21)).success).toBe(false); // > 20
    expect(playerNameSchema.safeParse("Bob!").success).toBe(false); // bad char
  });
});

describe("chatBodySchema (world + alliance chat)", () => {
  it("trims and rejects whitespace-only messages", () => {
    expect(chatBodySchema.parse("  hello  ")).toBe("hello");
    expect(chatBodySchema.safeParse("   ").success).toBe(false);
    expect(chatBodySchema.safeParse("\n\t").success).toBe(false);
  });

  it("rejects control characters but allows newline and tab", () => {
    expect(chatBodySchema.safeParse("hi\u0007there").success).toBe(false); // BEL
    expect(chatBodySchema.safeParse("hi\u0000").success).toBe(false); // NUL
    expect(chatBodySchema.safeParse("hi\u001b[31m").success).toBe(false); // ESC
    expect(chatBodySchema.safeParse("line one\nline two").success).toBe(true);
    expect(chatBodySchema.safeParse("col\tcol").success).toBe(true);
  });

  it("enforces the 500-char cap and is wired into worldMessageSchema", () => {
    expect(chatBodySchema.safeParse("x".repeat(500)).success).toBe(true);
    expect(chatBodySchema.safeParse("x".repeat(501)).success).toBe(false);
    expect(worldMessageSchema.safeParse({ body: "  ok  " }).success).toBe(true);
    expect(worldMessageSchema.safeParse({ body: " " }).success).toBe(false);
  });
});

describe("input bounds (DoS hardening)", () => {
  it("bounds email, password, and token lengths", () => {
    const longEmail = `${"a".repeat(250)}@example.com`; // > 254
    expect(registerSchema.safeParse({ email: longEmail, password: "password123", playerName: "Bob" }).success).toBe(false);
    expect(loginSchema.safeParse({ email: longEmail, password: "pw" }).success).toBe(false);
    expect(loginSchema.safeParse({ email: "a@b.co", password: "x".repeat(129) }).success).toBe(false);
    expect(refreshSchema.safeParse({ refreshToken: "x".repeat(2049) }).success).toBe(false);
    expect(refreshSchema.safeParse({ refreshToken: "x".repeat(100) }).success).toBe(true);
  });

  it("bounds the push token", () => {
    expect(pushTokenSchema.safeParse({ expoPushToken: "ExponentPushToken[abc]" }).success).toBe(true);
    expect(pushTokenSchema.safeParse({ expoPushToken: "x".repeat(201) }).success).toBe(false);
  });

  it("bounds map coordinates", () => {
    expect(mapQuerySchema.safeParse({ x: "250", y: "250" }).success).toBe(true);
    expect(mapQuerySchema.safeParse({ x: "10001", y: "0" }).success).toBe(false);
    expect(mapQuerySchema.safeParse({ x: "-1", y: "0" }).success).toBe(false);
  });
});

describe("logoutSchema", () => {
  it("defaults everywhere to false and accepts an explicit true", () => {
    expect(logoutSchema.parse({ refreshToken: "t" })).toEqual({ refreshToken: "t", everywhere: false });
    expect(logoutSchema.parse({ refreshToken: "t", everywhere: true }).everywhere).toBe(true);
  });
});

describe("market config", () => {
  it("exposes the per-village open-offer cap", () => {
    expect(MAX_OPEN_OFFERS_PER_VILLAGE).toBeGreaterThan(0);
  });
});
