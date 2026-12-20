// @vitest-environment happy-dom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { DeviceMemoryMeter, modelInventoryDeviceIds, SettingsDeviceSelector, settingsDeviceChoices } from "../src/settings/SettingsDeviceSelector.js";
import { deviceSettingsSnapshot } from "../src/settings/deviceSettingsSnapshot.js";
describe("settings device selector", () => {
  afterEach(cleanup);
  it("lists this device first and reads model inventory from online remote computers", () => {
    const choices = settingsDeviceChoices({
      localDeviceId: "laptop",
      localName: "Laptop",
      account: [
        { deviceId: "phone", displayName: "Phone", platform: "ios", online: true },
        { deviceId: "laptop", displayName: "Laptop", online: true },
        { deviceId: "workstation", displayName: "Workstation", platform: "win32", online: true },
        { deviceId: "old-workstation", displayName: "Old workstation", platform: "win32", online: false },
      ],
    });
    expect(choices[0]?.id).toBe("laptop");
    expect(choices.find(device => device.id === "old-workstation")).toMatchObject({ online: false });
    expect(modelInventoryDeviceIds(choices)).toEqual(["workstation"]);
    render(<SettingsDeviceSelector devices={choices} value="laptop" onChange={() => undefined} />);
    expect(screen.getByRole("combobox", { name: "Device" }).textContent).toContain("Laptop");
  });

  it.each([true, false])("distinguishes a confirmed overflow from missing measurements (%s)", async measured => {
    const gib = 1024 ** 3;
    const fitted = deviceSettingsSnapshot({
      engines: [],
      ramBytes: 64 * gib,
      vramBytes: 8 * gib,
      memoryKind: "dedicated",
      envelopes: [
        { modelId: "large", peakVramBytes: 4 * gib, peakRamBytes: gib, servedContextTokens: 65_536, runtimeRevision: "same" },
        ...(measured ? [{ modelId: "other", peakVramBytes: 4 * gib, peakRamBytes: gib, servedContextTokens: 65_536, runtimeRevision: "same" }] : []),
      ],
      voiceModel: "omnivoice",
    });
    const replica = {
      profileTemplates: async () => [
        { kind: "profile_template_put" as const, template: { templateId: "assistant", spawnDeviceIds: ["pc"], modelConfigId: "assistant" } },
        { kind: "profile_template_put" as const, template: { templateId: "research", spawnDeviceIds: ["pc"], modelConfigId: "research" } },
      ],
      modelConfigs: async () => [
        { kind: "model_config_put" as const, configId: "assistant", entries: [{ kind: "local" as const, deviceId: "pc", engine: "ollama", model: "large" }] },
        { kind: "model_config_put" as const, configId: "research", entries: [{ kind: "local" as const, deviceId: "pc", engine: "ollama", model: "other" }] },
      ],
    };
    render(<DeviceMemoryMeter deviceId="pc" view={fitted} replica={replica as never} />);
    if (measured) {
      expect(await screen.findByText(/pick a smaller model or another host/)).toBeTruthy();
      expect(screen.getByText("Does not fit")).toBeTruthy();
      expect(screen.getByRole("meter", { name: "Local model memory" })).toBeTruthy();
    } else {
      expect(await screen.findByText("Memory use is unmeasured for one or more configured models.")).toBeTruthy();
      expect(screen.queryByText("Does not fit")).toBeNull();
      expect(screen.queryByRole("meter", { name: "Local model memory" })).toBeNull();
    }
  });
});
