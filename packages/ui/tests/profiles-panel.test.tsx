// @vitest-environment happy-dom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ProfileConflictError,
  ProfilesPanel,
  type ProfileDetail,
  type ProfilesPanelProps,
  type ProfileSummary,
} from "../src/index.js";

const research: ProfileSummary = {
  id: "hermes:desktop:research", displayName: "Research", description: "Reads sources",
  hostId: "desktop", hostName: "Studio Mac", protected: false,
  provider: "ollama", selectedModel: "gemma", availableModels: ["gemma", "qwen"],
};
const builtin: ProfileSummary = {
  id: "hermes:desktop:default", displayName: "Teto", hostId: "desktop", hostName: "Studio Mac",
  protected: true, provider: "ollama", selectedModel: "gemma", availableModels: ["gemma", "qwen"],
};
const detail: ProfileDetail = { displayName: "Research", description: "Reads sources", instructions: "Be thorough.", revision: "sha256:1", model: "gemma" };

function setup(overrides: Partial<ProfilesPanelProps> = {}) {
  const props: ProfilesPanelProps = {
    profiles: [research, builtin],
    hosts: [{ id: "desktop", name: "Studio Mac", online: true }, { id: "laptop", name: "Travel laptop", online: false }],
    loadProfile: vi.fn(async () => detail),
    saveProfile: vi.fn(async (_profile, changes) => ({ ...detail, ...changes, revision: "sha256:2" })),
    deleteProfile: vi.fn(async () => undefined),
    createProfile: vi.fn(async () => undefined),
    ...overrides,
  };
  render(<ProfilesPanel {...props} />);
  return props;
}

afterEach(cleanup);

describe("ProfilesPanel", () => {
  it("lists each profile with its host and model, and opens one to edit", async () => {
    const props = setup();
    expect(screen.getByRole("button", { name: "Research, Studio Mac, Gemma" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Teto, Studio Mac, Gemma" })).toBeTruthy();
    await userEvent.setup().click(screen.getByRole("button", { name: "Research, Studio Mac, Gemma" }));
    expect(await screen.findByDisplayValue("Be thorough.")).toBeTruthy();
    expect(props.loadProfile).toHaveBeenCalledWith(research);
  });

  it("chips Conversation beside the protected profile and Background beside background profiles", () => {
    const curiosity: ProfileSummary = { id: "curiosity", displayName: "Curiosity", hostId: "desktop", hostName: "Studio Mac", protected: false, background: true };
    setup({ profiles: [research, builtin, curiosity] });
    const chip = screen.getByText("Conversation").closest("[data-slot='chip']");
    expect(chip?.parentElement?.firstElementChild?.textContent).toBe("Teto");
    expect(screen.getByText("Background").closest("[data-slot='chip']")?.parentElement?.firstElementChild?.textContent).toBe("Curiosity");
    expect(screen.getByRole("button", { name: "Research, Studio Mac, Gemma" }).textContent).not.toMatch(/Conversation|Background/);
  });

  it("edits a background profile's owner, idle wait and interval, keeping its owner as its only computer", async () => {
    const curiosity: ProfileSummary = { id: "curiosity", displayName: "Curiosity", hostId: "desktop", hostName: "Studio Mac", protected: false, background: true };
    const policy = { purpose: "curiosity" as const, enabled: true, ownerDeviceId: "desktop", idleSeconds: 300, intervalMinutes: 180 };
    const props = setup({
      profiles: [curiosity],
      loadProfile: vi.fn(async () => ({ ...detail, displayName: "Curiosity", spawnDeviceIds: ["desktop"], background: policy })),
    });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /^Curiosity/ }));
    expect(await screen.findByText(/makes small things of its own/)).toBeTruthy();
    // A background profile picks one computer, not a set of switches.
    expect(screen.queryByRole("switch", { name: "Travel laptop" })).toBeNull();
    await user.click(screen.getByRole("switch", { name: "Run in the background" }));
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(props.saveProfile).toHaveBeenCalledWith(curiosity,
      { background: { ...policy, enabled: false }, spawnDeviceIds: ["desktop"] }, "sha256:1"));
  });

  it("shows loading, error and empty roster states", () => {
    const { unmount } = render(<ProfilesPanel profiles={[]} hosts={[]} status="loading" loadProfile={vi.fn()} saveProfile={vi.fn()} deleteProfile={vi.fn()} createProfile={vi.fn()} />);
    expect(screen.getByRole("status").textContent).toContain("Loading profiles");
    unmount();
    const failed = render(<ProfilesPanel profiles={[]} hosts={[]} status="error" error="Host unreachable" loadProfile={vi.fn()} saveProfile={vi.fn()} deleteProfile={vi.fn()} createProfile={vi.fn()} />);
    expect(screen.getByRole("alert").textContent).toBe("Host unreachable");
    failed.unmount();
    render(<ProfilesPanel profiles={[]} hosts={[]} loadProfile={vi.fn()} saveProfile={vi.fn()} deleteProfile={vi.fn()} createProfile={vi.fn()} />);
    expect(screen.getByText(/No profiles yet/)).toBeTruthy();
  });

  it("saves only the changed fields with the revision that was read", async () => {
    const props = setup();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Research, Studio Mac, Gemma" }));
    const name = await screen.findByLabelText("Name");
    await user.clear(name);
    await user.type(name, "Deep research");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(props.saveProfile).toHaveBeenCalledWith(research, { displayName: "Deep research" }, "sha256:1"));
    expect(await screen.findByText("Saved.")).toBeTruthy();
  });

  it("selects a shared model config instead of a model", async () => {
    const props = setup({ configs: [{ id: "default", name: "Default" }, { id: "night", name: "Night" }] });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Research, Studio Mac, Gemma" }));
    await user.click(await screen.findByRole("combobox", { name: /Model config/ }));
    await user.click(await screen.findByRole("option", { name: "Night" }));
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(props.saveProfile).toHaveBeenCalledWith(research, { modelConfigId: "night" }, "sha256:1"));
    expect(screen.queryByRole("combobox", { name: /^Model$/ })).toBeNull();
  });

  it("caps a profile's GPU memory and returns it to the computer limit", async () => {
    const props = setup();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Research, Studio Mac, Gemma" }));
    const cap = await screen.findByRole("combobox", { name: /Max GPU memory/ });
    expect(cap.textContent).toContain("Use computer limit");
    expect(screen.getByText(/offload extra layers to system RAM/)).toBeTruthy();
    await user.click(cap);
    await user.click(await screen.findByRole("option", { name: "12 GB" }));
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(props.saveProfile).toHaveBeenCalledWith(research, { maxVramGb: 12 }, "sha256:1"));

    await user.click(await screen.findByRole("combobox", { name: /Max GPU memory/ }));
    await user.click(await screen.findByRole("option", { name: "Use computer limit" }));
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(props.saveProfile).toHaveBeenLastCalledWith(research, { maxVramGb: null }, "sha256:2"));
  });

  it("reloads and tells the user when the saved revision is stale", async () => {
    const newer: ProfileDetail = { ...detail, instructions: "Updated elsewhere.", revision: "sha256:9" };
    const loadProfile = vi.fn().mockResolvedValueOnce(detail).mockResolvedValueOnce(newer);
    const saveProfile = vi.fn().mockRejectedValue(new ProfileConflictError());
    setup({ loadProfile, saveProfile });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Research, Studio Mac, Gemma" }));
    const name = await screen.findByLabelText("Name");
    await user.type(name, "!");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect((await screen.findByRole("alert")).textContent).toContain("changed on another device");
    expect(await screen.findByDisplayValue("Updated elsewhere.")).toBeTruthy();
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Research");
    expect(loadProfile).toHaveBeenCalledTimes(2);
  });

  it("keeps the form and shows the error when saving fails", async () => {
    setup({ saveProfile: vi.fn().mockRejectedValue(new Error("Host rejected the update")) });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Research, Studio Mac, Gemma" }));
    await user.type(await screen.findByLabelText("Name"), "!");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Host rejected the update");
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Research!");
  });

  it("moves a profile to another computer and saves the new preferred computer", async () => {
    const props = setup();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Research, Studio Mac, Gemma" }));
    await screen.findByDisplayValue("Be thorough.");
    await user.click(screen.getByRole("switch", { name: /Travel laptop/ }));
    expect(screen.queryByRole("button", { name: /^Model/ })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(props.saveProfile).toHaveBeenCalledWith(research, { spawnDeviceIds: ["laptop"] }, "sha256:1"));
  });

  it("offers the move control on every agent and no longer says it cannot move", async () => {
    setup();
    await userEvent.setup().click(screen.getByRole("button", { name: "Research, Studio Mac, Gemma" }));
    expect(await screen.findByRole("heading", { name: "Runs on" })).toBeTruthy();
    expect(screen.queryByText(/isn’t supported yet/)).toBeNull();
    expect(screen.queryByText(/stays on the host/)).toBeNull();
  });

  it("does not offer an Open chat action on profile templates", async () => {
    setup();
    await userEvent.setup().click(screen.getByRole("button", { name: "Research, Studio Mac, Gemma" }));
    await screen.findByDisplayValue("Be thorough.");
    expect(screen.queryByRole("button", { name: "Open chat" })).toBeNull();
  });

  it("offers the same editable fields and protects the built-in profile from deletion", async () => {
    setup();
    await userEvent.setup().click(screen.getByRole("button", { name: "Teto, Studio Mac, Gemma" }));
    await screen.findByDisplayValue("Be thorough.");
    expect((screen.getByLabelText("Name") as HTMLInputElement).disabled).toBe(false);
    expect(screen.queryByRole("button", { name: "Delete profile" })).toBeNull();
  });

  it("deletes a profile only after confirmation", async () => {
    const props = setup();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Research, Studio Mac, Gemma" }));
    await screen.findByDisplayValue("Be thorough.");
    await user.click(screen.getByRole("button", { name: "Delete profile" }));
    expect(props.deleteProfile).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(props.deleteProfile).toHaveBeenCalledWith(research, "sha256:1"));
    expect(await screen.findByText("Deleted Research.")).toBeTruthy();
  });

  it("creates a profile from a template on any computer by default", async () => {
    const props = setup();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "New profile" }));
    await user.click(screen.getByRole("combobox", { name: /Starting template/ }));
    await user.click(await screen.findByRole("option", { name: /Coding/ }));
    await user.type(screen.getByLabelText("Name"), "Pair programmer");
    await user.click(screen.getByRole("button", { name: "Create profile" }));
    await waitFor(() => expect(props.createProfile).toHaveBeenCalledWith({ hostIds: [], displayName: "Pair programmer", template: "coding", configId: "performance" }));
    expect(await screen.findByText("Profile created.")).toBeTruthy();
  });

  it("refuses a computer the current model does not fit", async () => {
    setup({ maySpawn: (id) => id !== "laptop" });
    await userEvent.setup().click(screen.getByRole("button", { name: "Research, Studio Mac, Gemma" }));
    const laptop = await screen.findByRole("switch", { name: /Travel laptop/ });
    expect((laptop as HTMLInputElement).disabled).toBe(true);
  });

  it("creates a profile that runs on a chosen computer", async () => {
    const props = setup();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "New profile" }));
    await user.click(screen.getByRole("switch", { name: /Travel laptop/ }));
    await user.type(screen.getByLabelText("Name"), "Night shift");
    await user.click(screen.getByRole("button", { name: "Create profile" }));
    await waitFor(() => expect(props.createProfile).toHaveBeenCalledWith({ hostIds: ["laptop"], displayName: "Night shift", template: "general", configId: "performance" }));
  });
});
