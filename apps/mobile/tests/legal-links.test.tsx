// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const invoke = vi.hoisted(() => vi.fn(async (command: string) => command === "assistant_mobile_platform" ? "ios" : undefined));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
import { LegalLinks } from "../src/LegalLinks.js";

afterEach(() => { cleanup(); invoke.mockClear(); Reflect.deleteProperty(window, "__TAURI_INTERNALS__"); });

it("opens the privacy policy in Safari's in-app view on iOS", async () => {
  Object.assign(window, { __TAURI_INTERNALS__: {} });
  render(<LegalLinks />);
  expect(fireEvent.click(screen.getByRole("link", { name: "Privacy" }))).toBe(false);
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("plugin:in-app-browser|open_safari",
    { payload: { url: "https://avatar.openrtc.app/privacy/" } }));
});

it("leaves ordinary links alone in a browser", () => {
  render(<LegalLinks />);
  fireEvent.click(screen.getByRole("link", { name: "Terms" }));
  expect(screen.getByRole("link", { name: "Terms" }).getAttribute("href")).toBe("https://avatar.openrtc.app/terms/");
  expect(invoke).not.toHaveBeenCalled();
});
