// @vitest-environment happy-dom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invoke(...args) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => undefined }));

const { OverlaySettings } = await import("../src/components/OverlaySettings.js");

afterEach(() => { cleanup(); invoke.mockReset(); });

describe("Overlay settings", () => {
  it("says why the page is empty when the overlay status cannot be read", async () => {
    invoke.mockRejectedValue("Overlay state is unavailable.");
    render(<OverlaySettings />);
    expect(await screen.findByText("Overlay state is unavailable.")).toBeTruthy();
  });

  it("shows the character and position controls", async () => {
    invoke.mockResolvedValue({ enabled: true, overlaySupported: true, vrmEnabled: false, customModelInstalled: false, modelId: null, ttsAutoResponse: false });
    render(<OverlaySettings />);
    expect(await screen.findByRole("combobox", { name: "Position" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Left" })).toBeTruthy();
  });
});
