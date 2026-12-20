// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ProfilesSettings } from "../src/settings/ProfilesSettings.js";

afterEach(cleanup);

it("manages an agent template and moves it to another computer with no computer connected", async () => {
  // The phone's replica is the only source: no computer is connected and no RPC exists.
  let rows: any[] = [];
  const put = vi.fn(async (template: any) => { rows = [{ kind: "profile_template_put", template }]; });
  const replica = {
    store: {
      profileTemplates: async () => rows, putProfileTemplate: put,
      modelConfigs: async () => [
        { kind: "model_config_put", configId: "default", name: "Default", entries: [] },
        { kind: "model_config_put", configId: "gpu-qwen", name: "WINDOWS-HOST Qwen", entries: [] },
      ],
      removeProfileTemplate: async (templateId: string) => { rows = [{ kind: "profile_template_removed", templateId }]; },
    },
    replication: { localCommitted: vi.fn(async () => {}) },
    subscribe: () => () => {},
  };
  render(<ProfilesSettings replica={replica as never} computers={[{ id: "desk-b", name: "Desk B" }]} />);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: /New profile/ }));
  await user.type(screen.getByLabelText("Name"), "Offline worker");
  await user.click(screen.getByRole("button", { name: "Create profile" }));
  await user.click(await screen.findByRole("button", { name: /^Offline worker,/ }));
  expect(screen.queryByRole("slider", { name: "Preferred reply length" })).toBeNull();
  await user.click(screen.getByRole("switch", { name: "Show thinking" }));
  await user.type(await screen.findByLabelText("Instructions"), "Work offline");
  await user.click(screen.getByRole("combobox", { name: /Model config/ }));
  await user.click(await screen.findByRole("option", { name: "WINDOWS-HOST Qwen" }));
  await user.click(screen.getByRole("switch", { name: "Desk B" }));
  await user.click(screen.getByRole("button", { name: "Save changes" }));
  await screen.findByText("Saved.");
  expect(rows[0].template).toMatchObject({ instructions: "Work offline", spawnDeviceIds: ["desk-b"], modelConfigId: "gpu-qwen", startingTemplate: "general", showThinking: true });
  expect(screen.queryByText(/stays on the host it was created on/)).toBeNull();
  await user.click(screen.getByRole("button", { name: "Delete profile" }));
  await user.click(screen.getByRole("button", { name: "Delete" }));
  await screen.findByText("Deleted Offline worker.");
  expect(rows[0].kind).toBe("profile_template_removed");
});

it("saves Avatar's reply length and leaves the preference off other profiles", async () => {
  const avatar = {
    templateId: "assistant-companion", displayName: "Avatar", description: "", instructions: "",
    protected: true, spawnDeviceIds: [], modelConfigId: "default", startingTemplate: null,
  };
  const put = vi.fn(async () => {});
  const replica = {
    store: { profileTemplates: async () => [{ kind: "profile_template_put", template: avatar }], modelConfigs: async () => [], putProfileTemplate: put },
    replication: { localCommitted: async () => {} },
    subscribe: () => () => {},
  };
  render(<ProfilesSettings replica={replica as never} computers={[]} />);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: /^Avatar,/ }));
  const slider = await screen.findByRole("slider", { name: "Preferred reply length" });
  expect(slider.getAttribute("aria-valuetext")).toBe("1–2 sentences");
  fireEvent.change(slider, { target: { value: "2" } });
  expect(slider.getAttribute("aria-valuetext")).toBe("A short paragraph");
  expect(screen.getByRole("switch", { name: "Show thinking" })).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Save changes" }));
  await screen.findByText("Saved.");
  expect(put).toHaveBeenCalledWith({ ...avatar, avatarReplyLength: "paragraph" });
});
