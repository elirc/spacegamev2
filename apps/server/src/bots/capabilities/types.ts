import type { Resources } from "@warband/shared";
import type { BotIntent, BotState } from "../types";
import type { MilitaryCampaign } from "./campaigns";

/** Candidates are proposals; the planner applies shared resource reservations. */
export interface Candidate {
  intent: BotIntent;
  score: number;
  villageId?: string;
  cost?: Resources;
  /** Only the selected economic goal may spend its own reservation. */
  fulfillsGoal?: boolean;
  priority?: "normal" | "urgent";
  /** Committed only when this candidate is selected. */
  campaign?: MilitaryCampaign;
}
export interface CapabilityPlan {
  candidates: Candidate[];
  state: BotState;
  waitReason?: string;
}
