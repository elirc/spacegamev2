import type { BuildingType, Resources, UnitCounts } from "@warband/shared";
import type { SettledVillage } from "../services/economy";

export interface PublicVillage {
  id: string; name: string; x: number; y: number; points: number;
  playerId: string | null; ownerName: string | null; allianceId: string | null; isBot: boolean;
  /** Policy permission only; never reveals protection/grace timestamps or opt-in lists. */
  canEngage?: boolean;
}
export interface TargetIntel {
  villageId: string; reportId: string; source: "SCOUT" | "BATTLE";
  observedAt: Date; confidence: number;
  units?: UnitCounts; buildings?: Partial<Record<BuildingType, number>>;
  resources?: Resources; loyalty?: number;
}
export interface VillageSummary { id: string; name: string; x: number; y: number }
export interface VisibleIncoming {
  id: string; kind: string; arrivesAt: Date; targetVillageId: string;
  target: VillageSummary; attackerName: string;
  /** War room does not disclose origin coordinates, unlike your own village view. */
  origin?: VillageSummary;
}
export interface UnitStack {
  villageId: string; unitType: string; count: number; supportFromVillageId: string | null;
}
export interface OwnMarch {
  id: string; kind: string; originVillageId: string; targetVillageId: string;
  departedAt: Date; arrivesAt: Date; units: Array<{ unitType: string; count: number }>;
}
export interface ObservedVillage extends SettledVillage {
  units: UnitCounts; stationed: UnitStack[]; supportSent: UnitStack[]; marching: OwnMarch[];
  buildQueue: Array<{ id: string; buildingType: string; targetLevel: number; startsAt: Date; completesAt: Date }>;
  trainQueue: Array<{ id: string; unitType: string; count: number; startsAt: Date; completesAt: Date }>;
  populationUsed: number; populationCapacity: number; warehouseCapacity: number; freeMerchants: number;
}
export interface ObservedOffer {
  id: string; villageId: string; offerWood: number; offerClay: number; offerIron: number;
  askWood: number; askClay: number; askIron: number; createdAt: Date; village: PublicVillage;
}
export interface ObservedShipment extends Resources {
  id: string; fromVillageId: string; toVillageId: string; homeVillageId: string;
  merchantCount: number; status: string; arrivesAt: Date;
}
export interface BotObservation {
  at: Date;
  player: {
    id: string; name: string; worldId: string; allianceId: string | null; role: string; points?: number;
    coinsMinted: number; livingNobles: number; protectionUntil: Date; shareIncomingAttacks: boolean;
    allianceJoinCooldownUntil: Date | null; lastAllianceCreatedAt: Date | null;
  };
  world: { id: string; name: string; speed: number; size: number; status: string; alliancesAllowed?: boolean };
  villages: ObservedVillage[]; villageCount: number; nextVillageCursor: string | null;
  targets: PublicVillage[]; intel: TargetIntel[];
  incoming: VisibleIncoming[]; alliedIncoming: VisibleIncoming[];
  marketOffers: ObservedOffer[]; shipments: ObservedShipment[];
  alliance: null | { id: string; tag: string; name: string; members: Array<{ id: string; name: string; role: string; points: number }> };
  invites: Array<{ id: string; allianceId: string; kind: string; expiresAt: Date; alliance: { id: string; tag: string; name: string; members?: number } }>;
  /** Public directory entries restricted to alliances present on the nearby map. */
  nearbyAlliances?: Array<{ id: string; tag: string; name: string; members: number; points: number }>;
  /** Same applications an officer may read through the alliance API. */
  allianceApplications?: Array<{ id: string; allianceId: string; expiresAt: Date; player: { id: string; name: string; points: number } }>;
}
