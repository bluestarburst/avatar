import assert from "node:assert/strict";
import test from "node:test";
import { hasMatchingDeviceEnrollmentRoundTrip } from "../lib/native-connection-evidence.mjs";

const expected = {
  hostLabel: "desktop",
  clientLabel: "mobile",
  hostDeviceId: "desktop-1",
  clientDeviceId: "mobile-1",
};

test("requires the host and client to prove the same signed enrollment exchange", () => {
  const events = [
    {
      label: "desktop",
      kind: "device-enrollment-accepted",
      clientDeviceId: "mobile-1",
      requestId: "request-1",
      enrollmentEpoch: "enrollment-1",
    },
    {
      label: "mobile",
      kind: "device-enrollment-ok",
      clientDeviceId: "mobile-1",
      hostDeviceId: "desktop-1",
      requestId: "request-1",
      enrollmentEpoch: "enrollment-1",
      channelId: "assistant.conversation.v1",
      scope: "user-device",
    },
  ];

  assert.equal(hasMatchingDeviceEnrollmentRoundTrip(events, expected), true);
});

test("rejects unrelated, one-sided, or mismatched enrollment evidence", () => {
  const accepted = {
    label: "desktop",
    kind: "device-enrollment-accepted",
    clientDeviceId: "mobile-1",
    requestId: "request-1",
    enrollmentEpoch: "enrollment-1",
  };
  const received = {
    label: "mobile",
    kind: "device-enrollment-ok",
    clientDeviceId: "mobile-1",
    hostDeviceId: "desktop-1",
    requestId: "request-1",
    enrollmentEpoch: "enrollment-1",
    channelId: "assistant.conversation.v1",
    scope: "user-device",
  };

  assert.equal(hasMatchingDeviceEnrollmentRoundTrip([accepted], expected), false);
  assert.equal(hasMatchingDeviceEnrollmentRoundTrip([received], expected), false);
  assert.equal(hasMatchingDeviceEnrollmentRoundTrip([
    accepted,
    { ...received, requestId: "request-2" },
  ], expected), false);
  assert.equal(hasMatchingDeviceEnrollmentRoundTrip([
    accepted,
    { ...received, enrollmentEpoch: "enrollment-2" },
  ], expected), false);
});
