// @vitest-environment happy-dom

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), Channel: class {} }));

import { OnDeviceModelSettings } from "../src/OnDeviceModelSettings.js";
import type { OnDeviceModelClient, OnDeviceModelStatus } from "../src/onDeviceModel.js";

afterEach(cleanup);

const GIB = 1024 ** 3;

function client(overrides: Partial<OnDeviceModelStatus>, wiring = false): OnDeviceModelClient {
  const status: OnDeviceModelStatus = {
    model: {
      id: "qwen3-0.6b-q4-k-m", label: "Qwen3 0.6B", bytes: 396_705_472, sha256: "a".repeat(64), runtimeRevision: "b10000",
      contextTokens: 4096, estimatedPeakBytes: GIB, repo: "unsloth/Qwen3-0.6B-GGUF", revision: "rev", file: "model.gguf",
    },
    qualification: "unqualified", simulator: true, runtimeSupported: true, hardwareClass: "iPhone18,1",
    totalRamBytes: 64 * GIB, availableRamBytes: 16 * GIB, installed: false, loaded: false,
    ...overrides,
  };
  return {
    status: vi.fn(async () => status),
    install: vi.fn(async () => ({ ...status, installed: true })),
    remove: vi.fn(async () => status),
    generate: vi.fn(),
    cancel: vi.fn(async () => undefined),
    unload: vi.fn(async () => undefined),
    wiringOverride: vi.fn(async () => wiring),
  };
}

function renderSettings(model: OnDeviceModelClient) {
  return render(<OnDeviceModelSettings active client={model} phoneDeviceId="phone"
    profiles={[{ profileId: "default", displayName: "General" }]} executeRemote={vi.fn()} />);
}

describe("on-device model settings", () => {
  it("shows an unqualified model as disabled and never starts a download", async () => {
    const model = client({});
    renderSettings(model);
    expect(await screen.findByText("Not qualified on this iPhone yet — replies go to your desktop.")).toBeTruthy();
    expect(screen.getByText("Not qualified")).toBeTruthy();
    expect(screen.getByText(/397 MB download/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Download" }) as HTMLButtonElement).disabled).toBe(true);
    expect(model.install).not.toHaveBeenCalled();
  });

  it("allows a download only for a debug simulator wiring run, labeled as not qualification", async () => {
    const model = client({ qualification: "wiring-test-only" }, true);
    renderSettings(model);
    expect(await screen.findByText("Wiring test only (simulator, not qualified)")).toBeTruthy();
    expect(screen.getByText(/never count as qualification/)).toBeTruthy();
    await waitFor(() => expect((screen.getByRole("button", { name: "Download" }) as HTMLButtonElement).disabled).toBe(false));
    expect(model.install).not.toHaveBeenCalled();
  });

  it("ignores a wiring outcome when the debug override is off", async () => {
    renderSettings(client({ qualification: "wiring-test-only" }, false));
    expect(await screen.findByText("Not qualified on this iPhone yet — replies go to your desktop.")).toBeTruthy();
  });
});
