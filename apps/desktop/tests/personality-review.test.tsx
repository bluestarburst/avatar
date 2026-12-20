// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { PersonalityReview } from "../src/settings/PersonalityReview.js";
const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

it("requires an explicit decision and refreshes after a review", async () => {
  const mind = { style: {}, traits: {}, discoveries: [], interests: [], learned: [], suggestions: [] };
  invoke.mockResolvedValueOnce({ ...mind, suggestions: [{ id:"one", status:"pending", kind:"trait",
    value:{ name:"warmth", value:.7 }, reason:"Requested a warmer tone" }] })
    .mockResolvedValueOnce({}).mockResolvedValueOnce(mind);
  render(<PersonalityReview />);
  await screen.findByText("Requested a warmer tone");
  expect(invoke).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByText("Accept"));
  await waitFor(() => expect(screen.queryByText("Accept")).toBeNull());
  expect(invoke).toHaveBeenCalledWith("assistant_desktop_mind_change", {
    change: { action:"review", id:"one", accept:true },
  });
});
