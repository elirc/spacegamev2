-- Bounded retention batches only touch acknowledged outbox entries.
CREATE INDEX "BotOutbox_status_completedAt_id_idx" ON "BotOutbox"("status", "completedAt", "id");
