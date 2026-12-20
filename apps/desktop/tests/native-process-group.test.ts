import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  ownedNativeProcessIsRunning,
  signalOwnedNativeProcess,
  stopOwnedNativeProcess,
} from "../../../scripts/lib/native-process-group.mjs";

function fakeChild(pid = 4123) {
  return Object.assign(new EventEmitter(), {
    pid,
    exitCode: null,
    signalCode: null,
    kill: vi.fn(),
  });
}

describe("native app E2E owned process groups", () => {
  it("targets only the detached POSIX group derived from the exact child PID", () => {
    const child = fakeChild();
    const processKill = vi.fn(() => true);

    signalOwnedNativeProcess(child as never, "SIGTERM", {
      platform: "darwin",
      processKill,
    });

    expect(processKill).toHaveBeenCalledExactlyOnceWith(-4123, "SIGTERM");
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("uses the direct child API on Windows and treats ESRCH as already stopped", () => {
    const child = fakeChild();
    signalOwnedNativeProcess(child as never, "SIGTERM", { platform: "win32" });
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");

    const missing = Object.assign(new Error("missing"), { code: "ESRCH" });
    expect(ownedNativeProcessIsRunning(child as never, {
      platform: "linux",
      processKill: () => {
        throw missing;
      },
    })).toBe(false);
  });

  it("resolves Darwin group-probe EPERM through the exact direct child PID", () => {
    const child = fakeChild();
    const denied = Object.assign(new Error("denied"), { code: "EPERM" });
    const missing = Object.assign(new Error("missing"), { code: "ESRCH" });
    const liveDirectChild = vi.fn((pid: number) => {
      if (pid < 0) throw denied;
      return true;
    });

    expect(ownedNativeProcessIsRunning(child as never, {
      platform: "darwin",
      processKill: liveDirectChild,
    })).toBe(true);
    expect(liveDirectChild.mock.calls.map(([pid]) => pid)).toEqual([-4123, 4123]);

    expect(ownedNativeProcessIsRunning(child as never, {
      platform: "darwin",
      processKill: (pid: number) => {
        if (pid < 0) throw denied;
        throw missing;
      },
    })).toBe(false);

    child.signalCode = "SIGTERM";
    expect(ownedNativeProcessIsRunning(child as never, {
      platform: "darwin",
      processKill: () => {
        throw denied;
      },
    })).toBe(false);
  });

  it("escalates the same owned group and confirms it disappeared", async () => {
    const child = fakeChild();
    let running = true;
    const signals: Array<NodeJS.Signals | 0 | undefined> = [];
    const processKill = vi.fn((_pid: number, signal?: NodeJS.Signals | 0) => {
      signals.push(signal);
      if (signal === "SIGKILL") running = false;
      if (signal === 0 && !running) {
        throw Object.assign(new Error("missing"), { code: "ESRCH" });
      }
      return true;
    });

    await stopOwnedNativeProcess(child as never, {
      platform: "linux",
      processKill,
      gracefulTimeoutMs: 1,
      forceTimeoutMs: 100,
    });

    expect(processKill.mock.calls.every(([pid]) => pid === -4123)).toBe(true);
    expect(signals).toContain("SIGTERM");
    expect(signals).toContain("SIGKILL");
    expect(ownedNativeProcessIsRunning(child as never, {
      platform: "linux",
      processKill,
    })).toBe(false);
  });
});
