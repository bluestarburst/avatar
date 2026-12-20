import { describe, expect, it } from "vitest";
import { verifyDeviceEnrollmentRequest } from "@assistant/core/conversation";
import {
  createClientDeviceEnrollmentRequest,
  loadOrCreateClientDeviceIdentity,
  type MobileDeviceEnrollmentPersistence,
} from "../src/deviceEnrollmentClient.js";

function persistence(): MobileDeviceEnrollmentPersistence {
  let identity = null;
  let host = null;
  let computers = [];
  return {
    loadIdentity: () => identity,
    storeIdentity: (value) => { identity = value; },
    loadHost: () => host,
    storeHost: (value) => { host = value; },
    clearHost: () => { host = null; computers = []; },
    loadComputers: () => computers,
    storeComputers: (value) => { computers = value; },
  };
}

describe("mobile same-account device enrollment", () => {
  it("keeps one durable signing identity and creates no bearer grant", async () => {
    const store = persistence();
    const client = await loadOrCreateClientDeviceIdentity("mobile-1", store);
    expect(await loadOrCreateClientDeviceIdentity("mobile-1", store)).toEqual(client);
    const { requestId, request } = await createClientDeviceEnrollmentRequest(
      "desktop-1",
      client,
    );
    await expect(verifyDeviceEnrollmentRequest(request.request, {
      expectedSenderDeviceId: "mobile-1",
      expectedTargetDeviceId: "desktop-1",
    })).resolves.toMatchObject({ requestId });
    expect(request).not.toHaveProperty("grant");
    expect(request).not.toHaveProperty("ticket");
  });
});
