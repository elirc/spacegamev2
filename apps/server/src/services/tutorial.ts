import type { Tx } from "../lib/prisma";
import { depositResources } from "./economy";
import { addUnits } from "./training";
import { createReport } from "./reports";

/**
 * Doc 04 §7 — 5-step quest checklist, rewards auto-claim.
 *  1 Upgrade Timber Camp        → +200 clay
 *  2 Queue Warehouse            → +100 iron
 *  3 Train 5 Spearmen           → +5 spears (instant)
 *  4 Scout nearest barbarian    → map ping of 3 fat barbs (report)
 *  5 Raid a barbarian           → protection explainer (report)
 */
export const TUTORIAL_STEPS = [
  { step: 1, title: "Upgrade your Timber Camp", reward: "+200 clay" },
  { step: 2, title: "Queue a Warehouse upgrade", reward: "+100 iron" },
  { step: 3, title: "Train 5 Spearmen", reward: "+5 bonus spears" },
  {
    step: 4,
    title: "Scout the nearest barbarian village",
    reward: "Map ping: 3 rich barbarian villages",
  },
  { step: 5, title: "Raid it", reward: "Beginner protection explained" },
] as const;

type TutorialEvent =
  | { kind: "build"; buildingType: string }
  | { kind: "train"; unitType: string; count: number }
  | { kind: "command"; commandKind: string; targetIsBarbarian: boolean };

/**
 * Advance the checklist if the event matches the player's next step; applies
 * the reward inside the same transaction. Never throws — the tutorial must
 * never break gameplay.
 */
export async function onTutorialEvent(
  playerId: string,
  villageId: string,
  event: TutorialEvent,
  tx: Tx,
): Promise<{ completedStep: number } | null> {
  // A bare try/catch is NOT enough here: a failed statement leaves the caller's
  // Postgres tx aborted, so swallowing the error just converts it into a
  // guaranteed 25P02 at commit (and defeats gameTx's deadlock retry). A
  // savepoint lets us both swallow the error AND restore the tx to health.
  await tx.$executeRaw`SAVEPOINT tutorial_event`;
  try {
    const result = await advanceTutorial(playerId, villageId, event, tx);
    await tx.$executeRaw`RELEASE SAVEPOINT tutorial_event`;
    return result;
  } catch (err) {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT tutorial_event`;
    console.error("tutorial event failed", err);
    return null;
  }
}

async function advanceTutorial(
  playerId: string,
  villageId: string,
  event: TutorialEvent,
  tx: Tx,
): Promise<{ completedStep: number } | null> {
  const player = await tx.player.findUnique({
    where: { id: playerId },
    select: { tutorialStep: true, worldId: true },
  });
  if (!player || player.tutorialStep >= 5) return null;
  const nextStep = player.tutorialStep + 1;

  const matches =
    (nextStep === 1 && event.kind === "build" && event.buildingType === "TIMBER") ||
    (nextStep === 2 && event.kind === "build" && event.buildingType === "WAREHOUSE") ||
    (nextStep === 3 && event.kind === "train" && event.unitType === "SPEAR" && event.count >= 5) ||
    (nextStep === 4 &&
      event.kind === "command" &&
      event.commandKind === "SCOUT" &&
      event.targetIsBarbarian) ||
    (nextStep === 5 &&
      event.kind === "command" &&
      event.commandKind === "ATTACK" &&
      event.targetIsBarbarian);
  if (!matches) return null;

  // atomic claim: two qualifying events from two villages (different row
  // locks) must not both advance the same step and double-pay the reward
  const claimed = await tx.player.updateMany({
    where: { id: playerId, tutorialStep: player.tutorialStep },
    data: { tutorialStep: nextStep },
  });
  if (claimed.count === 0) return null;

  switch (nextStep) {
    case 1:
      await depositResources(villageId, { wood: 0, clay: 200, iron: 0 }, tx);
      break;
    case 2:
      await depositResources(villageId, { wood: 0, clay: 0, iron: 100 }, tx);
      break;
    case 3:
      await addUnits(villageId, "SPEAR", 5, null, tx);
      break;
    case 4: {
      const home = await tx.village.findUniqueOrThrow({
        where: { id: villageId },
        select: { x: true, y: true, worldId: true },
      });
      const barbs = await tx.village.findMany({
        where: {
          worldId: home.worldId,
          playerId: null,
          x: { gte: home.x - 10, lte: home.x + 10 },
          y: { gte: home.y - 10, lte: home.y + 10 },
        },
        orderBy: { points: "desc" },
        take: 3,
        select: { name: true, x: true, y: true, points: true },
      });
      await createReport(
        playerId,
        "SYSTEM",
        {
          kind: "tutorial",
          step: 4,
          title: "Rich barbarian villages nearby",
          barbarians: barbs,
        },
        tx,
      );
      break;
    }
    case 5:
      await createReport(
        playerId,
        "SYSTEM",
        {
          kind: "tutorial",
          step: 5,
          title: "Beginner protection",
          body: "You are protected from player attacks for 72 hours or until you reach 500 points, whichever comes first. Use this time to grow your economy and army — and keep raiding barbarians, they never fight back first.",
        },
        tx,
      );
      break;
  }
  return { completedStep: nextStep };
}
