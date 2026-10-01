import type { BuildingType, UnitType } from "@warband/shared";

export interface QueueItem {
  id: string;
  buildingType?: string;
  unitType?: string;
  count?: number;
  targetLevel?: number;
  startsAt: string;
  completesAt: string;
}

export interface VillageUnitRow {
  id: string;
  unitType: string;
  count: number;
  supportFromVillageId: string | null;
  supportFromVillage?: { id: string; name: string; playerId: string | null } | null;
}

export interface CommandRow {
  id: string;
  kind: string;
  arrivesAt: string;
  departedAt?: string;
  units?: Array<{ unitType: string; count: number }>;
  targetVillage?: { id: string; name: string; x: number; y: number };
  originVillage?: {
    id: string;
    name: string;
    x: number;
    y: number;
    player?: { name: string } | null;
  };
}

export interface VillageView {
  id: string;
  worldId: string;
  playerId: string | null;
  name: string;
  x: number;
  y: number;
  points: number;
  loyalty: number;
  wood: number;
  clay: number;
  iron: number;
  resourcesUpdatedAt: string;
  worldSpeed: number;
  buildings: Record<BuildingType, number>;
  capacity: number;
  popUsed: number;
  popCap: number;
  rates: { wood: number; clay: number; iron: number };
  buildQueue: QueueItem[];
  trainQueue: QueueItem[];
  units: VillageUnitRow[];
  commandsOut: CommandRow[];
  commandsIn: CommandRow[];
  returning: CommandRow[];
  supportSent: Array<{ village: { id: string; name: string; x: number; y: number }; originVillageId: string; units: Array<{ unitType: string; count: number }> }>;
}

export interface BuildOption {
  type: BuildingType;
  currentLevel: number;
  targetLevel: number | null;
  maxLevel: number;
  cost: { wood: number; clay: number; iron: number } | null;
  timeSec: number | null;
  requires: Partial<Record<BuildingType, number>>;
  requirementsMet: boolean;
}

export interface MapVillage {
  id: string;
  name: string;
  x: number;
  y: number;
  points: number;
  ownerId: string | null;
  ownerName: string | null;
  allianceTag: string | null;
  relation: "self" | "alliance" | "enemy" | "barbarian";
}

export interface Me {
  id: string;
  name: string;
  points: number;
  role: string;
  alliance: { id: string; tag: string; name: string } | null;
  world: { id: string; name: string; speed: number; size: number };
  villages: Array<{ id: string; name: string; x: number; y: number; points: number }>;
  coinsMinted: number;
  livingNobles: number;
  rimmedCount: number;
  protectionUntil: string;
  isProtected: boolean;
  shareIncomingAttacks: boolean;
  tutorial: { step: number; steps: Array<{ step: number; title: string; reward: string }> };
}

export interface ReportRow {
  id: string;
  type: string;
  payload: Record<string, unknown>;
  read: boolean;
  createdAt: string;
}

export interface RankingRow {
  rank: number;
  id: string;
  name: string;
  points: number;
  allianceTag?: string | null;
  tag?: string;
  members?: number;
  villages?: number;
}

export interface WorldRow {
  id: string;
  name: string;
  speed: number;
  size: number;
  status: string;
  startedAt: string;
  players: number;
  joined: boolean;
  active: boolean;
}

export interface MarketView {
  marketLevel: number;
  merchantsFree: number;
  merchantsTotal: number;
  merchantCarry: number;
  myOffers: Array<{
    id: string;
    offerWood: number; offerClay: number; offerIron: number;
    askWood: number; askClay: number; askIron: number;
  }>;
  shipmentsOut: Array<{
    id: string; status: string; arrivesAt: string; merchantCount: number;
    wood: number; clay: number; iron: number;
    toVillage: { name: string; x: number; y: number };
  }>;
  shipmentsIn: Array<{
    id: string; arrivesAt: string;
    wood: number; clay: number; iron: number;
    fromVillage: { name: string; x: number; y: number };
  }>;
}

export interface OfferRow {
  id: string;
  offer: { wood: number; clay: number; iron: number };
  ask: { wood: number; clay: number; iron: number };
  village: { id: string; name: string; x: number; y: number };
  ownerName: string;
  mine: boolean;
  createdAt: string;
}

export interface EventRow {
  id: string;
  type: string;
  title: string;
  status: string;
  startsAt: string;
  endsAt: string;
  prizeWood: number;
  prizeClay: number;
  prizeIron: number;
  standings: Array<{ playerId: string; name: string; score: number }>;
  myScore: number;
}

export interface PublicProfile {
  id: string;
  name: string;
  points: number;
  villages: number;
  alliance: { id: string; tag: string; name: string } | null;
  rimmedCount: number;
  badges: Array<{ kind: string; label: string; earnedAt: string }>;
}

export type SendCommandInput = {
  originVillageId: string;
  targetVillageId: string;
  kind: "ATTACK" | "SUPPORT" | "SCOUT";
  units: Partial<Record<UnitType, number>>;
};
