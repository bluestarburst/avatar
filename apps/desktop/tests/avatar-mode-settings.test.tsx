// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

const invoke = vi.fn();
(globalThis as { __TAURI_INTERNALS__?: object }).__TAURI_INTERNALS__ = {};
vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => true, invoke: (...args: unknown[]) => invoke(...args) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => undefined, emitTo: async () => undefined }));

const { AvatarModeSettings } = await import("../src/components/AvatarModeSettings.js");

afterEach(() => { cleanup(); invoke.mockReset(); });

function open(status: object) {
  let now = { enabled: true, overlaySupported: true, moveWindows: true, hobbies: false, ...status };
  invoke.mockImplementation(async (_: string, change?: object) => now = { ...now, ...change });
  render(<AvatarModeSettings applyCharacter={async () => true} />);
  return screen.findByLabelText(/Let Avatar move my windows/) as Promise<HTMLInputElement>;
}

it("turns moving windows off with one switch", async () => {
  const toggle = await open({});
  expect(toggle.checked).toBe(true);
  fireEvent.click(toggle);
  await waitFor(() => expect(toggle.checked).toBe(false));
  expect(invoke).toHaveBeenCalledWith("assistant_desktop_avatar_mode", { moveWindows: false });
});

it("keeps it on while Avatar has hobbies", async () => {
  const toggle = await open({ moveWindows: false, hobbies: true });
  expect(toggle.checked).toBe(true);
  expect(toggle.disabled).toBe(true);
});
