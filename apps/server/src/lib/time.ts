/** All game time is UTC. worldSpeed is applied at scheduling time (Doc 01 §10.4). */
import { AsyncLocalStorage } from "node:async_hooks";

const eventTime = new AsyncLocalStorage<number>();
export const now = () => new Date(eventTime.getStore() ?? Date.now());

/** Replay a committed timer at its scheduled instant, isolated from other workers. */
export const atGameTime = <T>(at: Date, work: () => T): T => eventTime.run(at.getTime(), work);

export const addMs = (date: Date, ms: number) => new Date(date.getTime() + ms);

export const hoursBetween = (from: Date, to: Date) =>
  Math.max(0, (to.getTime() - from.getTime()) / 3_600_000);

export const msUntil = (date: Date) => Math.max(0, date.getTime() - Date.now());
