-- AlterTable
ALTER TABLE "User" ADD COLUMN     "accountKind" TEXT NOT NULL DEFAULT 'HUMAN';

-- AlterTable
ALTER TABLE "World" ADD COLUMN     "botSettings" JSONB NOT NULL DEFAULT '{}';

-- AlterTable
ALTER TABLE "Village" ADD COLUMN     "productionRules" JSONB;

-- AlterTable
ALTER TABLE "BuildQueueItem" ADD COLUMN     "paidCost" JSONB,
ADD COLUMN     "ruleSnapshot" JSONB;

-- AlterTable
ALTER TABLE "TrainQueueItem" ADD COLUMN     "paidCost" JSONB,
ADD COLUMN     "ruleSnapshot" JSONB;

-- AlterTable
ALTER TABLE "VillageUnit" ADD COLUMN     "ownerPlayerId" TEXT,
ADD COLUMN     "ruleSnapshot" JSONB;

-- AlterTable
ALTER TABLE "Command" ADD COLUMN     "ruleSnapshot" JSONB;

-- AlterTable
ALTER TABLE "TradeShipment" ADD COLUMN     "ruleSnapshot" JSONB;

-- CreateTable
CREATE TABLE "BotController" (
    "id" TEXT NOT NULL,
    "playerId" TEXT NOT NULL,
    "worldId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PAUSED',
    "seed" TEXT NOT NULL,
    "decisionSequence" INTEGER NOT NULL DEFAULT 0,
    "nextDecisionAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "leaseToken" TEXT,
    "leaseUntil" TIMESTAMP(3),
    "config" JSONB NOT NULL DEFAULT '{}',
    "effectiveConfig" JSONB NOT NULL DEFAULT '{}',
    "configVersion" INTEGER NOT NULL DEFAULT 1,
    "behaviorProfileId" TEXT,
    "ruleProfileId" TEXT,
    "cohortId" TEXT,
    "state" JSONB NOT NULL DEFAULT '{}',
    "failureCount" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "lastDecisionAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BotController_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BotProfile" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "config" JSONB NOT NULL,
    "previousVersionId" TEXT,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BotProfile_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BotCohort" (
    "id" TEXT NOT NULL,
    "worldId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "config" JSONB NOT NULL DEFAULT '{}',

    CONSTRAINT "BotCohort_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BotAction" (
    "id" TEXT NOT NULL,
    "botId" TEXT NOT NULL,
    "decisionSequence" INTEGER NOT NULL,
    "actionIndex" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "result" JSONB,
    "reason" TEXT,
    "configVersion" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BotAction_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BotOutbox" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "availableAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),
    "lastError" TEXT,

    CONSTRAINT "BotOutbox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BotCampaign" (
    "id" TEXT NOT NULL,
    "botId" TEXT NOT NULL,
    "targetVillageId" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "commitments" JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BotCampaign_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BotGlobalSettings" (
    "id" TEXT NOT NULL DEFAULT 'global',
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BotGlobalSettings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "BotController_playerId_key" ON "BotController"("playerId");

-- CreateIndex
CREATE INDEX "BotController_status_nextDecisionAt_idx" ON "BotController"("status", "nextDecisionAt");

-- CreateIndex
CREATE INDEX "BotController_worldId_status_nextDecisionAt_idx" ON "BotController"("worldId", "status", "nextDecisionAt");

-- CreateIndex
CREATE INDEX "BotController_leaseUntil_idx" ON "BotController"("leaseUntil");

-- CreateIndex
CREATE INDEX "BotController_cohortId_idx" ON "BotController"("cohortId");

-- CreateIndex
CREATE INDEX "BotController_behaviorProfileId_idx" ON "BotController"("behaviorProfileId");

-- CreateIndex
CREATE INDEX "BotController_ruleProfileId_idx" ON "BotController"("ruleProfileId");

-- CreateIndex
CREATE UNIQUE INDEX "BotProfile_name_kind_version_key" ON "BotProfile"("name", "kind", "version");

-- CreateIndex
CREATE UNIQUE INDEX "BotCohort_worldId_name_key" ON "BotCohort"("worldId", "name");

-- CreateIndex
CREATE INDEX "BotAction_botId_createdAt_idx" ON "BotAction"("botId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "BotAction_status_createdAt_idx" ON "BotAction"("status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "BotAction_botId_decisionSequence_actionIndex_key" ON "BotAction"("botId", "decisionSequence", "actionIndex");

-- CreateIndex
CREATE INDEX "BotOutbox_status_availableAt_idx" ON "BotOutbox"("status", "availableAt");

-- CreateIndex
CREATE INDEX "BotCampaign_botId_state_idx" ON "BotCampaign"("botId", "state");

-- CreateIndex
CREATE UNIQUE INDEX "BotCampaign_botId_targetVillageId_key" ON "BotCampaign"("botId", "targetVillageId");

-- AddForeignKey
ALTER TABLE "BotController" ADD CONSTRAINT "BotController_playerId_fkey" FOREIGN KEY ("playerId") REFERENCES "Player"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BotController" ADD CONSTRAINT "BotController_worldId_fkey" FOREIGN KEY ("worldId") REFERENCES "World"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BotCohort" ADD CONSTRAINT "BotCohort_worldId_fkey" FOREIGN KEY ("worldId") REFERENCES "World"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BotAction" ADD CONSTRAINT "BotAction_botId_fkey" FOREIGN KEY ("botId") REFERENCES "BotController"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BotCampaign" ADD CONSTRAINT "BotCampaign_botId_fkey" FOREIGN KEY ("botId") REFERENCES "BotController"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Account identity is assigned at creation by trusted server code. It cannot
-- later be changed to turn a computer identity into a login-enabled account.
ALTER TABLE "User" ADD CONSTRAINT "User_accountKind_check"
  CHECK ("accountKind" IN ('HUMAN', 'COMPUTER'));

CREATE FUNCTION prevent_account_kind_change() RETURNS trigger AS $$
BEGIN
  IF NEW."accountKind" IS DISTINCT FROM OLD."accountKind" THEN
    RAISE EXCEPTION 'Account kind is immutable';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "User_accountKind_immutable"
  BEFORE UPDATE OF "accountKind" ON "User"
  FOR EACH ROW EXECUTE FUNCTION prevent_account_kind_change();

ALTER TABLE "BotProfile" ADD CONSTRAINT "BotProfile_kind_check"
  CHECK ("kind" IN ('BEHAVIOR', 'RULES'));
