import AVFoundation
import CSherpaOnnx
import SwiftRs
import Tauri
import UIKit
import WebKit

final class CaptureArgs: Decodable {
    let maxSeconds: Int
}

final class TranscriptionArgs: Decodable {
    let modelDirectory: String
}

final class CallControlArgs: Decodable {
    let callId: UUID
    let action: String
    let enabled: Bool?
}

private struct VoiceArgs: Decodable {
    let callId: UUID
    let action: String?
    let pcm: String?
    let callScreen: Bool?
}

final class LocalAudioPlugin: Plugin {
    private var queue: [[String: Any]] = []
    private var waiting: Invoke?
    private var streamId: UUID?

    // The consumer is Rust, independent of WKWebView event delivery.
    private func enqueue(_ id: String, _ packet: [String: Any]) {
        guard let uuid = UUID(uuidString: id), streamId == uuid else { return }
        if packet["action"] as? String == "stop" { queue.removeAll() }
        if let pending = waiting {
            waiting = nil
            pending.resolve(packet)
        } else if queue.count < 60 {
            queue.append(packet)
        } else {
            call.fail(uuid, "The connection could not keep up with call audio.")
        }
    }

    @objc public func nextCallEvent(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(VoiceArgs.self)
        DispatchQueue.main.async {
            guard self.streamId == args.callId, self.waiting == nil else { invoke.reject("Stale call"); return }
            if !self.queue.isEmpty { invoke.resolve(self.queue.removeFirst()) }
            else if self.call.matches(args.callId) { self.waiting = invoke }
            else { invoke.reject("Call ended") }
        }
    }

    @objc public func callReply(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(VoiceArgs.self)
        guard let action = args.action, let pcm = Data(base64Encoded: args.pcm ?? "") else { invoke.reject("Invalid reply"); return }
        DispatchQueue.main.async {
            do { try self.call.reply(action, pcm, for: args.callId); invoke.resolve(["accepted":true]) }
            catch { invoke.reject(error.localizedDescription) }
        }
    }

    @objc public func failVoiceStream(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(VoiceArgs.self)
        DispatchQueue.main.async {
            self.call.fail(args.callId, "The connection to the voice host ended.")
            invoke.resolve(["accepted":true])
        }
    }

    @objc public func startVoiceStream(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(VoiceArgs.self)
        DispatchQueue.main.async {
            guard !self.recording && !self.call.active else { invoke.reject("Microphone busy"); return }
            self.waiting?.reject("Call ended")
            self.waiting = nil
            self.queue.removeAll()
            self.streamId = args.callId
            self.call.start(args.callId, callScreen: args.callScreen ?? false) { error in
                if let error { invoke.reject(error.localizedDescription) }
                else { invoke.resolve(["accepted": true]) }
            }
        }
    }
    private lazy var call = AssistantCall(event: { [weak self] id, packet in
        self?.enqueue(id, packet)
    }, state: { [weak self] id, active, muted, speaker, error in
        self?.trigger("callState", data: ["callId": id, "active": active, "muted": muted, "speaker": speaker, "error": error ?? ""])
    }, level: { [weak self] id, input, output in
        self?.trigger("callLevel", data: ["callId": id, "input": Double(input), "output": Double(output)])
    })
    private let engine = AVAudioEngine()
    private let pcmLock = NSLock()
    private var pcm = Data()
    private var sampleRate: Double = 16_000
    private var maxSamples = 16_000 * 30
    private var recording = false

    override func load(webview: WKWebView) {
        super.load(webview: webview)
        if !call.active { PlaybackAudioSession.restore() }
    }

    /// Called from the speech tap before Web Audio starts. A live call or
    /// capture owns the session, so it is reported but never reconfigured.
    @objc public func preparePlayback(_ invoke: Invoke) {
        // A call that just ended may still be giving its session back.
        call.whenAudioSettles {
            guard !self.recording && !self.call.active else {
                invoke.resolve(PlaybackAudioSession.describe().merging(["configured": false]) { $1 })
                return
            }
            do {
                let state = try PlaybackAudioSession.configure()
                NSLog("[local-audio] playback session %@", String(describing: state))
                invoke.resolve(state.merging(["configured": true]) { $1 })
            } catch {
                invoke.reject("Unable to prepare speech playback: \(error.localizedDescription)")
            }
        }
    }

    @objc public func callControl(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(CallControlArgs.self)
        DispatchQueue.main.async {
            let done: (Error?) -> Void = { error in
                if let error { invoke.reject(error.localizedDescription) }
                else { invoke.resolve(["accepted": true]) }
            }
            if args.action == "refresh" {
                if self.call.matches(args.callId) { self.call.refreshRoute() }
                else { self.trigger("callState", data: ["callId":args.callId.uuidString.lowercased(), "active":false, "muted":false, "speaker":false, "error":""]) }
                done(nil)
            } else { self.call.control(args.callId, action: args.action, enabled: args.enabled, completion: done) }
        }
    }

    @objc public func startCapture(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(CaptureArgs.self)
        AVAudioSession.sharedInstance().requestRecordPermission { [weak self] granted in
            guard let self else {
                invoke.reject("Microphone capture was interrupted.")
                return
            }
            guard granted else {
                invoke.reject("Microphone permission was denied.")
                return
            }
            self.call.whenAudioSettles {
                do {
                    guard !self.recording && !self.call.active else {
                        invoke.reject("Microphone capture is already active.")
                        return
                    }
                    let session = AVAudioSession.sharedInstance()
                    try session.setCategory(.record, mode: .measurement, options: [])
                    try session.setActive(true)
                    let input = self.engine.inputNode
                    let format = input.outputFormat(forBus: 0)
                    self.sampleRate = format.sampleRate
                    self.maxSamples = Int(format.sampleRate) * min(max(args.maxSeconds, 1), 30)
                    self.pcmLock.lock()
                    self.pcm.removeAll(keepingCapacity: true)
                    self.pcmLock.unlock()
                    input.installTap(
                        onBus: 0,
                        bufferSize: 2_048,
                        format: format
                    ) { [weak self] buffer, _ in
                        self?.append(buffer)
                    }
                    self.engine.prepare()
                    try self.engine.start()
                    self.recording = true
                    invoke.resolve(["recording": true])
                } catch {
                    self.cancel()
                    invoke.reject("Unable to start microphone capture: \(error.localizedDescription)")
                }
            }
        }
    }

    @objc public func stopCapture(_ invoke: Invoke) {
        DispatchQueue.main.async {
            guard self.recording else {
                invoke.reject("Microphone capture is not active.")
                return
            }
            self.stopEngine()
            self.pcmLock.lock()
            let data = self.pcm
            self.pcm.removeAll(keepingCapacity: false)
            self.pcmLock.unlock()
            invoke.resolve([
                "sampleRate": Int(self.sampleRate),
                "sampleCount": data.count / MemoryLayout<Int16>.size,
                "pcm16Base64": data.base64EncodedString(),
            ])
        }
    }

    @objc public func stopAndTranscribe(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(TranscriptionArgs.self)
        DispatchQueue.main.async {
            guard self.recording else {
                invoke.reject("Microphone capture is not active.")
                return
            }
            self.stopEngine()
            self.pcmLock.lock()
            let data = self.pcm
            self.pcm.removeAll(keepingCapacity: false)
            self.pcmLock.unlock()
            let rate = Int(self.sampleRate)
            DispatchQueue.global(qos: .userInitiated).async {
                do {
                    let samples = try self.floatSamples(from: data)
                    guard samples.count >= Int(Double(rate) * 0.18) else {
                        throw LocalSpeechError("No speech was detected.")
                    }
                    let text = try self.transcribe(
                        modelDirectory: args.modelDirectory,
                        sampleRate: rate,
                        samples: samples,
                        allowEmpty: false
                    )
                    invoke.resolve([
                        "text": text,
                        "sampleRate": rate,
                        "sampleCount": samples.count,
                    ])
                } catch {
                    invoke.reject(error.localizedDescription)
                }
            }
        }
    }

    @objc public func partialAndTranscribe(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(TranscriptionArgs.self)
        DispatchQueue.main.async {
            guard self.recording else {
                invoke.reject("Microphone capture is not active.")
                return
            }
            self.pcmLock.lock()
            let data = self.pcm
            let rate = Int(self.sampleRate)
            self.pcmLock.unlock()
            let count = data.count / MemoryLayout<Int16>.size
            if count < Int(Double(rate) * 0.18) {
                invoke.resolve(["text": "", "sampleRate": rate, "sampleCount": count])
                return
            }
            DispatchQueue.global(qos: .userInitiated).async {
                do {
                    let samples = try self.floatSamples(from: data)
                    let text = try self.transcribe(
                        modelDirectory: args.modelDirectory,
                        sampleRate: rate,
                        samples: samples,
                        allowEmpty: true
                    )
                    invoke.resolve([
                        "text": text,
                        "sampleRate": rate,
                        "sampleCount": samples.count,
                    ])
                } catch {
                    invoke.reject(error.localizedDescription)
                }
            }
        }
    }

    @objc public func cancelCapture(_ invoke: Invoke) {
        DispatchQueue.main.async {
            self.cancel()
            invoke.resolve(["recording": false])
        }
    }

    private func append(_ buffer: AVAudioPCMBuffer) {
        guard let channel = buffer.floatChannelData?.pointee else { return }
        pcmLock.lock()
        defer { pcmLock.unlock() }
        guard recording else { return }
        let available = min(Int(buffer.frameLength), maxSamples - pcm.count / 2)
        guard available > 0 else {
            DispatchQueue.main.async { self.stopEngine() }
            return
        }
        var samples = [Int16](repeating: 0, count: available)
        for index in 0..<available {
            let clamped = min(max(channel[index], -1), 1)
            samples[index] = Int16(clamped * Float(Int16.max))
        }
        samples.withUnsafeBytes { pcm.append(contentsOf: $0) }
    }

    private func stopEngine() {
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
        recording = false
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        PlaybackAudioSession.restore()
    }

    private func cancel() {
        if recording { stopEngine() }
        pcmLock.lock()
        pcm.removeAll(keepingCapacity: false)
        pcmLock.unlock()
    }

    private func floatSamples(from data: Data) throws -> [Float] {
        guard data.count % MemoryLayout<Int16>.size == 0 else {
            throw LocalSpeechError("Native microphone capture returned malformed PCM audio.")
        }
        let bytes = [UInt8](data)
        var samples = [Float]()
        samples.reserveCapacity(bytes.count / 2)
        for index in stride(from: 0, to: bytes.count, by: 2) {
            let value = Int16(bitPattern: UInt16(bytes[index]) | (UInt16(bytes[index + 1]) << 8))
            samples.append(Float(value) / 32768.0)
        }
        return samples
    }

    private func transcribe(
        modelDirectory: String,
        sampleRate: Int,
        samples: [Float],
        allowEmpty: Bool = false
    ) throws -> String {
        let root = URL(fileURLWithPath: modelDirectory, isDirectory: true)
            .standardizedFileURL
        let paths = [
            "preprocess.onnx",
            "encode.int8.onnx",
            "uncached_decode.int8.onnx",
            "cached_decode.int8.onnx",
            "tokens.txt",
        ].map { root.appendingPathComponent($0).path }
        guard paths.allSatisfy({ FileManager.default.fileExists(atPath: $0) }) else {
            throw LocalSpeechError("The verified Moonshine model is incomplete.")
        }

        return try paths[0].withCString { preprocessor in
            try paths[1].withCString { encoder in
                try paths[2].withCString { uncachedDecoder in
                    try paths[3].withCString { cachedDecoder in
                        try paths[4].withCString { tokens in
                            try "cpu".withCString { provider in
                                try "greedy_search".withCString { decodingMethod in
                                    var config = SherpaOnnxOfflineRecognizerConfig()
                                    config.feat_config.sample_rate = 16_000
                                    config.feat_config.feature_dim = 80
                                    config.model_config.tokens = tokens
                                    config.model_config.num_threads = 2
                                    config.model_config.provider = provider
                                    config.model_config.moonshine.preprocessor = preprocessor
                                    config.model_config.moonshine.encoder = encoder
                                    config.model_config.moonshine.uncached_decoder = uncachedDecoder
                                    config.model_config.moonshine.cached_decoder = cachedDecoder
                                    config.decoding_method = decodingMethod
                                    config.max_active_paths = 4
                                    guard let recognizer = SherpaOnnxCreateOfflineRecognizer(&config) else {
                                        throw LocalSpeechError("Unable to initialize the Moonshine recognizer.")
                                    }
                                    defer { SherpaOnnxDestroyOfflineRecognizer(recognizer) }
                                    guard let stream = SherpaOnnxCreateOfflineStream(recognizer) else {
                                        throw LocalSpeechError("Unable to initialize a transcription stream.")
                                    }
                                    defer { SherpaOnnxDestroyOfflineStream(stream) }
                                    SherpaOnnxAcceptWaveformOffline(
                                        stream,
                                        Int32(sampleRate),
                                        samples,
                                        Int32(samples.count)
                                    )
                                    SherpaOnnxDecodeOfflineStream(recognizer, stream)
                                    guard let result = SherpaOnnxGetOfflineStreamResult(stream) else {
                                        throw LocalSpeechError("Moonshine did not return a transcription result.")
                                    }
                                    defer { SherpaOnnxDestroyOfflineRecognizerResult(result) }
                                    let rawText = result.pointee.text.map {
                                        String(cString: $0)
                                    } ?? ""
                                    let text = rawText.trimmingCharacters(
                                        in: .whitespacesAndNewlines
                                    )
                                    guard !text.isEmpty || allowEmpty else {
                                        throw LocalSpeechError("No speech was detected.")
                                    }
                                    return text
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

private struct LocalSpeechError: LocalizedError {
    let message: String

    init(_ message: String) {
        self.message = message
    }

    var errorDescription: String? { message }
}

@_cdecl("init_plugin_local_audio")
func initPlugin() -> Plugin {
    LocalAudioPlugin()
}
