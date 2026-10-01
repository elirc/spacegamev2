import { createHash, randomBytes } from "node:crypto";
import argon2 from "argon2";
import { gameTx, prisma } from "../lib/prisma";
import { disconnectSessionSockets } from "../lib/socket";

export const recoveryConfigured = () => !!process.env.RECOVERY_EMAIL_WEBHOOK_URL && !!process.env.RECOVERY_EMAIL_WEBHOOK_SECRET;
const digest = (token: string) => createHash("sha256").update(token).digest("hex");

/** Configured mail gateway receives a single-purpose code, never a password. */
export async function deliverRecoveryEmail(email: string, code: string) {
  const url = new URL(process.env.RECOVERY_EMAIL_WEBHOOK_URL!);
  if (url.protocol !== "https:") throw new Error("Recovery email gateway must use HTTPS");
  const response = await fetch(url, {
    method: "POST", signal: AbortSignal.timeout(5000),
    headers: { "content-type": "application/json", authorization: `Bearer ${process.env.RECOVERY_EMAIL_WEBHOOK_SECRET}` },
    body: JSON.stringify({ to: email, subject: "Reset your Warband password", text: `Enter this recovery code in Warband within 30 minutes:\n\n${code}\n\nIf you did not request this, you can ignore this email.` }),
  });
  if (!response.ok) throw new Error(`Recovery email gateway returned ${response.status}`);
}

export async function requestRecovery(email: string, deliver = deliverRecoveryEmail) {
  const code = randomBytes(32).toString("hex");
  const user = await prisma.user.findUnique({ where: { email: email.toLowerCase() } });
  if (!user || user.bannedAt) return;
  const row = await gameTx(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${user.id} FOR UPDATE`;
    // Per-account ceiling, in addition to the route's per-IP limit.
    const recent = await tx.passwordReset.count({ where: { userId: user.id, createdAt: { gt: new Date(Date.now() - 3600_000) } } });
    if (recent >= 3) return null;
    return tx.passwordReset.create({ data: { userId: user.id, tokenHash: digest(code), expiresAt: new Date(Date.now() + 30 * 60_000) } });
  });
  if (row) {
    try { await deliver(user.email, code); }
    catch (err) { console.error("Recovery email delivery failed", err); }
  }
}

export async function resetPassword(code: string, password: string): Promise<boolean> {
  const hash = digest(code);
  const token = await prisma.passwordReset.findUnique({ where: { tokenHash: hash } });
  if (!token || token.expiresAt <= new Date()) return false;
  const passwordHash = await argon2.hash(password);
  const result = await gameTx(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${token.userId} FOR UPDATE`;
    const user = await tx.user.findUnique({ where: { id: token.userId } });
    if (!user || user.bannedAt) return null;
    const consumed = await tx.passwordReset.deleteMany({ where: { id: token.id, expiresAt: { gt: new Date() } } });
    if (!consumed.count) return null;
    await tx.user.update({ where: { id: user.id }, data: { passwordHash } });
    await tx.passwordReset.deleteMany({ where: { userId: user.id } });
    const sessions = await tx.session.findMany({ where: { userId: user.id }, select: { id: true } });
    await tx.session.deleteMany({ where: { userId: user.id } });
    await tx.refreshToken.deleteMany({ where: { userId: user.id } });
    return sessions;
  });
  if (!result) return false;
  for (const session of result) disconnectSessionSockets(session.id);
  return true;
}
