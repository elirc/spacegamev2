-- CreateIndex
CREATE INDEX "Player_allianceId_idx" ON "Player"("allianceId");

-- CreateIndex
CREATE INDEX "TradeShipment_fromVillageId_kind_departedAt_idx" ON "TradeShipment"("fromVillageId", "kind", "departedAt");
