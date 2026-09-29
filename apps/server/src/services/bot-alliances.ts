import type { Tx } from "../lib/prisma";
import type { BotIntent } from "../bots/types";
import { createPlayerAlliance, applyToAlliance, acceptAllianceInvitation } from "./alliances";
import { enqueueOutbox } from "./outbox";
import { GameError } from "./economy";

export async function executeBotAllianceAction(tx: Tx, playerId: string, intent: BotIntent): Promise<Record<string, unknown>> {
  if (intent.kind === "ALLIANCE_CREATE") {
    const alliance = await createPlayerAlliance(tx, playerId, intent);
    const player = await tx.player.findUniqueOrThrow({ where: { id: playerId }, select: { name: true } });
    await enqueueOutbox(tx, "ALLIANCE_JOINED", { playerId, allianceId: alliance.id, name: player.name });
    return { alliance };
  }
  if (intent.kind === "ALLIANCE_APPLY") {
    await applyToAlliance(tx, playerId, intent.allianceId);
    return { ok: true };
  }
  if (intent.kind === "ALLIANCE_ACCEPT") {
    const joined = await acceptAllianceInvitation(tx, playerId, intent.inviteId);
    await enqueueOutbox(tx, "ALLIANCE_JOINED", joined);
    return { ok: true, ...joined };
  }
  throw new GameError("BAD_ACTION", "Unknown alliance action");
}
