import AppKit
import CoreGraphics
import WebKit

struct AvatarGeometry: Decodable {
    let seatX:Double;let seatY:Double;let feetY:Double;let hit:AvatarHitRegion
    let placement:Int?;let supportReady:Bool?
    func supports(_ kind:Int)->Bool { (placement == nil || placement == kind) && supportReady != false }
    var valid:Bool { [seatX,seatY,feetY,hit.x,hit.y,hit.width,hit.height].allSatisfy { $0.isFinite && $0>=0 && $0<=16384 } && hit.width>0 && hit.height>0 }
}
struct AvatarHitRegion: Decodable, Sendable { let x: Double; let y: Double; let width: Double; let height: Double }

/// Eligibility of a support edge in the native front-to-back window list.
/// A screen-sized window behind the target does not obscure that edge.
struct AvatarWindowSupport {
    typealias Window = (id:Int,rect:NSRect,dock:Bool)
    static func fullScreen(_ windows:[Window],on screen:NSRect)->Bool {
        guard let front=windows.first(where:{!$0.dock && $0.rect.intersects(screen)}) else{return false}
        let rect=front.rect
        return abs(rect.minX-screen.minX)<2 && abs(rect.minY-screen.minY)<2 && rect.width>=screen.width-2 && rect.height>=screen.height-2
    }
    static func visibleTarget(_ id:Int,fraction:Double,windows:[Window]) -> Window? {
        guard let index=windows.firstIndex(where:{$0.id==id}) else{return nil}
        let target=windows[index]
        let contact=NSPoint(x:target.rect.minX+fraction*target.rect.width,y:target.rect.maxY+1)
        guard !windows.prefix(index).contains(where:{!$0.dock && $0.rect.contains(contact)}) else{return nil}
        return target
    }
}

/// Reveal policy is independent of the panel so desktop and reduced-motion transitions stay immediate.
struct AvatarSpaceReveal {
    static func alpha(elapsed:TimeInterval,fullScreen:Bool,reducedMotion:Bool)->Double {
        guard fullScreen && !reducedMotion else{return 1}
        let t=max(0,min(1,(elapsed-0.18)/0.32))
        return t*t*(3-2*t)
    }
}

/// Ease only a changed local contact. A moving supporting window remains unsmoothed.
struct AvatarSupportAnchor {
    private var from=NSPoint.zero
    private var target=NSPoint.zero
    private var started:TimeInterval=0
    mutating func reset(from:NSPoint,to:NSPoint,at time:TimeInterval){self.from=from;target=to;started=time}
    mutating func retarget(_ point:NSPoint,at time:TimeInterval){
        guard hypot(point.x-target.x,point.y-target.y)>=0.1 else{return}
        from=value(at:time);target=point;started=time
    }
    func value(at time:TimeInterval,reducedMotion:Bool=false)->NSPoint {
        if reducedMotion{return target}
        let t=max(0,min(1,(time-started)/0.18)),blend=t*t*(3-2*t)
        return NSPoint(x:from.x+(target.x-from.x)*blend,y:from.y+(target.y-from.y)*blend)
    }
}

@MainActor
private final class AvatarOverlayPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
    // Seats deliberately extend below an edge; AppKit must not relocate the panel.
    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }
}

/// Owns one dedicated panel and temporarily borrows the EXISTING shell contentView.
/// No second WebView, React root, host, transport, session or AX permission request.
@MainActor
final class AvatarOverlayController {
    private let sourceWindow: NSWindow
    private let sourceContent: NSView
    private let sourceWasVisible: Bool
    private let sourceWasKey: Bool
    private let panel: AvatarOverlayPanel
    private var spaceObserver: NSObjectProtocol?
    private var pointerTimer: Timer?
    private var regions: [NSRect] = []
    private var disposed = false
    private var geometry: AvatarGeometry?
    private var eventMonitor: Any?
    private var globalClickMonitor: Any?
    private var trackingTimer: Timer?
    private weak var presentationWebView: WKWebView?
    private var scenePending=false
    private var sceneRevision=0
    private var sceneOrigin:NSPoint?
    private var sceneBounds:NSRect?
    private var sceneDragging=false
    private var dragging = false
    private var dragStarted = false
    private var dragOrigin = NSPoint.zero
    private var dragClickCount=1
    private var anchoredHit:AvatarHitRegion?
    private(set) var avatarClickCount:UInt32=0
    private(set) var avatarDoubleClickCount:UInt32=0
    private(set) var avatarSingleClickCount:UInt32=0
    private var singleClickTimer:Timer?
    var presentationOrigin:NSPoint {panel.frame.origin}
    var presentationDragging:Bool {dragging && dragStarted}
    private(set) var contextClickCount:UInt32=0
    private(set) var contextClickPoint=NSPoint.zero
    private(set) var pointerClickCount:UInt32=0
    private(set) var pointerClickPoint=NSPoint.zero
    private var lastMouse = NSPoint.zero
    private var placementMode = 0 // auto=0, Dock=1, display bottom=2, free=3
    private var targetID: Int?
    private var supportFrame:NSRect?
    private var fraction = 0.5
    private var supportAnchor=AvatarSupportAnchor()
    private var anchorKind:Int?
    private var seatKind = 0 // free=0, window=1, Dock=2, display=3
    private var previousSpaceChange = false
    private var transitionStarted:TimeInterval?
    private(set) var spaceTransitionCount:UInt32=0
    private var lastGeometryQuery:TimeInterval=0
    private var debugEnabled=false
    private let debugOutlines=AvatarGeometryDebug()
    private var guidancePlacementFence = AvatarGuidancePlacementFence()
    private var guidanceObservation: AvatarGuidanceObservation?
    private var guidanceMove: (from: NSPoint, to: NSPoint, started: TimeInterval)?
    private let guidanceTarget = AvatarGuidanceTarget()
    private var humanDesktopControl = false
    private var guidanceNeedsObservation = false

    /// Hermes owns the lease. This only retires presentation of the old screen.
    func setHumanDesktopControl(_ held: Bool) {
        guard held != humanDesktopControl else { return }
        humanDesktopControl = held
        guidanceNeedsObservation = true
        guidanceObservation = nil
        guidanceMove = nil
        guidanceTarget.clear()
    }

    func observeGuidanceExecution(_ event: AvatarGuidanceExecution) -> Bool {
        let ownsMovement = guidancePlacementFence.runID == event.runID
        let admitted = guidancePlacementFence.observeExecution(event)
        if admitted && event.phase == "ended" && ownsMovement { guidanceMove = nil; guidanceTarget.clear() }
        return admitted
    }

    func inspectGuidanceElement(_ request: [String: Any]) -> [String: Any] {
        guard !humanDesktopControl else { return ["status": "rejected", "code": "human_has_control"] }
        guard ProcessInfo.processInfo.environment["ASSISTANT_AVATAR_GUIDANCE_VERSION"] == "1" else { return ["status": "rejected", "code": "unqualified"] }
        guard Set(request.keys) == Set(["windowID", "pid", "role", "label"]),
              let windowID = request["windowID"] as? Int, let pid = request["pid"] as? Int,
              let role = request["role"] as? String, let label = request["label"] as? String,
              !disposed, panel.isVisible else { return ["status": "rejected", "code": "invalid_target"] }
        let observation = inspectPlacementTargets()
        guard observation.supports.contains(where: { $0.windowID == windowID && $0.pid == pid && $0.kind == "window" }) else { return ["status": "rejected", "code": "window_unavailable"] }
        guidanceTarget.presentationWindowID = panel.windowNumber
        var result = guidanceTarget.inspect(windowID: windowID, pid: pid, role: role, label: label)
        result["schemaVersion"] = 1; result["ownerEpoch"] = observation.ownerEpoch
        result["observationID"] = observation.observationID; result["observedAt"] = observation.observedAt
        if let bounds = result["bounds"] as? [String: Double], let x = bounds["x"], let y = bounds["y"],
           let width = bounds["width"], let height = bounds["height"] {
            let rectangle = CGRect(x: x, y: y, width: width, height: height)
            if let display = observation.displays.first(where: { CGRect(x: $0.x, y: $0.y, width: $0.width, height: $0.height).contains(rectangle) }) {
                result["displayID"] = display.id
            } else { guidanceTarget.clear(); return ["status": "rejected", "code": "target_spans_displays"] }
        }
        return result
    }
    var guidancePointInContent: NSPoint? {
        guard !humanDesktopControl, let point = guidanceTarget.point, panel.isVisible, !disposed else { return nil }
        let local = sourceContent.convert(panel.convertPoint(fromScreen: point), from: nil)
        return NSPoint(x: local.x, y: sourceContent.isFlipped ? local.y : sourceContent.bounds.height-local.y)
    }
    var guidanceState: [String: Any] {
        var result: [String: Any] = ["schemaVersion": 1, "ownerEpoch": guidancePlacementFence.ownerEpoch,
            "status": humanDesktopControl ? "human_control" : (guidanceNeedsObservation && guidancePlacementFence.runID != nil ? "reobserve_required" : guidanceTarget.status), "markerDrawn": guidanceTarget.markerDrawn]
        result["runID"] = guidancePlacementFence.runID; result["commandID"] = guidancePlacementFence.commandID
        if !humanDesktopControl && !guidanceNeedsObservation { result["instruction"] = guidancePlacementFence.instruction }
        result["targetID"] = guidanceTarget.targetID
        if let point = guidancePointInContent { result["point"] = ["x": point.x, "y": point.y] }
        return result
    }

    /// Bounded native geometry observations; no screenshots, titles, AX, or tool catalog.
    func inspectPlacementTargets() -> AvatarGuidanceObservation {
        let values = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        let dockPID = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.dock").first?.processIdentifier
        let windows = decodeWindowBounds(values, dockPID: Int(dockPID ?? -1))
        let primaryTop = NSScreen.screens.first?.frame.maxY ?? 0
        let displays: [AvatarGuidanceDisplay] = NSScreen.screens.compactMap { screen in
            guard let id = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber else { return nil }
            return AvatarGuidanceDisplay(id: id.uint32Value, x: screen.frame.minX, y: primaryTop-screen.frame.maxY,
                width: screen.frame.width, height: screen.frame.height, scale: screen.backingScaleFactor)
        }
        var supports: [AvatarGuidanceSupport] = []
        for window in windows {
            guard AvatarWindowSupport.visibleTarget(window.id, fraction: 0.5, windows: windows) != nil,
                  let pid = values.first(where: { ($0[kCGWindowNumber as String] as? Int) == window.id })?[kCGWindowOwnerPID as String] as? Int else { continue }
            for display in displays {
                let rect = NSRect(x: display.x, y: primaryTop-display.y-display.height, width: display.width, height: display.height)
                if !window.rect.intersects(rect) { continue }
                supports.append(AvatarGuidanceSupport(windowID: window.id, pid: pid, displayID: display.id,
                    kind: window.dock ? "dock" : "window", x: window.rect.minX, y: primaryTop-window.rect.maxY,
                    width: window.rect.width, height: window.rect.height))
            }
        }
        let observation = AvatarGuidanceObservation(ownerEpoch: guidancePlacementFence.ownerEpoch, observationID: UUID().uuidString,
            observedAt: Date().timeIntervalSince1970, displays: displays, supports: supports, manualOverride: guidancePlacementFence.manualOverride)
        guidanceObservation = observation
        return observation
    }

    /// Presentation-only placement. MCP/adapter admission remains disabled until qualification.
    func guidePlacement(_ command: AvatarGuidancePlacementCommand) -> [String: Any] {
        func reply(_ status: String, _ code: String? = nil) -> [String: Any] {
            var result: [String: Any] = ["schemaVersion": 1, "commandID": command.commandID, "runID": command.runID,
                "deviceID": command.deviceID, "status": status, "placement": seatKind]
            if let code { result["code"] = code }; return result
        }
        guard ProcessInfo.processInfo.environment["ASSISTANT_AVATAR_GUIDANCE_VERSION"] == "1" else { return reply("rejected", "unqualified") }
        if command.operation == "clear" {
            if let error = guidancePlacementFence.admit(command, observation: nil, now: Date().timeIntervalSince1970) { return reply(error == "duplicate" ? "cleared" : "rejected", error) }
            guidanceMove = nil; guidanceTarget.clear(); return reply("cleared")
        }
        guard !humanDesktopControl else { return reply("rejected", "human_has_control") }
        guard !disposed, panel.isVisible, let geometry else { return reply("rejected", "avatar_unavailable") }
        guard let observation = guidanceObservation, let display = observation.displays.first(where: { $0.id == command.displayID }),
              let screen = NSScreen.screens.first(where: { ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value == display.id }) else { return reply("rejected", "stale_observation") }
        // Display changes invalidate the observation; backing pixels never scale logical points twice.
        let primaryTop = NSScreen.screens.first?.frame.maxY ?? 0
        guard screen.frame.minX == display.x, primaryTop-screen.frame.maxY == display.y,
              screen.frame.width == display.width, screen.frame.height == display.height,
              screen.backingScaleFactor == display.scale else { return reply("rejected", "stale_display") }
        if ["move", "attach"].contains(command.operation),
           geometry.hit.width > screen.visibleFrame.width || geometry.hit.height > screen.visibleFrame.height { return reply("rejected", "avatar_too_large") }
        var support: (id: Int, rect: NSRect, dock: Bool)?
        if command.operation == "attach", let id = command.windowID, let fraction = command.fraction {
            let windows = windowBounds()
            guard let target = AvatarWindowSupport.visibleTarget(id, fraction: fraction, windows: windows),
                  let observed = observation.supports.first(where: { $0.windowID == id && $0.displayID == command.displayID }),
                  let values = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]],
                  values.contains(where: { ($0[kCGWindowNumber as String] as? Int) == id && ($0[kCGWindowOwnerPID as String] as? Int) == observed.pid }),
                  target.rect.intersects(screen.frame), !target.dock || isBottomDock(target.rect, on: screen) else { return reply("rejected", "support_unavailable") }
            support = target
        }
        if ["highlight", "point"].contains(command.operation) {
            guard let id = command.windowID, let targetID = command.targetID,
                  observation.supports.contains(where: { $0.windowID == id && $0.displayID == command.displayID }),
                  guidanceTarget.canPresent(targetID: targetID, windowID: id, displayID: command.displayID) else { return reply("rejected", "reobserve_required") }
        }
        if let error = guidancePlacementFence.admit(command, observation: observation, now: Date().timeIntervalSince1970) {
            return reply(error == "duplicate" ? "accepted" : "rejected", error)
        }
        guidanceNeedsObservation = false
        if command.operation == "release_manual" { return reply("accepted") }
        if ["highlight", "point"].contains(command.operation), let id = command.windowID, let targetID = command.targetID {
            guard guidanceTarget.present(targetID: targetID, windowID: id, displayID: command.displayID, point: command.operation == "point", highlight: true) else { return reply("rejected", "reobserve_required") }
            // Acceptance is distinct from AppKit drawing and the VRM frame.
            return reply("accepted")
        }
        if let target = support, let fraction = command.fraction {
            guidanceMove = nil; placementMode = 0; targetID = target.id; seatKind = target.dock ? 2 : 1; self.fraction = fraction
            place(x: target.rect.minX+fraction*target.rect.width, top: target.rect.maxY, surface: target.rect, on: screen)
            // The pose transition is not a rendered acknowledgement.
            return reply("accepted")
        }
        if command.operation == "move", let x = command.x, let y = command.y {
            targetID = nil; seatKind = 0; anchorKind = nil; placementMode = 3; supportFrame = nil
            let targetX = screen.frame.minX+x-geometry.hit.x-geometry.hit.width/2
            let targetY = screen.frame.maxY-y-(sourceContent.bounds.height-geometry.hit.y-geometry.hit.height/2)
            let origin = NSPoint(x: max(screen.visibleFrame.minX-geometry.hit.x, min(targetX, screen.visibleFrame.maxX-geometry.hit.x-geometry.hit.width)),
                y: max(screen.visibleFrame.minY-(sourceContent.bounds.height-geometry.hit.y-geometry.hit.height), min(targetY, screen.visibleFrame.maxY-(sourceContent.bounds.height-geometry.hit.y))))
            guidanceMove = (panel.frame.origin, origin, ProcessInfo.processInfo.systemUptime)
            return reply("accepted")
        }
        return reply("rejected", "unsupported_operation")
    }

    init?(sourceWindow: NSWindow) {
        guard let content = sourceWindow.contentView else { return nil }
        self.sourceWindow = sourceWindow
        sourceContent = content
        func webView(_ node:NSView)->WKWebView? {if let view=node as? WKWebView{return view};return node.subviews.lazy.compactMap{webView($0)}.first}
        presentationWebView=webView(content)
        sourceWasVisible = sourceWindow.isVisible
        sourceWasKey = sourceWindow.isKeyWindow
        panel = AvatarOverlayPanel(
            contentRect: sourceWindow.contentRect(forFrameRect: sourceWindow.frame),
            styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        // Preserve the source surface name for window accessibility and targeting.
        panel.title = sourceWindow.title
        panel.isReleasedWhenClosed = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.hidesOnDeactivate = false
        panel.becomesKeyOnlyIfNeeded = true
        panel.level = .floating
        // Follow the active Space explicitly. Automatic all-Space cloning can expose an
        // opaque frame in the destination before activeSpaceDidChange is delivered.
        panel.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        panel.animationBehavior = .none
        panel.ignoresMouseEvents = true
        // Strong references retain original owner and content until explicit restore.
        // Tauri continues to own the same main WebView and backend registration.
        sourceWindow.contentView = NSView(frame: content.frame)
        panel.contentView = content
        if let screen=sourceWindow.screen ?? NSScreen.main {panel.setFrameOrigin(NSPoint(x:screen.visibleFrame.minX+40,y:screen.visibleFrame.minY+40))}
        sourceWindow.orderOut(nil)
        spaceObserver=NSWorkspace.shared.notificationCenter.addObserver(forName:NSWorkspace.activeSpaceDidChangeNotification,object:nil,queue:.main) { [weak self] _ in
            MainActor.assumeIsolated {self?.spaceDidChange()}
        }
        installTracking()
    }
    private func spaceDidChange(){
        guard !disposed else{return}
        spaceTransitionCount &+= 1;previousSpaceChange=true
        guard panel.isVisible else{return}
        let windows=windowBounds()
        let enteringFullScreen=currentScreen.map{fullScreen(windows,$0)} ?? false
        let reduced=NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        transitionStarted=enteringFullScreen && !reduced ? ProcessInfo.processInfo.systemUptime : nil
        // Establish destination visibility before ordering/moving the same panel there.
        panel.alphaValue=AvatarSpaceReveal.alpha(elapsed:0,fullScreen:enteringFullScreen,reducedMotion:reduced)
        debugOutlines.hide()
        if seatKind>0 {attachSupport(windows:windows)}
        previousSpaceChange=false
        panel.orderFrontRegardless()
    }
    private func installTracking() {
        eventMonitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .leftMouseDragged, .leftMouseUp, .rightMouseDown]) { [weak self] event in
            let consume:Bool = MainActor.assumeIsolated {
                guard let self, !self.disposed else { return false }
                if event.type == .leftMouseDown || event.type == .rightMouseDown {self.recordPointerClick()}
                if event.type == .rightMouseDown, event.window === self.panel, let geometry=self.geometry {
                    let local=self.sourceContent.convert(event.locationInWindow,from:nil)
                    if self.localRect(geometry.hit).contains(local) && !self.regions.dropLast().contains(where:{$0.contains(local)}) {
                        self.contextClickPoint=NSPoint(x:local.x,y:self.sourceContent.isFlipped ? local.y : self.sourceContent.bounds.height-local.y)
                        self.contextClickCount &+= 1;self.panel.makeKey();return true
                    }
                }
                if event.type == .leftMouseDown, event.window === self.panel, let geometry = self.geometry {
                    let local = self.sourceContent.convert(event.locationInWindow, from: nil)
                    let rect = self.localRect(geometry.hit)
                    // Frontend UI regions precede the final avatar hit region. Let the WebView handle input/bubbles.
                    if rect.contains(local) && !self.regions.dropLast().contains(where:{$0.contains(local)}) {
                        if event.clickCount%2==0 {self.singleClickTimer?.invalidate();self.singleClickTimer=nil}
                        self.dragClickCount=event.clickCount;self.dragging=true;self.dragStarted=false;self.dragOrigin=NSEvent.mouseLocation;self.lastMouse=self.dragOrigin;return true
                    }
                }
                if self.dragging && event.type == .leftMouseUp { self.finishDrag(); return true }
                if self.dragging && event.type == .leftMouseDragged { return true }
                return false
            }
            return consume ? nil : event
        }
        // Public mouse events in other apps dismiss scene-local menus; no keyboard monitor or grant request.
        globalClickMonitor=NSEvent.addGlobalMonitorForEvents(matching:[.leftMouseDown,.rightMouseDown]) { [weak self] _ in
            MainActor.assumeIsolated {self?.recordPointerClick()}
        }
        // Common modes keep following while AppKit is tracking a drag or a menu.
        let timer = Timer(timeInterval: 1.0/60.0, repeats: true) { [weak self] _ in MainActor.assumeIsolated { self?.trackPlacement() } }
        timer.tolerance=0.001
        RunLoop.main.add(timer,forMode:.common)
        trackingTimer=timer
    }
    private func recordPointerClick() {
        guard !disposed else{return};pointerClickPoint=cursorInContent;pointerClickCount &+= 1
    }
    private func localRect(_ r: AvatarHitRegion) -> NSRect {
        NSRect(x: r.x, y: sourceContent.isFlipped ? r.y : sourceContent.bounds.height-r.y-r.height, width: r.width, height: r.height)
    }
    func setGeometry(_ value: AvatarGeometry) -> Bool {
        guard !disposed, value.valid, value.seatX <= sourceContent.bounds.width, value.seatY <= sourceContent.bounds.height else { return false }
        guard value.hit.x+value.hit.width<=sourceContent.bounds.width, value.hit.y+value.hit.height<=sourceContent.bounds.height else {return false}
        geometry = value; return true
    }
    func setMode(_ mode: Int32) -> Bool {
        guard !disposed, (0...3).contains(mode) else { return false }
        placementMode = Int(mode);targetID = nil;seatKind = 0;anchorKind=nil
        if mode == 1 || mode == 2 { attachSupport() }
        return true
    }
    func setDebug(_ enabled:Bool){debugEnabled=enabled;if !enabled {debugOutlines.hide()}}
    private func drawDebug(windows:[(id:Int,rect:NSRect,dock:Bool)]){if debugEnabled&&panel.isVisible{debugOutlines.update(windows:windows,selected:targetID,floor:seatKind==3)}else{debugOutlines.hide()}}
    var placement: Int32 { Int32(seatKind) }
    var supportContentBounds:NSRect? {
        guard (seatKind==1 || seatKind==2),targetID != nil,let frame=supportFrame else{return nil}
        let local=sourceContent.convert(panel.convertFromScreen(frame),from:nil)
        return NSRect(x:local.minX,y:sourceContent.isFlipped ? local.minY : sourceContent.bounds.height-local.maxY,width:local.width,height:local.height)
    }
    var cursorInContent:NSPoint { let p=sourceContent.convert(panel.convertPoint(fromScreen:NSEvent.mouseLocation),from:nil);return NSPoint(x:p.x,y:sourceContent.isFlipped ? p.y : sourceContent.bounds.height-p.y) }
    // UI layout uses the borrowed panel's actual screen frame, never the hidden source window.
    var visibleContentBounds:NSRect? {
        guard let screen=panel.screen else{return nil}
        let visible=panel.frame.intersection(screen.visibleFrame)
        guard !visible.isEmpty else{return nil}
        let local=sourceContent.convert(panel.convertFromScreen(visible),from:nil).intersection(sourceContent.bounds)
        guard !local.isEmpty else{return nil}
        return NSRect(x:local.minX,y:sourceContent.isFlipped ? local.minY : sourceContent.bounds.height-local.maxY,width:local.width,height:local.height)
    }
    private func windowBounds() -> [(id:Int, rect:NSRect, dock:Bool)] {
        guard let values = CGWindowListCopyWindowInfo([.optionOnScreenOnly,.excludeDesktopElements],kCGNullWindowID) as? [[String:Any]] else { return [] }
        let dockPID = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.dock").first?.processIdentifier
        return decodeWindowBounds(values,dockPID:Int(dockPID ?? -1))
    }
    private func targetBounds(_ id:Int) -> (id:Int,rect:NSRect,dock:Bool)? {
        // CGWindowID arrays contain raw ID values, not CFNumber objects.
        var windowPointer:UnsafeRawPointer?=UnsafeRawPointer(bitPattern:id)
        let ids=withUnsafeMutablePointer(to:&windowPointer){CFArrayCreate(kCFAllocatorDefault,$0,1,nil)}
        guard let ids,let values=CGWindowListCreateDescriptionFromArray(ids) as? [[String:Any]] else{return nil}
        let dockPID=seatKind==2 ? (values.first?[kCGWindowOwnerPID as String] as? Int ?? -1) : -1
        return decodeWindowBounds(values,dockPID:dockPID).first(where:{$0.id==id})
    }
    private func decodeWindowBounds(_ values:[[String:Any]],dockPID:Int) -> [(id:Int,rect:NSRect,dock:Bool)] {
        guard let primary=NSScreen.screens.first else{return []}
        // Bounds only. Never request titles, capture pixels, AX trust, or permission dialogs.
        return values.prefix(256).compactMap { value in
            guard let pid = value[kCGWindowOwnerPID as String] as? Int, pid != ProcessInfo.processInfo.processIdentifier,
                  let id = value[kCGWindowNumber as String] as? Int,
                  let layer = value[kCGWindowLayer as String] as? Int,
                  let dict = value[kCGWindowBounds as String] as? [String:Any],
                  let rect = CGRect(dictionaryRepresentation: dict as CFDictionary), rect.width >= 80, rect.height >= 20,
                  (value[kCGWindowAlpha as String] as? Double ?? 1) > 0,
                  (value[kCGWindowIsOnscreen as String] as? Bool ?? false) else { return nil }
            let dock = pid == dockPID && layer == 20
            guard dock || layer == 0 else { return nil }
            var support=NSRect(x:rect.minX,y:primary.frame.maxY-rect.maxY,width:rect.width,height:rect.height)
            // macOS can expose the Dock backing surface as the entire display (observed layer20 window9).
            // Its useful bottom edge is the display's reserved work area, never the backing surface's top.
            if dock {
                guard let screen=NSScreen.screens.first(where:{$0.frame.intersects(support)}),let bottom=bottomDockRect(support,on:screen) else{return nil}
                support=bottom
            }
            return (id,support,dock)
        }
    }
    private var currentScreen: NSScreen? {
        // Overscan is deliberately larger than a display. Its centre is not the avatar's display.
        let point = geometry.map { panel.convertPoint(toScreen: NSPoint(x: $0.hit.x+$0.hit.width/2,
            y: sourceContent.bounds.height-$0.hit.y-$0.hit.height/2)) } ?? NSPoint(x: panel.frame.midX, y: panel.frame.midY)
        return NSScreen.screens.first { $0.frame.contains(point) } ?? panel.screen ?? NSScreen.screens.first
    }
    private func anchorScreen() -> NSPoint? {
        guard let geometry else { return nil }
        let contact=anchorKind == seatKind ? supportAnchor.value(at:ProcessInfo.processInfo.systemUptime,reducedMotion:NSWorkspace.shared.accessibilityDisplayShouldReduceMotion) : NSPoint(x:geometry.seatX,y:geometry.seatY)
        return panel.convertPoint(toScreen:NSPoint(x:contact.x,y:sourceContent.bounds.height-contact.y))
    }
    private func fullScreen(_ windows:[(id:Int,rect:NSRect,dock:Bool)],_ screen:NSScreen) -> Bool {
        AvatarWindowSupport.fullScreen(windows,on:screen.frame)
    }
    private func place(x:Double,top:Double,surface:NSRect?=nil,on requestedScreen:NSScreen?=nil) {
        supportFrame=surface
        guard let geometry,geometry.supports(seatKind) else { return }
        let now=ProcessInfo.processInfo.systemUptime
        let contact=NSPoint(x:geometry.seatX,y:geometry.seatY)
        if anchorKind != seatKind {
            // Start from the actual frame at release, not the outgoing standing pose's contact.
            supportAnchor.reset(from:NSPoint(x:x-panel.frame.minX,y:panel.frame.minY-top+sourceContent.bounds.height),to:contact,at:now)
            anchorKind=seatKind;anchoredHit=geometry.hit
        }else {supportAnchor.retarget(contact,at:now)}
        let anchor=supportAnchor.value(at:now,reducedMotion:NSWorkspace.shared.accessibilityDisplayShouldReduceMotion)
        let proposed=x-anchor.x
        let screen=requestedScreen ?? currentScreen
        // Keep the character visible; transparent chat margins may extend beyond the screen.
        let hit=anchoredHit ?? geometry.hit
        let safeX=screen.map{max($0.frame.minX-hit.x,min(proposed,$0.frame.maxX-hit.x-hit.width))} ?? proposed
        let origin=NSPoint(x:safeX,y:top-(sourceContent.bounds.height-anchor.y))
        if abs(panel.frame.minX-origin.x)>=0.1 || abs(panel.frame.minY-origin.y)>=0.1 {panel.setFrameOrigin(origin)}
    }
    // Dock also owns unrelated windows. Only a shallow horizontal strip at the bottom is a seat.
    private func bottomDockRect(_ raw:NSRect,on screen:NSScreen)->NSRect? {
        if raw.height<=screen.frame.height*0.25 {return isBottomDock(raw,on:screen) ? raw : nil}
        let inset=screen.visibleFrame.minY-screen.frame.minY
        guard inset>=20 && inset<=screen.frame.height*0.25 else{return nil}
        return NSRect(x:screen.frame.minX,y:screen.frame.minY,width:screen.frame.width,height:inset)
    }
    private func isBottomDock(_ rect:NSRect,on screen:NSScreen)->Bool {
        let frame=screen.frame
        return rect.width>=80 && rect.height>=20 && rect.height<=frame.height*0.25 && rect.intersects(frame) && rect.minY>=frame.minY-24 && rect.maxY<=frame.minY+frame.height*0.25
    }
    private func attachSupport(windows supplied:[(id:Int,rect:NSRect,dock:Bool)]?=nil) {
        guard let screen=currentScreen, let anchor=anchorScreen() else { return }
        let windows=supplied ?? windowBounds()
        if placementMode != 2 && !(placementMode==0 && seatKind==3) && !fullScreen(windows,screen), let dock=windows.first(where:{$0.dock && isBottomDock($0.rect,on:screen)}) {
            seatKind=2;targetID=dock.id;fraction=max(0,min(1,(anchor.x-dock.rect.minX)/dock.rect.width));place(x:dock.rect.minX+fraction*dock.rect.width,top:dock.rect.maxY,surface:dock.rect)
        } else { seatKind=3;targetID=nil;fraction=max(0,min(1,(anchor.x-screen.frame.minX)/screen.frame.width));place(x:screen.frame.minX+fraction*screen.frame.width,top:screen.frame.minY) }
    }
    private func finishDrag() {
        if dragging {advanceDrag()}
        dragging=false
        if !dragStarted {
            avatarClickCount &+= 1
            singleClickTimer?.invalidate();singleClickTimer=nil
            if dragClickCount>0 && dragClickCount%2==0 {avatarDoubleClickCount &+= 1}
            else {
                // Wait for AppKit's configured interval; a second mouse-down cancels this.
                let timer=Timer(timeInterval:NSEvent.doubleClickInterval,repeats:false) { [weak self] _ in
                    MainActor.assumeIsolated {guard let self,!self.disposed else{return};self.singleClickTimer=nil;self.avatarSingleClickCount &+= 1}
                }
                singleClickTimer=timer;RunLoop.main.add(timer,forMode:.common)
            }
            panel.makeKey();return
        }
        guard placementMode != 3, let anchor=anchorScreen(), let screen=currentScreen else { return }
        let windows=windowBounds()
        if placementMode==1 || placementMode==2 { attachSupport();return }
        // Front-to-back candidates, top edge near the pelvis. Do not attach behind an overlapping foreground window.
        var front:[NSRect]=[]
        for candidate in windows {
            let r=candidate.rect
            if candidate.dock && !isBottomDock(r,on:screen) {continue}
            if anchor.x>=r.minX && anchor.x<=r.maxX && abs(anchor.y-r.maxY)<=36 && !front.contains(where:{$0.contains(NSPoint(x:anchor.x,y:r.maxY+1))}) {
                seatKind=candidate.dock ? 2 : 1;targetID=candidate.id;fraction=max(0,min(1,(anchor.x-r.minX)/r.width));place(x:r.minX+fraction*r.width,top:r.maxY,surface:r);return
            }
            if !candidate.dock { front.append(r) }
        }
        if abs(anchor.y-screen.frame.minY)<=36 { seatKind=3;targetID=nil;fraction=max(0,min(1,(anchor.x-screen.frame.minX)/screen.frame.width));place(x:anchor.x,top:screen.frame.minY) }
    }
    private func advanceDrag(){
        let mouse=NSEvent.mouseLocation
        if !dragStarted {
            guard hypot(mouse.x-dragOrigin.x,mouse.y-dragOrigin.y)>4 else{return}
            singleClickTimer?.invalidate();singleClickTimer=nil
            dragStarted=true;if placementMode != 3 {placementMode=0};targetID=nil;seatKind=0;anchorKind=nil
            guidancePlacementFence.takeOver();guidanceMove=nil;guidanceTarget.clear()
        }
        panel.setFrameOrigin(NSPoint(x:panel.frame.minX+mouse.x-lastMouse.x,y:panel.frame.minY+mouse.y-lastMouse.y));lastMouse=mouse
    }
    // Publish only changed presentation geometry, using the same native frame that moves the avatar.
    // At most one WebView delivery is pending; the next frame sends the latest position.
    private func publishScene(){
        guard !disposed,!scenePending,let webView=presentationWebView,let bounds=visibleContentBounds else{return}
        let origin=panel.frame.origin,drag=presentationDragging
        guard origin != sceneOrigin || bounds != sceneBounds || drag != sceneDragging else{return}
        sceneOrigin=origin;sceneBounds=bounds;sceneDragging=drag;sceneRevision += 1
        let payload:[String:Any]=["revision":sceneRevision,"panelPosition":["x":origin.x,"y":origin.y,"dragging":drag],"visibleViewport":["x":bounds.minX,"y":bounds.minY,"width":bounds.width,"height":bounds.height]]
        guard let data=try? JSONSerialization.data(withJSONObject:payload),let json=String(data:data,encoding:.utf8) else{return}
        scenePending=true
        webView.evaluateJavaScript("document.dispatchEvent(new CustomEvent('avatar-native-scene',{detail:\(json)}))") { [weak self] _,error in
            MainActor.assumeIsolated {
                self?.scenePending=false
                if error != nil {self?.sceneOrigin=nil}
            }
        }
    }
    private func trackPlacement() {
        guard !disposed, panel.isVisible, geometry != nil else { return }
        defer {publishScene()}
        if dragging {
            advanceDrag()
            if NSEvent.pressedMouseButtons & 1 == 0 { finishDrag() }
            return
        }
        let now=ProcessInfo.processInfo.systemUptime
        if guidancePlacementFence.expire(now: Date().timeIntervalSince1970) { guidanceMove = nil; guidanceTarget.clear() }
        if !humanDesktopControl && now-lastGeometryQuery>=0.1 { guidanceTarget.update() }
        if let movement = guidanceMove {
            let t = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion ? 1 : max(0, min(1, (now-movement.started)/0.3))
            let blend = t*t*(3-2*t)
            panel.setFrameOrigin(NSPoint(x: movement.from.x+(movement.to.x-movement.from.x)*blend, y: movement.from.y+(movement.to.y-movement.from.y)*blend))
            if t >= 1 { guidanceMove = nil }
        }
        if let start=transitionStarted {
            let t=now-start
            panel.alphaValue=AvatarSpaceReveal.alpha(elapsed:t,fullScreen:true,reducedMotion:NSWorkspace.shared.accessibilityDisplayShouldReduceMotion)
            if t<0.5 {return};transitionStarted=nil
        }
        // Full visibility/occlusion/Space discovery is slower than following one known window.
        // Do not rate-limit the attached window's position to this discovery cadence.
        if now-lastGeometryQuery>=0.1 {
            lastGeometryQuery=now
            let windows=windowBounds()
            drawDebug(windows:windows)
            if placementMode==3 { return }
            if previousSpaceChange {previousSpaceChange=false;if seatKind>0 {attachSupport(windows:windows)};return}
            if let id=targetID {
                let wasDock=seatKind==2
                // An unrelated screen-sized window may be behind this support (including
                // transparent native overlays). Visibility is decided by the target's
                // presence and the foreground rectangles covering its contact edge.
                guard let target=AvatarWindowSupport.visibleTarget(id,fraction:fraction,windows:windows),let screen=currentScreen,!target.dock || isBottomDock(target.rect,on:screen) else {targetID=nil;seatKind=0;if wasDock || placementMode==1 || placementMode==2 {attachSupport(windows:windows)};return}
                place(x:target.rect.minX+fraction*target.rect.width,top:target.rect.maxY,surface:target.rect)
                return
            } else if seatKind==3 || placementMode==1 || placementMode==2 {attachSupport(windows:windows)}
        }
        if placementMode != 3,let id=targetID {
            let wasDock=seatKind==2
            guard let target=targetBounds(id) else {targetID=nil;seatKind=0;if wasDock || placementMode==1 || placementMode==2 {attachSupport()};return}
            place(x:target.rect.minX+fraction*target.rect.width,top:target.rect.maxY,surface:target.rect)
        } else if placementMode != 3,seatKind==3,let screen=currentScreen {
            // The contact easing runs at60Hz; floor/Dock discovery still uses the slower scene query.
            place(x:screen.frame.minX+fraction*screen.frame.width,top:screen.frame.minY)
        }
    }
    func show() { if !disposed { panel.orderFrontRegardless() } }
    func setVisible(_ visible: Bool) -> Bool {
        guard !disposed else { return false }
        if visible {transitionStarted=nil;panel.alphaValue=1; panel.orderFrontRegardless() } else { panel.orderOut(nil);debugOutlines.hide();guidanceTarget.clear() }
        return true
    }
    var isVisible: Bool { !disposed && panel.isVisible }

    /// Resize the borrowed WebView and its one panel without changing keyboard
    /// ownership or the avatar's screen contact. Geometry is refreshed afterward.
    func resize(width:Double,height:Double) -> Bool {
        guard !disposed,width.isFinite,height.isFinite,width>0,height>0,width<=16384,height<=16384 else{return false}
        let old=sourceContent.bounds.size
        guard old.width>0,old.height>0 else{return false}
        if abs(old.width-width)<1 && abs(old.height-height)<1{return true}
        let anchor=geometry.map { value in
            seatKind>0 ? NSPoint(x:value.seatX,y:value.seatY) : NSPoint(x:value.hit.x+value.hit.width/2,y:value.feetY)
        } ?? NSPoint(x:old.width/2,y:old.height/2)
        let origin=NSPoint(x:panel.frame.minX+anchor.x-anchor.x*width/old.width,
            y:panel.frame.minY+old.height-anchor.y-height+anchor.y*height/old.height)
        regions=[];geometry=nil;anchoredHit=nil;anchorKind=nil
        panel.setFrame(NSRect(origin:origin,size:NSSize(width:width,height:height)),display:false)
        sourceContent.setFrameSize(NSSize(width:width,height:height))
        return true
    }

    /// CSS top-left client coordinates equal AppKit logical points at 100% zoom.
    func setRegions(_ values: [AvatarHitRegion], width: Double, height: Double) -> Bool {
        guard !disposed, values.count <= 32, width.isFinite, height.isFinite,
              width > 0, height > 0, width <= 16384, height <= 16384 else { return false }
        let size = sourceContent.bounds.size
        guard abs(size.width - width) <= 1, abs(size.height - height) <= 1,
              values.allSatisfy({ [$0.x,$0.y,$0.width,$0.height].allSatisfy(\.isFinite) && $0.width > 0 && $0.height > 0 && $0.x >= 0 && $0.y >= 0 && $0.x + $0.width <= width && $0.y + $0.height <= height }) else { return false }
        regions = values.map { NSRect(x: $0.x, y: sourceContent.isFlipped ? $0.y : height - $0.y - $0.height, width: $0.width, height: $0.height) }
        pointerTimer?.invalidate()
        pointerTimer = Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.updatePointer() }
        }
        updatePointer()
        return true
    }
    private func updatePointer() {
        guard !disposed else { return }
        // Preserve a captured drag while the mouse is held; release restores hit testing.
        if NSEvent.pressedMouseButtons != 0 && !panel.ignoresMouseEvents { return }
        let local = sourceContent.convert(panel.convertPoint(fromScreen: NSEvent.mouseLocation), from: nil)
        panel.ignoresMouseEvents = !regions.contains { $0.contains(local) }
    }
    func moveBy(x: Double, y: Double) -> Bool {
        guard !disposed, x.isFinite, y.isFinite, abs(x) <= 4096, abs(y) <= 4096 else { return false }
        targetID=nil;seatKind=0;if placementMode != 3 {placementMode=0}
        guidancePlacementFence.takeOver();guidanceMove=nil;guidanceTarget.clear()
        panel.setFrameOrigin(NSPoint(x: panel.frame.origin.x + x, y: panel.frame.origin.y - y))
        publishScene()
        return true
    }
    func dispose() {
        guard !disposed else { return }
        disposed = true
        guidanceTarget.clear()
        singleClickTimer?.invalidate();singleClickTimer=nil
        pointerTimer?.invalidate(); pointerTimer = nil; regions = []
        trackingTimer?.invalidate(); trackingTimer=nil;debugOutlines.dispose()
        if let eventMonitor { NSEvent.removeMonitor(eventMonitor) };eventMonitor=nil
        if let globalClickMonitor {NSEvent.removeMonitor(globalClickMonitor)};globalClickMonitor=nil
        if let token = spaceObserver { NSWorkspace.shared.notificationCenter.removeObserver(token) }
        spaceObserver = nil
        let restoreKey = sourceWasKey && panel.isKeyWindow && NSApp.isActive
        panel.ignoresMouseEvents = true
        panel.orderOut(nil)
        panel.contentView = nil
        sourceWindow.contentView = sourceContent
        if sourceWasVisible { sourceWindow.orderFront(nil) }
        if restoreKey { sourceWindow.makeKey() }
        panel.close()
    }
}
