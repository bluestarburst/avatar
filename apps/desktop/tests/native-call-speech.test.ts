import { expect, it } from "vitest";
import { NativeCallSpeech } from "../src/nativeCallSpeech.js";

it("speaks before settlement and sends only the remaining final words", () => {
  const turn = new NativeCallSpeech();
  expect(turn.push("reply", "It costs 2.", false)).toEqual([]);
  expect(turn.push("reply", "50 dollars. Next", false)).toEqual([{ text: "It costs 2.50 dollars.", lead: "" }]);
  expect(turn.push("other", "Another message!", false)).toEqual([]);
  expect(turn.push("reply", "It costs 2.50 dollars. Next step", true)).toEqual([{ text: "Next step", lead: "It costs 2.50 dollars." }]);
});

it("does not repeat a rewritten prefix or read fenced code", () => {
  const turn = new NativeCallSpeech();
  expect(turn.push("reply", "First! " + "```private. ", false).map(phrase => phrase.text)).toEqual(["First!"]);
  expect(turn.push("reply", "Changed! First!", true)).toEqual([]);
});

it("speaks the rest of a saved reply whose earlier words were changed", () => {
  const turn = new NativeCallSpeech();
  expect(turn.push("reply", "Well, the meeting starts at noon today. Bring", false)).toHaveLength(1);
  expect(turn.push("reply", "The meeting starts at noon today. Bring your notes.", true).map(phrase => phrase.text)).toEqual(["Bring your notes."]);
});
