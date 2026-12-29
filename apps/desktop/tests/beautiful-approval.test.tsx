// @vitest-environment happy-dom

import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApprovalCenter } from "../src/components/ApprovalCenter.js";
import { AgentApprovalSettings } from "../src/components/AgentApprovalSettings.js";
import type { HarnessAdapter, HermesModelsResult } from "@assistant/adapters/browser";

afterEach(cleanup);

describe("live permission rendering", () => {
  it("projects native smart mode and returns to it after disabling Always Allow", async () => {
    let mode: "smart" | "manual" | "off" = "smart";
    let revision = 1;
    const manageModels: NonNullable<HarnessAdapter["manageModels"]> = vi.fn(async command => {
      if (command.operation === "approvals_save") {
        expect(command.expectedRevision).toBe(String(revision));
        mode = command.mode; revision++;
      }
      return { status: "ok", approvals: { mode, alwaysAllow: mode === "off", mixed: false, revision: String(revision), profiles: ["default"] } } satisfies HermesModelsResult;
    });
    render(<AgentApprovalSettings harness={{ manageModels } as unknown as HarnessAdapter} />);
    const safe = await screen.findByRole("switch", { name: "Auto-approve safe commands" });
    const always = screen.getByRole("switch", { name: "Always approve agent actions" });
    expect((safe as HTMLInputElement).checked).toBe(true);
    expect((always as HTMLInputElement).checked).toBe(false);
    expect(screen.getByText(/^Dangerous\. Avatar can run code/)).toBeTruthy();
    expect(screen.queryByRole("note")).toBeNull();
    await userEvent.click(safe);
    await screen.findByText("Avatar will ask before each flagged command.");
    expect(mode).toBe("manual");
    await userEvent.click(always);
    await screen.findByText(/^Avatar won’t ask from now on/);
    expect(screen.getByRole("note").textContent).toBe("Avatar isn’t asking before it acts.");
    expect(mode).toBe("off");
    expect((safe as HTMLInputElement).disabled).toBe(true);
    await userEvent.click(always);
    await screen.findByText("Avatar will ask only when something looks risky.");
    expect(mode).toBe("smart");
    expect((safe as HTMLInputElement).checked).toBe(true);
  });

  it("shows the complete script, offers Hermes' scopes and opens settings without deciding", async () => {
    const command = "execute_code <<'PY'\nprint('first line')\nprint('last line')\nPY";
    const onDecision = vi.fn(), onApprovalSettings = vi.fn();
    const approval = { id: "permission-code", kind: "workspace" as const, title: "execute_code", detail: "Run a Python script", command };
    const rendered = render(<ApprovalCenter approvals={[{ ...approval, allowSession: true, allowAlways: true }]} onDecision={onDecision} onApprovalSettings={onApprovalSettings} />);
    expect(screen.getByLabelText("Command awaiting approval").textContent).toBe(command);
    await userEvent.click(screen.getByRole("button", { name: "Approval settings" }));
    expect(onApprovalSettings).toHaveBeenCalledTimes(1);
    expect(onDecision).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Allow for session" }));
    expect(onDecision).toHaveBeenCalledExactlyOnceWith("permission-code", "allow_session");
    await userEvent.click(screen.getByRole("button", { name: "Always allow" }));
    expect(onDecision).toHaveBeenLastCalledWith("permission-code", "allow_always");
    rendered.rerender(<ApprovalCenter approvals={[approval]} onDecision={onDecision} />);
    expect(screen.queryByRole("button", { name: "Allow for session" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Always allow" })).toBeNull();
  });

  it.each(["allow_once", "allow_session", "deny_once"] as const)("renders the exact request and retries only the recorded choice (%s)", async (choice) => {
    const onDecision = vi.fn();
    const rendered = render(<ApprovalCenter approvals={[{ id: "permission-7", title: "Open a browser", detail: "Allow Hermes to open the requested page?" }]} onDecision={onDecision} />);

    expect(screen.getByText("Allow Hermes to open the requested page?")).toBeTruthy();
    expect(screen.queryByText("How many flavors should we launch?")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: choice === "deny_once" ? "Deny" : "Allow once" }));
    expect(onDecision).toHaveBeenCalledWith("permission-7", choice === "deny_once" ? "deny_once" : "allow_once");
    rendered.rerender(<ApprovalCenter approvals={[{ id: "permission-7", title: "Open a browser", detail: "Allow Hermes to open the requested page?", decisionRecorded: true, savedChoice: choice }]} onDecision={onDecision} />);
    expect((screen.getByRole("button", { name: "Allow once" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Deny" }) as HTMLButtonElement).disabled).toBe(true);
    let reject!: (error: Error) => void;
    onDecision.mockImplementationOnce(() => new Promise<void>((_, no) => { reject = no; }));
    await userEvent.click(screen.getByRole("button", { name: "Retry delivery" }));
    expect(onDecision).toHaveBeenLastCalledWith("permission-7", choice);
    expect((screen.getByRole("button", { name: "Retry delivery" }) as HTMLButtonElement).disabled).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: "Retry delivery" }));
    expect(onDecision).toHaveBeenCalledTimes(2);
    reject(new Error("PRIVATE provider details"));
    await screen.findByRole("alert");
    expect(screen.queryByText(/PRIVATE/)).toBeNull();
  });
});
