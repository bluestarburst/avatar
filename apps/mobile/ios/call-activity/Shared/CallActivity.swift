import ActivityKit
import AppIntents
import Foundation

// Compiled into the app and its widget extension: both must know these types.

@available(iOS 16.1, *)
struct AvatarCallAttributes: ActivityAttributes {
    struct ContentState: Codable, Hashable {
        var muted: Bool
        /// "speaker", "headset" or "phone".
        var output: String
        /// What the person calls it, such as "AirPods Pro".
        var outputName: String
    }
    var startedAt: Date
}

extension Notification.Name {
    /// The call plugin reports the call. `userInfo` is empty once it has ended.
    static let avatarCallState = Notification.Name("AvatarCallState")
    /// The call panel asks for "output", "mute" or "end" in `object`.
    static let avatarCallControl = Notification.Name("AvatarCallControl")
}

/// iOS runs this in the app's process, where the call is.
@available(iOS 17.0, *)
struct CallControlIntent: LiveActivityIntent {
    static var title: LocalizedStringResource = "Control the Avatar call"
    static var isDiscoverable = false
    static var openAppWhenRun = false
    static var authenticationPolicy: IntentAuthenticationPolicy = .alwaysAllowed

    @Parameter(title: "Action") var action: String

    init() {}
    init(_ action: String) { self.action = action }

    @MainActor func perform() async throws -> some IntentResult {
        NotificationCenter.default.post(name: .avatarCallControl, object: action)
        return .result()
    }
}
