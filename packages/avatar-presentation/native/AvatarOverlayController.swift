import AppKit
import CoreGraphics
import WebKit

struct AvatarGeometry: Decodable {
    struct Spot: Decodable {
        let id: UInt32
        let place: String
        let nearness: Double
    }
    var spot: Spot?
    // Body centre (top-left origin) and height at nearness 1; constant in every pose.
    var centreX, centreY, tall, nearness, home: Double?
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
    private let actions = AvatarWindowActions()
    func windowAction(_ key: String) -> Any {
        guard !disposed, panel.isVisible, !dragging else { return ["error": "Overlay unavailable"] }
        return actions.perform(key, panel: { panel.frame }) { dx, dy in
            // Her hand stays on the window: both move in the same turn. No trip starts or resumes here.
            interruptTravel()
            guidanceMove = nil; targetID = nil; seatKind = 0
            if placementMode != 3 { placementMode = 0 }
            panel.setFrameOrigin(CGPoint(x: panel.frame.minX+dx, y: panel.frame.minY-dy))
            publishScene()
        }
    }
    // MARK: Going to a spot and staying there
    // Positions are the body's centre on screen, so a resized panel cannot shift a trip.
    private enum Leg { case direct, over, peek, out }
    private struct Trip {
        var from, to: CGPoint
        let start, duration, nearFrom, nearTo, arc: Double
        let stage: String
        let leg: Leg
        let push: CGVector
        let facing: Int
        let flies: Bool
        func progress(_ now: Double) -> Double { max(0, min(1, (now-start)/duration)) }
        func point(_ u: Double) -> CGPoint {
            let b = u*u*(3-2*u), s = u*(1-u)*(1-u)
            return CGPoint(x: from.x+(to.x-from.x)*b+push.dx*s,
                           y: from.y+(to.y-from.y)*b+push.dy*s+arc*4*b*(1-b))
        }
        func nearness(_ u: Double) -> Double { exp(log(nearFrom)+(log(nearTo)-log(nearFrom))*u*u*(3-2*u)) }
    }
    private struct Peek { let id: Int; let stage: String; let along: Double; var hidden: Double? }
    private struct Plan { let point: CGPoint; let scale: Double }
    private var lastSpot: UInt32?
    private var stay: AvatarGeometry.Spot?
    private var trip: Trip?
    private var peek: Peek?
    private var motion: [String: Any]?
    private var motionDirty = false
    private var scale = 1.0 // how far she has receded from the asked nearness
    private var hold: (key: String, since: Double)?
    private var lastReview = 0.0
    private var reducedMotion: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }

    /// Cheap when idle: moveBy calls it on every frame of a window gesture.
    private func interruptTravel() {
        if motion != nil { motion = nil; motionDirty = true }
        stay = nil; trip = nil; peek = nil; hold = nil; scale = 1
        if panel.level != .floating { panel.level = .floating }
    }
    private func bodyOffset(_ g: AvatarGeometry) -> CGPoint {
        CGPoint(x: g.centreX ?? g.hit.x+g.hit.width/2,
                y: sourceContent.bounds.height-(g.centreY ?? g.hit.y+g.hit.height/2))
    }
    private func bodyCentre(_ g: AvatarGeometry) -> CGPoint {
        let o = bodyOffset(g)
        return CGPoint(x: panel.frame.minX+o.x, y: panel.frame.minY+o.y)
    }
    private func putBody(_ p: CGPoint, _ g: AvatarGeometry) {
        let o = bodyOffset(g), origin = CGPoint(x: p.x-o.x, y: p.y-o.y)
        if abs(panel.frame.minX-origin.x) >= 0.1 || abs(panel.frame.minY-origin.y) >= 0.1 { panel.setFrameOrigin(origin) }
    }
    private func currentNearness(_ g: AvatarGeometry) -> Double {
        motion?["nearness"] as? Double ?? g.nearness ?? g.home ?? stay?.nearness ?? 1
    }
    private func tall(_ g: AvatarGeometry) -> Double { g.tall ?? g.hit.height/(g.nearness ?? g.home ?? 1) }
    private func body(_ p: CGPoint, _ h: Double) -> CGRect { CGRect(x: p.x-0.24*h, y: p.y-h/2, width: 0.48*h, height: h) }

    /// Ordinary windows, front to back. A screen-sized surface of a background agent
    /// (a cursor overlay, for example) is transparent, not something she can be behind.
    private func appWindows(_ option: CGWindowListOption = .optionOnScreenOnly, of id: CGWindowID = kCGNullWindowID) -> [AvatarWindowSupport.Window] {
        guard let values = CGWindowListCopyWindowInfo([option, .excludeDesktopElements], id) as? [[String: Any]] else { return [] }
        return decodeWindowBounds(values.filter { value in
            guard value[kCGWindowLayer as String] as? Int == 0, let pid = value[kCGWindowOwnerPID as String] as? Int32,
                  let dict = value[kCGWindowBounds as String] as? [String: Any],
                  let rect = CGRect(dictionaryRepresentation: dict as CFDictionary) else { return false }
            return !NSScreen.screens.contains { rect.width >= $0.frame.width && rect.height >= $0.frame.height }
                || NSRunningApplication(processIdentifier: pid)?.activationPolicy == .regular
        }, dockPID: -1)
    }

    private func visit(_ spot: AvatarGeometry.Spot, _ g: AvatarGeometry) {
        guard spot.id != lastSpot, !dragging, currentScreen != nil else { return }
        lastSpot = spot.id
        guidanceMove = nil; targetID = nil; seatKind = 0; anchorKind = nil; supportFrame = nil
        placementMode = 3
        stay = spot; hold = nil
        if trip?.leg == .out { return }
        if let peek, panel.level == .normal, let window = targetBounds(peek.id) {
            go(peekPoints(peek, window.rect, tall(g)*currentNearness(g)).over, currentNearness(g), "over", .out, g)
        } else { settle() }
    }
    /// Start towards `stay` from wherever she is, in front of every window.
    private func settle(_ plan: Plan? = nil) {
        if panel.level != .floating { panel.level = .floating }
        peek = nil; hold = nil; scale = 1
        guard let spot = stay, let g = geometry, let area = currentScreen?.visibleFrame else { return }
        switch spot.place {
        case "seat":
            interruptTravel()
            placementMode = 1
            attachSupport()
        case "near": go(bodyCentre(g), spot.nearness, "near", .direct, g)
        default:
            let windows = appWindows()
            if spot.place == "behind", plan == nil, let found = findPeek(windows, area, g, spot.nearness),
               let window = windows.first(where: { $0.id == found.id }) {
                peek = found
                go(peekPoints(found, window.rect, tall(g)*spot.nearness).over, spot.nearness, "over", .over, g)
                return
            }
            let place = spot.place == "behind" ? "open" : spot.place
            let best = plan ?? choose(place, spot.nearness, windows, area, g)
            scale = best.scale
            go(best.point, spot.nearness*best.scale, place, .direct, g)
        }
    }
    private func go(_ to: CGPoint, _ nearness: Double, _ stage: String, _ leg: Leg, _ g: AvatarGeometry) {
        let now = ProcessInfo.processInfo.systemUptime, from = bodyCentre(g), near = currentNearness(g)
        let distance = hypot(to.x-from.x, to.y-from.y), depth = abs(log(nearness/near))
        let still = distance < 8 && depth < 0.02
        let duration = still || reducedMotion ? 0.001 : max(1.8, min(6.5, 1.6+distance/420+1.1*depth))
        // Carry the present velocity into the new trip, but never far past its end.
        var push = CGVector.zero
        if let trip, !still {
            let u = trip.progress(now), e = 0.01
            if u > e, u < 1 {
                let p = trip.point(u), q = trip.point(u-e), k = duration/(e*trip.duration)
                push = CGVector(dx: (p.x-q.x)*k, dy: (p.y-q.y)*k)
                let size = hypot(push.dx, push.dy), limit = max(120, 3*distance)
                if size > limit { push.dx *= limit/size; push.dy *= limit/size }
            }
        }
        var arc = 0.0
        if leg == .direct || leg == .over, distance >= 8, let area = currentScreen?.visibleFrame {
            arc = max(0, min(70, distance*0.12, area.maxY-tall(g)*max(near, nearness)/2-max(from.y, to.y)))
        } else if leg == .peek, stage == "behind" {
            arc = -0.5*tall(g)*nearness // duck below the edge, then rise into view
        }
        let facing = abs(to.x-from.x) < 8 ? motion?["facing"] as? Int ?? 1 : (to.x < from.x ? -1 : 1)
        trip = Trip(from: from, to: to, start: now, duration: duration, nearFrom: near, nearTo: nearness,
                    arc: arc, stage: stage, leg: leg, push: push, facing: facing, flies: distance >= 8)
        advanceTravel()
    }
    private func advanceTravel() {
        guard var t = trip, let g = geometry else { return }
        if let peek {
            guard let window = targetBounds(peek.id), let area = currentScreen?.visibleFrame,
                  t.leg == .out || usable(peek, window.rect, tall(g)*t.nearTo, area) else { settle(); return }
            let points = peekPoints(peek, window.rect, tall(g)*t.nearTo)
            let to = t.leg == .peek ? points.peek : points.over
            if t.leg != .over { t.from.x += to.x-t.to.x; t.from.y += to.y-t.to.y }
            t.to = to
            trip = t
        }
        let u = t.progress(ProcessInfo.processInfo.systemUptime)
        putBody(t.point(u), g)
        motion = ["kind": t.flies && u < 1 ? "away" : "there", "stage": t.stage, "nearness": t.nearness(u),
                  "duration": t.duration, "progress": u, "facing": t.facing]
        motionDirty = true
        guard u == 1 else { return }
        trip = nil
        if t.leg == .out { settle(); return }
        if t.leg == .over, let peek, let window = targetBounds(peek.id) {
            // She is clear of the edge here, so changing the stacking is invisible.
            panel.level = .normal
            panel.order(.below, relativeTo: peek.id)
            go(peekPoints(peek, window.rect, tall(g)*t.nearTo).peek, t.nearTo, peek.stage, .peek, g)
        }
    }
    /// Keep her attached to the window she is peeking round.
    private func followPeek(_ now: Double, review: Bool) {
        guard let p = peek, let g = geometry, trip?.leg != .out else { return }
        let h = tall(g)*(trip?.nearTo ?? currentNearness(g))
        guard let window = targetBounds(p.id), let area = currentScreen?.visibleFrame,
              usable(p, window.rect, h, area) else { settle(); return }
        if trip == nil { putBody(peekPoints(p, window.rect, h).peek, g) }
        guard review else { return }
        let windows = appWindows()
        let strip = peekPoints(p, window.rect, h).strip
        guard windows.prefix(while: { $0.id != p.id }).contains(where: { $0.rect.intersects(strip) }) else {
            peek?.hidden = nil
            if panel.level == .normal {
                // Activating windows restacks them; stay directly below the chosen one.
                let above = appWindows(.optionOnScreenAboveWindow, of: CGWindowID(panel.windowNumber))
                let index = above.firstIndex { $0.id == p.id }
                if index == nil || above[(index!+1)...].contains(where: { $0.rect.intersects(strip) }) {
                    panel.order(.below, relativeTo: p.id)
                }
            }
            return
        }
        if let since = p.hidden { if now-since >= 0.6 { settle() } } else { peek?.hidden = now }
    }
    /// `over` is clear of the edge, `peek` shows her head, `strip` must stay unobstructed.
    private func peekPoints(_ p: Peek, _ r: CGRect, _ h: Double) -> (over: CGPoint, peek: CGPoint, strip: CGRect) {
        if p.stage == "behind" {
            let x = max(r.minX+0.24*h, min(r.maxX-0.24*h, r.minX+p.along*r.width))
            return (CGPoint(x: x, y: r.maxY+0.52*h), CGPoint(x: x, y: r.maxY-0.16*h),
                    CGRect(x: x-0.24*h, y: r.maxY-8, width: 0.48*h, height: 1.04*h+8))
        }
        let y = max(r.minY+h/2, min(r.maxY-h/2, r.minY+p.along*r.height))
        return p.stage == "peek-left"
            ? (CGPoint(x: r.minX-0.58*h, y: y), CGPoint(x: r.minX+0.06*h, y: y),
               CGRect(x: r.minX-1.16*h, y: y-h/2, width: 1.16*h+8, height: h))
            : (CGPoint(x: r.maxX+0.58*h, y: y), CGPoint(x: r.maxX-0.06*h, y: y),
               CGRect(x: r.maxX-8, y: y-h/2, width: 1.16*h+8, height: h))
    }
    /// The window must hide the rest of her, and the space beyond its edge must hold her whole.
    private func usable(_ p: Peek, _ r: CGRect, _ h: Double, _ area: CGRect) -> Bool {
        let fits = p.stage == "behind" ? r.width >= 0.48*h && r.height >= 0.7*h : r.height >= h && r.width >= 0.5*h
        return fits && area.insetBy(dx: -0.5, dy: -0.5).contains(peekPoints(p, r, h).strip)
    }
    private func findPeek(_ windows: [AvatarWindowSupport.Window], _ area: CGRect, _ g: AvatarGeometry, _ nearness: Double) -> Peek? {
        let h = tall(g)*nearness, at = bodyCentre(g)
        for (index, window) in windows.enumerated() where !window.dock && window.rect.intersects(area) {
            let r = window.rect
            let x = (at.x-r.minX)/r.width, y = (at.y-r.minY)/r.height
            let sides = at.x < r.midX ? ["peek-left", "peek-right"] : ["peek-right", "peek-left"]
            for stage in ["behind"]+sides {
                for along in [stage == "behind" ? x : y, 0.5, 0.25, 0.75] {
                    let p = Peek(id: window.id, stage: stage, along: max(0, min(1, along)), hidden: nil)
                    let strip = peekPoints(p, r, h).strip
                    if usable(p, r, h, area), !windows.prefix(index).contains(where: { $0.rect.intersects(strip) }) { return p }
                }
            }
        }
        return nil
    }

    private func overlap(_ a: CGRect, _ b: CGRect) -> Double {
        let r = a.intersection(b)
        return r.isNull ? 0 : r.width*r.height/(a.width*a.height)
    }
    /// The least covered place for her, at the asked nearness or receded from it.
    private func choose(_ place: String, _ nearness: Double, _ windows: [AvatarWindowSupport.Window], _ area: CGRect, _ g: AvatarGeometry) -> Plan {
        let at = bodyCentre(g), mouse = NSEvent.mouseLocation
        let rects = windows.filter { !$0.dock && $0.rect.intersects(area) }.map(\.rect)
        let covered = rects.first.map { overlap(area, $0) >= 0.98 } ?? false
        var best = (cost: Double.infinity, plan: Plan(point: at, scale: 1))
        for ratio in [1.0, 0.8, 0.6] {
            let h = tall(g)*nearness*ratio
            if ratio < 1 && h < 88 { continue }
            let room = area.insetBy(dx: min(0.24*h, area.width/2), dy: min(h/2, area.height/2))
            var points = [covered ? at : CGPoint(x: max(room.minX, min(room.maxX, at.x)), y: max(room.minY, min(room.maxY, at.y)))]
            if !covered {
                for row in 0..<9 { for column in 0..<14 {
                    points.append(CGPoint(x: room.minX+room.width*Double(column)/13, y: room.minY+room.height*Double(row)/8))
                } }
            }
            for point in points {
                let r = body(point, h), front = rects.first.map { overlap(r, $0) } ?? 0
                var cost = 3*front+0.4*(rects.dropFirst().map { overlap(r, $0) }.max() ?? 0)
                cost += 0.4*hypot(point.x-at.x, point.y-at.y)/area.width
                if r.insetBy(dx: -24, dy: -24).contains(mouse) { cost += 1 }
                switch place {
                case "corner": cost += 0.8*(1-abs(point.x-area.midX)/(area.width/2))
                case "back": cost += 0.8*(area.maxY-point.y)/area.height
                default: cost += 0.8*abs(point.y-area.midY)/area.height
                }
                cost += (1-ratio)*1.6-3*front*(1-ratio*ratio)
                if cost < best.cost-1e-9 { best = (cost, Plan(point: point, scale: ratio)) }
            }
        }
        return best.plan
    }
    /// Once a second while she stays: move off a covering window, or come back when it has gone.
    private func reviewStay(_ now: Double) {
        guard now-lastReview >= 1, let spot = stay, spot.place != "near", let g = geometry,
              let area = currentScreen?.visibleFrame else { return }
        lastReview = now
        let windows = appWindows(), at = bodyCentre(g)
        let front = windows.first { !$0.dock && $0.rect.intersects(area) }
        let hidden = front.map { overlap(body(at, tall(g)*spot.nearness*scale), $0.rect) } ?? 0
        let plan = choose(spot.place == "behind" ? "open" : spot.place, spot.nearness, windows, area, g)
        let moves = plan.scale != scale || hypot(plan.point.x-at.x, plan.point.y-at.y) >= 8
        guard moves, hidden > 0.35 || plan.scale > scale else { hold = nil; return }
        let key = "\(front?.id ?? 0) \(front?.rect ?? .zero)"
        if hold?.key != key { hold = (key, now) }
        else if let hold, now-hold.since >= 6 { settle(plan) }
    }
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
            interruptTravel()
            guidanceMove = nil; placementMode = 0; targetID = target.id; seatKind = target.dock ? 2 : 1; self.fraction = fraction
            place(x: target.rect.minX+fraction*target.rect.width, top: target.rect.maxY, surface: target.rect, on: screen)
            // The pose transition is not a rendered acknowledgement.
            return reply("accepted")
        }
        if command.operation == "move", let x = command.x, let y = command.y {
            interruptTravel()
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
        if let spot = value.spot {
            guard ["open","back","corner","near","behind","seat"].contains(spot.place),
                  (0.01...16).contains(spot.nearness), [value.centreX,value.centreY].compactMap({ $0 }).allSatisfy({ (0...16384).contains($0) }),
                  [value.tall,value.nearness,value.home].compactMap({ $0 }).allSatisfy({ (0.01...16384).contains($0) }) else { return false }
        }
        geometry = value
        if let spot = value.spot { visit(spot, value) }
        else if lastSpot != nil { lastSpot = nil; interruptTravel(); publishScene() }
        return true
    }
    func setMode(_ mode: Int32) -> Bool {
        guard !disposed, (0...3).contains(mode) else { return false }
        interruptTravel()
        placementMode = Int(mode);targetID = nil;seatKind = 0;anchorKind=nil
        if mode == 1 || mode == 2 { attachSupport() }
        publishScene()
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
            interruptTravel()
            dragStarted=true;if placementMode != 3 {placementMode=0};targetID=nil;seatKind=0;anchorKind=nil
            guidancePlacementFence.takeOver();guidanceMove=nil;guidanceTarget.clear()
        }
        panel.setFrameOrigin(NSPoint(x:panel.frame.minX+mouse.x-lastMouse.x,y:panel.frame.minY+mouse.y-lastMouse.y));lastMouse=mouse
    }
    // Publish only changed presentation geometry, using the same native frame that moves the avatar.
    // At most one WebView delivery is pending; the next frame sends the latest position.
    private func publishScene(){
        guard !disposed,!scenePending,let webView=presentationWebView,let bounds=visibleContentBounds ?? (motionDirty ? sceneBounds : nil) else{return}
        let origin=panel.frame.origin,drag=presentationDragging
        guard motionDirty || origin != sceneOrigin || bounds != sceneBounds || drag != sceneDragging else{return}
        motionDirty=false
        sceneOrigin=origin;sceneBounds=bounds;sceneDragging=drag;sceneRevision += 1
        var payload:[String:Any]=["revision":sceneRevision,"panelPosition":["x":origin.x,"y":origin.y,"dragging":drag],"visibleViewport":["x":bounds.minX,"y":bounds.minY,"width":bounds.width,"height":bounds.height]]
        payload["motion"] = motion.map { $0 as Any } ?? NSNull() // the renderer clears only on an explicit null
        guard let data=try? JSONSerialization.data(withJSONObject:payload),let json=String(data:data,encoding:.utf8) else{return}
        scenePending=true
        webView.evaluateJavaScript("document.dispatchEvent(new CustomEvent('avatar-native-scene',{detail:\(json)}))") { [weak self] _,error in
            MainActor.assumeIsolated {
                guard let self else{return}
                self.scenePending=false
                if error != nil {self.sceneOrigin=nil;self.motionDirty=true}
                else if self.motionDirty {self.publishScene()}
            }
        }
    }
    private func trackPlacement() {
        guard !disposed, panel.isVisible, geometry != nil else { return }
        defer {publishScene()}
        if dragging {
            advanceDrag()
            if NSEvent.pressedMouseButtons & 1 == 0 { finishDrag() }
            if dragStarted || trip == nil { return }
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
            if t>=0.5 {transitionStarted=nil} else if trip==nil {return}
        }
        if trip != nil || peek != nil {
            let review = now-lastGeometryQuery >= 0.1
            if review { lastGeometryQuery = now }
            followPeek(now, review: review)
            advanceTravel()
            return
        }
        // Full visibility/occlusion/Space discovery is slower than following one known window.
        // Do not rate-limit the attached window's position to this discovery cadence.
        if now-lastGeometryQuery>=0.1 {
            lastGeometryQuery=now
            let windows=windowBounds()
            drawDebug(windows:windows)
            reviewStay(now)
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
        if !visible { interruptTravel(); publishScene() }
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
        interruptTravel()
        targetID=nil;seatKind=0;if placementMode != 3 {placementMode=0}
        guidancePlacementFence.takeOver();guidanceMove=nil;guidanceTarget.clear()
        panel.setFrameOrigin(NSPoint(x: panel.frame.origin.x + x, y: panel.frame.origin.y - y))
        publishScene()
        return true
    }
    func dispose() {
        guard !disposed else { return }
        interruptTravel()
        publishScene()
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

/// What she does with the person's windows: drag, carry, resize, and put back. The person's setting
/// allows it (checked before this is called); no single action asks. The caller names an action and
/// never a window or bounds: this picks the window, says where it goes and runs the clock.
@MainActor
final class AvatarWindowActions {
    private struct Target {
        let app: NSRunningApplication
        let window: AXUIElement
        let frame, area: CGRect
        let movable, sizable: Bool
    }
    private struct Action {
        let id, kind: String
        let target: Target
        let end: CGRect
        var expected: CGRect
        var last: Double
        let armed: Double
        var start: Double?
        var input = [UInt32]()
    }
    private var active: Action?
    private var undo: (at: Double, action: Action)?
    private var serial = 0
    private var now: Double { ProcessInfo.processInfo.systemUptime }
    /// Clicks stop her. Typing and scrolling elsewhere do not.
    private var input: [UInt32] {
        [CGEventType.leftMouseDown, .rightMouseDown, .otherMouseDown].map {
            CGEventSource.counterForEventType(.combinedSessionState, eventType: $0)
        }
    }
    private var interrupted: Bool { NSEvent.pressedMouseButtons != 0 || CGEventSource.keyState(.combinedSessionState, key: 53) }
    /// For fun she waits for a pause in what the person is doing, and leaves the app
    /// they are in alone until they have been away from it for two minutes.
    private func leftAlone(_ app: NSRunningApplication) -> Bool {
        let idle = CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: CGEventType(rawValue: ~0)!)
        return idle >= (NSWorkspace.shared.frontmostApplication == app ? 120 : 4)
    }

    private func read(_ node: AXUIElement, _ key: String) -> CFTypeRef? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(node, key as CFString, &value) == .success else { return nil }
        return value
    }
    private func frame(_ window: AXUIElement) -> CGRect? {
        var rect = CGRect.zero
        guard let p = read(window, kAXPositionAttribute), CFGetTypeID(p) == AXValueGetTypeID(),
              let s = read(window, kAXSizeAttribute), CFGetTypeID(s) == AXValueGetTypeID(),
              AXValueGetValue(p as! AXValue, .cgPoint, &rect.origin),
              AXValueGetValue(s as! AXValue, .cgSize, &rect.size) else { return nil }
        return rect
    }
    /// Origin and size together: shrink before moving, grow after, so neither step is clamped.
    private func set(_ window: AXUIElement, _ now: CGRect, _ next: CGRect) {
        func origin() {
            var p = next.origin
            if p != now.origin, let v = AXValueCreate(.cgPoint, &p) { AXUIElementSetAttributeValue(window, kAXPositionAttribute as CFString, v) }
        }
        func size() {
            var s = next.size
            if s != now.size, let v = AXValueCreate(.cgSize, &s) { AXUIElementSetAttributeValue(window, kAXSizeAttribute as CFString, v) }
        }
        if next.width*next.height < now.width*now.height { size(); origin() } else { origin(); size() }
    }

    private func target(_ app: NSRunningApplication, _ window: AXUIElement, _ top: Double) -> Target? {
        AXUIElementSetMessagingTimeout(window, 0.25)
        func writable(_ key: String) -> Bool {
            var result = DarwinBoolean(false)
            return AXUIElementIsAttributeSettable(window, key as CFString, &result) == .success && result.boolValue
        }
        guard read(window, kAXSubroleAttribute) as? String == kAXStandardWindowSubrole,
              read(window, kAXMinimizedAttribute) as? Bool == false,
              read(window, "AXFullScreen") as? Bool != true,
              let rect = frame(window), rect.width >= 160, rect.height >= 100,
              let area = NSScreen.screens.map({ screen in
                  let f = screen.visibleFrame
                  return CGRect(x: f.minX, y: top-f.maxY, width: f.width, height: f.height)
              }).first(where: { $0.contains(rect) }) else { return nil }
        return Target(app: app, window: window, frame: rect, area: area,
                      movable: writable(kAXPositionAttribute), sizable: writable(kAXSizeAttribute))
    }

    /// Other apps' windows in plain view on her display, front to back: nothing mostly covered is hers to pull out.
    private func inView(_ panel: CGRect, _ top: Double) -> [(app: NSRunningApplication, frame: CGRect)] {
        let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        guard let screen = NSScreen.screens.first(where: { $0.frame.contains(CGPoint(x: panel.midX, y: panel.midY)) }) ?? NSScreen.main else { return [] }
        let display = CGRect(x: screen.frame.minX, y: top-screen.frame.maxY, width: screen.frame.width, height: screen.frame.height)
        var above = [CGRect](), found = [(app: NSRunningApplication, frame: CGRect)]()
        for row in rows {
            guard row[kCGWindowLayer as String] as? Int == 0, (row[kCGWindowAlpha as String] as? Double ?? 1) > 0,
                  let pid = row[kCGWindowOwnerPID as String] as? Int, pid != Int(getpid()),
                  let object = row[kCGWindowBounds as String] as? [String: Any],
                  let rect = CGRect(dictionaryRepresentation: object as CFDictionary), rect.width > 0, rect.height > 0 else { continue }
            // A background agent's screen-sized surface (a cursor overlay, for example) is transparent: it covers nothing.
            if NSScreen.screens.contains(where: { rect.width >= $0.frame.width && rect.height >= $0.frame.height }),
               NSRunningApplication(processIdentifier: pid_t(pid))?.activationPolicy != .regular { continue }
            let hidden = above.reduce(0.0) { sum, other in
                let shared = other.intersection(rect)
                return shared.isNull ? sum : sum+shared.width*shared.height
            }
            above.append(rect)
            if display.contains(CGPoint(x: rect.midX, y: rect.midY)), hidden <= 0.25*rect.width*rect.height,
               let app = NSRunningApplication(processIdentifier: pid_t(pid)) { found.append((app, rect)) }
        }
        return found
    }
    private func targets(_ panel: CGRect, _ top: Double, forFun: Bool) -> [Target] {
        inView(panel, top).prefix(8).compactMap { app, rect in
            guard !forFun || leftAlone(app) else { return nil }
            let ax = AXUIElementCreateApplication(app.processIdentifier)
            AXUIElementSetMessagingTimeout(ax, 0.08)
            let window = (read(ax, kAXWindowsAttribute) as? [AXUIElement] ?? []).first { window in
                AXUIElementSetMessagingTimeout(window, 0.08)
                guard let f = frame(window) else { return false }
                return abs(f.minX-rect.minX) <= 1 && abs(f.minY-rect.minY) <= 1 && abs(f.width-rect.width) <= 1 && abs(f.height-rect.height) <= 1
            }
            return window.flatMap { target(app, $0, top) }
        }
    }

    private func destination(_ t: Target, _ kind: String) -> CGRect? {
        let f = t.frame, a = t.area
        let dx = f.midX < a.midX ? min(240, a.maxX-f.maxX) : max(-240, a.minX-f.minX)
        let dy = f.midY < a.midY ? min(140, a.maxY-f.maxY) : max(-140, a.minY-f.minY)
        var end = f
        switch kind {
        case "drag":
            end = f.offsetBy(dx: dx, dy: abs(dx) < 40 ? dy : 0)
        case "carry":
            // She holds it from underneath, so both ends need room for her below the window.
            let room = a.maxY-180-f.maxY
            guard room >= 0 else { return nil }
            let up = max(-140, a.minY-f.minY), down = min(140, room)
            end = f.offsetBy(dx: abs(dx) < 40 ? 0 : dx, dy: abs(dx) < 40 ? (down > -up ? down : up) : 0)
        case "resize":
            // She stands beside the bottom-right corner, so it needs room at both ends.
            let below = a.height/8, beside = a.width/16
            func length(_ size: Double, _ free: Double, _ most: Double, _ least: Double) -> Double {
                let grow = min(most, free).rounded(.down)
                return grow >= 40 ? size+grow : min(size, max(least, (size*5/6).rounded()))
            }
            end.size = CGSize(width: length(f.width, a.maxX-beside-f.maxX, a.width/6, 320),
                              height: length(f.height, a.maxY-below-f.maxY, a.height/6, 200))
            guard a.maxY-f.maxY >= below, a.maxY-end.maxY >= below, a.maxX-end.maxX >= beside else { return nil }
        default: return nil
        }
        guard end != f, a.contains(end), end.origin == f.origin || t.movable, end.size == f.size || t.sizable else { return nil }
        return end
    }

    private func begin(_ request: String, _ panel: CGRect, _ top: Double) -> Any {
        let forFun = request.hasSuffix("-fun")
        let kind = String(request.dropFirst(7).dropLast(forFun ? 4 : 0))
        guard ["drag", "carry", "resize", "undo"].contains(kind) else { return ["error": "Unknown window action."] }
        guard AXIsProcessTrusted() else {
            return ["error": "macOS does not let Avatar move windows yet. Turn Avatar on in System Settings, Privacy & Security, Accessibility."]
        }
        if let active, now-active.last < 0.5 { return ["error": "She is already moving a window."] }
        var plan: (target: Target, end: CGRect)?
        if kind == "undo" {
            if let undo, now-undo.at < 1800, !forFun || leftAlone(undo.action.target.app),
               let t = target(undo.action.target.app, undo.action.target.window, top), t.frame == undo.action.expected {
                plan = (t, undo.action.target.frame)
            }
            guard plan != nil else { return ["error": "There is no window to put back, or it has been moved since."] }
        } else {
            for t in targets(panel, top, forFun: forFun) {
                if let end = destination(t, kind) { plan = (t, end); break }
            }
            guard plan != nil else { return ["error": "No window here has room for that. Full-screen windows stay where they are."] }
        }
        serial += 1
        let id = "window-\(kind)-\(serial)"
        active = Action(id: id, kind: kind, target: plan!.target, end: plan!.end, expected: plan!.target.frame,
                        last: now, armed: now, input: input)
        return ["id": id]
    }

    /// `shift` moves her panel by the distance (y down) the part she holds has just moved.
    func perform(_ key: String, panel: () -> CGRect, shift: (Double, Double) -> Void) -> Any {
        guard let top = NSScreen.screens.first?.frame.maxY else { return ["error": "Overlay unavailable"] }
        if key.hasPrefix("window-") { return begin(key, panel(), top) }
        let failure = ["error": "Window changed or movement interrupted."]
        guard var action = active, key == "track-"+action.id || key == "advance-"+action.id else { return failure }
        active = nil
        guard now-action.armed < 8, now-action.last <= 0.5, input == action.input, !interrupted,
              let t = target(action.target.app, action.target.window, top),
              t.area == action.target.area, t.frame == action.expected else { return failure }
        action.last = now
        var done = false
        if key.hasPrefix("advance-") {
            if action.start == nil { action.start = now }
            let u = min(1, (now-action.start!)/1.25)
            let b = u*u*u*(10+u*(-15+6*u))
            let f = action.target.frame, end = action.end
            func mix(_ x: Double, _ y: Double) -> Double { x == y || u == 1 ? y : (x+(y-x)*b).rounded() }
            let lift = action.kind == "carry" ? min(72, min(f.minY,end.minY)-t.area.minY)*4*b*(1-b) : 0
            // Mix edges, not lengths, so an edge that stays put never jitters.
            let x = mix(f.minX, end.minX), y = mix(f.minY, end.minY)
            let next = CGRect(x: x, y: y-lift.rounded(),
                              width: f.width == end.width ? f.width : mix(f.maxX, end.maxX)-x,
                              height: f.height == end.height ? f.height : mix(f.maxY, end.maxY)-y)
            guard t.area.contains(next), input == action.input else { return failure }
            done = u == 1
            if next != t.frame {
                // Recorded first, so an action interrupted at any point can still be undone.
                if action.kind != "undo" { undo = (now, action) }
                set(t.window, t.frame, next)
                var actual = frame(t.window)
                if done, let now = actual, now != next { set(t.window, now, next); actual = frame(t.window) }
                undo?.action.expected = actual ?? next
                guard let actual else { return failure }
                action.expected = actual
                let corner = action.kind == "resize", old = t.frame
                shift(corner ? actual.maxX-old.maxX : actual.minX-old.minX, corner ? actual.maxY-old.maxY : actual.minY-old.minY)
                // Apps may round to whole cells. One that refuses the rest ends the action here.
                if abs(actual.minX-next.minX) > 2 || abs(actual.minY-next.minY) > 2 ||
                    abs(actual.width-next.width) > 64 || abs(actual.height-next.height) > 64 { done = true }
            }
            if done && action.kind == "undo" && action.expected == end { undo = nil }
        }
        if !done { active = action }
        let origin = panel()
        func local(_ r: CGRect) -> [String: Any] {
            ["x": r.minX-origin.minX, "y": r.minY-top+origin.maxY, "width": r.width, "height": r.height]
        }
        var reply = local(action.expected)
        reply["to"] = local(done ? action.expected : action.end)
        reply["work"] = local(action.target.area)
        reply["corner"] = "bottom-right"
        reply["done"] = done
        return reply
    }
}
