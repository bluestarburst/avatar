// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FileSearchSettings } from "../src/components/FileSearchSettings.js";

const { chooseFileFolder, fileSearch } = vi.hoisted(() => ({ chooseFileFolder: vi.fn(), fileSearch: vi.fn() }));
vi.mock("../src/tauriBridge.js", () => ({ chooseFileFolder, fileSearch }));

const folder = (name: string) => ({ path: `/home/${name}`, name, location: `/home/${name}`, available: true });
const suggestions = [folder("Desktop"), folder("Documents")];
let state: Record<string, unknown>;

beforeEach(() => {
  state = { enabled: false, folders: [], suggestions };
  fileSearch.mockReset().mockImplementation(async (change?: { enabled: boolean; folders: string[] }) => {
    if (change) state = { suggestions, enabled: change.enabled, folders: change.folders.map((path) => folder(path.split("/").at(-1)!)),
      progress: change.enabled ? { listed: true, files: 12, unread: 3, pictures: 0, undescribed: 0 } : undefined };
    return state;
  });
});
afterEach(cleanup);

describe("file search settings", () => {
  it("starts off, turns on for the chosen folders and off again", async () => {
    render(<FileSearchSettings />);
    const toggle = await screen.findByRole("switch", { name: /Search files on this computer/ });
    fireEvent.click(screen.getByRole("checkbox", { name: /Desktop/ }));
    chooseFileFolder.mockResolvedValue(folder("Taxes"));
    fireEvent.click(screen.getByRole("button", { name: "Choose folder…" }));
    await screen.findByRole("checkbox", { name: /Taxes/ });
    expect(fileSearch.mock.calls.every(([change]) => change === undefined)).toBe(true);
    fireEvent.click(toggle);
    await waitFor(() => expect(fileSearch).toHaveBeenCalledWith({ enabled: true, folders: ["/home/Documents", "/home/Taxes"] }));
    expect(await screen.findByText(/12 files. 3 still to read/)).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: /Desktop/ }));
    await waitFor(() => expect(fileSearch).toHaveBeenCalledWith({ enabled: true, folders: ["/home/Documents", "/home/Taxes", "/home/Desktop"] }));
    fireEvent.click(toggle);
    await waitFor(() => expect(fileSearch.mock.calls.at(-1)?.[0]?.enabled).toBe(false));
  });

  it("says why a folder was refused", async () => {
    render(<FileSearchSettings />);
    chooseFileFolder.mockRejectedValue("App data, keys and hidden folders cannot be searched.");
    fireEvent.click(await screen.findByRole("button", { name: "Choose folder…" }));
    expect((await screen.findByRole("alert")).textContent).toContain("cannot be searched");
  });
});
