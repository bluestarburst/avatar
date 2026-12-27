import Foundation
import CoreGraphics

private func guidanceIdentifier(_ value: String, limit: Int = 128) -> Bool {
    !value.isEmpty && value.utf8.count <= limit && value.unicodeScalars.allSatisfy {
        CharacterSet.alphanumerics.contains($0) || "-_:./".unicodeScalars.contains($0)
    }
}

/// Native Hermes ownership callback. Never decoded from a WebView or tool call.
struct AvatarGuidanceExecution: Codable, Equatable {
    let schemaVersion: Int
    let phase: String
    let runID: String; let sessionID: String; let deviceID: String; let profileID: String
    var valid: Bool {
        schemaVersion == 1 && ["started", "ended"].contains(phase) && guidanceIdentifier(runID) && guidanceIdentifier(deviceID)
            && guidanceIdentifier(sessionID, limit: 512) && ["default", "assistant-coder", "assistant-researcher"].contains(profileID)
    }
    static func decode(_ data: Data) -> Self? {
        let keys: Set<String> = ["schemaVersion", "phase", "runID", "sessionID", "deviceID", "profileID"]
        guard data.count <= 4096, let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any], Set(object.keys) == keys,
              let value = try? JSONDecoder().decode(Self.self, from: data), value.valid else { return nil }
        return value
    }
}

/// Logical points only. CUA pixel and browser zoom conversion belongs to the
/// qualified observation adapter before a target reaches this native owner.
struct AvatarGuidanceDisplay: Codable {
    let id: UInt32
    let x: Double; let y: Double; let width: Double; let height: Double
    let scale: Double
    func contains(x: Double, y: Double) -> Bool {
        x.isFinite && y.isFinite && x >= 0 && y >= 0 && x <= width && y <= height
    }
}
struct AvatarGuidanceSupport: Codable {
    let windowID: Int; let pid: Int; let displayID: UInt32; let kind: String
    let x: Double; let y: Double; let width: Double; let height: Double
}
struct AvatarGuidanceObservation: Encodable {
    let schemaVersion = 1
    let ownerEpoch: String
    let observationID: String
    let observedAt: Double
    let coordinateSpace = "global-screen-points"
    let displays: [AvatarGuidanceDisplay]
    let supports: [AvatarGuidanceSupport]
    let manualOverride: Bool
}
struct AvatarGuidancePlacementCommand: Decodable, Equatable {
    let schemaVersion: Int
    let ownerEpoch: String; let observationID: String
    let commandID: String; let runID: String; let deviceID: String
    let expiresAt: Double
    let operation: String
    let displayID: UInt32
    let windowID: Int?
    let targetID: String?
    let instruction: String?
    let fraction: Double?
    let x: Double?; let y: Double?

    static func decode(_ data: Data) -> Self? {
        let keys: Set<String> = ["schemaVersion", "ownerEpoch", "observationID", "commandID", "runID", "deviceID", "expiresAt", "operation", "displayID", "windowID", "targetID", "instruction", "fraction", "x", "y"]
        guard data.count <= 4096, let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any], Set(object.keys).isSubset(of: keys),
              let command = try? JSONDecoder().decode(Self.self, from: data), command.valid else { return nil }
        return command
    }
    var valid: Bool {
        let identifiers = [ownerEpoch, observationID, commandID, runID, deviceID]
        guard schemaVersion == 1, identifiers.allSatisfy({ guidanceIdentifier($0) }),
              expiresAt.isFinite, ["move", "attach", "highlight", "point", "clear", "release_manual"].contains(operation) else { return false }
        if let instruction {
            guard !instruction.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  instruction.utf8.count <= 512,
                  !instruction.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }),
                  ["move", "attach", "highlight", "point"].contains(operation) else { return false }
        }
        switch operation {
        case "move": return targetID == nil && windowID == nil && fraction == nil && x?.isFinite == true && y?.isFinite == true
        case "attach": return targetID == nil && x == nil && y == nil && (windowID ?? 0) > 0 && fraction?.isFinite == true && (0...1).contains(fraction!)
        case "highlight", "point": return targetID.map { guidanceIdentifier($0) } == true && (windowID ?? 0) > 0 && fraction == nil && x == nil && y == nil
        default: return targetID == nil && windowID == nil && fraction == nil && x == nil && y == nil
        }
    }
}

/// Presentation admission, not a task scheduler, tool registry, or audit store.
/// Fabric retains policy/idempotency; the overlay additionally fences retired runs.
struct AvatarGuidancePlacementFence {
    let ownerEpoch = UUID().uuidString
    private(set) var runID: String?
    private(set) var deviceID: String?
    private var retired: Set<String> = []
    private var lastCommand: AvatarGuidancePlacementCommand?
    private var commands: [String: AvatarGuidancePlacementCommand] = [:]
    var commandID: String? { lastCommand?.commandID }
    var instruction: String? { runID == nil ? nil : lastCommand?.instruction }
    private var expiresAt: Double = 0
    private var admitted: [String: AvatarGuidanceExecution] = [:]
    private var executingDevice: String?
    private(set) var manualOverride = false
    /// The executing host admits its actual operational run. Tool arguments
    /// cannot authorize themselves or replace the native session/profile owner.
    mutating func observeExecution(_ event: AvatarGuidanceExecution) -> Bool {
        guard event.valid, executingDevice == nil || executingDevice == event.deviceID else { return false }
        if event.phase == "started" {
            guard !retired.contains(event.runID), retired.count < 256 else { return false }
            if let previous = admitted[event.runID] { return previous == event }
            guard admitted.count < 128 else { return false }
            executingDevice = event.deviceID; admitted[event.runID] = event; return true
        }
        if let previous = admitted[event.runID] {
            guard previous.sessionID == event.sessionID, previous.profileID == event.profileID,
                  previous.deviceID == event.deviceID else { return false }
        } else {
            // The native owner can cancel an offered run before its start
            // callback arrives. That retirement must still fence a late start.
            if retired.contains(event.runID) { return true }
            guard retired.count < 256 else { return false }
        }
        executingDevice = event.deviceID
        admitted.removeValue(forKey: event.runID); retired.insert(event.runID)
        commands = commands.filter { $0.value.runID != event.runID }
        if runID == event.runID { runID = nil; deviceID = nil }
        return true
    }
    mutating func takeOver() { manualOverride = true }
    @discardableResult mutating func expire(now: Double) -> Bool {
        guard runID != nil, now >= expiresAt else { return false }
        // A marker lease expires independently of the actual Hermes execution.
        // Fresh observations can continue that same session; ended callbacks
        // alone revoke its authority. Keep command receipts to fence replay.
        self.runID = nil; deviceID = nil; return true
    }

    mutating func admit(_ command: AvatarGuidancePlacementCommand, observation: AvatarGuidanceObservation?, now: Double) -> String? {
        guard command.valid, command.ownerEpoch == ownerEpoch else { return "invalid_command" }
        guard command.expiresAt > now && command.expiresAt <= now + 30 else { return "expired" }
        expire(now: now)
        guard !retired.contains(command.runID) else { return "retired_run" }
        guard let execution = admitted[command.runID] else { return "unadmitted_run" }
        guard execution.deviceID == command.deviceID else { return "wrong_device" }
        guard runID != nil || retired.count < 256 else { return "owner_restart_required" }
        guard runID == nil || runID == command.runID else { return "busy" }
        guard deviceID == nil || deviceID == command.deviceID else { return "wrong_device" }
        // Clearing a presentation step does not cancel the actual session. It has
        // no positional effect and can succeed after its target disappeared.
        if let previous = commands[command.commandID] { return previous == command ? "duplicate" : "command_conflict" }
        guard commands.count < 2048 else { return "owner_restart_required" }
        if command.operation == "clear" {
            runID = nil; deviceID = nil; lastCommand = command; commands[command.commandID] = command; return nil
        }
        guard let observation, observation.ownerEpoch == ownerEpoch, command.observationID == observation.observationID,
              now >= observation.observedAt, now - observation.observedAt <= 3,
              observation.displays.contains(where: { $0.id == command.displayID }) else { return "stale_observation" }
        if command.operation == "move" {
            guard observation.displays.contains(where: { $0.id == command.displayID && $0.contains(x: command.x!, y: command.y!) }) else { return "out_of_bounds" }
        }
        if command.operation == "attach" {
            guard observation.supports.contains(where: { $0.displayID == command.displayID && $0.windowID == command.windowID }) else { return "unknown_support" }
        }
        if manualOverride && ["move", "attach"].contains(command.operation) { return "manual_override" }
        runID = command.runID; deviceID = command.deviceID; lastCommand = command; commands[command.commandID] = command; expiresAt = command.expiresAt
        if command.operation == "release_manual" { manualOverride = false }
        return nil
    }
}
