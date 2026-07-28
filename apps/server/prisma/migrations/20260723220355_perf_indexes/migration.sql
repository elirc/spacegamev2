-- CreateIndex
CREATE INDEX "BuildQueueItem_completesAt_idx" ON "BuildQueueItem"("completesAt");

-- CreateIndex
CREATE INDEX "Command_status_arrivesAt_idx" ON "Command"("status", "arrivesAt");

-- CreateIndex
CREATE INDEX "Command_ownerPlayerId_status_idx" ON "Command"("ownerPlayerId", "status");

-- CreateIndex
CREATE INDEX "CommandUnit_commandId_idx" ON "CommandUnit"("commandId");

-- CreateIndex
CREATE INDEX "Player_worldId_points_idx" ON "Player"("worldId", "points" DESC);

-- CreateIndex
CREATE INDEX "TradeShipment_toVillageId_status_idx" ON "TradeShipment"("toVillageId", "status");

-- CreateIndex
CREATE INDEX "TrainQueueItem_completesAt_idx" ON "TrainQueueItem"("completesAt");

-- CreateIndex
CREATE INDEX "Village_playerId_idx" ON "Village"("playerId");

-- CreateIndex
CREATE INDEX "VillageUnit_supportFromVillageId_idx" ON "VillageUnit"("supportFromVillageId");
