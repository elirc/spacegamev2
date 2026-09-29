import type { Prisma } from "@prisma/client";
import type { ReportType } from "@warband/shared";
import type { Tx } from "../lib/prisma";
import { emitToPlayer } from "../lib/socket";
import { pushToPlayer } from "../lib/push";
import { now } from "../lib/time";

export async function createReport(
  playerId: string,
  type: ReportType,
  payload: Prisma.InputJsonValue,
  tx: Tx,
) {
  const report = await tx.report.create({ data: { playerId, type, payload, createdAt: now() } });
  return report;
}

/** Post-commit notification for a new report (socket always, push optionally). */
export function notifyReport(
  playerId: string,
  report: { id: string; type: string },
  push?: { title: string; body: string },
) {
  emitToPlayer(playerId, "report:new", { reportId: report.id, type: report.type });
  if (push) {
    void pushToPlayer(playerId, push.title, push.body, {
      screen: "report",
      reportId: report.id,
    });
  }
}
