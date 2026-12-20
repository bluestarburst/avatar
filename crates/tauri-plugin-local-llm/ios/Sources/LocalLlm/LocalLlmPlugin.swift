import CLocalLlm
import CryptoKit
import Foundation
import SwiftRs
import Tauri
import UIKit
import WebKit
import os

final class ModelPinArgs: Decodable {
    let id: String
    let repo: String
    let revision: String
    let file: String
    let bytes: UInt64
    let sha256: String
    let contextTokens: Int32
}

final class LoadArgs: Decodable {
    let model: ModelPinArgs
    let requiredAvailableBytes: UInt64
}

final class GenerateArgs: Decodable {
    let prompt: String
    let systemPrompt: String?
    let maxTokens: Int32?
    let onDelta: Channel
}

/// One tool-less text model per process. No tools, agent loop, or tool
/// registry exist here: a prompt goes in and plain text comes out.
final class LocalLlmPlugin: Plugin {
    private let worker = DispatchQueue(label: "app.openrtc.avatar.local-llm", qos: .userInitiated)
    private let stateLock = NSLock()
    private var loadedSha: String?
    private var unloadReason: String?
    private var verifiedSha: String?
    private var observers: [NSObjectProtocol] = []

    override init() {
        super.init()
        let center = NotificationCenter.default
        observers.append(center.addObserver(forName: UIApplication.didReceiveMemoryWarningNotification, object: nil, queue: nil) { [weak self] _ in
            self?.release(reason: "memory-warning")
        })
        observers.append(center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: nil) { [weak self] _ in
            self?.release(reason: "background")
        })
    }

    deinit { observers.forEach(NotificationCenter.default.removeObserver) }

    /// Stops any reply at once, then frees the model and context off the main thread.
    private func release(reason: String) {
        assistant_llm_cancel()
        worker.async {
            let wasLoaded = assistant_llm_loaded()
            assistant_llm_unload()
            self.stateLock.lock()
            self.loadedSha = nil
            if wasLoaded { self.unloadReason = reason }
            self.stateLock.unlock()
            if wasLoaded { NSLog("[assistant-local-llm] unloaded reason=%@", reason) }
        }
    }

    @objc public func status(_ invoke: Invoke) throws {
        let pin = try invoke.parseArgs(ModelPinArgs.self)
        invoke.resolve(statusPayload(pin))
    }

    @objc public func install(_ invoke: Invoke) throws {
        let pin = try invoke.parseArgs(ModelPinArgs.self)
        let destination = try modelURL(pin)
        if FileManager.default.fileExists(atPath: destination.path), (try? verify(destination, pin)) == true {
            invoke.resolve()
            return
        }
        let directory = destination.deletingLastPathComponent()
        let free = (try? directory.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]))?
            .volumeAvailableCapacityForImportantUsage ?? 0
        let margin: UInt64 = 512 * 1024 * 1024
        guard free > 0, UInt64(free) > pin.bytes + margin else {
            invoke.reject("Not enough storage for the on-device model. It needs \(Self.gb(pin.bytes + margin)) free.")
            return
        }
        guard let url = URL(string: "https://huggingface.co/\(pin.repo)/resolve/\(pin.revision)/\(pin.file)") else {
            invoke.reject("The on-device model pin is invalid.")
            return
        }
        NSLog("[assistant-local-llm] download start bytes=%llu", pin.bytes)
        let task = URLSession.shared.downloadTask(with: url) { temporary, response, error in
            do {
                if let error { throw LocalLlmError(error.localizedDescription) }
                guard let temporary, (response as? HTTPURLResponse)?.statusCode == 200 else {
                    throw LocalLlmError("The on-device model download failed.")
                }
                guard try self.verify(temporary, pin) else {
                    try? FileManager.default.removeItem(at: temporary)
                    throw LocalLlmError("The downloaded model failed its pinned size or SHA-256 check.")
                }
                try? FileManager.default.removeItem(at: destination)
                try FileManager.default.moveItem(at: temporary, to: destination)
                var values = URLResourceValues()
                values.isExcludedFromBackup = true
                var stored = destination
                try stored.setResourceValues(values)
                self.stateLock.lock(); self.verifiedSha = pin.sha256; self.stateLock.unlock()
                NSLog("[assistant-local-llm] download verified sha256=%@", pin.sha256)
                invoke.resolve()
            } catch {
                invoke.reject(error.localizedDescription)
            }
        }
        task.resume()
    }

    @objc public func remove(_ invoke: Invoke) throws {
        let pin = try invoke.parseArgs(ModelPinArgs.self)
        let destination = try modelURL(pin)
        assistant_llm_cancel()
        worker.async {
            assistant_llm_unload()
            self.stateLock.lock(); self.loadedSha = nil; self.verifiedSha = nil; self.stateLock.unlock()
            try? FileManager.default.removeItem(at: destination)
            invoke.resolve()
        }
    }

    @objc public func loadModel(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(LoadArgs.self)
        guard Self.runtimeSupported else {
            invoke.reject("On-device replies need iOS 16.4 or later on a 64-bit iPhone.")
            return
        }
        let path = try modelURL(args.model)
        worker.async {
            self.stateLock.lock(); let current = self.loadedSha; self.stateLock.unlock()
            if current == args.model.sha256, assistant_llm_loaded() {
                invoke.resolve()
                return
            }
            do {
                guard try self.verify(path, args.model) else {
                    throw LocalLlmError("Download the on-device model first.")
                }
            } catch {
                invoke.reject(error.localizedDescription)
                return
            }
            let memory = Self.availableMemory()
            guard memory.bytes >= args.requiredAvailableBytes else {
                invoke.reject("Not enough free memory for the on-device model (\(Self.gb(memory.bytes)) free, needs \(Self.gb(args.requiredAvailableBytes))). Replies go to your desktop.")
                return
            }
            #if targetEnvironment(simulator)
            let gpuLayers: Int32 = 0
            #else
            let gpuLayers: Int32 = 99
            #endif
            let threads = Int32(max(1, min(4, ProcessInfo.processInfo.activeProcessorCount - 2)))
            var error = [CChar](repeating: 0, count: 256)
            let started = Date()
            let status = assistant_llm_load(path.path, args.model.contextTokens, threads, gpuLayers, &error, error.count)
            guard status == 0 else {
                invoke.reject(String(cString: error))
                return
            }
            self.stateLock.lock(); self.loadedSha = args.model.sha256; self.unloadReason = nil; self.stateLock.unlock()
            NSLog("[assistant-local-llm] loaded ms=%.0f footprint=%llu", Date().timeIntervalSince(started) * 1000, Self.footprint())
            invoke.resolve()
        }
    }

    @objc public func generate(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(GenerateArgs.self)
        worker.async {
            guard assistant_llm_loaded() else {
                invoke.reject("The on-device model is not loaded.")
                return
            }
            final class Sink {
                let channel: Channel
                var text = ""
                var peak: UInt64 = 0
                var count = 0
                init(_ channel: Channel) { self.channel = channel }
            }
            let sink = Sink(args.onDelta)
            let context = Unmanaged.passRetained(sink).toOpaque()
            defer { Unmanaged<Sink>.fromOpaque(context).release() }
            var stats = assistant_llm_stats()
            var error = [CChar](repeating: 0, count: 256)
            let system = args.systemPrompt ?? "You are a helpful assistant running on this phone without tools, files, or internet access. Answer briefly and say so when a task needs a desktop."
            let result = assistant_llm_generate(system, args.prompt, min(max(args.maxTokens ?? 512, 1), 1024), { piece, user in
                guard let piece, let user else { return false }
                let sink = Unmanaged<Sink>.fromOpaque(user).takeUnretainedValue()
                let text = String(cString: piece)
                sink.text += text
                sink.count += 1
                if sink.count % 16 == 1 { sink.peak = max(sink.peak, LocalLlmPlugin.footprint()) }
                try? sink.channel.send(text)
                return true
            }, context, &stats, &error, error.count)
            sink.peak = max(sink.peak, Self.footprint())
            guard result == 0 else {
                invoke.reject(String(cString: error))
                return
            }
            NSLog("[assistant-local-llm] generated ttft_ms=%.0f tok_s=%.1f tokens=%d footprint_peak=%llu", stats.first_token_ms, stats.tokens_per_second, stats.generated_tokens, sink.peak)
            invoke.resolve([
                "replyText": sink.text,
                "latencyMs": stats.total_ms,
                "firstTokenMs": stats.first_token_ms,
                "tokensPerSecond": stats.tokens_per_second,
                "generatedTokens": Int(stats.generated_tokens),
                "peakAppMemoryBytes": Int(clamping: sink.peak),
                "servedContextTokens": Int(stats.context_tokens),
            ])
        }
    }

    @objc public func cancel(_ invoke: Invoke) {
        assistant_llm_cancel()
        invoke.resolve()
    }

    @objc public func unload(_ invoke: Invoke) {
        release(reason: "requested")
        worker.async { invoke.resolve() }
    }

    private func statusPayload(_ pin: ModelPinArgs) -> JsonObject {
        let installed = (try? modelURL(pin)).map { FileManager.default.fileExists(atPath: $0.path) } ?? false
        stateLock.lock()
        let loaded = loadedSha == pin.sha256 && assistant_llm_loaded()
        let reason = unloadReason
        stateLock.unlock()
        let memory = Self.availableMemory()
        var payload: JsonObject = [
            "simulator": Self.simulator,
            "runtimeSupported": Self.runtimeSupported,
            "hardwareClass": Self.hardwareClass,
            "totalRamBytes": Int(clamping: ProcessInfo.processInfo.physicalMemory),
            "availableRamBytes": Int(clamping: memory.bytes),
            "availableRamSource": memory.source,
            "installed": installed,
            "loaded": loaded,
            "appMemoryBytes": Int(clamping: Self.footprint()),
        ]
        if let reason { payload["unloadReason"] = reason }
        return payload
    }

    private func modelURL(_ pin: ModelPinArgs) throws -> URL {
        guard pin.sha256.count == 64, pin.sha256.allSatisfy(\.isHexDigit) else { throw LocalLlmError("The on-device model pin is invalid.") }
        let support = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
        let directory = support.appendingPathComponent("local-llm", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        return directory.appendingPathComponent("\(pin.sha256).gguf")
    }

    /// Pinned size and SHA-256, hashed once per launch for an installed file.
    private func verify(_ url: URL, _ pin: ModelPinArgs) throws -> Bool {
        let size = (try FileManager.default.attributesOfItem(atPath: url.path)[.size] as? NSNumber)?.uint64Value ?? 0
        guard size == pin.bytes else { return false }
        stateLock.lock(); let cached = verifiedSha; stateLock.unlock()
        if cached == pin.sha256, url.lastPathComponent == "\(pin.sha256).gguf" { return true }
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        var hasher = SHA256()
        while true {
            let chunk = autoreleasepool { handle.readData(ofLength: 4 * 1024 * 1024) }
            if chunk.isEmpty { break }
            hasher.update(data: chunk)
        }
        let digest = hasher.finalize().map { String(format: "%02x", $0) }.joined()
        guard digest == pin.sha256 else { return false }
        if url.lastPathComponent == "\(pin.sha256).gguf" {
            stateLock.lock(); verifiedSha = pin.sha256; stateLock.unlock()
        }
        return true
    }

    static var simulator: Bool {
        #if targetEnvironment(simulator)
        return true
        #else
        return false
        #endif
    }

    static var runtimeSupported: Bool {
        #if arch(arm64)
        if #available(iOS 16.4, *) { return true }
        #endif
        return false
    }

    static var hardwareClass: String {
        if let simulated = ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"] { return simulated }
        var info = utsname()
        uname(&info)
        return withUnsafeBytes(of: &info.machine) { raw in
            String(decoding: raw.prefix(while: { $0 != 0 }), as: UTF8.self)
        }
    }

    /// The jetsam-aware budget on a device. A simulator has no per-app limit,
    /// so it reports a labeled estimate that can never qualify the model.
    static func availableMemory() -> (bytes: UInt64, source: String) {
        let available = UInt64(os_proc_available_memory())
        if available > 0 { return (available, "os_proc_available_memory") }
        if simulator {
            let estimate = ProcessInfo.processInfo.physicalMemory / 4
            return (estimate > footprint() ? estimate - footprint() : 0, "simulator-estimate")
        }
        return (0, "unavailable")
    }

    static func footprint() -> UInt64 {
        var info = task_vm_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<natural_t>.size)
        let result = withUnsafeMutablePointer(to: &info) {
            $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
                task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count)
            }
        }
        return result == KERN_SUCCESS ? info.phys_footprint : 0
    }

    static func gb(_ bytes: UInt64) -> String { String(format: "%.1f GB", Double(bytes) / 1_073_741_824) }
}

private struct LocalLlmError: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

@_cdecl("init_plugin_local_llm")
func initPlugin() -> Plugin {
    LocalLlmPlugin()
}
