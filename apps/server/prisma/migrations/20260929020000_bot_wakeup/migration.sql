-- A wake arriving during a durable decision must survive plan saves and retries.
ALTER TABLE "BotController" ADD COLUMN "wakeRequestedAt" TIMESTAMP(3);
