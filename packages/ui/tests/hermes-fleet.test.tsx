// @vitest-environment happy-dom
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { HermesJob } from "@assistant/core/harness-fleet";
import { HermesTaskList } from "../src/HermesFleet.js";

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

describe("HermesTaskList", () => {
  it("shows a script-only Hermes task without an empty description", () => {
    render(
      <HermesTaskList
        jobs={[{ ...job, prompt: "", script: "/home/hermes/scripts/cleanup.py", noAgent: true }]}
        onRun={() => undefined}
        onPause={() => undefined}
        onResume={() => undefined}
      />,
    );
    expect(screen.getByText("Script · /home/hermes/scripts/cleanup.py")).toBeTruthy();
  });

  it("keeps edit and delete actions inside one compact task popover", async () => {
    const onEdit = vi.fn();
    const onDelete = vi.fn();
    render(
      <HermesTaskList
        jobs={[job]}
        onRun={() => undefined}
        onPause={() => undefined}
        onResume={() => undefined}
        onEdit={onEdit}
        onDelete={onDelete}
      />,
    );
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "More actions for Daily briefing" }));
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    expect(onEdit).toHaveBeenCalledWith(job);
  });
});
