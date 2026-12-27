import ActivityKit
import Foundation

/// Shows the call panel while a call is running and removes it when the call ends.
@available(iOS 17.0, *)
@MainActor
private final class CallActivityController {
    static let shared = CallActivityController()
    private var activity: Activity<AvatarCallAttributes>?
    private var observer: NSObjectProtocol?
    /// Updates run one after another, so the last state is the one shown.
    private var work: Task<Void, Never>?

    func start() {
        guard observer == nil else { return }
        // A panel left by a stopped app has no call behind it.
        let leftovers = Activity<AvatarCallAttributes>.activities
        work = Task { for old in leftovers { await old.end(nil, dismissalPolicy: .immediate) } }
        observer = NotificationCenter.default.addObserver(forName: .avatarCallState, object: nil, queue: .main) { note in
            let info = note.userInfo
            let state = (info?["output"] as? String).map {
                AvatarCallAttributes.ContentState(muted: info?["muted"] as? Bool ?? false, output: $0,
                                                  outputName: info?["outputName"] as? String ?? "")
            }
            MainActor.assumeIsolated { CallActivityController.shared.show(state) }
        }
    }

    private func show(_ state: AvatarCallAttributes.ContentState?) {
        let previous = work
        guard let state else {
            guard let ended = activity else { return }
            activity = nil
            work = Task { await previous?.value; await ended.end(nil, dismissalPolicy: .immediate) }
            return
        }
        let content = ActivityContent(state: state, staleDate: nil, relevanceScore: 100)
        if let activity {
            work = Task { await previous?.value; await activity.update(content) }
            return
        }
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { return }
        do { activity = try Activity.request(attributes: AvatarCallAttributes(startedAt: Date()), content: content) }
        catch { NSLog("[call] The call panel is unavailable: %@", error.localizedDescription) }
    }
}

/// Called once by main.mm before the app starts.
@_cdecl("avatar_call_activity_start")
public func avatarCallActivityStart() {
    if #available(iOS 17.0, *) {
        DispatchQueue.main.async { MainActor.assumeIsolated { CallActivityController.shared.start() } }
    }
}
