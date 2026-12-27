//! Windows owner of the avatar overlay.
//!
//! The avatar is an ordinary transparent, frameless, always-on-top Tauri window
//! (no taskbar entry) that the host creates. This module attaches the platform
//! behaviour the macOS NSPanel provides: click-through outside the avatar's hit
//! regions, per-monitor-DPI placement, and sitting on window, taskbar and display
//! edges. The rules live in `placement.rs`; this file only observes the OS into a
//! `Frame` and applies the engine's `Output`. Everything runs on the main thread.
use crate::placement::{Desktop, Engine, Errand, Frame, Geometry, Monitor, Output, PlacementReply, Point, Rect, Support};
use crate::window_target::AVATAR_WINDOW_LABEL;
use std::{
    ffi::c_void,
    sync::{
        atomic::{AtomicBool, AtomicIsize, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager, WebviewWindow, Wry};
use windows_sys::{core::BOOL, Win32::{
    Foundation::{CloseHandle, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM},
    Graphics::{
        Dwm::{
            DwmFlush, DwmGetWindowAttribute, DwmSetWindowAttribute, DWMNCRP_DISABLED, DWMWA_BORDER_COLOR,
            DWMWA_CLOAKED, DWMWA_COLOR_NONE, DWMWA_EXTENDED_FRAME_BOUNDS,
            DWMWA_NCRENDERING_POLICY, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_DONOTROUND,
        },
        Gdi::{ClientToScreen, EnumDisplayMonitors, GetMonitorInfoW, SetWindowRgn, HDC, HMONITOR, MONITORINFO},
    },
    System::Threading::{GetCurrentProcessId, OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION},
    UI::{
        HiDpi::{GetDpiForMonitor, GetDpiForWindow, MDT_EFFECTIVE_DPI},
        Input::KeyboardAndMouse::{GetAsyncKeyState, GetDoubleClickTime, VK_LBUTTON, VK_RBUTTON},
        Shell::{DefSubclassProc, SetWindowSubclass},
        WindowsAndMessaging::{
            EnumWindows, GetWindow, GW_CHILD, GetAncestor, GetClassNameW, GetClientRect, GetCursorPos, GetSystemMetrics,
            GetWindowLongPtrW, GetWindowRect, GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindowVisible,
            SetWindowLongPtrW, SetWindowPos, ShowWindow, SW_HIDE, SW_SHOWNA, SystemParametersInfoW, WindowFromPoint, GA_ROOT,
            GWL_EXSTYLE, HWND_TOPMOST, SM_CXDOUBLECLK, SM_SWAPBUTTON, GWL_STYLE, SPI_GETCLIENTAREAANIMATION,
            SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOOWNERZORDER, SWP_NOSENDCHANGING,
            SWP_NOSIZE, SWP_NOZORDER, WS_BORDER, WS_CAPTION, WS_DLGFRAME, WS_THICKFRAME,
            WS_EX_APPWINDOW, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
            WS_EX_TRANSPARENT, WM_NCACTIVATE, WM_NCPAINT,
        },
    },
}};

/// The longest wait for the next look at the desktop when nothing is being shown.
const TICK: Duration = Duration::from_millis(16);
/// Windows enumerated per discovery; a desktop rarely has more visible top-level windows.
const MAX_WINDOWS: usize = 256;
/// Move/resize without touching z-order or owner/sibling z-order (WebView2 bleed).
const MOVE_FLAGS: u32 = SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOSENDCHANGING | SWP_NOOWNERZORDER;

pub struct Overlay {
    window: WebviewWindow<Wry>,
    hwnd: isize,
    engine: Mutex<Engine>,
    ignoring: AtomicBool,
    /// The window she is behind; 0 in front of them all.
    layer: AtomicIsize,
    stop: AtomicBool,
    busy: AtomicBool,
    started: Instant,
    covered: Mutex<Option<(Instant, bool)>>,
}

/// One consistent look at the desktop.
struct Observation {
    scale: f64,
    origin: Point,
    size: Point,
    cursor: Point,
    primary: bool,
    secondary: bool,
    over_overlay: bool,
    reduced_motion: bool,
    monitors: Vec<Monitor>,
    click_seconds: f64,
    click_slop: f64,
}

impl Observation {
    fn frame(&self, now: f64) -> Frame<'_> {
        Frame {
            now,
            scale: self.scale,
            origin: self.origin,
            size: self.size,
            cursor: self.cursor,
            primary_down: self.primary,
            secondary_down: self.secondary,
            cursor_over_overlay: self.over_overlay,
            reduced_motion: self.reduced_motion,
            monitors: &self.monitors,
            double_click_seconds: self.click_seconds,
            double_click_slop: self.click_slop,
        }
    }
}

fn hwnd_of(handle: isize) -> HWND {
    handle as *mut c_void
}

fn rect_of(r: &RECT) -> Rect {
    Rect::new(r.left as f64, r.top as f64, (r.right - r.left) as f64, (r.bottom - r.top) as f64)
}

fn host_bounds(monitor: &Monitor) -> Rect {
    let mut host = monitor.work;
    // Auto-hide can leave the entire monitor available. Avoid fullscreen.
    if host == monitor.frame && host.height > 1.0 {
        host.height -= 1.0;
    }
    host
}

/// With DWM's frame disabled, Windows still paints a classic title bar across
/// the overlay each time it gains or loses activation. Leave nothing to paint.
unsafe extern "system" fn skip_frame_paint(hwnd: HWND, message: u32, wparam: WPARAM, lparam: LPARAM, _: usize, _: usize) -> LRESULT {
    match message {
        WM_NCPAINT => 0,
        // -1 keeps the activation change and skips only the caption repaint.
        WM_NCACTIVATE => DefSubclassProc(hwnd, message, wparam, -1),
        _ => DefSubclassProc(hwnd, message, wparam, lparam),
    }
}

fn frameless_style(style: u32) -> u32 {
    style & !(WS_CAPTION | WS_THICKFRAME | WS_BORDER | WS_DLGFRAME)
}

pub fn monitors() -> Vec<Monitor> {
    unsafe extern "system" fn collect(monitor: HMONITOR, _: HDC, _: *mut RECT, data: LPARAM) -> BOOL {
        let out = &mut *(data as *mut Vec<Monitor>);
        let mut info: MONITORINFO = std::mem::zeroed();
        info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
        if GetMonitorInfoW(monitor, &mut info) != 0 {
            let (mut dpi_x, mut dpi_y) = (96u32, 96u32);
            let scale = if GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &mut dpi_x, &mut dpi_y) == 0 && dpi_x > 0 {
                dpi_x as f64 / 96.0
            } else {
                1.0
            };
            out.push(Monitor { frame: rect_of(&info.rcMonitor), work: rect_of(&info.rcWork), scale });
        }
        1
    }
    let mut out: Vec<Monitor> = Vec::new();
    unsafe { EnumDisplayMonitors(std::ptr::null_mut(), std::ptr::null(), Some(collect), &mut out as *mut _ as LPARAM) };
    // A stable order keeps taskbar seat ids meaningful across ticks.
    out.sort_by(|a, b| (a.frame.x, a.frame.y).partial_cmp(&(b.frame.x, b.frame.y)).unwrap_or(std::cmp::Ordering::Equal));
    out
}

fn button(vk: u16) -> bool {
    (unsafe { GetAsyncKeyState(vk as i32) } as u16) & 0x8000 != 0
}

/// Bounds of a window as the person sees it (without the invisible resize border).
fn visible_bounds(hwnd: HWND) -> Option<Rect> {
    let mut frame: RECT = unsafe { std::mem::zeroed() };
    let ok = unsafe {
        DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS as u32, &mut frame as *mut _ as *mut c_void, std::mem::size_of::<RECT>() as u32)
    } == 0;
    if !ok && unsafe { GetWindowRect(hwnd, &mut frame) } == 0 {
        return None;
    }
    Some(rect_of(&frame))
}

fn class_name(hwnd: HWND) -> String {
    let mut buffer = [0u16; 64];
    let len = unsafe { GetClassNameW(hwnd, buffer.as_mut_ptr(), buffer.len() as i32) };
    String::from_utf16_lossy(&buffer[..len.max(0) as usize])
}

/// A window the avatar may sit on: a real, visible, interactive window of another process.
fn support_of(hwnd: HWND, own_pid: u32) -> Option<Support> {
    unsafe {
        if IsWindowVisible(hwnd) == 0 || IsIconic(hwnd) != 0 {
            return None;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, &mut pid);
        if pid == own_pid {
            return None;
        }
        let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
        // Palettes and click-through overlays (game bars, screen annotators) are not seats.
        if ex & WS_EX_TOOLWINDOW != 0 || (ex & WS_EX_LAYERED != 0 && ex & WS_EX_TRANSPARENT != 0) {
            return None;
        }
        let mut cloaked = 0u32;
        let known = DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED as u32, &mut cloaked as *mut _ as *mut c_void, 4) == 0;
        if known && cloaked != 0 {
            return None;
        }
    }
    if matches!(class_name(hwnd).as_str(), "Progman" | "WorkerW" | "Shell_TrayWnd" | "Shell_SecondaryTrayWnd") {
        return None;
    }
    let rect = visible_bounds(hwnd)?;
    (rect.width >= 80.0 && rect.height >= 20.0).then_some(Support { id: hwnd as isize, rect, taskbar: false })
}

/// The windows centred on this screen that others hide no more than a quarter of.
fn in_view(windows: &[Support], screen: &Rect) -> Vec<isize> {
    let shared = |a: &Rect, b: &Rect| {
        (a.right().min(b.right()) - a.x.max(b.x)).max(0.0) * (a.bottom().min(b.bottom()) - a.y.max(b.y)).max(0.0)
    };
    windows.iter().enumerate().filter(|(i, w)| {
        let (x, y) = (w.rect.x + w.rect.width / 2.0, w.rect.y + w.rect.height / 2.0);
        let hidden: f64 = windows[..*i].iter().map(|above| shared(&above.rect, &w.rect)).sum();
        x >= screen.x && x < screen.right() && y >= screen.y && y < screen.bottom() && hidden <= 0.25 * w.rect.width * w.rect.height
    }).map(|(_, w)| w.id).collect()
}

struct Win32Desktop {
    own_pid: u32,
}

impl Desktop for Win32Desktop {
    fn windows(&mut self) -> Vec<Support> {
        struct Collect {
            pid: u32,
            out: Vec<Support>,
        }
        unsafe extern "system" fn each(hwnd: HWND, data: LPARAM) -> BOOL {
            let state = &mut *(data as *mut Collect);
            if let Some(support) = support_of(hwnd, state.pid) {
                state.out.push(support);
            }
            (state.out.len() < MAX_WINDOWS) as BOOL
        }
        let mut state = Collect { pid: self.own_pid, out: Vec::new() };
        // EnumWindows walks the desktop front to back.
        unsafe { EnumWindows(Some(each), &mut state as *mut _ as LPARAM) };
        state.out
    }

    fn window_rect(&mut self, id: isize) -> Option<Rect> {
        support_of(hwnd_of(id), self.own_pid).map(|support| support.rect)
    }
}

impl Overlay {
    fn now(&self) -> f64 {
        self.started.elapsed().as_secs_f64()
    }

    pub fn layout_origin(&self)->Result<(f64,f64,f64),String>{
        self.observe().map(|v|(v.origin.x,v.origin.y,v.scale)).ok_or("Overlay unavailable.".into())
    }

    /// Other programs' windows on her display that are in plain view, front to back.
    pub fn windows_in_view(&self) -> Result<Vec<isize>, String> {
        self.with_engine(|engine, frame, desktop| {
            let Some(screen) = engine.current_monitor(frame).map(|m| m.frame) else { return Vec::new() };
            in_view(&desktop.windows(), &screen)
        })
    }

    fn observe(&self) -> Option<Observation> {
        let hwnd = hwnd_of(self.hwnd);
        unsafe {
            let dpi = GetDpiForWindow(hwnd);
            let mut client: RECT = std::mem::zeroed();
            let mut origin = POINT { x: 0, y: 0 };
            // The single WebView child is the engine's overscan coordinate space.
            let stage = GetWindow(hwnd, GW_CHILD);
            if stage.is_null() || GetClientRect(stage, &mut client) == 0 || ClientToScreen(stage, &mut origin) == 0 {
                return None;
            }
            let mut cursor = POINT { x: 0, y: 0 };
            if GetCursorPos(&mut cursor) == 0 {
                return None;
            }
            let swapped = GetSystemMetrics(SM_SWAPBUTTON) != 0;
            let (primary, secondary) = if swapped { (VK_RBUTTON, VK_LBUTTON) } else { (VK_LBUTTON, VK_RBUTTON) };
            let (primary, secondary) = (button(primary), button(secondary));
            let over_overlay = (primary || secondary) && {
                let under = WindowFromPoint(cursor);
                !under.is_null() && GetAncestor(under, GA_ROOT) == hwnd
            };
            let mut animations: BOOL = 1;
            SystemParametersInfoW(SPI_GETCLIENTAREAANIMATION, 0, &mut animations as *mut _ as *mut c_void, 0);
            Some(Observation {
                scale: if dpi == 0 { 1.0 } else { dpi as f64 / 96.0 },
                origin: Point { x: origin.x as f64, y: origin.y as f64 },
                size: Point { x: (client.right - client.left) as f64, y: (client.bottom - client.top) as f64 },
                cursor: Point { x: cursor.x as f64, y: cursor.y as f64 },
                primary,
                secondary,
                over_overlay,
                reduced_motion: animations == 0,
                monitors: monitors(),
                click_seconds: GetDoubleClickTime() as f64 / 1000.0,
                click_slop: (GetSystemMetrics(SM_CXDOUBLECLK) as f64 / 2.0).max(2.0),
            })
        }
    }

    fn desktop(&self) -> Win32Desktop {
        Win32Desktop { own_pid: unsafe { GetCurrentProcessId() } }
    }

    fn move_to(&self, origin: Point) {
        let Some(view) = self.observe() else { return };
        let _ = self.layout(origin, view.size, &view);
    }

    // Only the parent participates in desktop stacking. The WebView can
    // extend beyond it, preserving the camera, hit regions and scene origin.
    fn layout(&self, origin: Point, size: Point, view: &Observation) -> Result<(), String> {
        let mut frame = view.frame(self.now());
        frame.origin = origin;
        frame.size = size;
        let engine = self.engine.lock().map_err(|_| "Overlay lock failed.")?;
        let monitor = engine.current_monitor(&frame).ok_or("No display available.")?;
        let host = host_bounds(monitor);
        drop(engine);
        let hwnd = hwnd_of(self.hwnd);
        unsafe {
            let mut current: RECT = std::mem::zeroed();
            if GetWindowRect(hwnd, &mut current) == 0 {
                return Err("Overlay bounds unavailable.".into());
            }
            if rect_of(&current) == host {
                if origin == view.origin && size == view.size {
                    return Ok(());
                }
            } else if SetWindowPos(hwnd, std::ptr::null_mut(), host.x as i32, host.y as i32,
                host.width as i32, host.height as i32, MOVE_FLAGS) == 0 {
                return Err("Overlay placement failed.".into());
            }
        }
        self.window.as_ref().set_bounds(tauri::Rect {
            position: tauri::PhysicalPosition::new((origin.x - host.x).round() as i32, (origin.y - host.y).round() as i32).into(),
            size: tauri::PhysicalSize::new(size.x.round() as u32, size.y.round() as u32).into(),
        }).map_err(|e| e.to_string())
    }

    /// Keep the DWM composition style fixed while switching pointer routing.
    /// Tao's `set_ignore_cursor_events` toggles `WS_EX_LAYERED` and calls
    /// `SetWindowPos(SWP_FRAMECHANGED)` on every transition. That rebuilds the
    /// transparent window's DWM composition and can flash the taskbar as the
    /// moving avatar crosses hit regions. Retain the layered style for the life
    /// of the overlay and toggle only passthrough.
    fn set_click_through(&self, enabled: bool) {
        unsafe {
            let hwnd = hwnd_of(self.hwnd);
            let current = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
            let next = click_through_style(current, enabled);
            if next != current {
                SetWindowLongPtrW(hwnd, GWL_EXSTYLE, next as isize);
            }
        }
    }

    /// Tao can retain caption and border bits on a transparent undecorated
    /// window. Disable DWM non-client rendering and those frame styles once at
    /// attach so DWM cannot paint a shadow or a one-pixel border at the taskbar.
    fn remove_dwm_frame(&self) {
        unsafe {
            let hwnd = hwnd_of(self.hwnd);
            let policy = DWMNCRP_DISABLED;
            let corner = DWMWCP_DONOTROUND;
            let no_border = DWMWA_COLOR_NONE;
            DwmSetWindowAttribute(
                hwnd,
                DWMWA_NCRENDERING_POLICY as u32,
                &policy as *const _ as *const c_void,
                std::mem::size_of_val(&policy) as u32,
            );
            DwmSetWindowAttribute(
                hwnd,
                DWMWA_WINDOW_CORNER_PREFERENCE as u32,
                &corner as *const _ as *const c_void,
                std::mem::size_of_val(&corner) as u32,
            );
            DwmSetWindowAttribute(
                hwnd,
                DWMWA_BORDER_COLOR as u32,
                &no_border as *const _ as *const c_void,
                std::mem::size_of_val(&no_border) as u32,
            );
            let style = GetWindowLongPtrW(hwnd, GWL_STYLE) as u32;
            let next = frameless_style(style);
            if next != style {
                SetWindowLongPtrW(hwnd, GWL_STYLE, next as isize);
            }
            // Clear any leftover region punch-out. Do not touch z-order here:
            // Tauri already set always-on-top, and reasserting HWND_TOPMOST (or
            // reseating under the tray) from the 60 Hz loop fights every other
            // topmost window and flickers the desktop.
            SetWindowRgn(hwnd, std::ptr::null_mut(), 1);
            SetWindowPos(
                hwnd,
                std::ptr::null_mut(),
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED | SWP_NOSENDCHANGING,
            );
        }
        // A window can only be subclassed from the thread that owns it.
        let hwnd = self.hwnd;
        let _ = self.window.run_on_main_thread(move || unsafe {
            SetWindowSubclass(hwnd_of(hwnd), Some(skip_frame_paint), 1, 0);
        });
    }

    /// Take a place in the desktop's stack: just below one window, or above them all.
    /// Only on a change. Reasserting it every tick fights every other topmost window.
    fn stack(&self, layer: Option<isize>) {
        let next = layer.unwrap_or(0);
        if self.layer.swap(next, Ordering::SeqCst) == next {
            return;
        }
        let after = if next == 0 { HWND_TOPMOST } else { hwnd_of(next) };
        unsafe {
            SetWindowPos(hwnd_of(self.hwnd), after, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOSENDCHANGING | SWP_NOOWNERZORDER);
        }
    }

    fn apply(&self, out: Output, view: &Observation) {
        self.stack(out.layer);
        let _ = self.layout(out.origin.unwrap_or(view.origin), view.size, view);
        if self.ignoring.swap(out.ignore_cursor, Ordering::SeqCst) != out.ignore_cursor {
            self.set_click_through(out.ignore_cursor);
        }
        if let Some(scene) = out.scene {
            let detail = serde_json::json!({
                "revision": scene.revision,
                "panelPosition": {"x": scene.position.x, "y": scene.position.y, "dragging": scene.dragging},
                "visibleViewport": {"x": scene.visible.x, "y": scene.visible.y, "width": scene.visible.width, "height": scene.visible.height},
                "depth": scene.depth,
                "motion": scene.motion.map(|m| serde_json::json!({"kind": m.kind, "facing": m.facing, "progress": m.progress, "duration": m.duration, "nearness": m.nearness, "stage": m.stage})),
            });
            let _ = self.window.eval(format!("document.dispatchEvent(new CustomEvent('avatar-native-scene',{{detail:{detail}}}))"));
        }
    }

    /// Main-thread observation, once a displayed frame. A hidden or minimized overlay is left alone.
    fn tick(&self) {
        let hwnd = hwnd_of(self.hwnd);
        if unsafe { IsWindowVisible(hwnd) } == 0 {
            return;
        }
        let Some(view) = self.observe() else { return };
        let frame = view.frame(self.now());
        let Ok(mut engine) = self.engine.lock() else { return };
        let out = engine.tick(&frame, &mut self.desktop());
        drop(engine);
        self.apply(out, &view);
    }

    fn with_engine<T>(&self, job: impl FnOnce(&mut Engine, &Frame, &mut Win32Desktop) -> T) -> Result<T, String> {
        let view = self.observe().ok_or("Overlay window is unavailable.")?;
        let frame = view.frame(self.now());
        let mut engine = self.engine.lock().map_err(|_| "Overlay ownership lock failed.")?;
        Ok(job(&mut engine, &frame, &mut self.desktop()))
    }

    pub fn set_regions(&self, regions: Vec<Rect>, viewport: Point) -> Result<(), String> {
        self.with_engine(|engine, frame, _| engine.set_regions(regions, viewport, frame).map_err(str::to_owned))?
    }

    pub fn resize(&self, width: f64, height: f64) -> Result<(), String> {
        let (origin, scale) = self.with_engine(|engine, frame, _| (engine.resize(width, height, frame), frame.scale))?;
        let origin = origin.ok_or("Native overlay resize failed.")?;
        let view = self.observe().ok_or("Overlay unavailable.")?;
        self.layout(origin, Point { x: width * scale, y: height * scale }, &view)
    }

    pub fn move_by(&self, x: f64, y: f64) -> Result<(), String> {
        let origin = self.with_engine(|engine, frame, _| engine.move_by(x, y, frame))?.ok_or("Native movement failed.")?;
        self.move_to(origin);
        Ok(())
    }

    pub fn set_mode(&self, mode: i32) -> Result<(), String> {
        let origin = self.with_engine(|engine, frame, desktop| engine.set_mode(mode, frame, desktop))?;
        if let Some(origin) = origin {
            self.move_to(origin);
        }
        Ok(())
    }

    /// Optionally accept the renderer's latest geometry, then report native placement state.
    /// Whether an application really fills a display. Windows also says so for a
    /// full-screen click-through layer, such as the pointer Hermes' computer-use
    /// driver draws, and she must not go quiet for that.
    pub fn screen_covered(&self) -> bool {
        let Ok(mut seen) = self.covered.lock() else { return true };
        if let Some((at, covered)) = *seen {
            if at.elapsed().as_millis() < 500 {
                return covered;
            }
        }
        let covered = self
            .with_engine(|_, frame, desktop| {
                let windows = desktop.windows();
                frame.monitors.iter().any(|m| crate::placement::full_screen(&windows, &m.frame))
            })
            .unwrap_or(true);
        *seen = Some((Instant::now(), covered));
        covered
    }

    pub fn placement(&self, geometry: Option<Geometry>) -> Result<(PlacementReply, i32), String> {
        self.with_engine(|engine, frame, desktop| {
            if let Some(geometry) = geometry {
                if !engine.set_geometry(geometry, frame.size, frame.scale) {
                    return Err("Native geometry validation failed.".to_owned());
                }
            }
            Ok((engine.reply(frame, desktop), engine.kind()))
        })?
    }

    fn stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
        self.stack(None);
        // Return the window to ordinary input so a later attach starts from a known state.
        self.ignoring.store(false, Ordering::SeqCst);
        self.set_click_through(false);
    }
}

pub type Slot = Arc<Mutex<Option<Arc<Overlay>>>>;

/// Take ownership of the avatar window. Repeated attachment is idempotent.
pub fn attach(window: &WebviewWindow<Wry>, slot: &Slot) -> Result<Arc<Overlay>, String> {
    let mut owned = slot.lock().map_err(|_| "Overlay ownership lock failed.")?;
    if let Some(existing) = owned.as_ref() {
        return Ok(existing.clone());
    }
    let hwnd = window.hwnd().map_err(|e| e.to_string())?.0 as isize;
    let overlay = Arc::new(Overlay {
        window: window.clone(),
        hwnd,
        engine: Mutex::new(Engine::new()),
        // Nothing is interactive until the renderer publishes its regions.
        ignoring: AtomicBool::new(true),
        layer: AtomicIsize::new(0),
        stop: AtomicBool::new(false),
        busy: AtomicBool::new(false),
        started: Instant::now(),
        covered: Mutex::new(None),
    });
    window.as_ref().set_auto_resize(false).map_err(|e| e.to_string())?;
    overlay.remove_dwm_frame();
    overlay.set_click_through(true);
    place_initially(&overlay);
    let ticking = overlay.clone();
    let app = window.app_handle().clone();
    std::thread::Builder::new()
        .name("avatar-overlay-tracking".into())
        .spawn(move || {
            while !ticking.stop.load(Ordering::SeqCst) {
                // One move for every picture the display shows. A timer of its own beats
                // against the display, and she judders over her own animation.
                let waited = Instant::now();
                if unsafe { DwmFlush() } != 0 || waited.elapsed() < Duration::from_millis(2) {
                    std::thread::sleep(TICK);
                }
                // Skip a beat rather than queue work behind a busy main thread.
                if ticking.busy.swap(true, Ordering::SeqCst) {
                    continue;
                }
                let job = ticking.clone();
                if app.run_on_main_thread(move || {
                    if !job.stop.load(Ordering::SeqCst) {
                        job.tick();
                    }
                    job.busy.store(false, Ordering::SeqCst);
                }).is_err() {
                    break;
                }
            }
        })
        .map_err(|e| e.to_string())?;
    *owned = Some(overlay.clone());
    Ok(overlay)
}

/// Like the macOS panel: start near the bottom-left of the primary work area.
fn place_initially(overlay: &Overlay) {
    let Some(view) = overlay.observe() else { return };
    let Some(primary) = view.monitors.first() else { return };
    let margin = 40.0 * view.scale;
    overlay.move_to(Point { x: primary.work.x + margin, y: primary.work.bottom() - margin - view.size.y });
}

pub fn release(slot: &Slot) {
    let owned = slot.lock().ok().and_then(|mut value| value.take());
    if let Some(overlay) = owned {
        overlay.stop();
    }
}

/// The attached overlay for a command from the avatar WebView.
pub fn overlay(slot: &Slot) -> Result<Arc<Overlay>, String> {
    slot.lock().map_err(|_| "Overlay ownership lock failed.")?.clone().ok_or_else(|| "Overlay is not attached.".to_owned())
}

fn attached(app: &AppHandle<Wry>) -> Option<Arc<Overlay>> {
    let state = app.try_state::<crate::OverlayState>()?;
    let overlay = state.1.lock().ok()?.clone();
    overlay
}

/// The window is hidden and shown, never destroyed. Showing it must not take the
/// keyboard: she may be arriving while Hermes types in another application.
pub fn set_visible(app: &AppHandle<Wry>, visible: bool) -> Result<(), String> {
    let window = app.get_webview_window(AVATAR_WINDOW_LABEL).ok_or("Avatar window unavailable.")?;
    let hwnd = window.hwnd().map_err(|e| e.to_string())?.0 as HWND;
    unsafe { ShowWindow(hwnd, if visible { SW_SHOWNA } else { SW_HIDE }) };
    Ok(())
}

pub fn next_display(app:&AppHandle<Wry>)->Result<(),String>{
    let overlay=attached(app).ok_or("Avatar unavailable.")?;
    let (origin,size,target_scale)=overlay.with_engine(|engine,frame,_|engine.next_display_transfer(frame))?.ok_or("Another display is unavailable.")?;
    let mut view=overlay.observe().ok_or("Display unavailable.")?;
    view.scale=target_scale;
    overlay.layout(origin,size,&view)
}

fn window_title(hwnd: HWND) -> String {
    let mut buffer = [0u16; 512];
    let len = unsafe { GetWindowTextW(hwnd, buffer.as_mut_ptr(), buffer.len() as i32) };
    String::from_utf16_lossy(&buffer[..len.max(0) as usize])
}

/// The executable a window belongs to, without its folder or extension.
fn program(pid: u32) -> String {
    let mut buffer = [0u16; 512];
    let mut len = buffer.len() as u32;
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if process.is_null() {
            return String::new();
        }
        let ok = QueryFullProcessImageNameW(process, 0, buffer.as_mut_ptr(), &mut len);
        CloseHandle(process);
        if ok == 0 {
            return String::new();
        }
    }
    let path = String::from_utf16_lossy(&buffer[..len as usize]);
    std::path::Path::new(&path).file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default()
}

/// The frontmost window that fits what an agent said about it.
fn find_window(target: &crate::ErrandTarget, windows: &[Support]) -> Option<Support> {
    let of = |s: &Support| {
        let mut pid = 0u32;
        unsafe { GetWindowThreadProcessId(hwnd_of(s.id), &mut pid) };
        pid
    };
    if let Some(id) = target.window_id {
        if let Some(found) = windows.iter().find(|s| s.id == id as isize) {
            return Some(*found);
        }
    }
    if let Some(title) = target.title.as_deref().filter(|t| !t.is_empty()) {
        if let Some(found) = windows.iter().find(|s| window_title(hwnd_of(s.id)) == title) {
            return Some(*found);
        }
    }
    if let Some(pid) = target.pid {
        if let Some(found) = windows.iter().find(|s| of(s) == pid) {
            return Some(*found);
        }
    }
    let app = target.app.as_deref()?.trim().to_lowercase();
    let app = app.strip_suffix(".exe").unwrap_or(&app);
    (app.len() >= 2).then(|| windows.iter().find(|s| {
        program(of(s)).to_lowercase().contains(app) || window_title(hwnd_of(s.id)).to_lowercase().contains(app)
    }).copied())?
}

/// Point her at something in another application, or end the errand with `None`.
/// Returns whether it was found. Nothing here reads or changes that application.
pub fn set_errand(app: &AppHandle<Wry>, target: Option<crate::ErrandTarget>) -> Result<bool, String> {
    let overlay = attached(app).ok_or("Avatar unavailable.")?;
    overlay.with_engine(|engine, frame, desktop| {
        let Some(target) = target else {
            engine.errand = None;
            return false;
        };
        let windows = desktop.windows();
        let window = find_window(&target, &windows);
        let next = match (window, target.at) {
            (None, Some(crate::ErrandAt::Screen([x, y, w, h]))) => Some(Errand { window: None, part: Rect::new(x, y, w.max(1.0), h.max(1.0)) }),
            (None, _) => None,
            (Some(s), Some(crate::ErrandAt::Screen([x, y, w, h]))) => Some(Errand { window: Some(s.id), part: Rect::new(x - s.rect.x, y - s.rect.y, w.max(1.0), h.max(1.0)) }),
            // Coordinates are read off a screenshot of the window, possibly a smaller one.
            (Some(s), Some(crate::ErrandAt::Image { point: [x, y], size: [w, h] })) => {
                let (kx, ky) = (s.rect.width / w.max(1.0), s.rect.height / h.max(1.0));
                Some(Errand { window: Some(s.id), part: Rect::new(x * kx - 14.0, y * ky - 14.0, 28.0, 28.0) })
            }
            // The window itself: keep the control she is already at, else take the side with room.
            (Some(s), None) => engine.errand.filter(|e| e.window == Some(s.id)).or_else(|| {
                let screen = frame.monitors.iter().find(|m| m.frame.intersects(&s.rect)).map_or(s.rect, |m| m.frame);
                let left = s.rect.x - screen.x > screen.right() - s.rect.right();
                let x = if left { 0.0 } else { s.rect.width - 24.0 };
                Some(Errand { window: Some(s.id), part: Rect::new(x, s.rect.height * 0.34, 24.0, s.rect.height * 0.2) })
            }),
        };
        engine.errand = next;
        next.is_some()
    })
}

/// Tray placement modes (auto, taskbar, display bottom, free).
pub fn set_mode(app: &AppHandle<Wry>, mode: i32) {
    if let Some(overlay) = attached(app) {
        let _ = overlay.set_mode(mode);
    }
}

/// Tray nudges, in CSS pixels.
pub fn move_by(app: &AppHandle<Wry>, x: f64, y: f64) {
    if let Some(overlay) = attached(app) {
        let _ = overlay.move_by(x, y);
    }
}

fn click_through_style(current: u32, enabled: bool) -> u32 {
    // Stay layered and non-activating, and never take a taskbar button. Tao's
    // skip-taskbar bit can be lost; APPWINDOW makes Explorer redraw the tray.
    // Topmost is left as the stack has it: she can be behind a window.
    let stable = (current | WS_EX_LAYERED | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW)
        & !WS_EX_APPWINDOW;
    if enabled {
        stable | WS_EX_TRANSPARENT
    } else {
        stable & !WS_EX_TRANSPARENT
    }
}

#[cfg(test)]
mod click_through_tests {
    use super::*;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        WS_EX_NOACTIVATE, WS_EX_TOPMOST,
        WS_SYSMENU, WS_VISIBLE,
    };

    #[test]
    fn host_uses_local_work_area_and_never_encloses_an_auto_hide_display() {
        let frame = Rect::new(-1920.0, 0.0, 1920.0, 1080.0);
        let work = Rect::new(-1920.0, 0.0, 1920.0, 1032.0);
        assert_eq!(host_bounds(&Monitor { frame, work, scale: 1.0 }), work);
        assert_eq!(host_bounds(&Monitor { frame, work: frame, scale: 1.0 }).bottom(), 1079.0);
    }

    #[test]
    fn click_through_toggles_preserve_layering_and_window_styles() {
        let fixed = WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE;
        let click_through = click_through_style(fixed | WS_EX_APPWINDOW, true);
        assert_ne!(click_through & WS_EX_LAYERED, 0);
        assert_ne!(click_through & WS_EX_TRANSPARENT, 0);
        assert_ne!(click_through & WS_EX_TOOLWINDOW, 0);
        assert_eq!(click_through & WS_EX_APPWINDOW, 0);
        assert_eq!(click_through & fixed, fixed);

        let interactive = click_through_style(click_through, false);
        assert_ne!(interactive & WS_EX_LAYERED, 0);
        assert_eq!(interactive & WS_EX_TRANSPARENT, 0);
        assert_eq!(interactive & WS_EX_APPWINDOW, 0);
        assert_eq!(interactive & fixed, fixed);
        assert_eq!(click_through_style(interactive, true), click_through);

        let initially_missing_no_activate = click_through_style(WS_EX_APPWINDOW | WS_EX_TOPMOST, true);
        assert_ne!(initially_missing_no_activate & WS_EX_NOACTIVATE, 0);
        assert_ne!(initially_missing_no_activate & WS_EX_TOOLWINDOW, 0);
        assert_eq!(initially_missing_no_activate & WS_EX_APPWINDOW, 0);
    }

    #[test]
    fn she_only_takes_windows_in_plain_view_on_her_display() {
        let screen = Rect::new(0.0, 0.0, 1920.0, 1080.0);
        let window = |id, x, y, w, h| Support { id, rect: Rect::new(x, y, w, h), taskbar: false };
        let front = window(1, 100.0, 100.0, 800.0, 600.0);
        let beside = window(2, 850.0, 200.0, 800.0, 600.0);
        let under = window(3, 150.0, 150.0, 700.0, 500.0);
        let elsewhere = window(4, 2000.0, 100.0, 800.0, 600.0);
        assert_eq!(in_view(&[front, beside, under, elsewhere], &screen), [1, 2]);
        // Nothing behind a maximized window is hers to pull out.
        assert_eq!(in_view(&[window(9, 0.0, 0.0, 1920.0, 1040.0), front], &screen), [9]);
    }
    #[test]
    fn frameless_style_removes_tao_resize_and_caption_frame_bits() {
        let frame = WS_BORDER | WS_CAPTION | WS_DLGFRAME | WS_THICKFRAME;
        let other = WS_VISIBLE | WS_SYSMENU;
        assert_eq!(frameless_style(frame | other) & frame, 0);
        assert_eq!(frameless_style(frame | other) & other, other);
    }

}
