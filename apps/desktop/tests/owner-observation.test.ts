import { webcrypto, createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { observeAccountMetadata, observeDeviceCapabilities, ownerStartupFailure } from "../src/ownerObservation.js";

afterEach(() => vi.unstubAllGlobals());
describe("existing owner metadata boundary", () => {
  it("does not pair a changed account or host with stale startup evidence", () => {
    const oldHost = {}, newHost = {};
    const oldOwner = { host: oldHost, principalId: "old-account" };
    const started = { host: oldHost, state: "started" as const, failure: null };
    expect(observeDeviceCapabilities(oldHost, "old-account", oldOwner, started).state).toBe("started");
    expect(observeDeviceCapabilities(oldHost, "new-account", oldOwner, started).state).toBe("unconfigured");
    expect(observeDeviceCapabilities(newHost, "new-account", { host: newHost, principalId: "new-account" }, started))
      .toEqual({ state: "starting", failureCode: null, httpStatus: null });
    const failure = { code: "openrtc-start-capability-activation", httpStatus: 402 };
    expect(observeDeviceCapabilities(newHost, "new-account", { host: newHost, principalId: "new-account" }, { host: oldHost, state: "failed", failure }).failureCode).toBeNull();
    expect(observeDeviceCapabilities(newHost, "new-account", { host: newHost, principalId: "new-account" }, { host: newHost, state: "failed", failure }))
      .toEqual({ state: "failed", failureCode: failure.code, httpStatus: 402 });
  });
  it("verifies the account without obtaining or exporting credentials or identifiers", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const getAssertion = vi.fn(() => { throw new Error("must not request credentials"); });
    const session = { account: { uid: "synthetic-subject", email: "Approved@Example.test", displayName: "private display" },
      principalId: "synthetic-subject", auth: { getAssertion } };
    const result = await observeAccountMetadata(session, "approved@example.test");
    expect(result).toEqual({ subjectSHA256: createHash("sha256").update("synthetic-subject").digest("hex"),
      principalMatchesAccount: true, matchesExpectedEmail: true });
    expect(getAssertion).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toMatch(/synthetic-subject|example.test|private display/);
  });
  it("reports mismatch and unavailable digest without changing auth", async () => {
    vi.stubGlobal("crypto", { subtle: { digest: () => Promise.reject(new Error("unavailable")) } });
    expect(await observeAccountMetadata({ account: { uid: "one", email: null, displayName: null }, principalId: "two" }, "approved@example.test"))
      .toEqual({ subjectSHA256: null, principalMatchesAccount: false, matchesExpectedEmail: false });
  });
  it("does not imply approval when no expected account is configured", async () => {
    vi.stubGlobal("crypto", webcrypto);
    expect((await observeAccountMetadata({ account: { uid: "one", email: null, displayName: null }, principalId: "one" })).matchesExpectedEmail).toBeNull();
  });
  it("exports only known failure stage and numeric HTTP status from an existing failure", () => {
    const error = Object.assign(new Error("private top-level detail", { cause: new Error("HTTP 402 token=synthetic-secret") }),
      { code: "openrtc-start-capability-activation" });
    expect(ownerStartupFailure(error)).toEqual({ code: "openrtc-start-capability-activation", httpStatus: 402 });
    expect(JSON.stringify(ownerStartupFailure(error))).not.toContain("synthetic-secret");
    expect(ownerStartupFailure({ code: "token=synthetic-secret", message: "HTTP 402" })).toEqual({ code: "openrtc-start-unclassified", httpStatus: null });
  });
  it("bounds cyclic cause traversal", () => {
    const error = new Error("private detail"); error.cause = error;
    expect(ownerStartupFailure(error)).toEqual({ code: "openrtc-start-unclassified", httpStatus: null });
  });
});
