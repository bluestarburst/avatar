// Contract: real retained AX identity and click-through marker geometry track
// movement and retire on occlusion/removal/replacement. Pure admission tests
// cannot observe a foreign AppKit tree. No production seam or OS input is used.
import AppKit
import ApplicationServices

enum Failure: Error { case assertion(String) }
func require(_ condition: Bool, _ message: String) throws {
    if !condition { throw Failure.assertion(message) }
}
func spin(_ seconds: Double) {
    let end = Date().addingTimeInterval(seconds)
    while Date() < end { RunLoop.current.run(until: Date().addingTimeInterval(0.01)) }
}
func read(_ path: URL) -> [String: Any]? {
    guard let data = try? Data(contentsOf: path) else { return nil }
    return try? JSONSerialization.jsonObject(with: data) as? [String: Any]
}
func write(_ object: [String: Any], _ path: URL) throws {
    try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]).write(to: path, options: .atomic)
}
let arguments = CommandLine.arguments
guard arguments.count == 3, ["--fixture", "--observe", "--observe-live"].contains(arguments[1]), arguments[2].hasPrefix("/") else { exit(2) }
let directory = URL(fileURLWithPath: arguments[2])
let commands = directory.appendingPathComponent("command.json")
let receipt = directory.appendingPathComponent("fixture.json")
let application = NSApplication.shared
var exitStatus: Int32 = 0

MainActor.assumeIsolated {
    if arguments[1] == "--fixture" {
        application.setActivationPolicy(.regular)
        // Use the primary display deliberately. NSScreen.main can inherit an
        // inactive application's former display before it owns a key window.
        let screen = NSScreen.screens.first!.visibleFrame
        let window = NSWindow(contentRect: NSRect(x: screen.minX+12, y: screen.maxY-350, width: 260, height: 300),
            styleMask: [.titled], backing: .buffered, defer: false)
        window.title = "Disposable Avatar target tracking"
        window.isReleasedWhenClosed = false
        window.animationBehavior = .none
        window.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        @MainActor func makeButton() -> NSButton {
            let button = NSButton(title: "Observed guidance target", target: nil, action: nil)
            button.frame = NSRect(x: 20, y: 20, width: 200, height: 32)
            window.contentView!.addSubview(button)
            return button
        }
        var button = makeButton()
        var duplicate: NSButton?
        var cover: NSWindow?
        var applied = "initial"
        @MainActor func save() {
            let frame = window.convertToScreen(button.convert(button.bounds, to: nil))
            try? write(["pid": ProcessInfo.processInfo.processIdentifier, "windowID": window.windowNumber,
                "displayID": (window.screen?.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value ?? 0,
                "revision": applied, "nativeBounds": ["x": frame.minX, "y": frame.minY,
                    "width": frame.width, "height": frame.height]], receipt)
        }
        application.finishLaunching()
        // This component fixture must actually be visible on the executing
        // desktop. Ordering a background window alone can leave it on another
        // Space with no accessible window tree. It activates only its own app;
        // this is fixture setup, not proof of a Hermes focus action.
        window.makeKeyAndOrderFront(nil)
        application.activate(ignoringOtherApps: true)
        // Publish after AppKit has entered its loop, rather than racing the
        // registration of this new foreign window's accessibility tree.
        Timer.scheduledTimer(withTimeInterval: 0.1, repeats: false) { _ in
            MainActor.assumeIsolated { save() }
        }
        let timer = Timer.scheduledTimer(withTimeInterval: 0.02, repeats: true) { _ in
            MainActor.assumeIsolated {
                guard let command = read(commands), let revision = command["revision"] as? String,
                      revision != applied, let operation = command["operation"] as? String else { return }
                switch operation {
                case "move":
                    window.setFrameOrigin(NSPoint(x: window.frame.minX+16, y: window.frame.minY+12))
                    button.setFrameOrigin(NSPoint(x: 35, y: 25))
                case "cover":
                    let panel = NSWindow(contentRect: window.convertToScreen(button.convert(button.bounds, to: nil)).insetBy(dx: -4, dy: -4),
                        styleMask: [.borderless], backing: .buffered, defer: false)
                    panel.isReleasedWhenClosed = false
                    panel.level = .floating
                    panel.backgroundColor = .white
                    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
                    panel.orderFrontRegardless(); cover = panel
                case "uncover": cover?.close(); cover = nil
                case "replace": button.removeFromSuperview(); button = makeButton()
                case "remove": button.removeFromSuperview()
                case "duplicate":
                    let other = makeButton(); other.setFrameOrigin(NSPoint(x: 20, y: 75)); duplicate = other
                case "single": duplicate?.removeFromSuperview(); duplicate = nil
                case "hide": window.orderOut(nil)
                case "stop": application.terminate(nil)
                default: break
                }
                applied = revision; save()
            }
        }
        _ = timer
        Timer.scheduledTimer(withTimeInterval: 45, repeats: false) { _ in application.terminate(nil) }
        application.run()
    } else {
        application.setActivationPolicy(.accessory)
        application.finishLaunching()
        let fixture = Process()
        fixture.executableURL = directory.appendingPathComponent("Avatar Guidance Target Fixture.app/Contents/MacOS/guidance-target")
        fixture.arguments = ["--fixture", directory.path]
        let live = arguments[1] == "--observe-live"
        let target = AvatarGuidanceTarget()
        var ownsLiveFixture = false
        defer {
            target.clear()
            if fixture.isRunning { fixture.terminate(); fixture.waitUntilExit() }
            if ownsLiveFixture {
                try? write(["operation": "stop", "revision": UUID().uuidString], commands)
            }
        }
        do {
            try require(AXIsProcessTrusted(), "Existing native AX access required; do not grant permission in this test")
            if !live { try fixture.run() }
            let deadline = Date().addingTimeInterval(4)
            while read(receipt) == nil && Date() < deadline { spin(0.02) }
            let initial = read(receipt) ?? [:]
            let pid = initial["pid"] as? Int ?? 0, windowID = initial["windowID"] as? Int ?? 0
            if live {
                let running = NSRunningApplication(processIdentifier: pid_t(pid))
                try require(pid > 0 && windowID > 0 && running?.executableURL?.standardizedFileURL == fixture.executableURL?.standardizedFileURL,
                    "Live receipt must identify the exact running executable in this prepared fixture")
                try require(initial["revision"] as? String == "initial", "Live fixture must be fresh and unmodified")
                ownsLiveFixture = true
                // Initialize the observer before CUA brings this exact fixture
                // forward. Launching a new AppKit process afterward can switch
                // Spaces. The cue authorizes inspection, never supplies geometry.
                print("Awaiting native foreground setup for pid=\(pid), window=\(windowID)")
                fflush(stdout)
                let ready = directory.appendingPathComponent("focus-ready.json")
                let readyDeadline = Date().addingTimeInterval(30)
                while read(ready) == nil && Date() < readyDeadline { spin(0.02) }
                let cue = read(ready) ?? [:]
                try require(cue["pid"] as? Int == pid && cue["windowID"] as? Int == windowID,
                    "Foreground setup must identify this exact owned fixture")
            } else {
                try require(pid == Int(fixture.processIdentifier) && windowID > 0, "Fresh owned fixture did not produce its native window")
            }
            func visibleFixture() -> Bool {
                let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
                return rows.contains { ($0[kCGWindowNumber as String] as? Int) == windowID && ($0[kCGWindowOwnerPID as String] as? Int) == pid }
                    && NSRunningApplication(processIdentifier: pid_t(pid))?.isHidden == false
            }
            let visibleDeadline = Date().addingTimeInterval(4)
            while !visibleFixture() && Date() < visibleDeadline { spin(0.02) }
            if !visibleFixture() {
                let ownedApp = NSRunningApplication(processIdentifier: pid_t(pid))
                let ownedRows = (CGWindowListCopyWindowInfo(.optionAll, kCGNullWindowID) as? [[String: Any]] ?? [])
                    .filter { ($0[kCGWindowOwnerPID as String] as? Int) == pid }
                fputs("Owned fixture registration: running=\(String(describing: ownedApp)), hidden=\(String(describing: ownedApp?.isHidden)), rows=\(ownedRows)\n", stderr)
            }
            try require(visibleFixture(), "Owned fixture must be visible to WindowServer and registered as a running app before inspection")
            guard let displayID = initial["displayID"] as? UInt32, displayID > 0 else {
                throw Failure.assertion("Fixture has no actual window display identity")
            }
            var evidence: [[String: Any]] = []
            @MainActor func inspect() throws -> String {
                print("Inspecting fixture operation: \(read(commands)?["operation"] as? String ?? "initial")"); fflush(stdout)
                let observed = target.inspect(windowID: windowID, pid: pid, role: "AXButton", label: "Observed guidance target")
                evidence.append(observed)
                if observed["status"] as? String != "observed" {
                    var windows: CFTypeRef?
                    let result = AXUIElementCopyAttributeValue(AXUIElementCreateApplication(pid_t(pid)), kAXWindowsAttribute as CFString, &windows)
                    fputs("Owned fixture AX windows: \(result.rawValue) \(String(describing: windows))\n", stderr)
                    for node in windows as? [AXUIElement] ?? [] {
                        for name in [kAXPositionAttribute, kAXSizeAttribute, kAXTitleAttribute] {
                            var value: CFTypeRef?
                            let result = AXUIElementCopyAttributeValue(node, name as CFString, &value)
                            fputs("\(name): \(result.rawValue) \(String(describing: value))\n", stderr)
                        }
                    }
                    let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
                    fputs("Owned WindowServer row: \(rows.filter { ($0[kCGWindowNumber as String] as? Int) == windowID })\n", stderr)
                    if let index = rows.firstIndex(where: { ($0[kCGWindowNumber as String] as? Int) == windowID }) {
                        let native = initial["nativeBounds"] as! [String: Double]
                        let rect = CGRect(x: native["x"]!, y: NSScreen.screens.first!.frame.maxY-native["y"]!-native["height"]!, width: native["width"]!, height: native["height"]!)
                        let overlaps = rows.prefix(index).filter { row in
                            guard let raw = row[kCGWindowBounds as String] as? [String: Any], let frame = CGRect(dictionaryRepresentation: raw as CFDictionary) else { return false }
                            return frame.intersects(rect)
                        }.map { row in row.filter { [kCGWindowNumber as String, kCGWindowOwnerPID as String, kCGWindowLayer as String, kCGWindowBounds as String, kCGWindowAlpha as String].contains($0.key) } }
                        fputs("Intersecting foreground windows: \(overlaps)\n", stderr)
                    }
                }
                try require(observed["status"] as? String == "observed", "Native target inspection failed: \(observed)")
                return observed["targetID"] as! String
            }
            @MainActor func command(_ operation: String) throws -> [String: Any] {
                let revision = UUID().uuidString
                try write(["operation": operation, "revision": revision], commands)
                let end = Date().addingTimeInterval(2)
                while read(receipt)?["revision"] as? String != revision && Date() < end { spin(0.01) }
                let state = read(receipt) ?? [:]
                try require(state["revision"] as? String == revision, "Fixture did not apply its own \(operation)")
                spin(0.08)
                return state
            }
            @MainActor func present(_ id: String) throws {
                try require(target.present(targetID: id, windowID: windowID, displayID: displayID, point: true, highlight: true), "Fresh target could not be presented")
                spin(0.12); target.update()
                try require(target.status == "active" && target.markerDrawn, "Native marker was not actually drawn")
            }
            @MainActor func retired(_ message: String) throws {
                target.update()
                try require(target.status == "reobserve_required" && target.point == nil && !target.markerDrawn && target.targetID == nil, message)
            }
            let first = try inspect(); try present(first)
            let previousPoint = target.point!
            let moved = try command("move"); target.update()
            let frame = moved["nativeBounds"] as! [String: Double]
            let expected = NSPoint(x: frame["x"]!+frame["width"]!/2, y: frame["y"]!+frame["height"]!/2)
            try require(target.point != previousPoint && target.point.map { hypot($0.x-expected.x, $0.y-expected.y) < 1 } == true,
                "Marker must follow the actual moved element/window, not retained capture coordinates")
            try require(target.targetID == first, "Ordinary movement must retain semantic identity")
            _ = try command("cover"); try retired("Occluded target must hide before it can point to another window")
            _ = try command("uncover"); let uncovered = try inspect(); try present(uncovered)
            _ = try command("replace"); try retired("Same-label replacement cannot inherit the old retained AX target")
            let replacement = try inspect(); try require(replacement != uncovered, "Replacement needs a fresh observation identity")
            try present(replacement)
            _ = try command("remove"); try retired("Detached element must retire its marker, not retain stale bounds")
            _ = try command("replace"); _ = try command("duplicate")
            let ambiguous = target.inspect(windowID: windowID, pid: pid, role: "AXButton", label: "Observed guidance target")
            try require(ambiguous["code"] as? String == "ambiguous_element" && target.point == nil && target.targetID == nil,
                "Ambiguous semantic controls must not select the first match")
            _ = try command("single"); try present(inspect())
            _ = try command("hide"); try retired("Hidden window must retire its marker")
            let unavailable = target.inspect(windowID: windowID, pid: pid, role: "AXButton", label: "Observed guidance target")
            try require(unavailable["code"] as? String == "window_unavailable", "Hidden window cannot issue a fresh target")
            let result: [String: Any] = ["ok": true, "productionQualified": false,
                "scope": "Actual native AX target/marker owner, not Hermes/Fabric/VRM guidance",
                "checks": ["drawn-marker", "window-and-element-movement", "occlusion", "same-label-replacement", "removal", "ambiguity", "hidden-window"],
                "observations": evidence]
            print(String(data: try JSONSerialization.data(withJSONObject: result, options: [.sortedKeys]), encoding: .utf8)!)
        } catch { fputs("Native target failure: \(error)\n", stderr); exitStatus = 1 }
    }
}
exit(exitStatus)
