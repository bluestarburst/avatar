import { describe, expect, it } from "vitest";
import { friendlyModelName, presentLocalModels } from "../src/profiles/localModels.js";

describe("local model names", () => {
  it("names runtime identifiers the way people say them", () => {
    expect(friendlyModelName("qwen3.5:9b")).toBe("Qwen 3.5 9B");
    expect(friendlyModelName("gemma4:12b-it-qat")).toBe("Gemma 4 12B (QAT)");
    expect(friendlyModelName("gemma4:latest")).toBe("Gemma 4");
    expect(friendlyModelName("hf.co/nvidia/NVIDIA-Nemotron-3.5-Bolt-E4B-4GB:Q4_K_M")).toBe("Nemotron 3.5 Bolt E4B 4GB (Q4_K_M)");
    expect(friendlyModelName("hf.co/unsloth/Qwen3.8-27B-GGUF:UD-Q4_K_M")).toBe("Qwen 3.8 27B (UD-Q4_K_M)");
    expect(friendlyModelName("avatar-qwen3-5-0-8b:f3817196d142-64k")).toBe("Qwen 3.5 0.8B");
    expect(friendlyModelName("bonsai-2:4b")).toBe("Bonsai 2 4B");
    expect(friendlyModelName("bonsai-2:27b")).toBe("Bonsai 2 27B");
    expect(friendlyModelName("inkling-2-mini")).toBe("Inkling 2 Mini");
    expect(friendlyModelName("avatar-hf-co-ggml-org-Inkling-2-Mini-GGUF-IQ4_NL:0123456789ab-64k")).toBe("Inkling 2 Mini (IQ4_NL)");
    expect(friendlyModelName("qwen4:35b-a3b")).toBe("Qwen 4 35B A3B");
    expect(friendlyModelName("avatar-qwen4-35b-a3b:0123456789ab-64k")).toBe("Qwen 4 35B A3B");
    // A profile's GPU-capped copy reads as its source model.
    expect(friendlyModelName("avatar-qwen4-35b-a3b:0123456789ab-g20")).toBe("Qwen 4 35B A3B");
    expect(friendlyModelName("avatar-hf-co-prism-ml-Ternary-Bonsai-2-5-27B-GGUF-Q2_0:0123456789ab-64k")).toBe("Ternary Bonsai 2.5 27B (Q2_0)");
  });

  it("offers source tags and hides Avatar's copies unless one is selected", () => {
    const copy = "avatar-qwen3-5-4b:2a654d98e6fb-g20";
    const ids = [copy, "qwen3.5:4b", "avatar-native-goal-qa-gemma4:12b-64k",
      "assistant-guided-qa-20261006-4b:64k", "qwen3.5:9b"];
    expect(presentLocalModels(ids)).toEqual([
      { id: "qwen3.5:4b", label: "Qwen 3.5 4B" },
      { id: "qwen3.5:9b", label: "Qwen 3.5 9B" },
    ]);
    // The identifier a profile already uses is never hidden, and says which entry it is.
    expect(presentLocalModels(ids, copy).map(option => option.label))
      .toEqual([`Qwen 3.5 4B · ${copy}`, "Qwen 3.5 4B · qwen3.5:4b", "Qwen 3.5 9B"]);
    expect(presentLocalModels(ids, "assistant-guided-qa-20261006-4b:64k").map(option => option.id))
      .toContain("assistant-guided-qa-20261006-4b:64k");
  });
});
