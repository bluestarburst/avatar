import AVFoundation

/// WKWebView renders Web Audio through the app's shared AVAudioSession. Its
/// default `.soloAmbient` category (and the `.record` category left behind by
/// push-to-talk) is silenced by the Ring/Silent switch or has no output at all,
/// so user-requested spoken replies must run in `.playback`.
enum PlaybackAudioSession {
    static func configure() throws -> [String: Any] {
        let session = AVAudioSession.sharedInstance()
        if session.category != .playback || session.mode != .spokenAudio {
            try session.setCategory(.playback, mode: .spokenAudio, options: [])
        }
        try session.setActive(true)
        return describe()
    }

    /// Restores playback after capture/call teardown without activating the session.
    static func restore() {
        let session = AVAudioSession.sharedInstance()
        guard session.category != .playback || session.mode != .spokenAudio else { return }
        do { try session.setCategory(.playback, mode: .spokenAudio, options: []) }
        catch { NSLog("[local-audio] playback category restore failed: %@", error.localizedDescription) }
    }

    /// Metadata only, for device diagnostics.
    static func describe() -> [String: Any] {
        let session = AVAudioSession.sharedInstance()
        return [
            "category": session.category.rawValue,
            "mode": session.mode.rawValue,
            "outputs": session.currentRoute.outputs.map { $0.portType.rawValue },
            "outputVolume": session.outputVolume,
        ]
    }
}
