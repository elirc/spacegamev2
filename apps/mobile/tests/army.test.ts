import { expect, it } from "vitest";
import { maxTrainable } from "../src/lib/army";
it("max training respects the scarcest resource, population, and noble slots", () => {
  const cost = { wood: 50, clay: 30, iron: 10 };
  expect(maxTrainable(cost, 1, { wood: 9999, clay: 61, iron: 999 }, 100)).toBe(2);
  expect(maxTrainable(cost, 4, { wood: 9999, clay: 9999, iron: 9999 }, 7)).toBe(1);
  expect(maxTrainable(cost, 1, { wood: 9999, clay: 9999, iron: 9999 }, 100, 0)).toBe(0);
  expect(maxTrainable(cost, 1, { wood: 0, clay: 0, iron: 0 }, -10)).toBe(0);
});
