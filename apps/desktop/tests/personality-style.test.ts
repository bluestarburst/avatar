import { expect, it } from "vitest";
import { moodWeight, setPersonality } from "../../../experiments/avatar-feasibility/src/personality.js";

it("fades only the matching facial expression to neutral at expiry", () => {
  setPersonality({ gestureFrequency: .5, movementEnergy: .5, expressiveness: 1,
    mood: {name: "cheerful", intensity: 1, minutes: 1, setAtMs: 1000} });
  expect(moodWeight("happy", 1000)).toBe(.45);
  expect(moodWeight("sad", 1000)).toBe(0);
  expect(moodWeight("happy", 31000)).toBeCloseTo(.3375);
  expect(moodWeight("happy", 61000)).toBe(0);
});
