import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authenticate, requireAdmin } from "../plugins/auth";
import { botCleanupSchema, cleanupBotOperations, readBotOperations } from "../bots/operations";
import { parse, sendError } from "./helpers";

export function adminBotOpsRoutes(app: FastifyInstance) {
  app.addHook("preHandler", authenticate);
  app.addHook("preHandler", requireAdmin);
  app.get("/admin/bot-ops", async (req, reply) => {
    try {
      const { worldId } = parse(z.object({ worldId: z.string().uuid() }).strict(), req.query);
      return await readBotOperations(worldId);
    } catch (error) { return sendError(reply, error); }
  });
  for (const mode of ["preview", "apply"] as const) {
    app.post(`/admin/bot-ops/cleanup/${mode}`, async (req, reply) => {
      try {
        return await cleanupBotOperations(parse(botCleanupSchema, req.body), mode === "apply" ? req.userId : undefined);
      } catch (error) { return sendError(reply, error); }
    });
  }
}
