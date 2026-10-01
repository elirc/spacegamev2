import { z } from "zod";
import { BUILDING_TYPES, COMMAND_KINDS, EVENT_TYPES, UNIT_TYPES } from "../types";

// ── Auth ─────────────────────────────────────────────────────────────────────

// No leading/trailing/consecutive spaces — "Bob " could otherwise visually
// impersonate "Bob" (uniqueness checks are also case-insensitive server-side).
export const playerNameSchema = z
  .string()
  .min(3)
  .max(20)
  .regex(/^[a-zA-Z0-9_]+(?: [a-zA-Z0-9_]+)*$/);

export const registerSchema = z.object({
  email: z.string().email().max(254),
  password: z.string().min(8).max(128),
  playerName: playerNameSchema,
  worldId: z.string().uuid().optional(), // omitted = newest open world
});
export type RegisterBody = z.infer<typeof registerSchema>;

export const loginSchema = z.object({
  email: z.string().email().max(254),
  password: z.string().min(1).max(128),
});
export type LoginBody = z.infer<typeof loginSchema>;

export const refreshSchema = z.object({ refreshToken: z.string().min(1).max(2048) });
export type RefreshBody = z.infer<typeof refreshSchema>;

export const logoutSchema = z.object({
  refreshToken: z.string().min(1).max(2048),
  everywhere: z.boolean().default(false), // true = revoke all sessions
});
export type LogoutBody = z.infer<typeof logoutSchema>;

// Expo tokens look like ExponentPushToken[...]; anything huge is garbage.
export const pushTokenSchema = z.object({ expoPushToken: z.string().min(1).max(200) });

// ── Village / economy ────────────────────────────────────────────────────────

export const buildingTypeSchema = z.enum(BUILDING_TYPES);
export const unitTypeSchema = z.enum(UNIT_TYPES);
export const commandKindSchema = z.enum(COMMAND_KINDS);

export const buildSchema = z.object({ type: buildingTypeSchema });
export type BuildBody = z.infer<typeof buildSchema>;

export const trainSchema = z.object({
  unitType: unitTypeSchema,
  count: z.number().int().min(1).max(10000),
});
export type TrainBody = z.infer<typeof trainSchema>;

export const renameVillageSchema = z.object({ name: z.string().min(2).max(30) });

// ── Commands ─────────────────────────────────────────────────────────────────

export const unitCountsSchema = z
  .record(unitTypeSchema, z.number().int().min(0).max(1_000_000))
  .refine((u) => Object.values(u).some((c) => (c ?? 0) > 0), {
    message: "At least one unit required",
  });

export const sendCommandSchema = z.object({
  originVillageId: z.string().uuid(),
  targetVillageId: z.string().uuid(),
  kind: z.enum(["ATTACK", "SUPPORT", "SCOUT"]),
  units: unitCountsSchema,
});
export type SendCommandBody = z.infer<typeof sendCommandSchema>;

export const recallSupportSchema = z.object({
  villageId: z.string().uuid(), // village the support currently sits in
  originVillageId: z.string().uuid(), // your village that sent it
  units: unitCountsSchema.optional(), // omitted = withdraw all
});

// ── Map / reports / rankings ─────────────────────────────────────────────────

export const mapQuerySchema = z.object({
  // max world size is 1000 (adminCreateWorldSchema) — bound the coordinates too
  x: z.coerce.number().int().min(0).max(1000),
  y: z.coerce.number().int().min(0).max(1000),
  radius: z.coerce.number().int().min(1).max(15).default(8),
});

export const cursorQuerySchema = z.object({
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

export const rankingsQuerySchema = z.object({
  type: z.enum(["players", "alliances"]).default("players"),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

// ── Alliances (Doc 02) ───────────────────────────────────────────────────────

export const createAllianceSchema = z.object({
  tag: z.string().min(2).max(5).regex(/^[a-zA-Z0-9]+$/),
  name: z.string().min(3).max(30),
});

export const updateAllianceSchema = z.object({
  name: z.string().min(3).max(30).optional(),
  description: z.string().max(1000).optional(),
});

export const inviteSchema = z.object({ playerName: z.string().min(3).max(20) });

export const memberRoleSchema = z.object({ role: z.enum(["LEADER", "OFFICER", "MEMBER"]) });

// Chat bodies: trimmed (whitespace-only rejected via min after trim), no
// control characters other than newline/tab.
export const chatBodySchema = z
  .string()
  .trim()
  .min(1)
  .max(500)
  // eslint-disable-next-line no-control-regex
  .regex(/^[^\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]*$/, "No control characters");

export const allianceMessageSchema = z.object({ body: chatBodySchema });

export const shareAttacksSchema = z.object({ shareIncomingAttacks: z.boolean() });

// ── Worlds ───────────────────────────────────────────────────────────────────

export const joinWorldSchema = z.object({
  playerName: playerNameSchema,
});

// ── Market / trading ─────────────────────────────────────────────────────────

const resourceAmounts = z.object({
  wood: z.number().int().min(0).max(1_000_000).default(0),
  clay: z.number().int().min(0).max(1_000_000).default(0),
  iron: z.number().int().min(0).max(1_000_000).default(0),
});

export const createOfferSchema = z.object({
  offer: resourceAmounts,
  ask: resourceAmounts,
});

export const acceptOfferSchema = z.object({
  villageId: z.string().uuid(), // accepting village (pays the ask)
});

export const sendResourcesSchema = z.object({
  targetVillageId: z.string().uuid(),
  wood: z.number().int().min(0).max(1_000_000).default(0),
  clay: z.number().int().min(0).max(1_000_000).default(0),
  iron: z.number().int().min(0).max(1_000_000).default(0),
});

// ── Events / world chat ──────────────────────────────────────────────────────

export const worldMessageSchema = z.object({ body: chatBodySchema });

export const adminCreateEventSchema = z.object({
  type: z.enum(EVENT_TYPES),
  startsInMinutes: z.number().int().min(0).max(60 * 24 * 30).default(5),
  durationHours: z.number().int().min(1).max(24 * 14).default(48),
  prizeWood: z.number().int().min(0).default(20000),
  prizeClay: z.number().int().min(0).default(20000),
  prizeIron: z.number().int().min(0).default(20000),
});

export const adminCreateWorldSchema = z.object({
  name: z.string().min(3).max(40),
  speed: z.number().min(0.1).max(10).default(1),
  size: z.number().int().min(100).max(1000).default(500),
});

// ── Admin (Doc 05 §4) ────────────────────────────────────────────────────────

export const adminBanSchema = z.object({ playerId: z.string().uuid(), reason: z.string().max(500) });
export const adminRenameSchema = z
  .object({
    kind: z.enum(["village", "player", "alliance"]),
    id: z.string().uuid(),
    name: z.string().min(2).max(30),
  })
  .superRefine((val, ctx) => {
    // player renames must obey the same anti-impersonation rules as registration
    if (val.kind === "player" && !playerNameSchema.safeParse(val.name).success) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["name"],
        message: "Player names: 3-20 chars, letters/digits/underscore, single spaces only",
      });
    }
  });
export const adminResourceAdjustSchema = z.object({
  villageId: z.string().uuid(),
  // negative = deduction, but always finite whole numbers
  wood: z.number().int().min(-1_000_000_000).max(1_000_000_000),
  clay: z.number().int().min(-1_000_000_000).max(1_000_000_000),
  iron: z.number().int().min(-1_000_000_000).max(1_000_000_000),
  reason: z.string().max(500),
});
export const adminBroadcastSchema = z.object({ title: z.string().max(100), body: z.string().max(2000) });
