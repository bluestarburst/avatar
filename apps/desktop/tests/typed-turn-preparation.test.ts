import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTypedTurnPreparation } from "../src/typedTurnPreparation.js";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it("prepares a typed message only while Keep the model ready is on, reading the setting at most every two seconds", async () => {
  let on: boolean | undefined = false;
  const keepModelReady = vi.fn(async () => on);
  const prepareTurn = vi.fn();
  const typed = createTypedTurnPreparation({ keepModelReady, prepareTurn });
  typed("main", "H");
  typed("main", "He");
  await vi.advanceTimersByTimeAsync(2_000);
  expect(keepModelReady).toHaveBeenCalledTimes(1);
  expect(prepareTurn).not.toHaveBeenCalled();
  on = true;
  typed("main", "  ");
  expect(keepModelReady).toHaveBeenCalledTimes(1);
  typed("main", "Hel");
  await vi.advanceTimersByTimeAsync(0);
  expect(prepareTurn.mock.calls).toEqual([["main"]]);
});

it("does not prepare when the setting cannot be read", async () => {
  const prepareTurn = vi.fn();
  createTypedTurnPreparation({ keepModelReady: async () => { throw new Error("unavailable"); }, prepareTurn })("main", "Hi");
  await vi.advanceTimersByTimeAsync(0);
  expect(prepareTurn).not.toHaveBeenCalled();
});
