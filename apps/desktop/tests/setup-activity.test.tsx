// @vitest-environment happy-dom
import { Blob as NodeBlob } from "node:buffer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SetupActivity } from "../src/components/SetupActivity.js";
import type { NativeSetupStatus } from "../src/tauriBridge.js";

const native = vi.hoisted(() => ({ enabled: false, save: vi.fn() }));
vi.mock("../src/tauriBridge.js", () => ({
  isTauriEnvironment: () => native.enabled,
  exportAssistantSetupDiagnostics: native.save,
}));
beforeEach(() => { native.enabled = false; });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.resetAllMocks(); });

it.each(["saved", "cancelled", "failed"])("reports a %s native diagnostic export without a browser download", async outcome => {
  native.enabled = true;
  if (outcome === "failed") native.save.mockRejectedValue(new Error("private filesystem detail"));
  else native.save.mockResolvedValue(outcome === "saved");
  const clicked = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
  render(<SetupActivity logs={[]} message="Setup paused" />);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Details" }));
  await user.click(screen.getByRole("button", { name: "Download diagnostics" }));
  const feedback = outcome === "saved" ? "Diagnostics saved." : outcome === "cancelled" ? "Save cancelled." : "Could not save diagnostics. Try another location.";
  await screen.findByText(feedback);
  expect(screen.queryByText("private filesystem detail")).toBeNull();
  expect(clicked).not.toHaveBeenCalled();
});

it("shows native doctor findings after inference fails and includes them in the diagnostic download", async () => {
  let exported: NodeBlob | undefined;
  const OriginalURL = URL;
  vi.stubGlobal("URL", class extends OriginalURL {
    static createObjectURL(blob: NodeBlob) { exported = blob; return "blob:setup-doctor"; }
    static revokeObjectURL() {}
  });
  vi.stubGlobal("Blob", NodeBlob);
  const clicked = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
  const setup: NativeSetupStatus = {
    version: 1, stage: "checking", state: "error", model: "local-model", automaticModel: true,
    message: "The assistant could not complete its readiness turn.", completedStages: ["components", "model"],
    findings: ["The readiness turn timed out."], verification: null,
    doctor: { version: 1, checkedAt: 1791342400, profiles: [{ profile: "default", status: "advisory", nativeExitCode: 0,
      hermesVersion: "0.21.5", checks: [{ index: 0, status: "completed", issues: 1, manualIssues: 0, warnings: 2, failures: 0 }] }] },
  };
  render(<SetupActivity logs={[]} setup={setup} />);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Details" }));
  await screen.findByText("Hermes default: advisory");
  expect(screen.getByText("1 issue · 2 warnings · 0 failed checks")).toBeTruthy();
  expect(screen.getByText("The readiness turn timed out.")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Download diagnostics" }));
  expect(clicked).toHaveBeenCalledOnce();
  expect(JSON.parse(await exported!.text()).setup.doctor).toEqual(setup.doctor);
});
