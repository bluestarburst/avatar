// @vitest-environment happy-dom
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DEFAULT_AGENT_ID } from "@assistant/core/conversation";
import { PersonalitySettings } from "../src/components/PersonalitySettings.js";
import { followAvatarMode, writeAvatarCharacter, type AvatarCharacters } from "../src/settings/avatarCharacter.js";
import { seedDefaultProfiles } from "../src/settings/defaultProfileTemplates.js";
import { createNativeProfileOps } from "../src/settings/profilesClient.js";
import { reconcile, network, startDesktop, hermesProfile, template, closeReplicaFixtures, harnessAvailable, hermesProfileRuntimeAvailable, type Device } from "./support/profileReplicaNetwork.js";

afterEach(async () => { cleanup(); await closeReplicaFixtures(); });

// Part of what earlier releases appended to a built-in character in SOUL.md.
const appended = '\n\nThis profile maintains the conversation while the execution profile performs work.\nUse message_agent(target="hermes", message=...) to hand it to the worker.';

/** One desktop with the Avatar profile as setup leaves it, plus the given extra SOUL.md text. */
async function desktop(avatarMode: boolean, extra = "") {
  const net = await network(["desk-a"]);
  const device = net.device("desk-a");
  await startDesktop(device);
  const bridge = device.bridge!;
  // Seeding copies the default profile for the other built-in agents.
  writeFileSync(join(bridge.home, "config.yaml"), "{}\n");
  await bridge.call({ operation: "test_provision_avatar", avatarMode });
  await bridge.call({ operation: "test_avatar_mode", avatarMode });
  const characters = () => createNativeProfileOps({ manageModels: command => bridge.manageModels(command) }, {} as never).avatarCharacters();
  const known = await characters();
  const soulPath = join(bridge.home, "profiles", DEFAULT_AGENT_ID, "SOUL.md");
  if (extra) writeFileSync(soulPath, known[known.mode].instructions + extra, "utf8");
  await launch(device);
  return { device, characters, known, soulPath };
}
/** What each app start does with saved profiles. */
async function launch(device: Device) {
  await seedDefaultProfiles(device.store);
  await reconcile(device);
}
async function restart(device: Device, avatarMode: boolean) {
  await device.bridge!.restart();
  await device.bridge!.call({ operation: "test_avatar_mode", avatarMode });
  await launch(device);
}
const soul = async (device: Device) => (await hermesProfile(device, DEFAULT_AGENT_ID))!.instructions;
const saved = async (device: Device) => (await template(device, DEFAULT_AGENT_ID))!.instructions;
/** The mode switch: the native preference changes, then the app writes the saved profile. */
async function switchMode(device: Device, characters: () => Promise<AvatarCharacters>, enabled: boolean) {
  await device.bridge!.call({ operation: "test_avatar_mode", avatarMode: enabled });
  const changed = await followAvatarMode(device.store, await characters(), enabled);
  await reconcile(device);
  return changed;
}

describe.skipIf(!harnessAvailable || !hermesProfileRuntimeAvailable)("the saved Avatar profile owns the character", () => {
  it("replaces old appended text, and keeps a mode switch across restarts", async () => {
    const { device, characters, known } = await desktop(true, appended);
    // A new saved profile runs the app's character, not whatever SOUL.md held, and startup saves nothing.
    expect(known.mode).toBe("avatar");
    expect(await saved(device)).toBe("");
    expect(await soul(device)).toBe(known.avatar.instructions);

    expect(await switchMode(device, characters, false)).toBe(true);
    expect(await soul(device)).toBe(known.assistant.instructions);
    await restart(device, false);
    expect(await soul(device)).toBe(known.assistant.instructions);

    expect(await switchMode(device, characters, true)).toBe(true);
    await restart(device, true);
    expect(await soul(device)).toBe(known.avatar.instructions);
    expect(await saved(device)).toBe(known.avatar.instructions);
  }, 300_000);

  it("saves Character settings into the profile, which survives restarts and a mode switch", async () => {
    const { device, characters, known, soulPath } = await desktop(false);
    let changes = 0;
    const user = userEvent.setup();
    render(<PersonalitySettings replica={device.store} characters={characters}
      replicaChanged={async () => { changes += 1; await reconcile(device); }} />);
    const name = await screen.findByRole("textbox", { name: "Name" });
    const instructions = screen.getByRole("textbox", { name: "Character instructions" }) as HTMLTextAreaElement;
    await waitFor(() => expect((name as HTMLInputElement).value).toBe("Assistant"), { timeout: 30_000 });
    expect(instructions.value).toBe(known.assistant.instructions);
    await user.clear(name); await user.type(name, "Miku");
    await user.upload(screen.getByLabelText("Import character instructions file"), new File(["Sing.\r\nBe brief."], "Miku.md", { type: "text/markdown" }));
    await screen.findByText("Imported. Review the instructions, then save.");
    await user.click(screen.getByRole("button", { name: "Save character" }));
    await screen.findByText(/Saved. Your next reply uses this character/, {}, { timeout: 60_000 });
    const custom = "# Miku\n\nSing.\nBe brief.";
    expect(changes).toBe(1);
    expect(await saved(device)).toBe(custom);
    expect(await soul(device)).toBe(custom);

    // Anything else that rewrote SOUL.md loses to the saved profile at the next start.
    writeFileSync(soulPath, custom + appended, "utf8");
    await restart(device, false);
    expect(await soul(device)).toBe(custom);
    // The mode switch keeps text the person wrote.
    expect(await switchMode(device, characters, true)).toBe(false);
    await restart(device, true);
    expect(await soul(device)).toBe(custom);

    // A save over a newer edit is refused and keeps the draft.
    await writeAvatarCharacter(device.store, "# Rin\n\nEdited elsewhere.");
    await user.click(screen.getByRole("button", { name: "Save character" }));
    await screen.findByText(/Character settings changed. Reload before saving/);
    expect(instructions.value.replace(/\r\n/g, "\n")).toBe("Sing.\nBe brief.");

    // Reset to default saves the app's own character, which the mode switch may change again.
    cleanup();
    await device.bridge!.call({ operation: "test_avatar_mode", avatarMode: true });
    render(<PersonalitySettings replica={device.store} characters={characters} replicaChanged={() => reconcile(device)} />);
    await screen.findByDisplayValue("Rin", {}, { timeout: 30_000 });
    await user.click(screen.getByRole("button", { name: "Reset to default" }));
    await screen.findByText(/Restored the Avatar default/);
    await user.click(screen.getByRole("button", { name: "Save character" }));
    await screen.findByText(/Saved. Your next reply uses this character/, {}, { timeout: 60_000 });
    expect(await saved(device)).toBe(known.avatar.instructions);
    expect(await switchMode(device, characters, false)).toBe(true);
    expect(await soul(device)).toBe(known.assistant.instructions);
  }, 300_000);
});
