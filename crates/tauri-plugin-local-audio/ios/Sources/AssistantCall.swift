import AVFoundation
import CallKit
import Foundation
import UIKit

/// Owns the audio route and physical microphone. Hermes owns VAD, transcription
/// and conversation turns on the selected host. A call either runs as background
/// audio, where the side button only locks the phone, or as a CallKit phone call,
/// which has the system call screen and which the side button hangs up.
final class AssistantCall: NSObject, CXProviderDelegate {
    private let provider: CXProvider
    private let controller = CXCallController()
    private let engine = AVAudioEngine()
    private let event: (String, [String: Any]) -> Void
    // Replies play through the engine that captures, so its echo canceller hears them.
    private static let replyFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 24_000, channels: 1, interleaved: false)!
    private let speech = AVAudioPlayerNode()
    /// Audio not played yet, oldest first. It survives a hold or an audio route change.
    private var clips: [AVAudioPCMBuffer] = []
    private var playEpoch = 0
    /// A phrase is in progress, all of it has arrived, and the host knows it is audible.
    private var open = false, complete = false, reported = false
    /// The clips are queued on the player.
    private var scheduled = false
    /// The host paused the reply while the caller may be talking.
    private var waiting = false
    /// Engine restarts in quick succession, and when the last one was.
    private var restarts = 0
    private var restartedAt: TimeInterval = 0
    /// CallKit owns this call's lifecycle and audio session activation.
    private var callScreen = false
    private var activeObserver: NSObjectProtocol?
    private var panelObserver: NSObjectProtocol?
    /// Keeps the host connection alive through a short interruption.
    private var interruptionTask = UIBackgroundTaskIdentifier.invalid
    private var activated = false
    private var held = false
    private var interrupted = false
    private var paused = false
    private var generation = 0
    private var connected = false
    private var routeObserver: NSObjectProtocol?
    private var interruptionObserver: NSObjectProtocol?
    private var configurationObserver: NSObjectProtocol?
    private let state: (String, Bool, Bool, Bool, String?) -> Void
    /// How loud the caller and Avatar are, for the waveform in the app.
    private let level: (String, Float, Float) -> Void
    private var outputLevel: Float = 0
    private var id: UUID?
    private var converter: AVAudioConverter?
    private var buffer = Data()
    private var muted = false
    private var speaker = false
    private var tapped = false
    private var starting = false
    private let audioLock = NSLock()

    init(event: @escaping (String, [String: Any]) -> Void,
         state: @escaping (String, Bool, Bool, Bool, String?) -> Void,
         level: @escaping (String, Float, Float) -> Void) {
        let config = CXProviderConfiguration(localizedName: "Avatar")
        config.supportsVideo = false
        config.maximumCallGroups = 1
        config.maximumCallsPerCallGroup = 1
        config.supportedHandleTypes = [.generic]
        config.includesCallsInRecents = false
        self.provider = CXProvider(configuration: config)
        self.event = event
        self.state = state
        self.level = level
        super.init()
        provider.setDelegate(self, queue: .main)
        let center = NotificationCenter.default
        routeObserver = center.addObserver(forName: AVAudioSession.routeChangeNotification,
            object: nil, queue: .main) { [weak self] _ in self?.refreshRoute() }
        interruptionObserver = center.addObserver(forName: AVAudioSession.interruptionNotification,
            object: nil, queue: .main) { [weak self] note in
            guard let self, self.active,
                  let type = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt else { return }
            if type == AVAudioSession.InterruptionType.began.rawValue {
                self.interrupted = true
                if !self.callScreen { self.beginInterruptionTask() }
                self.reconcile()
            } else if self.callScreen {
                self.interrupted = false
                self.reconcile()
            } else { self.resume(id: self.id) }
        }
        // iOS does not promise an end notification for every interruption.
        activeObserver = center.addObserver(forName: UIApplication.didBecomeActiveNotification,
            object: nil, queue: .main) { [weak self] _ in
            guard let self, self.active, !self.callScreen, self.interrupted else { return }
            self.resume(id: self.id)
        }
        // Buttons on the call panel (apps/mobile/ios/call-activity).
        panelObserver = center.addObserver(forName: Notification.Name("AvatarCallControl"),
            object: nil, queue: .main) { [weak self] note in
            guard let self, let id = self.id, let action = note.object as? String else { return }
            switch action {
            case "output": self.nextOutput()
            case "mute": self.control(id, action: "mute", enabled: !self.muted) { _ in }
            case "end": self.control(id, action: "end", enabled: nil) { _ in }
            default: break
            }
        }
        engine.attach(speech)
        // The engine stops itself when AirPods, Bluetooth or the speaker change
        // the hardware format. Capture and playback continue on the new route.
        configurationObserver = center.addObserver(forName: .AVAudioEngineConfigurationChange,
            object: engine, queue: .main) { [weak self] _ in
            guard let self, let id = self.id, self.tapped, !self.paused, !self.engine.isRunning else { return }
            self.stopAudio()
            if !self.restartAudio() { self.fail(id, "Call audio stopped after the audio route changed.") }
        }
    }

    deinit {
        if let panelObserver { NotificationCenter.default.removeObserver(panelObserver) }
        if let activeObserver { NotificationCenter.default.removeObserver(activeObserver) }
        if let configurationObserver { NotificationCenter.default.removeObserver(configurationObserver) }
        if let routeObserver { NotificationCenter.default.removeObserver(routeObserver) }
        if let interruptionObserver { NotificationCenter.default.removeObserver(interruptionObserver) }
    }

    func matches(_ value: UUID) -> Bool { id == value }
    func refreshRoute() {
        guard active else { return }
        speaker = AVAudioSession.sharedInstance().currentRoute.outputs.contains { $0.portType == .builtInSpeaker }
        notify()
    }

    /// Headphones, then the speaker, then the iPhone's earpiece.
    private func nextOutput() {
        let session = AVAudioSession.sharedInstance()
        let external = session.availableInputs?.first { [.bluetoothHFP, .bluetoothLE, .headsetMic, .usbAudio].contains($0.portType) }
        let builtIn = session.availableInputs?.first { $0.portType == .builtInMic }
        do {
            switch Self.output(session).kind {
            case "headset": try session.overrideOutputAudioPort(.speaker)
            case "speaker":
                if external != nil { try session.setPreferredInput(builtIn) }
                try session.overrideOutputAudioPort(.none)
            default:
                if let external { try session.setPreferredInput(external) }
                else { try session.overrideOutputAudioPort(.speaker) }
            }
        } catch { NSLog("[call] The audio output did not change: %@", error.localizedDescription) }
        refreshRoute()
    }

    private static func output(_ session: AVAudioSession) -> (kind: String, name: String) {
        guard let port = session.currentRoute.outputs.first else { return ("phone", "iPhone") }
        switch port.portType {
        case .builtInSpeaker: return ("speaker", "Speaker")
        case .builtInReceiver: return ("phone", "iPhone")
        default: return ("headset", port.portName)
        }
    }

    func fail(_ callId: UUID, _ reason: String) {
        guard id == callId else { return }
        if callScreen { provider.reportCall(with: callId, endedAt: Date(), reason: .failed) }
        finish(reason)
    }

    /// Takes the audio session back after an interruption. Right after a phone
    /// call iOS can refuse for a moment. Later attempts wait for Avatar to open.
    private func resume(id callId: UUID?, attempt: Int = 1) {
        guard let callId, id == callId, !callScreen, interrupted else { return }
        do {
            try AVAudioSession.sharedInstance().setActive(true)
            interrupted = false
            reconcile()
        } catch {
            guard attempt < 5 else { return }
            DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in
                self?.resume(id: callId, attempt: attempt + 1)
            }
        }
    }

    private func beginInterruptionTask() {
        guard interruptionTask == .invalid else { return }
        interruptionTask = UIApplication.shared.beginBackgroundTask(withName: "Avatar call interruption") { [weak self] in
            self?.endInterruptionTask()
        }
    }

    private func endInterruptionTask() {
        guard interruptionTask != .invalid else { return }
        UIApplication.shared.endBackgroundTask(interruptionTask)
        interruptionTask = .invalid
    }

    /// One phrase at a time: `pcm` as it is generated, then `end`. The host
    /// sends the next phrase once this one reports `playback: false`.
    func reply(_ action: String, _ pcm: Data, for callId: UUID) throws {
        guard id == callId else { throw CallError("Stale call playback.") }
        switch action {
        case "pcm":
            let frames = AVAudioFrameCount(pcm.count / 2)
            // The host sends one phrase, about 30 seconds. Never hold more than a minute.
            guard frames > 0, clips.count < 600,
                  let clip = AVAudioPCMBuffer(pcmFormat: Self.replyFormat, frameCapacity: frames),
                  let samples = clip.floatChannelData?.pointee else { throw CallError("Call playback failed.") }
            clip.frameLength = frames
            pcm.withUnsafeBytes { raw in
                for i in 0..<Int(frames) {
                    samples[i] = Float(Int16(littleEndian: raw.loadUnaligned(fromByteOffset: i * 2, as: Int16.self))) / 32768
                }
            }
            open = true
            clips.append(clip)
            if scheduled { schedule(clip) } else { startReply() }
        case "end":
            open = true
            complete = true
            startReply()
            settleReply()
        case "play", "duck":
            speech.volume = action == "duck" ? 0.5 : 1
            waiting = false
            if scheduled && engine.isRunning { speech.play() } else { startReply() }
        case "pause":
            waiting = true
            speech.pause()
        case "clear":
            playEpoch += 1
            speech.stop()
            speech.volume = 1
            waiting = false
            scheduled = false
            clips.removeAll()
            if open { complete = true; settleReply() }
        default: throw CallError("Invalid call playback.")
        }
    }

    /// Starts with 200 ms in hand, so a late packet is not heard as a gap.
    private func startReply() {
        guard let id, tapped, !paused, !waiting, engine.isRunning, !scheduled, !clips.isEmpty,
              complete || clips.reduce(0, { $0 + Int($1.frameLength) }) >= 4_800 else { return }
        scheduled = true
        clips.forEach(schedule)
        speech.play()
        if !reported {
            reported = true
            event(id.uuidString.lowercased(), ["action":"playback", "enabled":true])
        }
    }

    private func schedule(_ clip: AVAudioPCMBuffer) {
        let epoch = playEpoch
        speech.scheduleBuffer(clip, completionCallbackType: .dataPlayedBack) { [weak self] _ in
            DispatchQueue.main.async {
                guard let self, self.playEpoch == epoch, !self.clips.isEmpty else { return }
                self.clips.removeFirst()
                if self.clips.isEmpty { self.scheduled = false }
                self.settleReply()
            }
        }
    }

    private func settleReply() {
        guard let id, open, complete, clips.isEmpty else { return }
        open = false
        complete = false
        reported = false
        event(id.uuidString.lowercased(), ["action":"playback", "enabled":false])
    }

    func provider(_ provider: CXProvider, perform action: CXSetHeldCallAction) {
        guard id == action.callUUID else { action.fail(); return }
        held = action.isOnHold
        reconcile()
        action.fulfill()
    }

    private func reconcile() {
        guard let id else { return }
        let pause = held || interrupted || !activated
        if pause != paused {
            paused = pause
            if pause { stopAudio() }
            event(id.uuidString.lowercased(), ["action":"hold", "enabled":pause])
        }
        if !pause { startAudio() }
        refreshRoute()
    }

    var active: Bool { id != nil }

    func start(_ callId: UUID, callScreen: Bool, completion: @escaping (Error?) -> Void) {
        guard id == nil else { completion(CallError("Another call is active.")); return }
        id = callId
        self.callScreen = callScreen
        starting = true
        AVAudioSession.sharedInstance().requestRecordPermission { granted in
            DispatchQueue.main.async {
                guard self.id == callId else { completion(CallError("Call cancelled.")); return }
                guard granted else { self.finish("Microphone permission was denied."); completion(CallError("Microphone permission was denied.")); return }
                self.audioLock.lock(); self.muted = false; self.audioLock.unlock()
                self.speaker = false
                guard callScreen else {
                    self.starting = false
                    do {
                        try self.configureSession()
                        try AVAudioSession.sharedInstance().setActive(true)
                        self.activated = true
                        self.reconcile()
                        // reconcile ends the call itself when the engine cannot start.
                        completion(self.id == callId ? nil : CallError("Call audio could not start."))
                    } catch {
                        self.finish(error.localizedDescription)
                        completion(error)
                    }
                    return
                }
                let action = CXStartCallAction(call: callId, handle: CXHandle(type: .generic, value: "Avatar"))
                action.isVideo = false
                self.controller.request(CXTransaction(action: action)) { error in
                    DispatchQueue.main.async {
                        guard self.id == callId else { completion(error); return }
                        if error != nil { self.finish(error?.localizedDescription) }
                        self.starting = false
                        completion(error)
                    }
                }
            }
        }
    }

    func control(_ callId: UUID, action: String, enabled: Bool?, completion: @escaping (Error?) -> Void) {
        guard id == callId else { completion(CallError("This call has ended.")); return }
        if action == "speaker", let enabled {
            do {
                try AVAudioSession.sharedInstance().overrideOutputAudioPort(enabled ? .speaker : .none)
                refreshRoute()
                completion(nil)
            } catch { completion(error) }
        } else if action == "mute", let enabled {
            guard callScreen else { setMuted(enabled, for: callId); completion(nil); return }
            controller.request(CXTransaction(action: CXSetMutedCallAction(call: callId, muted: enabled)), completion: completion)
        } else if action == "end" {
            // Release physical capture immediately, even if the system's end
            // transaction is delayed. CallKit remains the call lifecycle owner.
            stopAudio()
            if starting || !callScreen { finish(nil); completion(nil); return }
            controller.request(CXTransaction(action: CXEndCallAction(call: callId))) { error in
                DispatchQueue.main.async {
                    if error != nil {
                        self.provider.reportCall(with: callId, endedAt: Date(), reason: .failed)
                        self.finish(error?.localizedDescription)
                    }
                    completion(error)
                }
            }
        } else { completion(CallError("Invalid call control.")) }
    }

    func provider(_ provider: CXProvider, perform action: CXStartCallAction) {
        guard id == action.callUUID else { action.fail(); return }
        do {
            try configureSession()
            // CallKit activates the session; never start input before didActivate.
            provider.reportOutgoingCall(with: action.callUUID, startedConnectingAt: Date())
            starting = false
            action.fulfill()
            let update = CXCallUpdate()
            update.localizedCallerName = "Avatar"
            update.supportsHolding = true
            update.supportsGrouping = false
            update.supportsUngrouping = false
            update.supportsDTMF = false
            provider.reportCall(with: action.callUUID, updated: update)
        } catch { action.fail(); finish(error.localizedDescription) }
    }

    private func configureSession() throws {
        try AVAudioSession.sharedInstance().setCategory(.playAndRecord, mode: .voiceChat, options: [.allowBluetooth])
    }

    func provider(_ provider: CXProvider, didActivate audioSession: AVAudioSession) {
        guard active, callScreen else { return }
        activated = true
        interrupted = false
        reconcile()
    }

    /// While a route settles the engine can refuse to start, and starting it can
    /// change its configuration again. Try a few times, spaced, then give up.
    private func restartAudio() -> Bool {
        let now = ProcessInfo.processInfo.systemUptime
        if now - restartedAt > 5 { restarts = 0 }
        restartedAt = now
        restarts += 1
        guard restarts <= 8 else { return false }
        let epoch = generation
        DispatchQueue.main.asyncAfter(deadline: .now() + (restarts == 1 ? 0 : 0.3)) { [weak self] in
            // Any later start, stop, hold or hang-up replaces this attempt.
            guard let self, self.active, !self.paused, self.generation == epoch else { return }
            self.startAudio()
        }
        return true
    }

    private func startAudio() {
        guard let id, !tapped else { return }
        generation += 1
        let epoch = generation
        do {
            let input = engine.inputNode
            // Setting it again can itself reconfigure the engine.
            if !input.isVoiceProcessingEnabled { try input.setVoiceProcessingEnabled(true) }
            engine.connect(speech, to: engine.mainMixerNode, format: Self.replyFormat)
            let format = input.outputFormat(forBus: 0)
            guard let target = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true),
                  let converter = AVAudioConverter(from: format, to: target) else { throw CallError("Call audio format is unavailable.") }
            self.converter = converter
            input.installTap(onBus: 0, bufferSize: 2048, format: format) { [weak self] pcm, _ in
                guard let self else { return }
                let capacity = AVAudioFrameCount(ceil(Double(pcm.frameLength) * 16000 / format.sampleRate) + 32)
                guard let output = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) else { return }
                var consumed = false
                var error: NSError?
                converter.convert(to: output, error: &error) { _, status in
                    if consumed { status.pointee = .noDataNow; return nil }
                    consumed = true
                    status.pointee = .haveData
                    return pcm
                }
                guard error == nil, let samples = output.int16ChannelData?.pointee else { return }
                self.audioLock.lock(); let wasMuted = self.muted; self.audioLock.unlock()
                let data = wasMuted ? Data(count: Int(output.frameLength) * 2) : Data(bytes: samples, count: Int(output.frameLength) * 2)
                DispatchQueue.main.async {
                    guard self.id == id, self.tapped, self.generation == epoch else { return }
                    self.buffer.append(self.muted ? Data(count: data.count) : data)
                    let frameBytes = 3_200 // 100 ms at 16 kHz mono PCM16
                    while self.buffer.count >= frameBytes {
                        let frame = self.buffer.prefix(frameBytes)
                        self.buffer.removeFirst(frameBytes)
                        self.event(id.uuidString.lowercased(), ["action":"audio", "pcm":Data(frame).base64EncodedString()])
                        if UIApplication.shared.applicationState == .active {
                            self.level(id.uuidString.lowercased(), Self.loudness(Data(frame)), self.outputLevel)
                        }
                    }
                }
            }
            speech.installTap(onBus: 0, bufferSize: 2400, format: Self.replyFormat) { [weak self] pcm, _ in
                guard let samples = pcm.floatChannelData?.pointee, pcm.frameLength > 0 else { return }
                var sum: Float = 0
                for i in 0..<Int(pcm.frameLength) { sum += samples[i] * samples[i] }
                let level = Self.meter((sum / Float(pcm.frameLength)).squareRoot())
                DispatchQueue.main.async {
                    guard let self, self.generation == epoch else { return }
                    self.outputLevel = level
                }
            }
            tapped = true
            engine.prepare()
            try engine.start()
            if !connected {
                if callScreen { provider.reportOutgoingCall(with: id, connectedAt: Date()) }
                connected = true
            }
            // Only running audio keeps Avatar awake in the background.
            endInterruptionTask()
            startReply()
            notify()
        } catch {
            stopAudio()
            // Only a call that was already running waits for its route to settle.
            if connected && restartAudio() { return }
            fail(id, error.localizedDescription)
        }
    }

    func provider(_ provider: CXProvider, perform action: CXSetMutedCallAction) {
        guard id == action.callUUID else { action.fail(); return }
        setMuted(action.isMuted, for: action.callUUID)
        action.fulfill()
    }

    private func setMuted(_ enabled: Bool, for callId: UUID) {
        event(callId.uuidString.lowercased(), ["action":"mute", "enabled":enabled])
        audioLock.lock(); muted = enabled; audioLock.unlock()
        buffer.removeAll(keepingCapacity: true)
        notify()
    }

    func provider(_ provider: CXProvider, perform action: CXEndCallAction) {
        guard id == action.callUUID else { action.fail(); return }
        finish(nil)
        action.fulfill()
    }
    func providerDidReset(_ provider: CXProvider) {
        if callScreen { finish("The system ended the call.") }
    }
    func provider(_ provider: CXProvider, didDeactivate audioSession: AVAudioSession) {
        guard callScreen else { return }
        activated = false
        reconcile()
    }
    private func notify() {
        guard let id else { return }
        state(id.uuidString.lowercased(), true, muted, speaker, nil)
        // iOS shows its own controls for a call with the system call screen.
        guard !callScreen, connected else { return }
        let output = Self.output(AVAudioSession.sharedInstance())
        showPanel(["muted": muted, "output": output.kind, "outputName": output.name])
    }
    /// The app shows this on the lock screen and in the Dynamic Island. Nil removes it.
    private func showPanel(_ call: [String: Any]?) {
        NotificationCenter.default.post(name: Notification.Name("AvatarCallState"), object: nil, userInfo: call)
    }
    /// Quiet speech still moves the waveform; 0.12 is loud speech.
    private static func meter(_ rms: Float) -> Float { min(1, rms / 0.12).squareRoot() }
    private static func loudness(_ pcm: Data) -> Float {
        guard pcm.count >= 2 else { return 0 }
        let sum = pcm.withUnsafeBytes { raw in
            stride(from: 0, to: raw.count - 1, by: 2).reduce(Float(0)) { total, offset in
                let sample = Float(Int16(littleEndian: raw.loadUnaligned(fromByteOffset: offset, as: Int16.self))) / 32768
                return total + sample * sample
            }
        }
        return meter((sum / Float(pcm.count / 2)).squareRoot())
    }
    private func stopAudio() {
        // Unplayed clips stay in `clips`; startAudio queues them again.
        generation += 1
        playEpoch += 1
        speech.stop()
        scheduled = false
        if tapped { engine.inputNode.removeTap(onBus: 0); speech.removeTap(onBus: 0); tapped = false }
        outputLevel = 0
        engine.stop()
        buffer.removeAll(keepingCapacity: false)
        converter = nil
    }
    private func finish(_ error: String?) {
        guard let id else { return }
        event(id.uuidString.lowercased(), ["action":"stop"])
        self.id = nil
        showPanel(nil)
        clips.removeAll()
        open = false
        complete = false
        reported = false
        waiting = false
        speech.volume = 1
        connected = false
        restarts = 0
        paused = false
        activated = false
        interrupted = false
        held = false
        starting = false
        stopAudio()
        // CallKit deactivates its own session.
        if !callScreen { try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation) }
        endInterruptionTask()
        PlaybackAudioSession.restore()
        state(id.uuidString.lowercased(), false, muted, speaker, error)
    }
}

private struct CallError: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}
