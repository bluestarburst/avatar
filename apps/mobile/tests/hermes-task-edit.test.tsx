// @vitest-environment happy-dom
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { HermesJob } from "@assistant/core/harness-fleet";
import { EditHermesTaskSheet } from "../src/MobileApp.js";

const job: HermesJob = {
  jobId: "job-1",
  harnessId: "harness-1",
  name: "Daily briefing",
  prompt: "Summarize the day.",
  schedule: { kind: "cron", expression: "0 8 * * *", timezone: "America/Chicago" },
  enabled: true,
  revision: 3,
  createdAt: "2026-08-09T00:00:00.000Z",
  updatedAt: "2026-08-09T00:00:00.000Z",
};

describe("EditHermesTaskSheet", () => {
  it("updates a script-only task without replacing its source with an empty prompt", async () => {
    const scriptJob = { ...job, prompt: "", script: "/home/hermes/scripts/cleanup.py", noAgent: true };
    const onUpdate = vi.fn(async () => undefined);
    render(<EditHermesTaskSheet job={scriptJob} open onOpenChange={() => undefined} onUpdate={onUpdate} />);
    expect(screen.queryByRole("textbox", { name: "What should Hermes do?" })).toBeNull();
    await userEvent.setup().click(screen.getByRole("button", { name: "Save changes" }));
    expect(onUpdate).toHaveBeenCalledWith(scriptJob, expect.not.objectContaining({ prompt: expect.anything() }));
  });

  it("retains a losing stale-revision edit for review and retry", async () => {
    const onUpdate = vi.fn(async () => {
      throw new Error("Task changed on another device.");
    });
    render(
      <EditHermesTaskSheet
        job={job}
        open
        onOpenChange={() => undefined}
        onUpdate={onUpdate}
      />,
    );
    const user = userEvent.setup();
    const name = await screen.findByRole("textbox", { name: "Name" });
    await user.clear(name);
    await user.type(name, "My newer briefing");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Your edit is still here");
    expect((name as HTMLInputElement).value).toBe("My newer briefing");
    expect(onUpdate).toHaveBeenCalledWith(job, expect.objectContaining({ name: "My newer briefing" }));
  });
});
