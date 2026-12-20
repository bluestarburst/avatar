// @vitest-environment happy-dom

import { afterEach, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: native.invoke }));

import { openNativeReport } from "../src/tauriBridge.js";

const report = { assetId: "a".repeat(64), byteLength: 42, title: "findings.md" };

afterEach(() => {
  native.invoke.mockReset();
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

it("accepts Tauri's native void success and retains actual report-open failures", async () => {
  Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
  // Rust Result<(), String> resolves to JSON null after the OS opens the file.
  native.invoke.mockResolvedValue(null);
  await expect(openNativeReport(report)).resolves.toBeUndefined();
  expect(native.invoke).toHaveBeenCalledExactlyOnceWith("assistant_desktop_open_report", { report });

  const error = new Error("Report changed after it was written.");
  native.invoke.mockRejectedValue(error);
  await expect(openNativeReport(report)).rejects.toBe(error);
});

it("requires a desktop transport before attempting to open a report", async () => {
  await expect(openNativeReport(report)).rejects.toThrow("Report opening needs the executing desktop host.");
  expect(native.invoke).not.toHaveBeenCalled();
});
