import { test, expect } from "@playwright/test";
import { createRequire } from "node:module";
import { resolve } from "node:path";

test("register, queue and cancel a build, inspect screens, logout and sign in", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(err.message));
  const suffix = Date.now().toString(36);
  const email = `browser-${suffix}@test.invalid`;
  await page.goto("/");
  await page.getByText("New commander? Create an account").click();
  await page.getByLabel("Commander name", { exact: true }).fill(`Web${suffix}`);
  await page.getByRole("textbox", { name: "Email", exact: true }).fill(email);
  await page.getByLabel("Password (8+ characters)", { exact: true }).fill("test-password-123");
  await page.getByRole("button", { name: "Found your village", exact: true }).click();
  await expect(page.getByRole("button", { name: "Upgrade buildings", exact: true })).toBeVisible({ timeout: 30000 });
  await page.screenshot({ path: "test-results/village-phone.png", fullPage: true });
  await page.getByRole("button", { name: "Upgrade buildings", exact: true }).click();
  await page.getByRole("button", { name: "Queue Timber Camp upgrade", exact: true }).click();
  await expect(page.getByText("Build queue: 1/2 slots", { exact: true })).toBeVisible();
  await page.getByRole("tab", { name: /Village/ }).click();
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Cancel Timber Camp construction", exact: true }).click();
  await expect(page.getByRole("button", { name: "Cancel Timber Camp construction", exact: true })).toHaveCount(0);
  await page.getByRole("tab", { name: /Map/ }).click();
  await expect(page.getByRole("button", { name: "Pan map north", exact: true })).toBeVisible();
  await page.screenshot({ path: "test-results/map-phone.png", fullPage: true });
  await page.getByRole("tab", { name: /Reports/ }).click();
  await expect(page.getByText("No reports yet", { exact: true })).toBeVisible();
  await page.getByRole("tab", { name: /Alliance/ }).click();
  await expect(page.getByRole("heading", { name: "Found an alliance", exact: true })).toBeVisible();
  await page.getByRole("tab", { name: /Compete/ }).click();
  await page.getByRole("tab", { name: /Profile/ }).click();
  await page.getByRole("button", { name: "Warband field guide", exact: true }).click();
  await expect(page.getByText("Support your alliance", { exact: true })).toBeVisible();
  await page.getByRole("tab", { name: /Profile/ }).click();
  await page.getByRole("button", { name: "Log out", exact: true }).click();
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill("test-password-123");
  await page.getByRole("button", { name: "Log in", exact: true }).click();
  await expect(page.getByRole("button", { name: "Upgrade buildings", exact: true })).toBeVisible({ timeout: 30000 });
  expect(errors).toEqual([]);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.screenshot({ path: "test-results/village-desktop.png", fullPage: true });
});

test("cancel a marching army and recall selected or all stationed support", async ({ page, request }) => {
  // Fixtures affect only the disposable E2E database. All actions use real UI/API.
  const serverRequire = createRequire(resolve(__dirname, "../../server/package.json"));
  const { PrismaClient } = serverRequire("@prisma/client");
  const db = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL });
  try {
    const suffix = Date.now().toString(36);
    const registration = await request.post("http://127.0.0.1:3301/auth/register", { data: { email: `army-${suffix}@test.invalid`, password: "test-password-123", playerName: `Army${suffix}` } });
    expect(registration.ok()).toBeTruthy();
    const body = await registration.json();
    const origin = await db.village.findFirstOrThrow({ where: { playerId: body.player.id } });
    const host = await db.village.findFirstOrThrow({ where: { worldId: body.player.worldId, playerId: null } });
    await db.villageUnit.create({ data: { villageId: host.id, supportFromVillageId: origin.id, unitType: "SPEAR", count: 8 } });
    const command = await db.command.create({ data: { kind: "SUPPORT", originVillageId: origin.id, targetVillageId: host.id, ownerPlayerId: body.player.id,
      departedAt: new Date(Date.now() - 5000), arrivesAt: new Date(Date.now() + 60000), jobId: `e2e_${suffix}`, units: { create: { unitType: "SPEAR", count: 2 } } } });
    await page.addInitScript((session) => {
      sessionStorage.setItem("accessToken", session.accessToken); sessionStorage.setItem("refreshToken", session.refreshToken);
      sessionStorage.setItem("playerId", session.player.id); sessionStorage.setItem("worldId", session.player.worldId);
    }, body);
    await page.goto("/");
    page.once("dialog", (dialog) => dialog.accept());
    await page.getByRole("button", { name: /^Cancel \(\d+s\)$/ }).click();
    await expect.poll(async () => (await db.command.findUniqueOrThrow({ where: { id: command.id } })).status).toBe("CANCELLED");
    await page.getByRole("button", { name: "Choose troop counts", exact: true }).click();
    await page.getByLabel("Recall Spearman (up to 8)", { exact: true }).fill("3");
    await page.getByRole("button", { name: "Recall selected troops", exact: true }).click();
    await expect(page.getByLabel("Recall Spearman (up to 5)", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Select all", exact: true }).click();
    await page.getByRole("button", { name: "Recall all troops", exact: true }).click();
    await expect(page.getByRole("button", { name: "Recall all troops", exact: true })).toHaveCount(0);
    expect(await db.villageUnit.count({ where: { villageId: host.id, supportFromVillageId: origin.id, count: { gt: 0 } } })).toBe(0);
  } finally { await db.$disconnect(); }
});

test("failed report loads show an error and retry instead of an empty inbox", async ({ page, request }) => {
  const suffix = Date.now().toString(36);
  const registration = await request.post("http://127.0.0.1:3301/auth/register", { data: { email: `failure-${suffix}@test.invalid`, password: "test-password-123", playerName: `Err${suffix}` } });
  expect(registration.ok()).toBeTruthy();
  const body = await registration.json();
  await page.addInitScript((session) => {
    sessionStorage.setItem("accessToken", session.accessToken); sessionStorage.setItem("refreshToken", session.refreshToken);
    sessionStorage.setItem("playerId", session.player.id); sessionStorage.setItem("worldId", session.player.worldId);
  }, body);
  await page.route("http://127.0.0.1:3301/reports", (route) => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ message: "Reports temporarily unavailable" }) }));
  await page.goto("/reports");
  await expect(page.getByRole("button", { name: "Try again", exact: true })).toBeVisible({ timeout: 15000 });
  await expect(page.getByText("No reports yet", { exact: true })).toHaveCount(0);
  await page.unroute("http://127.0.0.1:3301/reports");
  await page.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(page.getByText("No reports yet", { exact: true })).toBeVisible();
});
