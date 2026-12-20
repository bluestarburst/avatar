import { describe, expect, it } from "vitest";
import { deviceDebugErrorCode } from "../src/deviceDebug.js";

describe("physical-device safe diagnostics", () => {
  it.each([
    ["native coordination gateway unavailable after 12 attempts: HTTP error: 402 Payment Required", "service-admission-rejected"],
    [
      "A different Assistant host is already selected for this account.",
      "enrollment-host-migration-required",
    ],
    ["The Assistant host did not finish secure device enrollment.", "enrollment-timeout"],
    [
      "Stored device signing identity belongs to another durable device.",
      "enrollment-identity-mismatch",
    ],
    ["Device enrollment result does not match the active request.", "enrollment-request-mismatch"],
    ["Device enrollment result changed the pinned host identity.", "enrollment-host-identity-mismatch"],
    ["Device enrollment message is outside the accepted time window.", "enrollment-time-window"],
    ["Device enrollment signature is invalid.", "enrollment-signature"],
    [
      "Canonical conversation history changed across host restart.",
      "workspace-restart-history-mismatch",
    ],
    [
      "Canonical workspace prompt-final timed out.",
      "workspace-prompt-final-timeout",
    ],
    [
      "Canonical prompt did not receive a commit cursor.",
      "workspace-commit-timeout",
    ],
    [
      "Restart probe did not append exactly one complete turn.",
      "workspace-restart-append-invalid",
    ],
    [
      "Canonical assistant response was not projected.",
      "workspace-projection-missing",
    ],
    [
      "Second client did not advance from its durable offline cursor.",
      "workspace-cursor-catchup",
    ],
    [
      "[OpenRTC] Peer 'node-id' has no direct authorized route; sparse broadcasts never multi-hop targeted payloads.",
      "openrtc-route-unavailable",
    ],
    [
      "This request origin is not enabled for the OpenRTC application.",
      "origin-registration",
    ],
  ])("maps %s to a non-sensitive stable code", (message, code) => {
    expect(deviceDebugErrorCode(new Error(message))).toBe(code);
  });
});
