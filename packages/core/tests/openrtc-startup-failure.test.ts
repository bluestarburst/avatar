import { describe, expect, it } from "vitest";
import {
  openRtcStartupFailureMessage,
  openRtcStartupRetryable,
  openRtcStartupRetryAfterMs,
  openRtcStartupRetryAllowedAtMs,
} from "../src/openrtc/startupFailure.js";

describe("OpenRTC startup failure presentation", () => {
  it("identifies a wrapped rejection without exporting private text or guessing funding", () => {
    const error = new Error("capability activation failed", {
      cause: new Error("HTTP error: 402 Payment Required private-token"),
    });
    const message = openRtcStartupFailureMessage(error);
    expect(message).toContain("HTTP 402");
    expect(message).not.toContain("private-token");
    expect(message).not.toContain("exhausted");
  });
  it("supports structured status and preserves explicit sign-in recovery", () => {
    expect(openRtcStartupFailureMessage({ cause: { status: 402 } })).toContain("HTTP 402");
    expect(openRtcStartupFailureMessage({ status: 402,
      cause: new Error("Sign in again to authorize device credential recovery.") }))
      .toBe("Sign in again to reconnect this device.");
  });
  it("does not mistake arbitrary numbers or network failures for budget rejection", () => {
    expect(openRtcStartupFailureMessage(new Error("device 402 is not connected"))).toBeUndefined();
    expect(openRtcStartupFailureMessage(new Error("HTTP error: 503 Unavailable"))).toBeUndefined();
  });
  it("bounds traversal and tolerates cycles", () => {
    const cycle: { cause?: unknown } = {};
    cycle.cause = cycle;
    expect(openRtcStartupFailureMessage(cycle)).toBeUndefined();
  });
  it("reports the platform's attempt allowance as a temporary limit", () => {
    const error = new Error("OpenRTC control plane start failed during capability-activation.", {
      cause: Object.assign(new Error("Physical control attempt allowance reached."), { code: "coordination/rate-limited", status: 429 }),
    });
    expect(openRtcStartupFailureMessage(error)).toContain("temporarily limiting connection attempts");
    expect(openRtcStartupFailureMessage({ cause: { status: 429 } })).toContain("temporarily limiting");
  });
  it("names an account pause with its request ID and withdraws the retry", () => {
    const error = new Error("OpenRTC control plane start failed during capability-activation.", {
      cause: Object.assign(new Error("OpenRTC service request denied"),
        { code: "provider-safety-paused", retryable: false, scope: "account", requestId: "d7f3784c-5aad" }),
    });
    expect(openRtcStartupFailureMessage(error)).toBe("OpenRTC paused hosted work for this account (provider-safety-paused). Contact OpenRTC support with request ID d7f3784c-5aad.");
    expect(openRtcStartupRetryable(error)).toBe(false);
    expect(openRtcStartupRetryable(new Error("network down"))).toBe(true);
    expect(openRtcStartupRetryable({ cause: { code: "coordination/rate-limited", retryable: true } })).toBe(true);
  });
  it("exposes OpenRTC's rate-limit wait for Retry presentation without auto-remesh", () => {
    const now = 1_700_000_000_000;
    expect(openRtcStartupRetryAfterMs(new Error("network down"), now)).toBeUndefined();
    expect(openRtcStartupRetryAfterMs({ cause: { status: 429 } }, now)).toBe(60_000);
    expect(openRtcStartupRetryAllowedAtMs({ cause: { status: 429 } }, now)).toBe(now + 60_000);
    expect(openRtcStartupRetryAfterMs({
      cause: { status: 429, retryAfterMs: 90_000 },
    }, now)).toBe(90_000);
    expect(openRtcStartupRetryAfterMs({
      cause: { code: "control-attempt-rate-limited", retryAfter: 120 },
    }, now)).toBe(120_000);
    expect(openRtcStartupRetryAfterMs({
      cause: { status: 429, retryAfterMs: 5_000 },
    }, now)).toBe(60_000);
  });
});
