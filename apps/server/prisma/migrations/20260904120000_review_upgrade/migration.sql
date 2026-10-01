CREATE TABLE "Session" (
  "id" TEXT PRIMARY KEY, "userId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "expiresAt" TIMESTAMP(3) NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "Session_userId_idx" ON "Session"("userId");
CREATE INDEX "Session_expiresAt_idx" ON "Session"("expiresAt");
ALTER TABLE "RefreshToken" ADD COLUMN "sessionId" TEXT REFERENCES "Session"("id") ON DELETE CASCADE ON UPDATE CASCADE;
CREATE INDEX "RefreshToken_expiresAt_idx" ON "RefreshToken"("expiresAt");
CREATE TABLE "PushDevice" (
  "token" TEXT PRIMARY KEY, "sessionId" TEXT NOT NULL REFERENCES "Session"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE INDEX "PushDevice_sessionId_idx" ON "PushDevice"("sessionId");
-- Legacy device associations cannot be attributed to a session safely.
-- Clients re-register after their next login/refresh.
UPDATE "User" SET "expoPushToken" = NULL WHERE "expoPushToken" IS NOT NULL;
CREATE TABLE "PasswordReset" (
  "id" TEXT PRIMARY KEY, "userId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "tokenHash" TEXT NOT NULL, "expiresAt" TIMESTAMP(3) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "PasswordReset_tokenHash_key" ON "PasswordReset"("tokenHash");
CREATE INDEX "PasswordReset_expiresAt_idx" ON "PasswordReset"("expiresAt");
CREATE INDEX "PasswordReset_userId_idx" ON "PasswordReset"("userId");
-- Refuse conflicting legacy leadership instead of silently changing officers.
CREATE UNIQUE INDEX "Player_one_leader_per_alliance" ON "Player"("allianceId") WHERE "role" = 'LEADER' AND "allianceId" IS NOT NULL;
ALTER TABLE "EventScore" ADD COLUMN "finalRank" INTEGER, ADD COLUMN "finalName" TEXT;
CREATE TABLE "PointChange" (
  "id" BIGSERIAL PRIMARY KEY, "playerId" TEXT NOT NULL, "worldId" TEXT NOT NULL,
  "delta" INTEGER NOT NULL, "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "PointChange_playerId_occurredAt_idx" ON "PointChange"("playerId", "occurredAt");
CREATE INDEX "PointChange_occurredAt_idx" ON "PointChange"("occurredAt");
CREATE FUNCTION record_player_points() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.points IS DISTINCT FROM OLD.points THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('points:' || NEW."worldId", 0));
    INSERT INTO "PointChange" ("playerId", "worldId", delta, "occurredAt")
      VALUES (NEW.id, NEW."worldId", NEW.points - OLD.points, clock_timestamp());
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER player_points_history AFTER UPDATE OF points ON "Player"
  FOR EACH ROW EXECUTE FUNCTION record_player_points();
-- Freeze the best available legacy standings at upgrade time. Old point
-- history does not exist, so it cannot reconstruct pre-upgrade deadlines.
UPDATE "EventScore" s SET score = GREATEST(0, p.points - s.baseline)
  FROM "Event" e, "Player" p WHERE e.id = s."eventId" AND p.id = s."playerId"
  AND e.status = 'FINISHED' AND e.type = 'POINTS_SPRINT';
UPDATE "EventScore" s SET "finalRank" = r.rank, "finalName" = r.name
  FROM (SELECT es.id, p.name, ROW_NUMBER() OVER (PARTITION BY es."eventId" ORDER BY es.score DESC, es."playerId")::int AS rank
    FROM "EventScore" es JOIN "Event" e ON e.id = es."eventId" JOIN "Player" p ON p.id = es."playerId"
    WHERE e.status = 'FINISHED') r WHERE s.id = r.id;
CREATE TABLE "GameOutbox" (
  "id" TEXT PRIMARY KEY, "payload" JSONB NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "GameOutbox_createdAt_idx" ON "GameOutbox"("createdAt");
CREATE TABLE "ActionAudit" (
  "id" TEXT PRIMARY KEY, "userId" TEXT NOT NULL, "playerId" TEXT, "worldId" TEXT,
  "action" TEXT NOT NULL, "status" INTEGER NOT NULL, "requestId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "ActionAudit_createdAt_idx" ON "ActionAudit"("createdAt");
CREATE INDEX "ActionAudit_playerId_createdAt_idx" ON "ActionAudit"("playerId", "createdAt");
CREATE INDEX "Report_createdAt_idx" ON "Report"("createdAt");
CREATE INDEX "AllianceMessage_createdAt_idx" ON "AllianceMessage"("createdAt");
CREATE INDEX "WorldMessage_createdAt_idx" ON "WorldMessage"("createdAt");
CREATE INDEX "TradeOffer_status_createdAt_idx" ON "TradeOffer"("status", "createdAt");
