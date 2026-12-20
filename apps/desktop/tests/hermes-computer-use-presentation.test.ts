import { describe, expect, it } from "vitest";
import { computerApprovalAction, unavailableComputerCapture } from "../src/hermesComputerUsePresentation.js";

describe("pinned Hermes computer-use presentation", () => {
  it("names focus and key approvals without persisting their arguments", () => {
    expect(computerApprovalAction("computer_use: focus 'com.apple.TextEdit' (raise)", "Allow computer_use to perform `focus_app`?")).toBe("focus_app");
    expect(computerApprovalAction("computer_use: focus 'com.apple.TextEdit' (raise)", undefined)).toBe("focus_app");
    expect(computerApprovalAction("computer_use: 'cmd+s'", "Allow computer_use to perform `key`?")).toBe("key");
    expect(computerApprovalAction("computer_use: scroll down x1", "Raw description must-not-persist")).toBe("scroll");
  });

  it.each(["som", "ax", "vision"])("recognizes the exact empty %s capture sentinel", (mode) => {
    expect(unavailableComputerCapture(`capture mode=${mode} 0x0 window="<no on-screen window matched app='TextEdit'; call list_apps>"\n0 interactable element(s):`)).toBe(true);
  });

  it("does not confuse image-only or valid AX captures with missing windows", () => {
    expect(unavailableComputerCapture('capture mode=vision 3456x2234 app=screen window="Full screen (composited)"\n0 interactable element(s):')).toBe(false);
    expect(unavailableComputerCapture('capture mode=ax 0x0 window="Untitled"\n1 interactable element(s):')).toBe(false);
    expect(unavailableComputerCapture("No on-screen window found for app TextEdit")).toBe(false);
    expect(unavailableComputerCapture(null)).toBe(false);
  });
});
