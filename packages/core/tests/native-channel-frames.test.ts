import { describe, expect, it } from "vitest";
import { NativeChannelFrameAssembler, nativeChannelFrames, nativeChannelNeedsFraming } from "../src/nativeChannelFrames.js";

describe("native channel framing", () => {
  it("reassembles a large message from one admitted peer in any frame order", () => {
    const bytes = new Uint8Array(100_000).map((_, index) => index % 251);
    expect(nativeChannelNeedsFraming(bytes)).toBe(true);
    const frames = nativeChannelFrames(bytes);
    const assembler = new NativeChannelFrameAssembler(1024 * 1024);
    for (const frame of frames.slice(1).reverse()) expect(assembler.accept("peer-a", frame)).toBeNull();
    expect(assembler.accept("peer-a", frames[0])).toEqual(bytes);
  });

  it("rejects a changed duplicate without assembling another peer's frames", () => {
    const frames = nativeChannelFrames(new Uint8Array(40_000).fill(7));
    const assembler = new NativeChannelFrameAssembler(1024 * 1024);
    expect(assembler.accept("peer-a", frames[0])).toBeNull();
    expect(assembler.accept("peer-b", frames[1])).toBeNull();
    expect(() => assembler.accept("peer-a", { ...frames[0], data: btoa("changed") })).toThrow();
  });
});
