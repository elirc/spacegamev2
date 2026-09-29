import { describe, expect, it } from "vitest";
import { allocateStackLosses, resolveBattle } from "../src/combat";

describe("authorized participant combat modifiers", () => {
  it("preserves exact baseline at all-one modifiers", () => {
    const army = { AXE: 60, LIGHT_CAV: 20 };
    const defenders = { SPEAR: 70, SWORD: 20 };
    expect(resolveBattle(army, defenders, 4, -0.1, { attack: 1,
      defenderStacks: [{ units: { SPEAR: 50 }, defense: 1 }, { units: { SPEAR: 20, SWORD: 20 }, defense: 1 }] }))
      .toEqual(resolveBattle(army, defenders, 4, -0.1));
  });
  it("applies a support owner's defense only to that contribution", () => {
    const normal = resolveBattle({ AXE: 100 }, { SPEAR: 100 }, 0, 0);
    const mixed = resolveBattle({ AXE: 100 }, { SPEAR: 100 }, 0, 0, {
      defenderStacks: [{ units: { SPEAR: 50 }, defense: 1 }, { units: { SPEAR: 50 }, defense: 2 }],
    });
    expect(mixed.defPower).toBe(normal.defPower * 1.5);
    expect(mixed.atkPower).toBe(normal.atkPower);
  });
  it("keeps attack bonus separate from troop count and wall defense", () => {
    const a = resolveBattle({ AXE: 100 }, { SWORD: 100 }, 5, 0);
    const b = resolveBattle({ AXE: 100 }, { SWORD: 100 }, 5, 0, { attack: 2 });
    expect(b.atkPower).toBe(a.atkPower * 2);
    expect(b.defPower).toBe(a.defPower);
    expect((b.attackerLosses.AXE ?? 0) + (b.attackerSurvivors.AXE ?? 0)).toBe(100);
  });
  it("conserves casualties across many small reinforcement stacks", () => {
    const stacks = Array.from({ length: 7 }, (_, i) => ({ id: String(i), unitType: "SPEAR", count: 1 }));
    const allocated = allocateStackLosses(stacks, { SPEAR: 3 });
    expect(Object.values(allocated).reduce((a, b) => a + b, 0)).toBe(3);
    expect(Object.values(allocated).every(value => value >= 0 && value <= 1)).toBe(true);
    expect(allocateStackLosses([...stacks].reverse(), { SPEAR: 3 })).toEqual(allocated);
  });
});
