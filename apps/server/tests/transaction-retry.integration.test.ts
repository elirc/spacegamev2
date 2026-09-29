import "./support/require-integration";
import { randomUUID } from "node:crypto";
import { afterAll, expect, it } from "vitest";
import { gameTx, prisma } from "../src/lib/prisma";

afterAll(async () => { await prisma.$disconnect(); });

it("retries a real raw-query deadlock without committing a mutation twice", async () => {
  const [a, b] = await Promise.all([0, 1].map(index => prisma.world.create({ data: { name: `retry-${randomUUID()}-${index}`, status: "CLOSED" } })));
  let locked = 0;
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const attempts: number[] = [];
  const update = async (first: string, second: string, index: number) => {
    attempts[index] = 0;
    await gameTx(async tx => {
      attempts[index]++;
      await tx.$queryRaw`SELECT id FROM "World" WHERE id = ${first} FOR UPDATE`;
      await tx.world.update({ where: { id: first }, data: { speed: { increment: 1 } } });
      if (attempts[index] === 1) { if (++locked === 2) release(); await barrier; }
      await tx.$queryRaw`SELECT id FROM "World" WHERE id = ${second} FOR UPDATE`;
      await tx.world.update({ where: { id: second }, data: { speed: { increment: 1 } } });
    });
  };
  await Promise.all([update(a.id, b.id, 0), update(b.id, a.id, 1)]);
  expect(attempts.reduce((sum, value) => sum + value, 0)).toBeGreaterThan(2);
  const worlds = await prisma.world.findMany({ where: { id: { in: [a.id, b.id] } } });
  expect(worlds.map(world => world.speed)).toEqual([3, 3]);
});
