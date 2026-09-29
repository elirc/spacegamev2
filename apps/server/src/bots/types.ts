import type { BuildingType, UnitType } from "@warband/shared";

type Resources = { wood: number; clay: number; iron: number };
type Units = Partial<Record<UnitType, number>>;
/** Serializable requests only; the authoritative dispatcher validates every field. */
export type BotIntent = (
  | { kind: "BUILD"; villageId: string; buildingType: BuildingType }
  | { kind: "CANCEL_BUILD"; queueItemId: string }
  | { kind: "TRAIN"; villageId: string; unitType: UnitType; count: number }
  | { kind: "MINT"; villageId: string }
  | { kind: "COMMAND"; originVillageId: string; targetVillageId: string; commandKind: "ATTACK" | "SUPPORT" | "SCOUT"; units: Units; targetPlayerId?: string | null }
  | { kind: "CANCEL_COMMAND"; commandId: string }
  | { kind: "RECALL_SUPPORT"; hostVillageId: string; originVillageId: string; units?: Units }
  | ({ kind: "SEND_RESOURCES"; originVillageId: string; targetVillageId: string } & Resources)
  | { kind: "CREATE_OFFER"; villageId: string; offer: Resources; ask: Resources }
  | { kind: "ACCEPT_OFFER"; villageId: string; offerId: string }
  | { kind: "CANCEL_OFFER"; offerId: string }
  | { kind: "ALLIANCE_CREATE"; tag: string; name: string }
  | { kind: "ALLIANCE_APPLY"; allianceId: string }
  | { kind: "ALLIANCE_ACCEPT"; inviteId: string }
) & { reason?: string };

export type BotState = { [key: string]: Json };
export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
export interface BotPlan {
  intents: BotIntent[];
  state: BotState;
  nextDecisionAt?: Date | string;
  waitReason?: string;
}
export interface BotDecisionJob { botId: string; leaseToken: string; decisionSequence: number }
export interface PendingBotDecision {
  sequence: number;
  configVersion: number;
  intents: BotIntent[];
  nextState: BotState;
  nextDecisionAt?: string;
  waitReason?: string;
}
