import { describe, expect, it } from "vitest";
import {
  QUALIFIED_HERMES_VERSION,
  QUALIFIED_LLAMACPP_BUILD,
  compareDottedVersion,
  externalRuntimeWarnings,
  parseLlamaCppBuild,
} from "../src/runtimeCompatibility.js";

describe("runtimeCompatibility", () => {
  it("compares dotted Hermes versions", () => {
    expect(compareDottedVersion("0.23.5", QUALIFIED_HERMES_VERSION)).toBe(-1);
    expect(compareDottedVersion("1.0.0", QUALIFIED_HERMES_VERSION)).toBe(0);
    expect(compareDottedVersion("v1.1.0", QUALIFIED_HERMES_VERSION)).toBe(1);
    expect(compareDottedVersion("not-a-version", "1.0.0")).toBeNull();
  });

  it("parses llama.cpp build tags", () => {
    expect(parseLlamaCppBuild("b12969")).toBe(QUALIFIED_LLAMACPP_BUILD);
    expect(parseLlamaCppBuild("12900")).toBe(12900);
    expect(parseLlamaCppBuild("cpu")).toBeNull();
  });

  it("warns only for known-incompatible external runtimes", () => {
    expect(externalRuntimeWarnings({
      hermes: { ownership: "managed", version: "0.23.5" },
      llamacpp: { ownership: "managed", engineTag: "b12000" },
    })).toEqual([]);

    expect(externalRuntimeWarnings({
      hermes: { ownership: "existing", version: "1.0.0" },
    })).toEqual([]);

    const hermes = externalRuntimeWarnings({
      hermes: { ownership: "existing", version: "0.23.5" },
    });
    expect(hermes).toHaveLength(1);
    expect(hermes[0]?.runtime).toBe("hermes");
    expect(hermes[0]?.description).toContain(QUALIFIED_HERMES_VERSION);

    const engine = externalRuntimeWarnings({
      llamacpp: { ownership: "external", engineTag: "b12144" },
    });
    expect(engine).toHaveLength(1);
    expect(engine[0]?.runtime).toBe("llamacpp");
    expect(engine[0]?.description).toContain(`b${QUALIFIED_LLAMACPP_BUILD}`);
  });
});
