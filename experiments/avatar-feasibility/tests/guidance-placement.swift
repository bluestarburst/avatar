import Foundation
import CoreGraphics

var fence = AvatarGuidancePlacementFence()
let observation = AvatarGuidanceObservation(ownerEpoch: fence.ownerEpoch, observationID: "capture-owner-1", observedAt: 100,
    displays: [AvatarGuidanceDisplay(id: 7, x: -1728, y: -200, width: 1728, height: 1117, scale: 2)],
    supports: [AvatarGuidanceSupport(windowID: 9, pid: 123, displayID: 7, kind: "window", x: -1700, y: -150, width: 600, height: 500)], manualOverride: false)
@MainActor func command(_ changes: [String: Any] = [:]) -> AvatarGuidancePlacementCommand? {
    var object: [String: Any] = ["schemaVersion": 1, "ownerEpoch": fence.ownerEpoch, "observationID": "capture-owner-1",
        "commandID": "command-1", "runID": "run-1", "deviceID": "device-1", "expiresAt": 110,
        "operation": "move", "displayID": 7, "x": 100, "y": 200]
    for (key, value) in changes { object[key] = value }
    return AvatarGuidancePlacementCommand.decode(try! JSONSerialization.data(withJSONObject: object))
}
precondition(fence.admit(command()!, observation: observation, now: 101) == "unadmitted_run", "A model-supplied identity must not grant native presentation")
func execution(_ run: String = "run-1", phase: String = "started", session: String = "actual-acp-session", device: String = "device-1", profile: String = "default") -> AvatarGuidanceExecution {
    AvatarGuidanceExecution(schemaVersion: 1, phase: phase, runID: run, sessionID: session, deviceID: device, profileID: profile)
}
precondition(!fence.observeExecution(execution(profile: "assistant-companion")), "Companion ownership must never grant execution presentation")
precondition(fence.observeExecution(execution()))
precondition(!fence.observeExecution(execution(session: "other-session")))
precondition(!fence.observeExecution(execution("run-2", device: "different-host")))
precondition(!fence.observeExecution(execution(phase: "ended", session: "other-session")))
precondition(fence.admit(command()!, observation: observation, now: 101) == nil)
precondition(fence.admit(command()!, observation: observation, now: 101) == "duplicate")
precondition(fence.admit(command(["x": 101])!, observation: observation, now: 101) == "command_conflict")
precondition(fence.observeExecution(execution("run-2")))
precondition(fence.admit(command(["commandID": "second", "runID": "run-2"])!, observation: observation, now: 101) == "busy")
precondition(fence.admit(command(["commandID": "second", "deviceID": "device-2"])!, observation: observation, now: 101) == "wrong_device")
precondition(fence.admit(command(["commandID": "second", "ownerEpoch": "old-process"])!, observation: observation, now: 101) == "invalid_command")
precondition(fence.admit(command(["commandID": "second", "observationID": "old-capture"])!, observation: observation, now: 101) == "stale_observation")
precondition(fence.admit(command(["commandID": "second"])!, observation: observation, now: 104) == "stale_observation")
precondition(fence.admit(command(["commandID": "second", "expiresAt": 100])!, observation: observation, now: 101) == "expired")
precondition(fence.admit(command(["commandID": "second", "expiresAt": 132])!, observation: observation, now: 101) == "expired")
precondition(fence.admit(command(["commandID": "second", "x": -1])!, observation: observation, now: 101) == "out_of_bounds")
precondition(fence.admit(command(["commandID": "second", "x": 1729])!, observation: observation, now: 101) == "out_of_bounds")
// Backing scale and a negative display origin do not shrink or double-scale logical positions.
precondition(fence.admit(command(["commandID": "edge", "x": 1728, "y": 1117])!, observation: observation, now: 101) == nil)
fence.takeOver()
precondition(fence.admit(command(["commandID": "move-after-drag"])!, observation: observation, now: 101) == "manual_override")
let release = command(["commandID": "release", "operation": "release_manual", "x": NSNull(), "y": NSNull()])!
precondition(fence.admit(release, observation: observation, now: 101) == nil)
precondition(fence.admit(command(["commandID": "move-after-release"])!, observation: observation, now: 101) == nil)
let attach = command(["commandID": "seat", "operation": "attach", "windowID": 9, "fraction": 0.75, "x": NSNull(), "y": NSNull()])!
precondition(fence.admit(attach, observation: observation, now: 101) == nil)
let unknown = command(["commandID": "wrong-seat", "operation": "attach", "windowID": 10, "fraction": 0.75, "x": NSNull(), "y": NSNull()])!
precondition(fence.admit(unknown, observation: observation, now: 101) == "unknown_support")
// Semantic commands admit only a retained target reference, never guessed
// coordinates. Resolving that reference belongs to the actual native AX owner.
for operation in ["highlight", "point"] {
    let fields: [String: Any] = ["commandID": operation, "operation": operation, "windowID": 9,
        "targetID": "native-element-1", "x": NSNull(), "y": NSNull()]
    precondition(fence.admit(command(fields)!, observation: observation, now: 101) == nil)
    for change in [["targetID": NSNull()], ["windowID": 0], ["x": 100], ["fraction": 0.5]] as [[String: Any]] {
        precondition(command(fields.merging(change) { _, new in new }) == nil)
    }
}
precondition(command(["targetID": "native-element-1"]) == nil, "Move cannot smuggle an element target")
// Clearing a step or expiring a marker must not cancel the actual Hermes
// session. Only an ended execution callback revokes that ownership.
var continuation = AvatarGuidancePlacementFence()
precondition(continuation.observeExecution(execution("continuation")))
let continuationObservation = AvatarGuidanceObservation(ownerEpoch: continuation.ownerEpoch,
    observationID: "capture-owner-1", observedAt: 100, displays: observation.displays,
    supports: observation.supports, manualOverride: false)
let continuationClear = command(["ownerEpoch": continuation.ownerEpoch, "runID": "continuation",
    "commandID": "clear-step", "operation": "clear", "x": NSNull(), "y": NSNull()])!
precondition(continuation.admit(continuationClear, observation: nil, now: 101) == nil)
let nextStep = command(["ownerEpoch": continuation.ownerEpoch, "runID": "continuation", "commandID": "next-step"])!
precondition(continuation.admit(nextStep, observation: continuationObservation, now: 101) == nil,
    "Clearing presentation must leave the actual execution able to guide its next step")
precondition(continuation.admit(continuationClear, observation: nil, now: 101) == "duplicate", "Old clear must not erase the next step")
precondition(continuation.runID == "continuation")
precondition(continuation.admit(command(["ownerEpoch": continuation.ownerEpoch, "runID": "continuation", "commandID": "later-step"])!,
    observation: continuationObservation, now: 101) == nil)
precondition(continuation.admit(nextStep, observation: continuationObservation, now: 101) == "duplicate", "An older placement must not be executed again")
precondition(continuation.admit(command(["ownerEpoch": continuation.ownerEpoch, "runID": "continuation", "commandID": "next-step", "x": 101])!,
    observation: continuationObservation, now: 101) == "command_conflict")
let clear = command(["commandID": "stop", "operation": "clear", "x": NSNull(), "y": NSNull()])!
precondition(fence.admit(clear, observation: nil, now: 104) == nil, "Clear presentation after its target disappeared")
precondition(fence.observeExecution(execution(phase: "ended")))
precondition(fence.admit(command(["commandID": "late"])!, observation: observation, now: 101) == "retired_run")
precondition(fence.admit(command(["commandID": "next", "runID": "run-2"])!, observation: observation, now: 101) == nil)
precondition(fence.expire(now: 111))
let freshObservation = AvatarGuidanceObservation(ownerEpoch: fence.ownerEpoch, observationID: "fresh-observation", observedAt: 111,
    displays: observation.displays, supports: observation.supports, manualOverride: false)
precondition(fence.admit(command(["commandID": "resume-after-expiry", "runID": "run-2", "expiresAt": 120,
    "observationID": "fresh-observation"])!, observation: freshObservation, now: 111) == nil,
    "An expired marker must not cancel the continuing native execution")
precondition(fence.observeExecution(execution("run-2", phase: "ended")))
precondition(fence.admit(command(["commandID": "late-2", "runID": "run-2", "expiresAt": 120])!, observation: observation, now: 111) == "retired_run")
precondition(!fence.observeExecution(execution("run-2")), "Retired runs cannot be re-admitted by late native events")
precondition(fence.observeExecution(execution("cancelled-before-start", phase: "ended")))
precondition(!fence.observeExecution(execution("cancelled-before-start")), "Cancellation while offered must fence a delayed started event")
precondition(fence.observeExecution(execution("run-3")))
precondition(fence.admit(command(["commandID": "run-3-move", "runID": "run-3"])!, observation: observation, now: 101) == nil)
precondition(fence.observeExecution(execution("run-3", phase: "ended")))
precondition(fence.runID == nil)
precondition(fence.admit(command(["commandID": "run-3-late", "runID": "run-3"])!, observation: observation, now: 101) == "retired_run")
for invalid in [["schemaVersion": 2], ["unknownKey": true], ["runID": ""], ["operation": "click"], ["windowID": 10], ["fraction": 0.5], ["x": "100"], ["expiresAt": "soon"]] as [[String: Any]] {
    precondition(command(invalid) == nil)
}
// A displayed instruction belongs to its admitted step, not a conversation
// guess. Replayed or invalid commands cannot rewrite it; clearing, expiry and
// actual execution retirement remove it without inventing task completion.
var instructions = AvatarGuidancePlacementFence()
precondition(instructions.observeExecution(execution("instruction-run")))
let instructionObservation = AvatarGuidanceObservation(ownerEpoch: instructions.ownerEpoch,
    observationID: "capture-owner-1", observedAt: 100, displays: observation.displays,
    supports: observation.supports, manualOverride: false)
let instructionFields: [String: Any] = ["ownerEpoch": instructions.ownerEpoch, "runID": "instruction-run",
    "commandID": "instruction-step", "instruction": "Choose Export; I will wait for you."]
let instructionStep = command(instructionFields)
precondition(instructionStep != nil, "A bounded plain instruction must be admitted by the native command contract")
precondition(instructions.admit(instructionStep!, observation: instructionObservation, now: 101) == nil)
precondition(instructions.instruction == "Choose Export; I will wait for you.")
precondition(instructions.admit(command(instructionFields.merging(["instruction": "Submit now."]) { _, new in new })!,
    observation: instructionObservation, now: 101) == "command_conflict")
precondition(instructions.instruction == "Choose Export; I will wait for you.", "A replay cannot replace an admitted instruction")
for invalidInstruction in ["", "   ", "First\u{0000}second", String(repeating: "x", count: 513),
    String(repeating: "é", count: 257)] {
    precondition(command(["instruction": invalidInstruction]) == nil, "Invalid text must not reach the compact instruction")
}
precondition(command(["instruction": String(repeating: "x", count: 512)]) != nil)
precondition(command(["operation": "clear", "x": NSNull(), "y": NSNull(), "instruction": "A stale instruction"]) == nil)
let instructionClear = command(["ownerEpoch": instructions.ownerEpoch, "runID": "instruction-run",
    "commandID": "instruction-clear", "operation": "clear", "x": NSNull(), "y": NSNull()])!
precondition(instructions.admit(instructionClear, observation: nil, now: 101) == nil)
precondition(instructions.instruction == nil)
let continuedInstruction = command(instructionFields.merging(["commandID": "instruction-next"]) { _, new in new })!
precondition(instructions.admit(continuedInstruction, observation: instructionObservation, now: 101) == nil)
precondition(instructions.expire(now: 111))
precondition(instructions.instruction == nil, "An expired presentation must not retain an actionable instruction")
let renewedObservation = AvatarGuidanceObservation(ownerEpoch: instructions.ownerEpoch,
    observationID: "renewed-instruction", observedAt: 111, displays: observation.displays,
    supports: observation.supports, manualOverride: false)
let renewedInstruction = command(instructionFields.merging(["commandID": "instruction-renewed",
    "observationID": "renewed-instruction", "expiresAt": 120]) { _, new in new })!
precondition(instructions.admit(renewedInstruction, observation: renewedObservation, now: 111) == nil)
precondition(instructions.observeExecution(execution("instruction-run", phase: "ended")))
precondition(instructions.instruction == nil, "Terminal execution must retire its instruction")
print("PASS: native placement admission, exact targets, expiry, retirement, manual takeover, logical display coordinates and scoped instructions")
