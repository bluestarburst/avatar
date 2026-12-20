import { describe, expect, it } from "vitest";
import { initialDesktopUiState } from "../src/uiState.js";
import { assistantDisplayStatus } from "../src/components/HarnessStatus.js";

describe("assistantDisplayStatus", () => {
  it("projects the local runtime into one user-facing state", () => {
    expect(assistantDisplayStatus({
      state: initialDesktopUiState,
      modelReady: false,
      preparing: false,
      running: false,
    })).toBe("starting");

    expect(assistantDisplayStatus({
      state: { ...initialDesktopUiState, ollamaStatus: "missing", hermesStatus: "missing" },
      modelReady: false,
      preparing: false,
      running: false,
    })).toBe("setup");

    expect(assistantDisplayStatus({
      state: { ...initialDesktopUiState, ollamaStatus: "missing", hermesStatus: "ready" },
      modelReady: true,
      preparing: false,
      running: true,
    })).toBe("running");
  });

  it("keeps failures visible until an explicit retry starts", () => {
    expect(assistantDisplayStatus({
      state: { ...initialDesktopUiState, ollamaStatus: "missing", hermesStatus: "ready" },
      modelReady: false,
      preparing: false,
      running: false,
      error: true,
    })).toBe("error");

    expect(assistantDisplayStatus({
      state: { ...initialDesktopUiState, ollamaStatus: "installing", hermesStatus: "ready" },
      modelReady: false,
      preparing: true,
      running: false,
      error: false,
    })).toBe("installing");
  });
});
