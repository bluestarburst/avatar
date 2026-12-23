/** @vitest-environment happy-dom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OnboardingWalkthrough } from "../src/components/OnboardingWalkthrough.js";
import type { DeviceRuntimeClient } from "../src/settings/deviceRuntimeClient.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function client(): DeviceRuntimeClient {
  return {
    deviceId: "this-computer",
    local: true,
    online: true,
    readSnapshot: vi.fn(async () => null),
    subscribe: () => () => undefined,
    mutate: vi.fn(async () => { throw new Error("unused"); }),
    manageModels: vi.fn(async () => ({ status: "ok" })),
    setupModel: vi.fn(async () => ({ started: false })),
    retrySetup: vi.fn(async () => undefined),
  } as unknown as DeviceRuntimeClient;
}

describe("OnboardingWalkthrough", () => {
  it("shows install progress and continues when Hermes is ready", () => {
    const onComplete = vi.fn();
    render(<OnboardingWalkthrough
      step="install" index={0} total={5} canContinue
      setup={{ version: 1, stage: "checking", state: "ready", model: null, automaticModel: true,
        message: "Ready", completedStages: ["preparing", "components", "model", "checking"], findings: [], verification: null }}
      setupRetrying={false} onRetrySetup={() => undefined}
      client={client()} runtime={null}
      signedIn={false} ttsModel="omnivoice" ttsAutoRead={false} installationAllowed
      onVoiceSelected={() => undefined} onAutoReadChange={() => undefined}
      onApplyDefaults={async () => undefined}
      onCompleteStep={onComplete} onSkipStep={() => undefined} onFinished={() => undefined}
    />);
    expect(screen.getByRole("region", { name: "Avatar setup" }) || screen.getByLabelText("Avatar setup")).toBeTruthy();
    expect(screen.getByText("Getting Avatar ready")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(onComplete).toHaveBeenCalledWith("install");
  });

  it("offers one recommended setup in plain words, with an online service as the other choice", () => {
    render(<OnboardingWalkthrough
      step="models" index={1} total={5} canContinue={false}
      setup={null} setupRetrying={false} onRetrySetup={() => undefined}
      client={client()} runtime={{
        version: 1, deviceId: "this-computer", updatedAt: new Date().toISOString(),
        hardware: { ramBytes: 64 * 1024 ** 3, vramBytes: 24 * 1024 ** 3, gpu: "Test GPU", memoryKind: "dedicated" },
        engines: [], installations: [], keepModelReady: false, inferenceHostingEnabled: false,
        canManageRuntimes: true, backgroundService: { supported: false, enabled: false, running: false, ready: false },
        setup: { state: "ready", stage: "ready", message: "Ready", completedStages: [], findings: [] },
        activeDownload: null,
      } as never}
      signedIn={false} ttsModel="omnivoice" ttsAutoRead={false} installationAllowed
      onVoiceSelected={() => undefined} onAutoReadChange={() => undefined}
      onApplyDefaults={async () => undefined}
      onCompleteStep={() => undefined} onSkipStep={() => undefined} onFinished={() => undefined}
    />);
    expect(screen.getByRole("button", { name: "Set it up for me" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Use an online service instead" })).toBeTruthy();
    expect(screen.getByRole("note").textContent).toMatch(/capable AI model.*other apps.*Downloads about \d+ GB once/s);
    expect(screen.getByRole("note").textContent).not.toMatch(/qwen|llama|strata|vram|context/i);
  });

  it("can continue locally when this build has no account sign-in", () => {
    const onSkip = vi.fn();
    render(<OnboardingWalkthrough
      step="account" index={3} total={5} canContinue
      setup={null} setupRetrying={false} onRetrySetup={() => undefined}
      client={client()} runtime={null}
      signedIn={false} ttsModel="omnivoice" ttsAutoRead={false} installationAllowed
      onVoiceSelected={() => undefined} onAutoReadChange={() => undefined}
      onApplyDefaults={async () => undefined}
      onCompleteStep={() => undefined} onSkipStep={onSkip} onFinished={() => undefined}
    />);
    expect(screen.getByRole("note").textContent).toBe("Account sign-in is unavailable in this build. You can continue using Avatar on this computer.");
    fireEvent.click(screen.getByRole("button", { name: "Continue without signing in" }));
    expect(onSkip).toHaveBeenCalledWith("account");
  });
});
