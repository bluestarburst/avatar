import AppKit
import ApplicationServices

/// A native AX reference, never a guessed rectangle or a CUA SOM index. This
/// owner reads geometry and draws; Hermes/CUA alone still performs OS input.
@MainActor
final class AvatarGuidanceTarget {
    private struct Display: Equatable {
        let id: UInt32; let frame: NSRect; let scale: CGFloat
    }
    private func displays() -> [Display] {
        NSScreen.screens.map { Display(id: ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value ?? 0,
            frame: $0.frame, scale: $0.backingScaleFactor) }
    }
    // Only the borrowed transparent Avatar panel is excluded. Other windows
    // belonging to this application can genuinely cover the selected control.
    var presentationWindowID: Int?
    private struct Selection {
        let id: String; let windowID: Int; let pid: Int
        let window: AXUIElement; let element: AXUIElement
        let role: String; let label: String
        let displays: [Display]
    }
    private var selection: Selection?
    private var marker: NSPanel?
    private(set) var point: NSPoint?
    private(set) var status = "idle"
    private(set) var targetID: String?
    private(set) var markerDrawn = false
    private var wantsPoint = false
    private var wantsMarker = false

    private func attribute(_ node: AXUIElement, _ name: String) -> CFTypeRef? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(node, name as CFString, &value) == .success else { return nil }
        return value
    }
    private func children(_ node: AXUIElement, _ name: String = kAXChildrenAttribute) -> [AXUIElement] {
        attribute(node, name) as? [AXUIElement] ?? []
    }
    private func label(_ node: AXUIElement) -> String {
        (attribute(node, kAXTitleAttribute) as? String).flatMap { $0.isEmpty ? nil : $0 }
            ?? (attribute(node, kAXDescriptionAttribute) as? String) ?? ""
    }
    private func bounds(_ node: AXUIElement) -> CGRect? {
        guard let p = attribute(node, kAXPositionAttribute), CFGetTypeID(p) == AXValueGetTypeID(),
              let s = attribute(node, kAXSizeAttribute), CFGetTypeID(s) == AXValueGetTypeID() else { return nil }
        var position = CGPoint.zero; var size = CGSize.zero
        guard AXValueGetValue(unsafeDowncast(p, to: AXValue.self), .cgPoint, &position),
              AXValueGetValue(unsafeDowncast(s, to: AXValue.self), .cgSize, &size),
              [position.x, position.y, size.width, size.height].allSatisfy({ $0.isFinite }),
              size.width > 0, size.height > 0 else { return nil }
        return CGRect(origin: position, size: size)
    }
    private func windowValues() -> [[String: Any]] {
        CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    }
    private func windowBounds(_ value: [String: Any]) -> CGRect? {
        guard let object = value[kCGWindowBounds as String] as? [String: Any] else { return nil }
        return CGRect(dictionaryRepresentation: object as CFDictionary)
    }
    private func sameFrame(_ a: CGRect, _ b: CGRect) -> Bool {
        abs(a.minX-b.minX) <= 1 && abs(a.minY-b.minY) <= 1 && abs(a.width-b.width) <= 1 && abs(a.height-b.height) <= 1
    }
    private func occlusionBounds(_ row: [String: Any]) -> CGRect? {
        guard let frame = windowBounds(row) else { return nil }
        // Dock's layer-20 backing surface can span the entire display. Its
        // actual AX list is the visible Dock, rather than a full-screen cover.
        // Resolve only that known system backing window; menus, other Dock
        // windows and unavailable/ambiguous AX geometry retain their CG bounds.
        guard row[kCGWindowLayer as String] as? Int == 20,
              let pid = row[kCGWindowOwnerPID as String] as? Int,
              NSRunningApplication(processIdentifier: pid_t(pid))?.bundleIdentifier == "com.apple.dock",
              row[kCGWindowName as String] as? String == "Dock" else { return frame }
        let top = NSScreen.screens.first?.frame.maxY ?? 0
        guard NSScreen.screens.contains(where: {
            sameFrame(frame, CGRect(x: $0.frame.minX, y: top-$0.frame.maxY, width: $0.frame.width, height: $0.frame.height))
        }) else { return frame }
        let dock = AXUIElementCreateApplication(pid_t(pid))
        AXUIElementSetMessagingTimeout(dock, 0.05)
        let lists = children(dock).filter { attribute($0, kAXRoleAttribute) as? String == kAXListRole }
        guard lists.count == 1, let visible = bounds(lists[0]), frame.contains(visible),
              !sameFrame(visible, frame) else { return frame }
        return visible
    }

    /// Resolve exactly one semantic element in one currently visible native
    /// window. No permission prompt, fuzzy match, first-match or input fallback.
    func inspect(windowID: Int, pid: Int, role: String, label: String) -> [String: Any] {
        clear()
        guard AXIsProcessTrusted() else { return ["status": "unsupported", "code": "accessibility_unavailable"] }
        guard windowID > 0, pid > 0, role.hasPrefix("AX"), role.utf8.count <= 64,
              !label.isEmpty, label.utf8.count <= 256,
              pid != ProcessInfo.processInfo.processIdentifier else { return ["status": "rejected", "code": "invalid_target"] }
        let values = windowValues()
        guard let row = values.first(where: { ($0[kCGWindowNumber as String] as? Int) == windowID && ($0[kCGWindowOwnerPID as String] as? Int) == pid }),
              let frame = windowBounds(row), (row[kCGWindowLayer as String] as? Int) == 0,
              let app = NSRunningApplication(processIdentifier: pid_t(pid)), !app.isHidden else { return ["status": "rejected", "code": "window_unavailable"] }
        let application = AXUIElementCreateApplication(pid_t(pid))
        AXUIElementSetMessagingTimeout(application, 0.05)
        let matches = children(application, kAXWindowsAttribute).filter { bounds($0).map { sameFrame($0, frame) } == true }
        guard matches.count == 1 else { return ["status": "rejected", "code": "ambiguous_window"] }
        let window = matches[0]
        var pending = [(window, 0)]; var found: [AXUIElement] = []; var count = 0
        let deadline = ProcessInfo.processInfo.systemUptime + 0.2
        while let (node, depth) = pending.popLast() {
            count += 1
            guard count <= 512, ProcessInfo.processInfo.systemUptime <= deadline else { return ["status": "unsupported", "code": "target_tree_limit"] }
            if attribute(node, kAXRoleAttribute) as? String == role && self.label(node) == label { found.append(node) }
            if found.count > 1 { return ["status": "rejected", "code": "ambiguous_element"] }
            let descendants = children(node)
            guard descendants.count <= 256, depth < 12 || descendants.isEmpty else { return ["status": "unsupported", "code": "target_tree_limit"] }
            pending.append(contentsOf: descendants.map { ($0, depth+1) })
        }
        guard let element = found.first, found.count == 1 else { return ["status": "rejected", "code": "element_unavailable"] }
        let selected = Selection(id: UUID().uuidString, windowID: windowID, pid: pid, window: window,
            element: element, role: role, label: label, displays: displays())
        guard let rectangle = resolve(selected) else { return ["status": "rejected", "code": "target_not_visible"] }
        selection = selected; targetID = selected.id; status = "observed"
        return ["status": "observed", "targetID": selected.id, "windowID": windowID, "pid": pid,
            "coordinateSpace": "global-screen-points", "bounds": ["x": rectangle.minX, "y": rectangle.minY, "width": rectangle.width, "height": rectangle.height]]
    }

    /// Keep the exact AX reference, role and label; a new similarly named node
    /// never inherits the old observation. Refuse clipped or occluded controls.
    private func resolve(_ selected: Selection) -> CGRect? {
        guard AXIsProcessTrusted(), selected.displays == displays(),
              let app = NSRunningApplication(processIdentifier: pid_t(selected.pid)), !app.isHidden,
              attribute(selected.element, kAXRoleAttribute) as? String == selected.role,
              label(selected.element) == selected.label,
              let rectangle = bounds(selected.element) else { return nil }
        let values = windowValues()
        guard let index = values.firstIndex(where: { ($0[kCGWindowNumber as String] as? Int) == selected.windowID && ($0[kCGWindowOwnerPID as String] as? Int) == selected.pid }),
              let frame = windowBounds(values[index]), let axFrame = bounds(selected.window),
              sameFrame(frame, axFrame), frame.contains(rectangle) else { return nil }
        var node = selected.element; var reached = false
        let deadline = ProcessInfo.processInfo.systemUptime + 0.1
        for _ in 0..<16 {
            if CFEqual(node, selected.window) { reached = true; break }
            guard ProcessInfo.processInfo.systemUptime <= deadline,
                  let value = attribute(node, kAXParentAttribute), CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
            let parent = unsafeDowncast(value, to: AXUIElement.self)
            let siblings = children(parent)
            guard siblings.count <= 256, siblings.contains(where: { CFEqual($0, node) }) else { return nil }
            if attribute(parent, kAXRoleAttribute) as? String == kAXScrollAreaRole,
               let clip = bounds(parent), !clip.contains(rectangle) { return nil }
            node = parent
        }
        guard reached else { return nil }
        for row in values.prefix(index) {
            // Our click-through panels do not obscure input. Other visible
            // windows do, including menus and windows of the same target app.
            let windowID = row[kCGWindowNumber as String] as? Int
            if windowID == presentationWindowID || windowID == marker?.windowNumber { continue }
            if (row[kCGWindowAlpha as String] as? Double ?? 1) <= 0 { continue }
            if let front = occlusionBounds(row), front.intersects(rectangle) { return nil }
        }
        let top = NSScreen.screens.first?.frame.maxY ?? 0
        let native = CGRect(x: rectangle.minX, y: top-rectangle.maxY, width: rectangle.width, height: rectangle.height)
        guard NSScreen.screens.contains(where: { $0.frame.contains(native) }) else { return nil }
        return rectangle
    }

    func canPresent(targetID: String, windowID: Int, displayID: UInt32) -> Bool {
        guard let selection, selection.id == targetID, selection.windowID == windowID else { return false }
        guard let rectangle = resolve(selection) else { return false }
        let top = NSScreen.screens.first?.frame.maxY ?? 0
        let native = CGRect(x: rectangle.minX, y: top-rectangle.maxY, width: rectangle.width, height: rectangle.height)
        return displays().contains { $0.id == displayID && $0.frame.contains(native) }
    }
    func present(targetID: String, windowID: Int, displayID: UInt32, point: Bool, highlight: Bool) -> Bool {
        guard canPresent(targetID: targetID, windowID: windowID, displayID: displayID) else { clear(); return false }
        wantsPoint = point; wantsMarker = highlight; status = "accepted"
        update()
        return status == "active"
    }
    func update() {
        guard wantsPoint || wantsMarker else { return }
        guard let selection, let rectangle = resolve(selection) else {
            clear(); status = "reobserve_required"; return
        }
        let top = NSScreen.screens.first?.frame.maxY ?? 0
        point = wantsPoint ? NSPoint(x: rectangle.midX, y: top-rectangle.midY) : nil
        if wantsMarker {
            if marker == nil {
                let panel = NSPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
                // Retirement must remove the marker immediately. AppKit's default
                // fade can leave a just-closed marker covering the next observation.
                panel.animationBehavior = .none
                panel.isReleasedWhenClosed = false; panel.isOpaque = false; panel.backgroundColor = .clear
                panel.hasShadow = false; panel.hidesOnDeactivate = false; panel.ignoresMouseEvents = true
                panel.level = .floating; panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
                let view = AvatarGuidanceMarkerView()
                view.didDraw = { [weak self] in
                    guard let self, self.wantsMarker, self.selection != nil,
                          self.marker?.isVisible == true else { return }
                    self.markerDrawn = true
                }
                panel.contentView = view; marker = panel
            }
            let next = NSRect(x: rectangle.minX-5, y: top-rectangle.maxY-5, width: rectangle.width+10, height: rectangle.height+10)
            if marker?.frame != next || marker?.isVisible != true {
                markerDrawn = false; marker?.setFrame(next, display: true)
                marker?.contentView?.needsDisplay = true; marker?.orderFrontRegardless()
            }
        } else { marker?.orderOut(nil); markerDrawn = false }
        // Native drawing state only; this does not prove the VRM's next frame.
        status = "active"
    }
    func clear() {
        // Keep ownership of the hidden click-through panel. WindowServer can
        // briefly retain an ordered-out surface; forgetting its identity would
        // misclassify our own retiring marker as an unrelated foreground cover.
        marker?.orderOut(nil)
        selection = nil; targetID = nil; point = nil; markerDrawn = false; wantsPoint = false; wantsMarker = false; status = "idle"
    }
}

@MainActor
private final class AvatarGuidanceMarkerView: NSView {
    var didDraw: (() -> Void)?
    override var isOpaque: Bool { false }
    override func draw(_ dirtyRect: NSRect) {
        let outline = NSBezierPath(roundedRect: bounds.insetBy(dx: 3, dy: 3), xRadius: 7, yRadius: 7)
        NSColor.systemPurple.withAlphaComponent(0.08).setFill(); outline.fill()
        NSColor.systemPurple.setStroke(); outline.lineWidth = 2; outline.stroke()
        didDraw?()
    }
}
