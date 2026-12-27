import AppKit
@_cdecl("assistant_avatar_overlay_guidance_human_control")
func avatarOverlayGuidanceHumanControl(_ handle: UnsafeMutableRawPointer?, _ held: Bool) -> Bool {
    guard Thread.isMainThread, let handle else { return false }
    let address = UInt(bitPattern: handle)
    MainActor.assumeIsolated {
        Unmanaged<AvatarOverlayController>.fromOpaque(UnsafeMutableRawPointer(bitPattern: address)!).takeUnretainedValue().setHumanDesktopControl(held)
    }
    return true
}
@_cdecl("assistant_avatar_overlay_guidance_element")
func avatarOverlayGuidanceElement(_ handle: UnsafeMutableRawPointer?, _ request: UnsafePointer<CChar>?, _ output: UnsafeMutablePointer<CChar>?, _ capacity: Int32) -> Int32 {
    guard Thread.isMainThread, let handle, let request else { return -1 }
    let data = Data(String(cString: request).utf8)
    guard data.count <= 4096, let query = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return -1 }
    let address = UInt(bitPattern: handle)
    let result: Data? = MainActor.assumeIsolated {
        let controller = Unmanaged<AvatarOverlayController>.fromOpaque(UnsafeMutableRawPointer(bitPattern: address)!).takeUnretainedValue()
        return try? JSONSerialization.data(withJSONObject: controller.inspectGuidanceElement(query))
    }
    return writeGuidanceJSON(result, output, capacity)
}
@_cdecl("assistant_avatar_overlay_guidance_state")
func avatarOverlayGuidanceState(_ handle: UnsafeMutableRawPointer?, _ output: UnsafeMutablePointer<CChar>?, _ capacity: Int32) -> Int32 {
    guard Thread.isMainThread, let handle else { return -1 }
    let address = UInt(bitPattern: handle)
    let result: Data? = MainActor.assumeIsolated {
        let controller = Unmanaged<AvatarOverlayController>.fromOpaque(UnsafeMutableRawPointer(bitPattern: address)!).takeUnretainedValue()
        return try? JSONSerialization.data(withJSONObject: controller.guidanceState)
    }
    return writeGuidanceJSON(result, output, capacity)
}
@_cdecl("assistant_avatar_overlay_guidance_execution")
func avatarOverlayGuidanceExecution(_ handle: UnsafeMutableRawPointer?, _ request: UnsafePointer<CChar>?) -> Bool {
    guard Thread.isMainThread, let handle, let request,
          let event = AvatarGuidanceExecution.decode(Data(String(cString: request).utf8)) else { return false }
    let address = UInt(bitPattern: handle)
    return MainActor.assumeIsolated {
        Unmanaged<AvatarOverlayController>.fromOpaque(UnsafeMutableRawPointer(bitPattern: address)!).takeUnretainedValue().observeGuidanceExecution(event)
    }
}

private func writeGuidanceJSON(_ data: Data?, _ output: UnsafeMutablePointer<CChar>?, _ capacity: Int32) -> Int32 {
    guard let data, let output, capacity > 0, data.count+1 <= Int(capacity), capacity <= 65536 else { return -1 }
    data.withUnsafeBytes { bytes in
        if let base = bytes.baseAddress { memcpy(output, base, data.count) }
    }
    output[data.count] = 0
    return Int32(data.count)
}

@_cdecl("assistant_avatar_overlay_placement_targets")
func avatarOverlayPlacementTargets(_ handle: UnsafeMutableRawPointer?, _ output: UnsafeMutablePointer<CChar>?, _ capacity: Int32) -> Int32 {
    guard Thread.isMainThread, let handle else { return -1 }
    let address = UInt(bitPattern: handle)
    let data: Data? = MainActor.assumeIsolated {
        let controller = Unmanaged<AvatarOverlayController>.fromOpaque(UnsafeMutableRawPointer(bitPattern: address)!).takeUnretainedValue()
        return try? JSONEncoder().encode(controller.inspectPlacementTargets())
    }
    return writeGuidanceJSON(data, output, capacity)
}

@_cdecl("assistant_avatar_overlay_guidance_placement")
func avatarOverlayGuidancePlacement(_ handle: UnsafeMutableRawPointer?, _ request: UnsafePointer<CChar>?, _ output: UnsafeMutablePointer<CChar>?, _ capacity: Int32) -> Int32 {
    guard Thread.isMainThread, let handle, let request else { return -1 }
    let data = Data(String(cString: request).utf8)
    guard let command = AvatarGuidancePlacementCommand.decode(data) else { return -1 }
    let address = UInt(bitPattern: handle)
    let result: Data? = MainActor.assumeIsolated {
        let controller = Unmanaged<AvatarOverlayController>.fromOpaque(UnsafeMutableRawPointer(bitPattern: address)!).takeUnretainedValue()
        return try? JSONSerialization.data(withJSONObject: controller.guidePlacement(command))
    }
    return writeGuidanceJSON(result, output, capacity)
}

// Main-thread, window-local C ABI for a derivative Tauri plugin. No app/host startup.
// The derivative owns a dedicated NSPanel, borrowing the existing main content view.
// The ordinary source window is restored on dispose; no new WebView or host is built.
@_cdecl("assistant_avatar_overlay_attach")
func avatarOverlayAttach(_ window: UnsafeMutableRawPointer?) -> UnsafeMutableRawPointer? {
    guard Thread.isMainThread, let window else { return nil }
    let windowAddress = UInt(bitPattern: window)
    let address: UInt = MainActor.assumeIsolated {
        let pointer = UnsafeMutableRawPointer(bitPattern: windowAddress)!
        let object = Unmanaged<AnyObject>.fromOpaque(pointer).takeUnretainedValue()
        guard let source = object as? NSWindow, let controller = AvatarOverlayController(sourceWindow: source) else { return 0 }
        controller.show()
        return UInt(bitPattern: Unmanaged.passRetained(controller).toOpaque())
    }
    return address == 0 ? nil : UnsafeMutableRawPointer(bitPattern: address)
}

@_cdecl("assistant_avatar_overlay_dispose")
func avatarOverlayDispose(_ handle: UnsafeMutableRawPointer?) {
    guard Thread.isMainThread, let handle else { return }
    let handleAddress = UInt(bitPattern: handle)
    MainActor.assumeIsolated {
        let pointer = UnsafeMutableRawPointer(bitPattern: handleAddress)!
        let controller = Unmanaged<AvatarOverlayController>.fromOpaque(pointer).takeRetainedValue()
        controller.dispose()
    }
}

@_cdecl("assistant_avatar_overlay_move_by")
func avatarOverlayMoveBy(_ handle: UnsafeMutableRawPointer?, _ x: Double, _ y: Double) -> Bool {
    guard Thread.isMainThread, let handle, x.isFinite, y.isFinite,
          abs(x) <= 4096, abs(y) <= 4096 else { return false }
    let handleAddress = UInt(bitPattern: handle)
    return MainActor.assumeIsolated {
        let pointer = UnsafeMutableRawPointer(bitPattern: handleAddress)!
        return Unmanaged<AvatarOverlayController>.fromOpaque(pointer).takeUnretainedValue().moveBy(x: x, y: y)
    }
}

@_cdecl("assistant_avatar_overlay_set_regions")
func avatarOverlaySetRegions(_ handle: UnsafeMutableRawPointer?, _ json: UnsafePointer<CChar>?, _ width: Double, _ height: Double) -> Bool {
    guard Thread.isMainThread, let handle, let json else { return false }
    // Rust caller must bound UTF-8 input to 8 KiB before entering this ABI.
    let payload = Data(String(cString: json).utf8)
    guard payload.count <= 8192, let regions = try? JSONDecoder().decode([AvatarHitRegion].self, from: payload), regions.count <= 32 else { return false }
    let handleAddress = UInt(bitPattern: handle)
    return MainActor.assumeIsolated {
        let pointer = UnsafeMutableRawPointer(bitPattern: handleAddress)!
        return Unmanaged<AvatarOverlayController>.fromOpaque(pointer).takeUnretainedValue().setRegions(regions, width: width, height: height)
    }
}

@_cdecl("assistant_avatar_overlay_set_visible")
func avatarOverlaySetVisible(_ handle: UnsafeMutableRawPointer?, _ visible: Bool) -> Bool {
    guard Thread.isMainThread, let handle else { return false }
    let address = UInt(bitPattern: handle)
    return MainActor.assumeIsolated {
        let pointer = UnsafeMutableRawPointer(bitPattern: address)!
        return Unmanaged<AvatarOverlayController>.fromOpaque(pointer).takeUnretainedValue().setVisible(visible)
    }
}

@_cdecl("assistant_avatar_overlay_is_visible")
func avatarOverlayIsVisible(_ handle: UnsafeMutableRawPointer?) -> Bool {
    guard Thread.isMainThread, let handle else { return false }
    let address = UInt(bitPattern: handle)
    return MainActor.assumeIsolated {
        let pointer = UnsafeMutableRawPointer(bitPattern: address)!
        return Unmanaged<AvatarOverlayController>.fromOpaque(pointer).takeUnretainedValue().isVisible
    }
}

@_cdecl("assistant_avatar_overlay_geometry")
func avatarOverlayGeometry(_ handle:UnsafeMutableRawPointer?,_ json:UnsafePointer<CChar>?) -> Int32 {
    guard Thread.isMainThread,let handle else {return -1}
    let address=UInt(bitPattern:handle)
    var geometry:AvatarGeometry?
    if let json {let data=Data(String(cString:json).utf8);guard data.count<=2048,let value=try? JSONDecoder().decode(AvatarGeometry.self,from:data),value.valid else {return -1};geometry=value}
    return MainActor.assumeIsolated {let controller=Unmanaged<AvatarOverlayController>.fromOpaque(UnsafeMutableRawPointer(bitPattern:address)!).takeUnretainedValue();if let geometry,!controller.setGeometry(geometry) {return -1};return controller.placement}
}
@_cdecl("assistant_avatar_overlay_mode")
func avatarOverlayMode(_ handle:UnsafeMutableRawPointer?,_ mode:Int32) -> Bool {
    guard Thread.isMainThread,let handle else {return false};let address=UInt(bitPattern:handle)
    return MainActor.assumeIsolated {Unmanaged<AvatarOverlayController>.fromOpaque(UnsafeMutableRawPointer(bitPattern:address)!).takeUnretainedValue().setMode(mode)}
}

@_cdecl("assistant_avatar_overlay_debug")
func avatarOverlayDebug(_ handle:UnsafeMutableRawPointer?,_ enabled:Bool){
    guard Thread.isMainThread,let handle else{return};let address=UInt(bitPattern:handle)
    MainActor.assumeIsolated {Unmanaged<AvatarOverlayController>.fromOpaque(UnsafeMutableRawPointer(bitPattern:address)!).takeUnretainedValue().setDebug(enabled)}
}

@_cdecl("assistant_avatar_overlay_cursor")
func avatarOverlayCursor(_ handle:UnsafeMutableRawPointer?,_ x:UnsafeMutablePointer<Double>?,_ y:UnsafeMutablePointer<Double>?) -> Bool {
    guard Thread.isMainThread,let handle,let x,let y else{return false}
    let address=UInt(bitPattern:handle)
    let point=MainActor.assumeIsolated {Unmanaged<AvatarOverlayController>.fromOpaque(UnsafeMutableRawPointer(bitPattern:address)!).takeUnretainedValue().cursorInContent}
    x.pointee=point.x;y.pointee=point.y;return point.x.isFinite&&point.y.isFinite
}

@_cdecl("assistant_avatar_overlay_space_transitions")
func avatarOverlaySpaceTransitions(_ handle:UnsafeMutableRawPointer?) -> UInt32 {
    guard Thread.isMainThread,let handle else{return 0};let address=UInt(bitPattern:handle)
    return MainActor.assumeIsolated {Unmanaged<AvatarOverlayController>.fromOpaque(UnsafeMutableRawPointer(bitPattern:address)!).takeUnretainedValue().spaceTransitionCount}
}

@_cdecl("assistant_avatar_overlay_clicks")
func avatarOverlayClicks(_ handle:UnsafeMutableRawPointer?) -> UInt32 {
    guard Thread.isMainThread,let handle else{return 0};let address=UInt(bitPattern:handle)
    return MainActor.assumeIsolated {Unmanaged<AvatarOverlayController>.fromOpaque(UnsafeMutableRawPointer(bitPattern:address)!).takeUnretainedValue().avatarClickCount}
}

@_cdecl("assistant_avatar_overlay_visible_bounds")
func avatarOverlayVisibleBounds(_ handle:UnsafeMutableRawPointer?,_ x:UnsafeMutablePointer<Double>?,_ y:UnsafeMutablePointer<Double>?,_ width:UnsafeMutablePointer<Double>?,_ height:UnsafeMutablePointer<Double>?) -> Bool {
    guard Thread.isMainThread,let handle,let x,let y,let width,let height else{return false}
    let address=UInt(bitPattern:handle)
    let rect=MainActor.assumeIsolated {Unmanaged<AvatarOverlayController>.fromOpaque(UnsafeMutableRawPointer(bitPattern:address)!).takeUnretainedValue().visibleContentBounds}
    guard let rect else{return false}
    x.pointee=rect.minX;y.pointee=rect.minY;width.pointee=rect.width;height.pointee=rect.height
    return true
}

@_cdecl("assistant_avatar_overlay_context_click")
func avatarOverlayContextClick(_ handle:UnsafeMutableRawPointer?,_ x:UnsafeMutablePointer<Double>?,_ y:UnsafeMutablePointer<Double>?) -> UInt32 {
    guard Thread.isMainThread,let handle,let x,let y else{return 0}
    let address=UInt(bitPattern:handle)
    let value=MainActor.assumeIsolated {let c=Unmanaged<AvatarOverlayController>.fromOpaque(UnsafeMutableRawPointer(bitPattern:address)!).takeUnretainedValue();return (c.contextClickCount,c.contextClickPoint)}
    x.pointee=value.1.x;y.pointee=value.1.y;return value.0
}

@_cdecl("assistant_avatar_overlay_pointer_click")
func avatarOverlayPointerClick(_ handle:UnsafeMutableRawPointer?,_ x:UnsafeMutablePointer<Double>?,_ y:UnsafeMutablePointer<Double>?) -> UInt32 {
    guard Thread.isMainThread,let handle,let x,let y else{return 0}
    let address=UInt(bitPattern:handle)
    let value=MainActor.assumeIsolated {let c=Unmanaged<AvatarOverlayController>.fromOpaque(UnsafeMutableRawPointer(bitPattern:address)!).takeUnretainedValue();return (c.pointerClickCount,c.pointerClickPoint)}
    x.pointee=value.1.x;y.pointee=value.1.y;return value.0
}

// Authoritative AppKit double clicks and borrowed-panel movement for local UI only.
@_cdecl("assistant_avatar_overlay_double_clicks")
func avatarOverlayDoubleClicks(_ handle:UnsafeMutableRawPointer?) -> UInt32 {
    guard Thread.isMainThread,let handle else{return 0};let address=UInt(bitPattern:handle)
    return MainActor.assumeIsolated {Unmanaged<AvatarOverlayController>.fromOpaque(UnsafeMutableRawPointer(bitPattern:address)!).takeUnretainedValue().avatarDoubleClickCount}
}
@_cdecl("assistant_avatar_overlay_panel_position")
func avatarOverlayPanelPosition(_ handle:UnsafeMutableRawPointer?,_ x:UnsafeMutablePointer<Double>?,_ y:UnsafeMutablePointer<Double>?) -> Bool {
    guard Thread.isMainThread,let handle,let x,let y else{return false};let address=UInt(bitPattern:handle)
    let value=MainActor.assumeIsolated {let c=Unmanaged<AvatarOverlayController>.fromOpaque(UnsafeMutableRawPointer(bitPattern:address)!).takeUnretainedValue();return (c.presentationOrigin,c.presentationDragging)}
    x.pointee=value.0.x;y.pointee=value.0.y;return value.1
}

@_cdecl("assistant_avatar_overlay_single_clicks")
func avatarOverlaySingleClicks(_ handle:UnsafeMutableRawPointer?) -> UInt32 {
    guard Thread.isMainThread,let handle else{return 0};let address=UInt(bitPattern:handle)
    return MainActor.assumeIsolated {Unmanaged<AvatarOverlayController>.fromOpaque(UnsafeMutableRawPointer(bitPattern:address)!).takeUnretainedValue().avatarSingleClickCount}
}

@_cdecl("assistant_avatar_overlay_resize")
func avatarOverlayResize(_ handle:UnsafeMutableRawPointer?,_ width:Double,_ height:Double) -> Bool {
    guard Thread.isMainThread,let handle else{return false};let address=UInt(bitPattern:handle)
    return MainActor.assumeIsolated {Unmanaged<AvatarOverlayController>.fromOpaque(UnsafeMutableRawPointer(bitPattern:address)!).takeUnretainedValue().resize(width:width,height:height)}
}

// Cached attachment bounds, converted into the borrowed WebView's coordinates.
// This adds no window discovery, screenshot capture, or permission requests.
@_cdecl("assistant_avatar_overlay_support_bounds")
func avatarOverlaySupportBounds(_ handle:UnsafeMutableRawPointer?,_ x:UnsafeMutablePointer<Double>?,_ y:UnsafeMutablePointer<Double>?,_ width:UnsafeMutablePointer<Double>?,_ height:UnsafeMutablePointer<Double>?) -> Bool {
    guard Thread.isMainThread,let handle,let x,let y,let width,let height else{return false}
    let address=UInt(bitPattern:handle)
    let rect=MainActor.assumeIsolated {Unmanaged<AvatarOverlayController>.fromOpaque(UnsafeMutableRawPointer(bitPattern:address)!).takeUnretainedValue().supportContentBounds}
    guard let rect else{return false}
    x.pointee=rect.minX;y.pointee=rect.minY;width.pointee=rect.width;height.pointee=rect.height;return true
}

@_cdecl("assistant_avatar_window_action")
func avatarWindowAction(_ handle: UnsafeMutableRawPointer?, _ request: UnsafePointer<CChar>?,
                        _ output: UnsafeMutablePointer<CChar>?, _ capacity: Int32) -> Int32 {
    guard Thread.isMainThread, let handle, let request, let key = String(validatingCString: request),
          key.utf8.count <= 128, output != nil, capacity > 0, capacity <= 65536 else { return -1 }
    let address = UInt(bitPattern: handle)
    let data = MainActor.assumeIsolated {
        let controller = Unmanaged<AvatarOverlayController>.fromOpaque(UnsafeMutableRawPointer(bitPattern: address)!).takeUnretainedValue()
        return try? JSONSerialization.data(withJSONObject: controller.windowAction(key))
    }
    return writeGuidanceJSON(data, output, capacity)
}
