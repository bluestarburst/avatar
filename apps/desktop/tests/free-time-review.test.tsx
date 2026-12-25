// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { FreeTimeReview } from "../src/settings/FreeTimeReview.js";
const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const EMPTY = { activities: [], notebook: [], files: [], doing: null };
const LIFE = {
  activities: [{ id: "a-1", kind: "make", topic: "Paper boats", summary: "I drew a boat.", links: [], atMs: 1_800_000_000_000, outcome: "finished" },
    { id: "a-2", kind: "play", topic: "A word game", summary: "", links: [], atMs: 1_800_000_000_000, outcome: "interrupted" }],
  notebook: [{ id: "p-1", title: "Paper boats", note: "Drawn.", next: "Give it a sail.", state: "open", files: ["boat.svg"] }],
  files: [{ name: "boat.svg", bytes: 40 }, { name: "game.md", bytes: 9 }], doing: null,
};
let mind: object;
let refuse = "";
beforeEach(() => {
  cleanup();
  mind = LIFE;
  refuse = "";
  invoke.mockReset().mockImplementation(async (command: string, args?: { name?: string }) => {
    if (command === "assistant_desktop_mind_read") return mind;
    if (command === "assistant_desktop_mind_file") return args?.name === "boat.svg" ? "<svg/>" : "Your move.";
    mind = EMPTY;
    if (refuse) throw refuse;
  });
});

it("lists what was done, what goes on and every file, and shows a drawing only as an image", async () => {
  render(<FreeTimeReview />);
  expect((await screen.findByText(/^Made · Paper boats/)).textContent).not.toMatch(/stopped/);
  expect(screen.getByText(/^Played · A word game/).textContent).toMatch(/stopped when you came back/);
  expect(screen.getByText(/next: Give it a sail/)).toBeTruthy();
  fireEvent.click(screen.getByText("game.md"));
  expect(await screen.findByText("Your move.")).toBeTruthy();
  fireEvent.click(screen.getByText("boat.svg"));
  expect((await screen.findByRole("img")).getAttribute("src")).toMatch(/^data:image\/svg\+xml/);
  expect(document.querySelector("fieldset svg")).toBeNull();
});

it("erases one thing by its ID, and everything only after a question", async () => {
  render(<FreeTimeReview />);
  const ask = vi.fn(() => false);
  vi.stubGlobal("confirm", ask);
  fireEvent.click(await screen.findByText("Erase everything"));
  expect(invoke).not.toHaveBeenCalledWith("assistant_desktop_mind_change", expect.anything());
  ask.mockReturnValue(true);
  fireEvent.click(screen.getByText("Erase everything"));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("assistant_desktop_mind_change", { change: { action: "reset", scope: "free-time" } }));
  await waitFor(() => expect(screen.queryByText("Erase everything")).toBeNull());
});

it("drops what was erased from the list even when Hermes still has to follow", async () => {
  refuse = "Hermes still has 1 of its own records of it.";
  render(<FreeTimeReview />);
  fireEvent.click(await screen.findByText("Erase with its files"));
  expect((await screen.findByRole("alert")).textContent).toContain("still has 1");
  expect(invoke).toHaveBeenCalledWith("assistant_desktop_mind_change", { change: { action: "forget", id: "p-1" } });
  expect(screen.queryByText(/Paper boats/)).toBeNull();
});
