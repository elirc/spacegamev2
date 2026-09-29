-- One origin can station units committed under different mechanical profiles.
-- Preserve those rows separately instead of rewriting earlier troops' rules.
DROP INDEX "VillageUnit_villageId_unitType_supportFromVillageId_key";
CREATE INDEX "VillageUnit_villageId_unitType_supportFromVillageId_idx"
  ON "VillageUnit"("villageId", "unitType", "supportFromVillageId");

-- Pin pre-feature support identity before any future conquest changes origin ownership.
UPDATE "VillageUnit" AS units SET "ownerPlayerId" = origin."playerId"
FROM "Village" AS origin
WHERE units."supportFromVillageId" = origin.id AND units."ownerPlayerId" IS NULL;
