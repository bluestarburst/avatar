// Native presentation privacy/retirement contract. No pixels, AX, or OS input.
import AppKit
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
MainActor.assumeIsolated {
    let source = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 400, height: 500), styleMask: [.borderless], backing: .buffered, defer: false)
    source.isReleasedWhenClosed = false
    let controller = AvatarOverlayController(sourceWindow: source)!
    defer { controller.dispose(); source.close() }
    precondition(controller.setVisible(true))
    precondition(controller.setGeometry(AvatarGeometry(seatX: 200, seatY: 140, feetY: 450, hit: AvatarHitRegion(x: 100, y: 50, width: 200, height: 400), placement: nil, supportReady: nil)))
    let started = AvatarGuidanceExecution(schemaVersion: 1, phase: "started", runID: "fixture-run", sessionID: "fixture-session", deviceID: "fixture-device", profileID: "default")
    precondition(controller.observeGuidanceExecution(started))
    let observation = controller.inspectPlacementTargets()
    let display = observation.displays.first!
    func command(_ observed: AvatarGuidanceObservation, _ id: String) -> AvatarGuidancePlacementCommand {
        AvatarGuidancePlacementCommand(schemaVersion: 1, ownerEpoch: observed.ownerEpoch, observationID: observed.observationID,
            commandID: id, runID: started.runID, deviceID: started.deviceID, expiresAt: Date().timeIntervalSince1970 + 25,
            operation: "move", displayID: display.id, windowID: nil, targetID: nil, instruction: "Read the fixture.", fraction: nil,
            x: display.width / 2, y: display.height / 2)
    }
    let previous = command(observation, "before-takeover")
    precondition(controller.guidePlacement(previous)["status"] as? String == "accepted")
    precondition(controller.guidanceState["instruction"] as? String == "Read the fixture.")
    let handle = Unmanaged.passUnretained(controller).toOpaque()
    precondition(avatarOverlayGuidanceHumanControl(handle, true))
    precondition(controller.guidanceState["status"] as? String == "human_control")
    precondition(controller.guidanceState["point"] == nil && controller.guidanceState["instruction"] == nil)
    precondition(controller.inspectGuidanceElement([:])["code"] as? String == "human_has_control", "Held screens must refuse before target validation or AX access")
    precondition(controller.guidePlacement(previous)["code"] as? String == "human_has_control")
    precondition(avatarOverlayGuidanceHumanControl(handle, false))
    precondition(controller.guidanceState["status"] as? String == "reobserve_required")
    precondition(controller.guidanceState["instruction"] == nil, "Hand back cannot restore an instruction for an old observation")
    precondition(controller.guidePlacement(previous)["code"] as? String == "stale_observation")
    let fresh = controller.inspectPlacementTargets()
    precondition(fresh.observationID != observation.observationID)
    precondition(controller.guidePlacement(command(fresh, "after-handback"))["status"] as? String == "accepted")
    precondition(controller.guidanceState["instruction"] as? String == "Read the fixture.")
    precondition(avatarOverlayGuidanceHumanControl(handle, true))
    let ended = AvatarGuidanceExecution(schemaVersion: 1, phase: "ended", runID: started.runID, sessionID: started.sessionID, deviceID: started.deviceID, profileID: started.profileID)
    precondition(controller.observeGuidanceExecution(ended))
    precondition(controller.guidanceState["runID"] == nil)
    precondition(controller.guidanceState["status"] as? String == "human_control", "Task retirement cannot release human desktop control")
    precondition(avatarOverlayGuidanceHumanControl(handle, false))
    precondition(controller.guidanceState["status"] as? String == "idle")
    precondition(controller.guidanceState["instruction"] == nil && controller.guidancePointInContent == nil)
    print("PASS: native human-control fencing, observation retirement, hand-back and ended-run presentation")
}
