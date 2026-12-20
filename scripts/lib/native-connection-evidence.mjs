export function hasMatchingDeviceEnrollmentRoundTrip(events, {
  hostLabel,
  clientLabel,
  hostDeviceId,
  clientDeviceId,
}) {
  const accepted = events.filter((event) =>
    event.label === hostLabel
    && event.kind === "device-enrollment-accepted"
    && event.clientDeviceId === clientDeviceId
    && nonEmptyString(event.requestId)
    && nonEmptyString(event.enrollmentEpoch)
  );

  return accepted.some((hostEvent) => events.some((clientEvent) =>
    clientEvent.label === clientLabel
    && clientEvent.kind === "device-enrollment-ok"
    && clientEvent.clientDeviceId === clientDeviceId
    && clientEvent.hostDeviceId === hostDeviceId
    && clientEvent.requestId === hostEvent.requestId
    && clientEvent.enrollmentEpoch === hostEvent.enrollmentEpoch
    && clientEvent.channelId === "assistant.conversation.v1"
    && clientEvent.scope === "user-device"
  ));
}

function nonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}
