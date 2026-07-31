import { PrismaClient, Prisma } from "@prisma/client";
import { env } from "./env";

// Pass the resolved URL explicitly — Prisma reads process.env.DATABASE_URL
// directly and ignores env.ts's localhost fallback, which made the server
// (and the integration suites' infra ping) fail silently without a .env file.
export const prisma = new PrismaClient({ datasourceUrl: env.DATABASE_URL });

/** The transaction client type used by every service helper. */
export type Tx = Prisma.TransactionClient;

const isRetryableTxError = (err: unknown): boolean => {
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    // P2034 = transaction failed due to write conflict or deadlock
    return err.code === "P2034";
  }
  // raw Postgres deadlock_detected / serialization_failure (from $queryRaw locks)
  const code = (err as { code?: unknown } | null)?.code;
  return code === "40P01" || code === "40001";
};

/**
 * READ COMMITTED interactive transaction with sane timeouts for game logic.
 * Deadlocks/serialization conflicts are retried (the callback re-runs against
 * a fresh tx, all prior statements rolled back) — with multi-village
 * transactions and worker concurrency > 1 the occasional victim is expected.
 */
export const gameTx = async <T>(fn: (tx: Tx) => Promise<T>): Promise<T> => {
  for (let attempt = 0; ; attempt++) {
    try {
      return await prisma.$transaction(fn, { maxWait: 10_000, timeout: 30_000 });
    } catch (err) {
      if (attempt < 2 && isRetryableTxError(err)) continue;
      throw err;
    }
  }
};
