import { PrismaClient, Prisma } from "@prisma/client";

export const prisma = new PrismaClient();

/** The transaction client type used by every service helper. */
export type Tx = Prisma.TransactionClient;

const isRetryableTxError = (err: unknown): boolean => {
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    // P2034 = transaction failed due to write conflict or deadlock
    // Raw row-lock queries can wrap PostgreSQL's SQLSTATE inside P2010.
    const sqlState = err.meta?.code;
    return err.code === "P2034" || sqlState === "40P01" || sqlState === "40001";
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
export const gameTx = async <T>(fn: (tx: Tx) => Promise<T>, options: { timeout?: number } = {}): Promise<T> => {
  for (let attempt = 0; ; attempt++) {
    try {
      return await prisma.$transaction(fn, { maxWait: 10_000, timeout: Math.max(1000, Math.min(120_000, options.timeout ?? 30_000)) });
    } catch (err) {
      if (attempt < 2 && isRetryableTxError(err)) continue;
      throw err;
    }
  }
};
