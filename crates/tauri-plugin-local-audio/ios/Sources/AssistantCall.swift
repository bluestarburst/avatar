import AVFoundation
import CallKit
import Foundation

/// iOS owns the call UI, audio route and physical microphone. Hermes owns VAD,
/// transcription and conversation turns on the selected host.
final class AssistantCall: NSObject, CXProviderDelegate {
    private let provider: CXProvider
    private let controller = CXCallController()
    private let engine = AVAudioEngine()
    private let audio: (String, Data) -> Void
    private let state: (String, Bool, Bool, Bool, String?) -> Void
    private var id: UUID?
    private var converter: AVAudioConverter?
    private var buffer = Data()
    private var muted = false
    private var speaker = false
    private var tapped = false
    private var starting = false
    private let audioLock = NSLock()

    init(audio: @escaping (String, Data) -> Void,
         state: @escaping (String, Bool, Bool, Bool, String?) -> Void) {
        let config = CXProviderConfiguration(localizedName: "Avatar")
        config.supportsVideo = false
        config.maximumCallGroups = 1
        config.maximumCallsPerCallGroup = 1
        config.supportedHandleTypes = [.generic]
        config.includesCallsInRecents = false
        self.provider = CXProvider(configuration: config)
        self.audio = audio
        self.state = state
        super.init()
        provider.setDelegate(self, queue: .main)
    }

    var active: Bool { id != nil }

    func start(_ callId: UUID, completion: @escaping (Error?) -> Void) {
        guard id == nil else { completion(CallError("Another call is active.")); return }
        id = callId
        starting = true
        AVAudioSession.sharedInstance().requestRecordPermission { granted in
            DispatchQueue.main.async {
                guard self.id == callId else { completion(CallError("Call cancelled.")); return }
                guard granted else { self.finish("Microphone permission was denied."); completion(CallError("Microphone permission was denied.")); return }
                self.audioLock.lock(); self.muted = false; self.audioLock.unlock()
                self.speaker = false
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
                speaker = enabled
                notify()
                completion(nil)
            } catch { completion(error) }
        } else if action == "mute", let enabled {
            controller.request(CXTransaction(action: CXSetMutedCallAction(call: callId, muted: enabled)), completion: completion)
        } else if action == "end" {
            // Release physical capture immediately, even if the system's end
            // transaction is delayed. CallKit remains the call lifecycle owner.
            stopAudio()
            if starting { finish(nil); completion(nil); return }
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
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playAndRecord, mode: .voiceChat, options: [.allowBluetooth])
            // CallKit activates the session; never start input before didActivate.
            provider.reportOutgoingCall(with: action.callUUID, startedConnectingAt: Date())
            starting = false
            action.fulfill()
        } catch { action.fail(); finish(error.localizedDescription) }
    }

    func provider(_ provider: CXProvider, didActivate audioSession: AVAudioSession) {
        guard let id, !tapped else { return }
        do {
            let input = engine.inputNode
            try input.setVoiceProcessingEnabled(true)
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
                    guard self.id == id, self.tapped else { return }
                    self.buffer.append(self.muted ? Data(count: data.count) : data)
                    let frameBytes = 3_200 // 100 ms at 16 kHz mono PCM16
                    while self.buffer.count >= frameBytes {
                        let frame = self.buffer.prefix(frameBytes)
                        self.buffer.removeFirst(frameBytes)
                        self.audio(id.uuidString.lowercased(), Data(frame))
                    }
                }
            }
            tapped = true
            engine.prepare()
            try engine.start()
            provider.reportOutgoingCall(with: id, connectedAt: Date())
            notify()
        } catch {
            provider.reportCall(with: id, endedAt: Date(), reason: .failed)
            finish(error.localizedDescription)
        }
    }

    func provider(_ provider: CXProvider, perform action: CXSetMutedCallAction) {
        guard id == action.callUUID else { action.fail(); return }
        audioLock.lock(); muted = action.isMuted; audioLock.unlock()
        buffer.removeAll(keepingCapacity: true)
        action.fulfill()
        notify()
    }

    func provider(_ provider: CXProvider, perform action: CXEndCallAction) { action.fulfill(); finish(nil) }
    func providerDidReset(_ provider: CXProvider) { finish("The system ended the call.") }
    func provider(_ provider: CXProvider, didDeactivate audioSession: AVAudioSession) {
        if let id {
            provider.reportCall(with: id, endedAt: Date(), reason: .failed)
            finish("Call audio was interrupted.")
        }
    }
    private func notify() { if let id { state(id.uuidString.lowercased(), true, muted, speaker, nil) } }
    private func stopAudio() {
        if tapped { engine.inputNode.removeTap(onBus: 0); tapped = false }
        engine.stop()
        buffer.removeAll(keepingCapacity: false)
        converter = nil
    }
    private func finish(_ error: String?) {
        guard let id else { return }
        self.id = nil
        starting = false
        stopAudio()
        PlaybackAudioSession.restore()
        state(id.uuidString.lowercased(), false, muted, speaker, error)
    }
}

private struct CallError: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}
