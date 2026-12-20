import { describe, expect, it } from "vitest";
import {
  HERMES_MAX_SPEECH_CHARS,
  fadeOutTail,
  splitPocketSpeechText,
} from "../src/speech/pocketSpeechChunks.js";

describe("Pocket speech text splitting", () => {
  it("keeps short prompts as one synthesis call", () => {
    const chunks = splitPocketSpeechText("Hello from Pocket.");
    expect(chunks).toEqual(["Hello from Pocket."]);
  });

  it("splits long replies on sentence boundaries under the Hermes limit", () => {
    const sentence = "This is a deliberately long sentence with enough words to consume space in the Hermes pocket speech chunk budget when repeated.";
    const paragraph = Array.from({ length: 24 }, (_, index) => `${sentence} Index ${index + 1}.`).join(" ");
    const chunks = splitPocketSpeechText(paragraph);

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect([...chunk].length).toBeLessThanOrEqual(HERMES_MAX_SPEECH_CHARS);
      expect(chunk.trim().length).toBeGreaterThan(0);
    }
    expect(chunks.join(" ")).toContain("Index 24");
  });

  it("does not split decimals at periods", () => {
    const chunks = splitPocketSpeechText("Version 3.14 ships today. Another sentence follows for length padding.");
    expect(chunks[0]).toMatch(/^Version 3\.14/);
  });

  it("applies a short fade only on the tail samples", () => {
    const samples = new Float32Array(2_400).fill(0.5);
    fadeOutTail(samples, 24_000, 10);
    expect(samples[samples.length - 1]).toBe(0);
    expect(samples[0]).toBe(0.5);
    expect(samples[samples.length - 241]).toBe(0.5);
  });
});