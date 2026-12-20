// Compile as main.swift with AvatarOverlayController.swift and AvatarGeometryDebug.swift.
// Exercises real CoreGraphics window bounds/z-order, rather than supplying a
// fake attachment receipt or exposing a controller mutation just for tests.
import AppKit
import CoreGraphics
final class BackgroundWindow:NSWindow {override func constrainFrameRect(_ frameRect:NSRect,to screen:NSScreen?)->NSRect {frameRect}}
let app=NSApplication.shared
app.setActivationPolicy(.accessory)
MainActor.assumeIsolated {
    let screen=NSScreen.main!
    let background=BackgroundWindow(contentRect:screen.frame,styleMask:[.borderless],backing:.buffered,defer:false)
    background.isOpaque=false;background.backgroundColor=NSColor.clear
    let target=NSWindow(contentRect:NSRect(x:screen.frame.midX-150,y:screen.frame.midY-100,width:300,height:200),styleMask:[.titled],backing:.buffered,defer:false)
    for window in [background,target] {window.animationBehavior = .none;window.hasShadow=false;window.isReleasedWhenClosed=false;window.collectionBehavior=[.canJoinAllSpaces,.fullScreenAuxiliary];window.ignoresMouseEvents=true}
    defer {target.close();background.close()}
    background.orderBack(nil);target.orderFrontRegardless()
    app.finishLaunching()
    func scene()->[AvatarWindowSupport.Window] {
        RunLoop.current.run(until:Date(timeIntervalSinceNow:0.1))
        let rows=CGWindowListCopyWindowInfo([.optionOnScreenOnly,.excludeDesktopElements],kCGNullWindowID) as? [[String:Any]] ?? []
        let scene:[AvatarWindowSupport.Window]=rows.compactMap {row in
            guard (row[kCGWindowIsOnscreen as String] as? Bool ?? false),
                  let id=row[kCGWindowNumber as String] as? Int,
                  [background.windowNumber,target.windowNumber].contains(id),
                  let bounds=row[kCGWindowBounds as String] as? [String:Any],
                  let rect=CGRect(dictionaryRepresentation:bounds as CFDictionary) else{return nil}
            return (id,NSRect(x:rect.minX,y:screen.frame.maxY-rect.maxY,width:rect.width,height:rect.height),false)
        }
        FileHandle.standardError.write(Data("scene \(scene) target=\(target.windowNumber) background=\(background.windowNumber) display=\(screen.frame)\n".utf8))
        return scene
    }
    let behind=scene()
    precondition(behind.count==2,"Native fixture windows must be on this desktop")
    precondition(behind.map(\.id)==[target.windowNumber,background.windowNumber],"Native front-to-back order must match the fixture")
    precondition(AvatarWindowSupport.visibleTarget(target.windowNumber,fraction:0.5,windows:behind) != nil,"A background full-screen surface must not detach a visible support")
    precondition(!AvatarWindowSupport.fullScreen(behind,on:screen.frame),"A background full-screen surface must not disable Dock seating")
    background.orderFrontRegardless()
    let covered=scene()
    precondition(AvatarWindowSupport.fullScreen(covered,on:screen.frame),"A foreground full-screen surface must retain fullscreen behavior")
    precondition(covered.first?.id==background.windowNumber,"Foreground occluder must be present")
    precondition(AvatarWindowSupport.visibleTarget(target.windowNumber,fraction:0.5,windows:covered)==nil,"A covered support edge must detach")
    background.orderOut(nil);target.orderFrontRegardless()
    precondition(AvatarWindowSupport.visibleTarget(target.windowNumber,fraction:0.5,windows:scene()) != nil,"Uncovering the edge must restore eligibility")
    target.orderOut(nil)
    precondition(AvatarWindowSupport.visibleTarget(target.windowNumber,fraction:0.5,windows:scene())==nil,"A hidden support must detach")
    print("PASS: native background, occlusion, uncovering, and hidden-window eligibility")
}
