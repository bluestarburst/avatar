//! Platform-neutral placement owner for the Windows avatar overlay.
//!
//! This is the Rust twin of the placement half of `AvatarOverlayController.swift`:
//! hit testing, click/drag classification, the sitting contact point, snapping to
//! window / taskbar / display edges, and the scene the WebView lays out against.
//! It owns no OS handles. The Win32 owner (`windows.rs`) feeds it one `Frame` of
//! observations per tick and applies the `Output` it returns, so every rule here
//! is unit-testable on any host.
//!
//! Units: everything the WebView supplies (`Geometry`, regions, viewport) is in CSS
//! pixels. Everything observed from the OS (`Frame`, `Monitor`, `Support`) is in
//! physical screen pixels with a top-left origin and y growing downward. `Frame::scale`
//! converts between them, so the same rules hold at 100%, 150% or mixed-DPI setups.
//! macOS uses y-up points; the rules below are those flipped, not a different design.
use serde::Deserialize;

mod locomotion;
pub use locomotion::{MotionState, Spot};
use locomotion::{Motion, Pending, Seat};

/// What the avatar is resting on. The numbers are the plugin API's `placement` kinds.
pub const FREE: i32 = 0;
pub const WINDOW: i32 = 1;
pub const TASKBAR: i32 = 2;
pub const DISPLAY: i32 = 3;

/// Tray placement modes: automatic, taskbar only, display bottom only, free.
pub const MODE_AUTO: i32 = 0;
pub const MODE_TASKBAR: i32 = 1;
pub const MODE_DISPLAY: i32 = 2;
pub const MODE_FREE: i32 = 3;

/// Pointer travel (CSS px) before a press becomes a drag.
const DRAG_SLOP: f64 = 4.0;
/// How close (CSS px) the pelvis must be to an edge when a drag is released to attach.
const SNAP_DISTANCE: f64 = 36.0;
/// Smallest window / strip that can support the avatar (physical px).
const MIN_SUPPORT_W: f64 = 80.0;
const MIN_SUPPORT_H: f64 = 16.0;
/// Discovery of other windows is slower than following one known window.
const DISCOVERY_INTERVAL: f64 = 0.1;
/// Contact easing between two support surfaces.
const EASE_SECONDS: f64 = 0.18;

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Deserialize)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Rect {
    pub fn new(x: f64, y: f64, width: f64, height: f64) -> Self {
        Self { x, y, width, height }
    }
    pub fn right(&self) -> f64 {
        self.x + self.width
    }
    pub fn bottom(&self) -> f64 {
        self.y + self.height
    }
    /// Half-open, like `NSRect.contains`.
    pub fn contains(&self, x: f64, y: f64) -> bool {
        x >= self.x && x < self.right() && y >= self.y && y < self.bottom()
    }
    pub fn intersection(&self, other: &Rect) -> Option<Rect> {
        let left = self.x.max(other.x);
        let top = self.y.max(other.y);
        let right = self.right().min(other.right());
        let bottom = self.bottom().min(other.bottom());
        (right > left && bottom > top).then(|| Rect::new(left, top, right - left, bottom - top))
    }
    pub fn intersects(&self, other: &Rect) -> bool {
        self.intersection(other).is_some()
    }
    fn scaled(&self, s: f64) -> Rect {
        Rect::new(self.x * s, self.y * s, self.width * s, self.height * s)
    }
}

/// The avatar model's geometry as the renderer measures it, in CSS pixels.
#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Geometry {
    pub seat_x: f64,
    pub seat_y: f64,
    pub feet_y: f64,
    pub hit: Rect,
    pub placement: Option<i32>,
    pub support_ready: Option<bool>,
    /// Standing feet contact, used while she floats or falls.
    #[serde(default)]
    pub stand_x: Option<f64>,
    #[serde(default)]
    pub stand_y: Option<f64>,
    /// A point she should go and stand beside, in content CSS pixels.
    #[serde(default)]
    pub goal_x: Option<f64>,
    #[serde(default)]
    pub goal_y: Option<f64>,
    /// A standing motion waits for her to get up: for how long. Zero once it is over.
    #[serde(default)]
    pub stand_for: Option<f64>,
    /// Above zero when that motion turns over and needs room below.
    #[serde(default)]
    pub lift: Option<f64>,
    /// She is willing to go and work on `Engine::errand`.
    #[serde(default)]
    pub errand: Option<bool>,
    /// The middle of her canvas, which stays put whatever her pose and size.
    #[serde(default)]
    pub centre_x: Option<f64>,
    #[serde(default)]
    pub centre_y: Option<f64>,
    /// Where in the room behind the screen she wants to be.
    #[serde(default)]
    pub spot: Option<Spot>,
    /// How near she was when the standing contact was measured, and how near she usually is.
    #[serde(default)]
    pub nearness: Option<f64>,
    #[serde(default)]
    pub home: Option<f64>,
    /// Her standing height at a nearness of 1.
    #[serde(default)]
    pub tall: Option<f64>,
}

/// Something in another application being operated: part of a window in physical
/// pixels from its corner, or of the whole desktop without one.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Errand {
    pub window: Option<isize>,
    pub part: Rect,
}

impl Errand {
    fn on_screen(&self, desktop: &mut dyn Desktop) -> Option<Rect> {
        let Some(id) = self.window else { return Some(self.part) };
        let window = desktop.window_rect(id)?;
        let part = Rect::new(window.x + self.part.x, window.y + self.part.y, self.part.width, self.part.height);
        // The window can shrink under a stale position.
        part.intersection(&window)
    }
}

impl Geometry {
    /// The renderer must have switched to the pose for a seat kind before the
    /// window is moved onto that seat.
    pub fn supports(&self, kind: i32) -> bool {
        self.placement.is_none_or(|placement| placement == kind) && self.support_ready != Some(false)
    }
    pub fn valid(&self) -> bool {
        [self.seat_x, self.seat_y, self.feet_y, self.hit.x, self.hit.y, self.hit.width, self.hit.height]
            .iter()
            .all(|value| value.is_finite() && *value >= 0.0 && *value <= 16384.0)
            && [self.stand_x, self.stand_y, self.goal_x, self.goal_y, self.centre_x, self.centre_y].iter().flatten().all(|v| v.is_finite() && v.abs() <= 65536.0)
            && [self.stand_for, self.lift].iter().flatten().all(|v| v.is_finite())
            && [self.nearness, self.home, self.tall, self.spot.map(|s| s.nearness)].iter().flatten().all(|v| v.is_finite() && *v > 0.0 && *v <= 16384.0)
            && self.hit.width > 0.0
            && self.hit.height > 0.0
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Monitor {
    /// Whole display.
    pub frame: Rect,
    /// Display minus the taskbar and other reserved bars.
    pub work: Rect,
    /// Effective DPI scale factor for this display (physical px per CSS px).
    pub scale: f64,
}

impl Monitor {
    pub fn dpi_scale(&self, fallback: f64) -> f64 {
        if self.scale.is_finite() && self.scale > 0.0 {
            self.scale
        } else {
            fallback
        }
    }
}

/// One possible seat: another application's window, or a monitor's bottom taskbar strip.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Support {
    pub id: isize,
    pub rect: Rect,
    pub taskbar: bool,
}

/// OS queries the engine cannot make itself.
pub trait Desktop {
    /// Top-level, user-visible windows of other processes, front to back.
    fn windows(&mut self) -> Vec<Support>;
    /// Current bounds of one known window, or `None` once it is gone or hidden.
    fn window_rect(&mut self, id: isize) -> Option<Rect>;
}

/// Everything observed from the OS for one tick or command.
#[derive(Clone, Copy)]
pub struct Frame<'a> {
    /// Monotonic seconds.
    pub now: f64,
    /// Physical pixels per CSS pixel for the overlay window's monitor.
    pub scale: f64,
    /// Screen position of the WebView's top-left corner.
    pub origin: Point,
    /// WebView size in physical pixels.
    pub size: Point,
    pub cursor: Point,
    pub primary_down: bool,
    pub secondary_down: bool,
    /// The root window under the cursor is the overlay (checked only while a button is down).
    pub cursor_over_overlay: bool,
    pub reduced_motion: bool,
    pub monitors: &'a [Monitor],
    pub double_click_seconds: f64,
    pub double_click_slop: f64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Scene {
    pub revision: u64,
    /// Overlay window position in CSS pixels.
    pub position: Point,
    pub dragging: bool,
    /// The part of the overlay that is on its display's work area, in CSS pixels.
    pub visible: Rect,
    pub motion: Option<MotionState>,
    /// How much smaller she looks for the windows in front of the one she sits on.
    pub depth: f64,
}

#[derive(Debug, Default, PartialEq)]
pub struct Output {
    /// Move the overlay window so its top-left is here.
    pub origin: Option<Point>,
    /// The overlay must let the mouse through to windows beneath.
    pub ignore_cursor: bool,
    /// The window she is behind; in front of everything without one.
    pub layer: Option<isize>,
    pub scene: Option<Scene>,
}

#[derive(Debug, PartialEq)]
pub struct PlacementReply {
    pub kind: i32,
    pub support_surface: Option<(Rect, f64)>,
    pub avatar_clicks: u32,
    pub avatar_double_clicks: u32,
    pub avatar_single_clicks: u32,
    pub position: Point,
    pub dragging: bool,
    pub context_click: (u32, Point),
    pub pointer_click: (u32, Point),
    pub visible_viewport: Option<Rect>,
    pub cursor: Point,
    /// The errand and its window, in content CSS pixels.
    pub errand: Option<(Rect, Option<Rect>)>,
    /// The window in use on her display.
    pub front: Option<Rect>,
}

/// Ease only a changed local contact. A moving supporting window stays unsmoothed.
#[derive(Clone, Copy, Debug, Default)]
pub struct SupportAnchor {
    from: Point,
    target: Point,
    started: f64,
}

impl SupportAnchor {
    pub fn reset(&mut self, from: Point, to: Point, at: f64) {
        self.from = from;
        self.target = to;
        self.started = at;
    }
    pub fn retarget(&mut self, point: Point, at: f64) {
        if (point.x - self.target.x).hypot(point.y - self.target.y) < 0.1 {
            return;
        }
        self.from = self.value(at, false);
        self.target = point;
        self.started = at;
    }
    pub fn value(&self, at: f64, reduced_motion: bool) -> Point {
        if reduced_motion {
            return self.target;
        }
        let t = ((at - self.started) / EASE_SECONDS).clamp(0.0, 1.0);
        let blend = t * t * (3.0 - 2.0 * t);
        Point {
            x: self.from.x + (self.target.x - self.from.x) * blend,
            y: self.from.y + (self.target.y - self.from.y) * blend,
        }
    }
}

/// Consecutive presses of the primary button, like AppKit's `clickCount`.
#[derive(Clone, Copy, Debug, Default)]
pub struct ClickCounter {
    last_at: f64,
    last: Point,
    count: u32,
}

impl ClickCounter {
    pub fn press(&mut self, now: f64, at: Point, interval: f64, slop: f64) -> u32 {
        let repeat = self.count > 0
            && now - self.last_at <= interval
            && (at.x - self.last.x).abs() <= slop
            && (at.y - self.last.y).abs() <= slop;
        self.count = if repeat { self.count + 1 } else { 1 };
        self.last_at = now;
        self.last = at;
        self.count
    }
}

/// The taskbar of a monitor, when it is a bottom bar that reserves space.
pub fn taskbar_strip(index: usize, monitor: &Monitor) -> Option<Support> {
    let inset = monitor.frame.bottom() - monitor.work.bottom();
    let aligned = (monitor.work.x - monitor.frame.x).abs() < 2.0 && (monitor.work.right() - monitor.frame.right()).abs() < 2.0;
    (aligned && inset >= MIN_SUPPORT_H && inset <= monitor.frame.height * 0.25).then(|| Support {
        id: -(index as isize) - 1,
        rect: Rect::new(monitor.frame.x, monitor.work.bottom(), monitor.frame.width, inset),
        taskbar: true,
    })
}

/// The bottom edge you can see. The taskbar draws over everything, so whoever lies
/// on the display lies on top of it, unless a fullscreen window has covered it.
fn display_edge(monitor: &Monitor, fullscreen: bool) -> f64 {
    taskbar_strip(0, monitor).filter(|_| !fullscreen).map_or(monitor.frame.bottom(), |strip| strip.rect.y)
}

fn is_bottom_strip(rect: &Rect, monitor: &Rect) -> bool {
    rect.width >= MIN_SUPPORT_W
        && rect.height >= MIN_SUPPORT_H
        && rect.height <= monitor.height * 0.25
        && rect.intersects(monitor)
        && rect.y >= monitor.y + monitor.height * 0.75 - 24.0
}

/// A window behind the target does not obscure its top edge; only foreground
/// windows covering the contact point do.
pub fn visible_target(id: isize, fraction: f64, windows: &[Support]) -> Option<Support> {
    let index = windows.iter().position(|window| window.id == id)?;
    let target = windows[index];
    let (x, y) = (target.rect.x + fraction * target.rect.width, target.rect.y - 1.0);
    (!windows[..index].iter().any(|front| !front.taskbar && front.rect.contains(x, y))).then_some(target)
}

/// A foreground window that covers its whole display hides the taskbar.
pub fn full_screen(windows: &[Support], screen: &Rect) -> bool {
    windows.iter().find(|window| !window.taskbar && window.rect.intersects(screen)).is_some_and(|front| {
        (front.rect.x - screen.x).abs() < 2.0
            && (front.rect.y - screen.y).abs() < 2.0
            && front.rect.width >= screen.width - 2.0
            && front.rect.height >= screen.height - 2.0
    })
}

#[derive(Clone, Copy, Debug)]
struct Drag {
    origin: Point,
    last: Point,
    started: bool,
    clicks: u32,
    /// Smoothed pointer velocity in screen px/s, for throws.
    velocity: Point,
    at: f64,
}

#[derive(Default)]
pub struct Engine {
    regions: Vec<Rect>,
    viewport: Point,
    geometry: Option<Geometry>,
    mode: i32,
    target_id: Option<isize>,
    /// A fullscreen window covered the taskbar at the last look at the desktop.
    fullscreen: bool,
    support_frame: Option<Rect>,
    fraction: f64,
    anchor: SupportAnchor,
    anchor_kind: Option<i32>,
    anchored_hit: Option<Rect>,
    seat_kind: i32,
    last_discovery: f64,
    drag: Option<Drag>,
    clicks: ClickCounter,
    pub avatar_clicks: u32,
    pub avatar_double_clicks: u32,
    pub avatar_single_clicks: u32,
    pending_single: Option<f64>,
    context: (u32, Point),
    pointer: (u32, Point),
    prev_primary: bool,
    prev_secondary: bool,
    ignoring: bool,
    scene_revision: u64,
    scene_origin: Option<Point>,
    scene_visible: Option<Rect>,
    scene_dragging: bool,
    /// Where the window is, updated when the engine asks to move it.
    origin: Point,
    scene_motion: Option<(&'static str, i8, &'static str, i32)>,
    scene_depth: f64,
    motion: Option<Motion>,
    pending: Option<Pending>,
    facing: f64,
    last_scale: f64,
    landed_at: f64,
    rng: u64,
    last_goal: Option<Point>,
    /// The last place she was asked to take up, and the one she left for an errand.
    last_spot: u32,
    leaves: Option<u32>,
    /// Where she has been before, by kind of place, as a fraction of the work area.
    favourites: [Option<Point>; 6],
    seat_depth: f64,
    front: Option<Rect>,
    pub errand: Option<Errand>,
    /// The seat she left for an errand.
    home: Option<Seat>,
}

impl Engine {
    pub fn new() -> Self {
        Self { fraction: 0.5, ignoring: true, facing: 1.0, last_scale: 1.0, seat_depth: 1.0, ..Self::default() }
    }

    pub fn kind(&self) -> i32 {
        self.seat_kind
    }

    pub fn dragging(&self) -> bool {
        self.drag.is_some_and(|drag| drag.started)
    }

    pub fn set_geometry(&mut self, value: Geometry, content: Point, scale: f64) -> bool {
        let content = Point { x: content.x / scale, y: content.y / scale };
        if !value.valid() || value.seat_x > content.x + 1.0 || value.seat_y > content.y + 1.0 {
            return false;
        }
        if value.hit.right() > content.x + 1.0 || value.hit.bottom() > content.y + 1.0 {
            return false;
        }
        self.geometry = Some(value);
        true
    }

    #[cfg(test)]
    pub fn has_geometry(&self) -> bool {
        self.geometry.is_some()
    }

    pub fn set_mode(&mut self, mode: i32, frame: &Frame, desktop: &mut dyn Desktop) -> Option<Point> {
        if !(0..=3).contains(&mode) {
            return None;
        }
        self.cancel_motion();
        self.mode = mode;
        self.target_id = None;
        self.seat_kind = FREE;
        self.anchor_kind = None;
        self.origin = frame.origin;
        if mode == MODE_TASKBAR || mode == MODE_DISPLAY {
            let windows = self.snapshot(frame, desktop);
            return self.attach_support(frame, &windows);
        }
        None
    }

    /// Frontend regions are CSS pixels in WebView client space. The final region is
    /// the avatar's own hit area (the renderer appends it last).
    pub fn set_regions(&mut self, regions: Vec<Rect>, viewport: Point, frame: &Frame) -> Result<(), &'static str> {
        let valid = viewport.x.is_finite()
            && viewport.y.is_finite()
            && viewport.x > 0.0
            && viewport.y > 0.0
            && viewport.x <= 16384.0
            && viewport.y <= 16384.0;
        if !valid || regions.len() > 32 {
            return Err("Invalid viewport or region count.");
        }
        let (width, height) = (frame.size.x / frame.scale, frame.size.y / frame.scale);
        // CSS client points must match the WebView's logical size. A stale size during
        // a DPI or resize transition is refused so the renderer republishes.
        if (width - viewport.x).abs() > 2.0 || (height - viewport.y).abs() > 2.0 {
            return Err("Native viewport or hit-region validation failed.");
        }
        let fits = regions.iter().all(|r| {
            [r.x, r.y, r.width, r.height].iter().all(|v| v.is_finite())
                && r.x >= 0.0
                && r.y >= 0.0
                && r.width > 0.0
                && r.height > 0.0
                && r.x + r.width <= viewport.x
                && r.y + r.height <= viewport.y
        });
        if !fits {
            return Err("Native viewport or hit-region validation failed.");
        }
        self.regions = regions;
        self.viewport = viewport;
        Ok(())
    }

    /// The content was resized: keep the avatar's contact (or feet) fixed on screen.
    /// Returns the new window origin; geometry and regions are republished afterwards.
    pub fn resize(&mut self, width: f64, height: f64, frame: &Frame) -> Option<Point> {
        let valid = |v: f64| v.is_finite() && v > 0.0 && v <= 16384.0;
        if !valid(width) || !valid(height) {
            return None;
        }
        let (old_w, old_h) = (frame.size.x / frame.scale, frame.size.y / frame.scale);
        if old_w <= 0.0 || old_h <= 0.0 {
            return None;
        }
        if (old_w - width).abs() < 1.0 && (old_h - height).abs() < 1.0 {
            return Some(frame.origin);
        }
        let anchor = match &self.geometry {
            Some(g) if self.seat_kind > FREE => Point { x: g.seat_x, y: g.seat_y },
            Some(g) => Point { x: g.hit.x + g.hit.width / 2.0, y: g.feet_y },
            None => Point { x: old_w / 2.0, y: old_h / 2.0 },
        };
        let origin = Point {
            x: frame.origin.x + anchor.x * frame.scale * (1.0 - width / old_w),
            y: frame.origin.y + anchor.y * frame.scale * (1.0 - height / old_h),
        };
        self.cancel_motion();
        self.regions.clear();
        self.geometry = None;
        self.anchored_hit = None;
        self.anchor_kind = None;
        self.origin = origin;
        Some(origin)
    }

    /// Move Avatar to the next display's work-area center, rescaling the
    /// physical WebView size to match the destination display's DPI so CSS
    /// viewport size and hit regions remain invariant across mixed-DPI hops.
    pub fn next_display_transfer(&mut self, frame: &Frame) -> Option<(Point, Point, f64)> {
        if frame.monitors.len() < 2 || self.dragging() || frame.primary_down {
            return None;
        }
        let current = self.current_monitor(frame)?;
        let index = frame.monitors.iter().position(|m| std::ptr::eq(m, current))?;
        let next = frame.monitors[(index + 1) % frame.monitors.len()];
        let target_scale = next.dpi_scale(frame.scale);
        let hit = self.geometry.as_ref()?.hit;
        let target_size = Point {
            x: frame.size.x * target_scale / frame.scale,
            y: frame.size.y * target_scale / frame.scale,
        };
        let target = Point {
            x: next.work.x + next.work.width * 0.5 - (hit.x + hit.width * 0.5) * target_scale,
            y: next.work.y + next.work.height * 0.5 - (hit.y + hit.height * 0.5) * target_scale,
        };
        if ![target.x, target.y, target_size.x, target_size.y, target_scale]
            .iter()
            .all(|v| v.is_finite())
            || target_size.x <= 0.0
            || target_size.y <= 0.0
        {
            return None;
        }
        self.move_by(0., 0., frame)?;
        self.origin = target;
        Some((target, target_size, target_scale))
    }

    #[cfg(test)]
    pub fn next_display(&mut self, frame: &Frame) -> Option<Point> {
        self.next_display_transfer(frame).map(|(origin, _, _)| origin)
    }

    /// Explicit nudges and tray moves take the avatar off whatever it sat on.
    pub fn move_by(&mut self, dx: f64, dy: f64, frame: &Frame) -> Option<Point> {
        if ![dx, dy].iter().all(|v| v.is_finite() && v.abs() <= 4096.0) {
            return None;
        }
        self.cancel_motion();
        self.target_id = None;
        self.seat_kind = FREE;
        if self.mode != MODE_FREE {
            self.mode = MODE_AUTO;
        }
        self.origin = Point { x: frame.origin.x + dx * frame.scale, y: frame.origin.y + dy * frame.scale };
        Some(self.origin)
    }

    pub fn reply(&self, frame: &Frame, desktop: &mut dyn Desktop) -> PlacementReply {
        let s = frame.scale;
        let to_css = |p: Point| Point { x: (p.x - frame.origin.x) / s, y: (p.y - frame.origin.y) / s };
        let support_surface = match (self.seat_kind, self.target_id, self.support_frame) {
            (WINDOW | TASKBAR, Some(_), Some(rect)) => {
                let local = to_css(Point { x: rect.x, y: rect.y });
                // Windows 11 windows have 8px corners; the taskbar strip is square.
                let radius = if self.seat_kind == TASKBAR { 0.0 } else { 8.0 };
                Some((Rect::new(local.x, local.y, rect.width / s, rect.height / s), radius))
            }
            _ => None,
        };
        let css = |r: Rect| {
            let corner = to_css(Point { x: r.x, y: r.y });
            Rect::new(corner.x, corner.y, r.width / s, r.height / s)
        };
        PlacementReply {
            kind: self.seat_kind,
            support_surface,
            avatar_clicks: self.avatar_clicks,
            avatar_double_clicks: self.avatar_double_clicks,
            avatar_single_clicks: self.avatar_single_clicks,
            position: Point { x: frame.origin.x / s, y: frame.origin.y / s },
            dragging: self.dragging(),
            context_click: self.context,
            pointer_click: self.pointer,
            visible_viewport: self.visible_content(frame),
            cursor: to_css(frame.cursor),
            front: self.front.map(css),
            errand: self.errand.and_then(|errand| {
                let window = errand.window.and_then(|id| desktop.window_rect(id)).map(css);
                errand.on_screen(desktop).map(|part| (css(part), window))
            }),
        }
    }

    fn visible_content(&self, frame: &Frame) -> Option<Rect> {
        let window = Rect::new(frame.origin.x, frame.origin.y, frame.size.x, frame.size.y);
        // The display holding most of the overlay decides the usable area.
        let best = frame
            .monitors
            .iter()
            .filter_map(|m| window.intersection(&m.work).map(|r| (r.width * r.height, r)))
            .max_by(|a, b| a.0.total_cmp(&b.0))?
            .1;
        let s = frame.scale;
        Some(Rect::new((best.x - window.x) / s, (best.y - window.y) / s, best.width / s, best.height / s))
    }

    fn cursor_css(&self, frame: &Frame) -> Point {
        Point { x: (frame.cursor.x - frame.origin.x) / frame.scale, y: (frame.cursor.y - frame.origin.y) / frame.scale }
    }

    /// Frontend UI regions precede the final avatar hit region.
    fn on_avatar(&self, local: Point) -> bool {
        let Some(g) = &self.geometry else { return false };
        let ui = &self.regions[..self.regions.len().saturating_sub(1)];
        g.hit.contains(local.x, local.y) && !ui.iter().any(|r| r.contains(local.x, local.y))
    }

    pub(crate) fn current_monitor<'a>(&self, frame: &'a Frame) -> Option<&'a Monitor> {
        // The overscan window is larger than a display; the avatar's own centre
        // decides its display.
        let point = match &self.geometry {
            Some(g) => Point {
                x: frame.origin.x + (g.hit.x + g.hit.width / 2.0) * frame.scale,
                y: frame.origin.y + (g.hit.y + g.hit.height / 2.0) * frame.scale,
            },
            None => Point { x: frame.origin.x + frame.size.x / 2.0, y: frame.origin.y + frame.size.y / 2.0 },
        };
        frame
            .monitors
            .iter()
            .find(|m| m.frame.contains(point.x, point.y))
            .or_else(|| {
                let window = Rect::new(frame.origin.x, frame.origin.y, frame.size.x, frame.size.y);
                frame.monitors.iter().max_by(|a, b| {
                    let area = |m: &&Monitor| window.intersection(&m.frame).map_or(0.0, |r| r.width * r.height);
                    area(a).total_cmp(&area(b))
                })
            })
    }

    /// The avatar's contact point on screen: the seat while eased onto a surface.
    fn contact_screen(&self, frame: &Frame) -> Option<Point> {
        let g = self.geometry.as_ref()?;
        let css = if self.anchor_kind == Some(self.seat_kind) {
            self.anchor.value(frame.now, frame.reduced_motion)
        } else {
            Point { x: g.seat_x, y: g.seat_y }
        };
        Some(Point { x: self.origin.x + css.x * frame.scale, y: self.origin.y + css.y * frame.scale })
    }

    fn snapshot(&self, frame: &Frame, desktop: &mut dyn Desktop) -> Vec<Support> {
        let mut all: Vec<Support> = frame.monitors.iter().enumerate().filter_map(|(i, m)| taskbar_strip(i, m)).collect();
        all.extend(desktop.windows());
        all
    }

    /// Would the avatar remain on its display if it sat on this edge? A maximized
    /// window's top edge is the display's top edge; a seat there would leave the
    /// character above the screen.
    fn roomy(&self, support: &Support, monitor: &Monitor, scale: f64) -> bool {
        if support.taskbar {
            return true;
        }
        let height = self.anchored_hit.or(self.geometry.map(|g| g.hit)).map_or(0.0, |hit| hit.height * scale);
        support.rect.y - monitor.frame.y >= height * 0.5
    }

    /// Put the contact point at (x, top) on screen, then keep the avatar visible.
    fn place(&mut self, frame: &Frame, x: f64, top: f64, surface: Option<Rect>, monitor: Option<Monitor>) -> Option<Point> {
        self.support_frame = surface;
        let g = self.geometry?;
        if !g.supports(self.seat_kind) {
            return None;
        }
        let s = frame.scale;
        let contact = Point { x: g.seat_x, y: g.seat_y };
        if self.anchor_kind != Some(self.seat_kind) {
            // Start from the actual frame at release, not the outgoing standing pose's contact.
            let from = Point { x: (x - self.origin.x) / s, y: (top - self.origin.y) / s };
            self.anchor.reset(from, contact, frame.now);
            self.anchor_kind = Some(self.seat_kind);
            self.anchored_hit = Some(g.hit);
        } else {
            self.anchor.retarget(contact, frame.now);
        }
        let anchor = self.anchor.value(frame.now, frame.reduced_motion);
        let proposed = x - anchor.x * s;
        let hit = self.anchored_hit.unwrap_or(g.hit).scaled(s);
        let screen = monitor.or_else(|| self.current_monitor(frame).copied());
        // Keep the character visible; transparent chat margins may extend beyond the screen.
        let safe_x = screen.map_or(proposed, |m| {
            (m.frame.x - hit.x).max(proposed.min(m.frame.right() - hit.x - hit.width))
        });
        let next = Point { x: safe_x, y: top - anchor.y * s };
        if (self.origin.x - next.x).abs() >= 0.5 || (self.origin.y - next.y).abs() >= 0.5 {
            self.origin = next;
            return Some(next);
        }
        None
    }

    fn attach_support(&mut self, frame: &Frame, windows: &[Support]) -> Option<Point> {
        let monitor = *self.current_monitor(frame)?;
        let anchor = self.contact_screen(frame)?;
        let strip = windows.iter().find(|w| w.taskbar && is_bottom_strip(&w.rect, &monitor.frame) && w.rect.intersects(&monitor.frame));
        let sit_on_taskbar = self.mode != MODE_DISPLAY
            && !(self.mode == MODE_AUTO && self.seat_kind == DISPLAY);
        self.fullscreen = full_screen(windows, &monitor.frame);
        match strip {
            Some(dock) if sit_on_taskbar && !self.fullscreen => {
                self.seat_kind = TASKBAR;
                self.target_id = Some(dock.id);
                self.fraction = ((anchor.x - dock.rect.x) / dock.rect.width).clamp(0.0, 1.0);
                self.place(frame, dock.rect.x + self.fraction * dock.rect.width, dock.rect.y, Some(dock.rect), Some(monitor))
            }
            _ => {
                self.seat_kind = DISPLAY;
                self.target_id = None;
                self.fraction = ((anchor.x - monitor.frame.x) / monitor.frame.width).clamp(0.0, 1.0);
                self.place(frame, monitor.frame.x + self.fraction * monitor.frame.width, display_edge(&monitor, self.fullscreen), None, Some(monitor))
            }
        }
    }

    /// A released drag attaches to the nearest edge under the pelvis.
    fn finish_drag(&mut self, frame: &Frame, desktop: &mut dyn Desktop) -> Option<Point> {
        let drag = self.drag.take()?;
        if !drag.started {
            self.avatar_clicks = self.avatar_clicks.wrapping_add(1);
            self.pending_single = None;
            if drag.clicks > 0 && drag.clicks % 2 == 0 {
                self.avatar_double_clicks = self.avatar_double_clicks.wrapping_add(1);
            } else {
                // Wait for the configured interval; a second press cancels this.
                self.pending_single = Some(frame.now + frame.double_click_seconds);
            }
            return None;
        }
        if self.mode == MODE_FREE {
            return None;
        }
        // A pointer that stopped before release is not a throw.
        let velocity = if frame.now - drag.at < 0.08 { drag.velocity } else { Point::default() };
        if self.throw_on_release(frame, velocity) {
            return None;
        }
        let monitor = *self.current_monitor(frame)?;
        let anchor = self.contact_screen(frame)?;
        let windows = self.snapshot(frame, desktop);
        if self.mode == MODE_TASKBAR || self.mode == MODE_DISPLAY {
            return self.attach_support(frame, &windows);
        }
        let tolerance = SNAP_DISTANCE * frame.scale;
        // Front-to-back candidates, top edge near the pelvis. Never attach behind an
        // overlapping foreground window.
        let mut front: Vec<Rect> = Vec::new();
        for candidate in &windows {
            let r = candidate.rect;
            if candidate.taskbar && !is_bottom_strip(&r, &monitor.frame) {
                continue;
            }
            if anchor.x >= r.x
                && anchor.x <= r.right()
                && (anchor.y - r.y).abs() <= tolerance
                && !front.iter().any(|f| f.contains(anchor.x, r.y - 1.0))
                && self.roomy(candidate, &monitor, frame.scale)
            {
                self.seat_kind = if candidate.taskbar { TASKBAR } else { WINDOW };
                self.target_id = Some(candidate.id);
                self.fraction = ((anchor.x - r.x) / r.width).clamp(0.0, 1.0);
                return self.place(frame, r.x + self.fraction * r.width, r.y, Some(r), Some(monitor));
            }
            if !candidate.taskbar {
                front.push(r);
            }
        }
        if (anchor.y - monitor.frame.bottom()).abs() <= tolerance {
            self.seat_kind = DISPLAY;
            self.target_id = None;
            self.fraction = ((anchor.x - monitor.frame.x) / monitor.frame.width).clamp(0.0, 1.0);
            self.fullscreen = full_screen(&windows, &monitor.frame);
            return self.place(frame, anchor.x, display_edge(&monitor, self.fullscreen), None, Some(monitor));
        }
        // Released below the screen she would be out of sight with nothing to grab.
        if anchor.y > monitor.frame.bottom() {
            return self.attach_support(frame, &windows);
        }
        None
    }

    fn advance_drag(&mut self, frame: &Frame) -> Option<Point> {
        let mut drag = self.drag?;
        let mouse = frame.cursor;
        if !drag.started {
            if (mouse.x - drag.origin.x).hypot(mouse.y - drag.origin.y) <= DRAG_SLOP * frame.scale {
                self.drag = Some(drag);
                return None;
            }
            self.pending_single = None;
            drag.started = true;
            self.cancel_motion();
            if self.mode != MODE_FREE {
                self.mode = MODE_AUTO;
            }
            self.target_id = None;
            self.seat_kind = FREE;
            self.anchor_kind = None;
        }
        let next = Point { x: self.origin.x + mouse.x - drag.last.x, y: self.origin.y + mouse.y - drag.last.y };
        let dt = frame.now - drag.at;
        if dt > 0.0 {
            let k = (dt / 0.06).min(1.0);
            drag.velocity = Point {
                x: drag.velocity.x + ((mouse.x - drag.last.x) / dt - drag.velocity.x) * k,
                y: drag.velocity.y + ((mouse.y - drag.last.y) / dt - drag.velocity.y) * k,
            };
            drag.at = frame.now;
        }
        drag.last = mouse;
        self.drag = Some(drag);
        self.origin = next;
        Some(next)
    }

    /// One 60 Hz observation: pointer routing, clicks, drag, and following the seat.
    pub fn tick(&mut self, frame: &Frame, desktop: &mut dyn Desktop) -> Output {
        self.origin = frame.origin;
        let mut out = Output::default();
        let local = self.cursor_css(frame);

        // Pointer events anywhere dismiss scene-local menus; a press on the avatar starts a gesture.
        let pressed = frame.primary_down && !self.prev_primary;
        let secondary_pressed = frame.secondary_down && !self.prev_secondary;
        self.prev_primary = frame.primary_down;
        self.prev_secondary = frame.secondary_down;
        if pressed || secondary_pressed {
            self.pointer = (self.pointer.0.wrapping_add(1), local);
            self.shoo(frame, desktop);
        }
        if let Some(deadline) = self.pending_single {
            if frame.now >= deadline {
                self.pending_single = None;
                self.avatar_single_clicks = self.avatar_single_clicks.wrapping_add(1);
            }
        }
        if secondary_pressed && frame.cursor_over_overlay && self.on_avatar(local) {
            self.context = (self.context.0.wrapping_add(1), local);
        }
        if pressed && frame.cursor_over_overlay && self.on_avatar(local) {
            let clicks = self.clicks.press(frame.now, frame.cursor, frame.double_click_seconds, frame.double_click_slop);
            if clicks % 2 == 0 {
                self.pending_single = None;
            }
            self.drag = Some(Drag { origin: frame.cursor, last: frame.cursor, started: false, clicks, velocity: Point::default(), at: frame.now });
        }

        // Click-through outside the interface; a held button keeps the current routing
        // so neither a captured drag nor another app's drag is interrupted.
        if !(frame.primary_down || frame.secondary_down) {
            self.ignoring = !self.regions.iter().any(|r| r.contains(local.x, local.y));
        }
        out.ignore_cursor = self.ignoring;

        if self.drag.is_some() {
            let moved = self.advance_drag(frame);
            if !frame.primary_down {
                let seated = self.finish_drag(frame, desktop);
                out.origin = seated.or(moved);
            } else {
                out.origin = moved;
            }
            out.scene = self.scene(frame, out.origin);
            return out;
        }

        if self.geometry.is_none() {
            return out;
        }
        self.last_scale = frame.scale;
        if !self.moving() || self.idling() {
            self.run_errand(frame, desktop);
        } else {
            self.come_out(frame, desktop);
        }
        if !self.moving() || self.hanging(frame.now) {
            self.seek(frame, desktop);
        }
        if !self.moving() {
            self.rise(frame);
        }
        if self.pending.is_none() && matches!(self.motion, None | Some(Motion::Away(_))) {
            self.set_off(frame, desktop);
        }
        out.origin = match self.locomote(frame, desktop) {
            Some(moved) => moved,
            None => self.follow(frame, desktop),
        };
        out.layer = self.layer();
        out.scene = self.scene(frame, out.origin);
        out
    }

    /// What the windows now say about how deep she sits and which of them is in use.
    fn look(&mut self, frame: &Frame, windows: &[Support]) {
        self.seat_depth = Self::depth_of(self.target_id, windows);
        self.front = self.current_monitor(frame).and_then(|m| windows.iter().find(|w| !w.taskbar && w.rect.intersects(&m.work))).map(|w| w.rect);
    }

    /// Keep the avatar on its seat as the supporting window or display changes.
    fn follow(&mut self, frame: &Frame, desktop: &mut dyn Desktop) -> Option<Point> {
        let mut moved = None;
        if frame.now - self.last_discovery >= DISCOVERY_INTERVAL {
            self.last_discovery = frame.now;
            if self.mode == MODE_FREE {
                return None;
            }
            let windows = self.snapshot(frame, desktop);
            self.look(frame, &windows);
            if let Some(id) = self.target_id {
                let was_taskbar = self.seat_kind == TASKBAR;
                let monitor = self.current_monitor(frame).copied();
                let target = visible_target(id, self.fraction, &windows)
                    .filter(|t| monitor.is_some_and(|m| (!t.taskbar || is_bottom_strip(&t.rect, &m.frame)) && self.roomy(t, &m, frame.scale)));
                return match target {
                    Some(t) => self.place(frame, t.rect.x + self.fraction * t.rect.width, t.rect.y, Some(t.rect), None),
                    None => {
                        if was_taskbar || self.mode == MODE_TASKBAR || self.mode == MODE_DISPLAY {
                            self.target_id = None;
                            self.seat_kind = FREE;
                            self.attach_support(frame, &windows)
                        } else {
                            // The seat closed, minimized or was covered: fall to the next edge below.
                            self.start_air(frame, Point::default(), false);
                            self.target_id = None;
                            self.seat_kind = FREE;
                            None
                        }
                    }
                };
            } else if self.seat_kind == DISPLAY || self.mode == MODE_TASKBAR || self.mode == MODE_DISPLAY {
                moved = self.attach_support(frame, &windows);
            }
        }
        if self.mode == MODE_FREE {
            return moved;
        }
        if let Some(id) = self.target_id {
            let was_taskbar = self.seat_kind == TASKBAR;
            let rect = if id < 0 {
                frame.monitors.get((-id - 1) as usize).and_then(|m| taskbar_strip((-id - 1) as usize, m)).map(|s| s.rect)
            } else {
                desktop.window_rect(id)
            };
            match rect {
                Some(r) => return self.place(frame, r.x + self.fraction * r.width, r.y, Some(r), None).or(moved),
                None => {
                    if was_taskbar || self.mode == MODE_TASKBAR || self.mode == MODE_DISPLAY {
                        self.target_id = None;
                        self.seat_kind = FREE;
                        let windows = self.snapshot(frame, desktop);
                        return self.attach_support(frame, &windows);
                    }
                    self.start_air(frame, Point::default(), false);
                    self.target_id = None;
                    self.seat_kind = FREE;
                }
            }
        } else if self.seat_kind == DISPLAY {
            if let Some(m) = self.current_monitor(frame).copied() {
                // Contact easing runs every tick; floor discovery stays on the slower query.
                return self.place(frame, m.frame.x + self.fraction * m.frame.width, display_edge(&m, self.fullscreen), None, Some(m)).or(moved);
            }
        }
        moved
    }

    fn scene(&mut self, frame: &Frame, moving_to: Option<Point>) -> Option<Scene> {
        let view = Frame { origin: moving_to.unwrap_or(frame.origin), ..*frame };
        let position = Point { x: view.origin.x / view.scale, y: view.origin.y / view.scale };
        let visible = self.visible_content(&view)?;
        let dragging = self.dragging();
        let motion = self.motion_state(frame.now);
        let motion_key = motion.map(|m| (m.kind, m.facing as i8, m.stage, (m.nearness.unwrap_or(0.0) * 1000.0) as i32));
        if self.scene_origin == Some(position) && self.scene_visible == Some(visible) && self.scene_dragging == dragging && self.scene_motion == motion_key && self.scene_depth == self.seat_depth {
            return None;
        }
        self.scene_origin = Some(position);
        self.scene_visible = Some(visible);
        self.scene_dragging = dragging;
        self.scene_motion = motion_key;
        self.scene_depth = self.seat_depth;
        self.scene_revision += 1;
        Some(Scene { revision: self.scene_revision, position, dragging, visible, motion, depth: self.seat_depth })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fake {
        windows: Vec<Support>,
    }
    impl Desktop for Fake {
        fn windows(&mut self) -> Vec<Support> {
            self.windows.clone()
        }
        fn window_rect(&mut self, id: isize) -> Option<Rect> {
            self.windows.iter().find(|w| w.id == id).map(|w| w.rect)
        }
    }

    fn monitor() -> Monitor {
        Monitor { frame: Rect::new(0.0, 0.0, 1920.0, 1080.0), work: Rect::new(0.0, 0.0, 1920.0, 1032.0), scale: 1.0 }
    }

    // A 1000x800 CSS overlay, avatar 100x300 CSS centred, pelvis at (500, 220).
    fn geometry(placement: Option<i32>) -> Geometry {
        Geometry { seat_x: 500.0, seat_y: 220.0, feet_y: 400.0, hit: Rect::new(450.0, 100.0, 100.0, 300.0), placement, support_ready: Some(true), stand_x: None, stand_y: None, goal_x: None, goal_y: None, stand_for: None, lift: None, errand: None, centre_x: None, centre_y: None, spot: None, nearness: None, home: None, tall: None }
    }

    fn frame<'a>(monitors: &'a [Monitor], scale: f64, origin: Point) -> Frame<'a> {
        Frame {
            now: 10.0,
            scale,
            origin,
            size: Point { x: 1000.0 * scale, y: 800.0 * scale },
            cursor: Point { x: -50.0, y: -50.0 },
            primary_down: false,
            secondary_down: false,
            cursor_over_overlay: false,
            reduced_motion: true,
            monitors,
            double_click_seconds: 0.5,
            double_click_slop: 2.0,
        }
    }

    fn engine(scale: f64) -> Engine {
        let mut e = Engine::new();
        assert!(e.set_geometry(geometry(None), Point { x: 1000.0 * scale, y: 800.0 * scale }, scale));
        e
    }

    #[test]
    fn rect_math_is_half_open_and_intersects() {
        let r = Rect::new(10.0, 10.0, 10.0, 10.0);
        assert!(r.contains(10.0, 10.0));
        assert!(!r.contains(20.0, 15.0));
        assert!(r.intersection(&Rect::new(15.0, 15.0, 10.0, 10.0)).is_some());
        assert!(r.intersection(&Rect::new(20.0, 10.0, 5.0, 5.0)).is_none());
    }

    #[test]
    fn geometry_is_validated_against_pose_and_content() {
        let mut g = geometry(Some(2));
        assert!(g.supports(2) && !g.supports(1));
        g.support_ready = Some(false);
        assert!(!g.supports(2));
        assert!(geometry(None).valid());
        let mut bad = geometry(None);
        bad.hit.width = 0.0;
        assert!(!bad.valid());
        bad = geometry(None);
        bad.seat_x = f64::NAN;
        assert!(!bad.valid());
        let mut e = Engine::new();
        assert!(!e.set_geometry(geometry(None), Point { x: 400.0, y: 800.0 }, 1.0), "hit region outside content");
        assert!(e.set_geometry(geometry(None), Point { x: 1500.0, y: 1200.0 }, 1.5), "scaled content is CSS sized");
    }

    #[test]
    fn regions_must_match_the_logical_content_size() {
        let monitors = [monitor()];
        let mut e = Engine::new();
        let f = frame(&monitors, 1.5, Point::default());
        let region = Rect::new(0.0, 0.0, 100.0, 100.0);
        assert!(e.set_regions(vec![region], Point { x: 1000.0, y: 800.0 }, &f).is_ok());
        // A viewport the renderer measured at a different DPI is stale and refused.
        assert!(e.set_regions(vec![region], Point { x: 1500.0, y: 1200.0 }, &f).is_err());
        assert!(e.set_regions(vec![Rect::new(950.0, 0.0, 100.0, 10.0)], Point { x: 1000.0, y: 800.0 }, &f).is_err());
        assert!(e.set_regions(vec![Rect::new(f64::NAN, 0.0, 1.0, 1.0)], Point { x: 1000.0, y: 800.0 }, &f).is_err());
        assert!(e.set_regions(vec![region; 33], Point { x: 1000.0, y: 800.0 }, &f).is_err());
    }

    #[test]
    fn click_through_follows_regions_in_css_space_at_any_scale() {
        for scale in [1.0, 1.25, 1.5, 2.0] {
            let monitors = [Monitor { frame: Rect::new(0.0, 0.0, 3840.0, 2160.0), work: Rect::new(0.0, 0.0, 3840.0, 2112.0), scale }];
            let mut e = engine(scale);
            let origin = Point { x: 200.0, y: 100.0 };
            let mut f = frame(&monitors, scale, origin);
            let mut d = Fake { windows: vec![] };
            e.set_regions(vec![Rect::new(10.0, 10.0, 50.0, 50.0), geometry(None).hit], Point { x: 1000.0, y: 800.0 }, &f).unwrap();
            // Over the avatar's hit box.
            f.cursor = Point { x: origin.x + 500.0 * scale, y: origin.y + 250.0 * scale };
            assert!(!e.tick(&f, &mut d).ignore_cursor, "avatar at scale {scale}");
            // Over a UI region.
            f.cursor = Point { x: origin.x + 30.0 * scale, y: origin.y + 30.0 * scale };
            assert!(!e.tick(&f, &mut d).ignore_cursor, "ui at scale {scale}");
            // Transparent margin, just outside the avatar.
            f.cursor = Point { x: origin.x + 440.0 * scale, y: origin.y + 250.0 * scale };
            assert!(e.tick(&f, &mut d).ignore_cursor, "margin at scale {scale}");
            // Off the window entirely.
            f.cursor = Point { x: 5.0, y: 5.0 };
            assert!(e.tick(&f, &mut d).ignore_cursor);
        }
    }

    #[test]
    fn a_held_button_keeps_the_current_routing() {
        let monitors = [monitor()];
        let mut e = engine(1.0);
        let mut d = Fake { windows: vec![] };
        let mut f = frame(&monitors, 1.0, Point::default());
        e.set_regions(vec![geometry(None).hit], Point { x: 1000.0, y: 800.0 }, &f).unwrap();
        // Dragging another app's selection across the avatar must not capture it.
        f.cursor = Point { x: 5.0, y: 5.0 };
        f.primary_down = true;
        assert!(e.tick(&f, &mut d).ignore_cursor);
        f.cursor = Point { x: 500.0, y: 250.0 };
        assert!(e.tick(&f, &mut d).ignore_cursor);
        f.primary_down = false;
        assert!(!e.tick(&f, &mut d).ignore_cursor);
        // A press on the avatar keeps it interactive when the pointer slips off it.
        f.primary_down = true;
        f.cursor_over_overlay = true;
        e.tick(&f, &mut d);
        f.cursor = Point { x: 900.0, y: 700.0 };
        assert!(!e.tick(&f, &mut d).ignore_cursor);
    }

    #[test]
    fn clicks_and_double_clicks_are_classified_like_appkit() {
        let monitors = [monitor()];
        let mut e = engine(1.0);
        let mut d = Fake { windows: vec![] };
        let mut f = frame(&monitors, 1.0, Point::default());
        e.set_regions(vec![geometry(None).hit], Point { x: 1000.0, y: 800.0 }, &f).unwrap();
        f.cursor = Point { x: 500.0, y: 250.0 };
        f.cursor_over_overlay = true;
        let click = |e: &mut Engine, f: &mut Frame, d: &mut Fake, at: f64| {
            f.now = at;
            f.primary_down = true;
            e.tick(f, d);
            f.now = at + 0.05;
            f.primary_down = false;
            e.tick(f, d);
        };
        click(&mut e, &mut f, &mut d, 10.0);
        assert_eq!((e.avatar_clicks, e.avatar_double_clicks, e.avatar_single_clicks), (1, 0, 0));
        f.now = 10.7;
        e.tick(&f, &mut d);
        assert_eq!(e.avatar_single_clicks, 1, "single click is confirmed after the interval");
        click(&mut e, &mut f, &mut d, 11.0);
        click(&mut e, &mut f, &mut d, 11.2);
        assert_eq!((e.avatar_clicks, e.avatar_double_clicks), (3, 1));
        f.now = 12.0;
        e.tick(&f, &mut d);
        assert_eq!(e.avatar_single_clicks, 1, "the first press of a double click never becomes single");
        assert_eq!(e.reply(&f, &mut Fake { windows: vec![] }).pointer_click.0, 3, "every press is a pointer click");
    }

    #[test]
    fn presses_outside_the_avatar_or_on_ui_do_not_count() {
        let monitors = [monitor()];
        let mut e = engine(1.0);
        let mut d = Fake { windows: vec![] };
        let mut f = frame(&monitors, 1.0, Point::default());
        e.set_regions(vec![Rect::new(460.0, 120.0, 40.0, 40.0), geometry(None).hit], Point { x: 1000.0, y: 800.0 }, &f).unwrap();
        f.cursor_over_overlay = true;
        for (x, y) in [(470.0, 130.0), (100.0, 100.0)] {
            f.cursor = Point { x, y };
            f.primary_down = true;
            e.tick(&f, &mut d);
            f.primary_down = false;
            e.tick(&f, &mut d);
        }
        assert_eq!(e.avatar_clicks, 0);
        // Another application owns the pixel: a press there is not an avatar click.
        f.cursor = Point { x: 500.0, y: 250.0 };
        f.cursor_over_overlay = false;
        f.primary_down = true;
        e.tick(&f, &mut d);
        f.primary_down = false;
        e.tick(&f, &mut d);
        assert_eq!(e.avatar_clicks, 0);
    }

    #[test]
    fn right_click_on_the_avatar_reports_a_context_click_in_css_space() {
        let monitors = [monitor()];
        let mut e = engine(1.5);
        let mut d = Fake { windows: vec![] };
        let origin = Point { x: 300.0, y: 40.0 };
        let mut f = frame(&monitors, 1.5, origin);
        e.set_regions(vec![geometry(None).hit], Point { x: 1000.0, y: 800.0 }, &f).unwrap();
        f.cursor = Point { x: origin.x + 520.0 * 1.5, y: origin.y + 260.0 * 1.5 };
        f.cursor_over_overlay = true;
        f.secondary_down = true;
        e.tick(&f, &mut d);
        let reply = e.reply(&f, &mut Fake { windows: vec![] });
        assert_eq!(reply.context_click.0, 1);
        assert!((reply.context_click.1.x - 520.0).abs() < 1e-9 && (reply.context_click.1.y - 260.0).abs() < 1e-9);
        assert!((reply.cursor.x - 520.0).abs() < 1e-9);
    }

    fn seat_on(scale: f64, windows: Vec<Support>, start: Point) -> (Engine, Frame<'static>, Fake, Option<Point>) {
        let monitors: &'static [Monitor] = Box::leak(Box::new([Monitor {
            frame: Rect::new(0.0, 0.0, 1920.0 * scale, 1080.0 * scale),
            work: Rect::new(0.0, 0.0, 1920.0 * scale, 1032.0 * scale),
            scale,
        }]));
        let mut e = engine(scale);
        let mut d = Fake { windows };
        let mut f = frame(monitors, scale, start);
        e.set_regions(vec![geometry(None).hit], Point { x: 1000.0, y: 800.0 }, &f).unwrap();
        // Press the avatar and drag it so its pelvis ends near the window edge, then release.
        f.cursor = Point { x: start.x + 500.0 * scale, y: start.y + 250.0 * scale };
        f.cursor_over_overlay = true;
        f.primary_down = true;
        e.tick(&f, &mut d);
        (e, f, d, None)
    }

    #[test]
    fn dropping_near_a_window_top_sits_the_pelvis_exactly_on_it_at_every_scale() {
        for scale in [1.0, 1.25, 1.5, 2.0] {
            let window = Support { id: 7, rect: Rect::new(400.0 * scale, 600.0 * scale, 800.0 * scale, 300.0 * scale), taskbar: false };
            // Pelvis (seat) starts 20 CSS px below the edge, so the release is within reach.
            let start = Point { x: 700.0 * scale - 500.0 * scale, y: 600.0 * scale + 20.0 * scale - 220.0 * scale };
            let (mut e, mut f, mut d, _) = seat_on(scale, vec![window], start);
            // Drag 10 CSS px sideways, then release.
            f.cursor.x += 10.0 * scale;
            f.now += 0.016;
            let out = e.tick(&f, &mut d);
            let moved = out.origin.expect("dragging moves the window");
            f.origin = moved;
            f.primary_down = false;
            f.now += 0.016;
            let out = e.tick(&f, &mut d);
            assert_eq!(e.kind(), WINDOW, "scale {scale}");
            let origin = out.origin.expect("attach repositions");
            let pelvis_y = origin.y + 220.0 * scale;
            assert!((pelvis_y - window.rect.y).abs() < 1.0, "pelvis on the edge at scale {scale}: {pelvis_y} vs {}", window.rect.y);
            let pelvis_x = origin.x + 500.0 * scale;
            assert!(pelvis_x >= window.rect.x && pelvis_x <= window.rect.right());
            let reply = e.reply(&Frame { origin, ..f }, &mut Fake { windows: vec![] });
            let (surface, radius) = reply.support_surface.expect("support surface is reported in content space");
            assert!((surface.y * scale + origin.y - window.rect.y).abs() < 1e-6);
            assert_eq!(radius, 8.0);
        }
    }

    #[test]
    fn a_release_below_the_screen_lands_on_the_taskbar_instead_of_out_of_sight() {
        // Pelvis starts 120 px under the display bottom; nothing is within snapping reach.
        let start = Point { x: 200.0, y: 1200.0 - 220.0 };
        let (mut e, mut f, mut d, _) = seat_on(1.0, vec![], start);
        f.cursor.x += 10.0;
        f.now += 0.016;
        f.origin = e.tick(&f, &mut d).origin.unwrap();
        f.primary_down = false;
        f.now += 0.2;
        let out = e.tick(&f, &mut d);
        assert_eq!(e.kind(), TASKBAR);
        assert!((out.origin.unwrap().y + 220.0 - 1032.0).abs() < 1e-9);
    }

    #[test]
    fn a_covered_edge_is_not_a_seat() {
        let back = Support { id: 1, rect: Rect::new(400.0, 600.0, 800.0, 300.0), taskbar: false };
        let front = Support { id: 2, rect: Rect::new(300.0, 500.0, 1000.0, 400.0), taskbar: false };
        assert!(visible_target(1, 0.5, &[front, back]).is_none());
        assert!(visible_target(1, 0.5, &[back, front]).is_some(), "a window behind does not obscure");
        assert!(visible_target(9, 0.5, &[back]).is_none());
    }

    #[test]
    fn a_maximized_window_edge_is_not_offered_because_the_avatar_would_leave_the_screen() {
        let maximized = Support { id: 3, rect: Rect::new(0.0, 0.0, 1920.0, 1032.0), taskbar: false };
        let start = Point { x: 700.0 - 500.0 + 10.0, y: 20.0 - 220.0 };
        let (mut e, mut f, mut d, _) = seat_on(1.0, vec![maximized], start);
        f.cursor.x += 10.0;
        f.now += 0.016;
        f.origin = e.tick(&f, &mut d).origin.unwrap();
        f.primary_down = false;
        f.now += 0.016;
        e.tick(&f, &mut d);
        assert_eq!(e.kind(), FREE);
    }

    #[test]
    fn auto_mode_sits_on_the_taskbar_and_follows_work_area_changes() {
        let monitors = [monitor()];
        let mut e = engine(1.0);
        let mut d = Fake { windows: vec![] };
        let mut f = frame(&monitors, 1.0, Point { x: 400.0, y: 700.0 });
        let moved = e.set_mode(MODE_TASKBAR, &f, &mut d).expect("sits on the taskbar immediately");
        assert_eq!(e.kind(), TASKBAR);
        assert!((moved.y + 220.0 - 1032.0).abs() < 1e-9, "pelvis on the work-area bottom");
        // The taskbar disappears (auto-hide): the avatar drops to the display bottom.
        let hidden = [Monitor { frame: monitors[0].frame, work: monitors[0].frame, scale: 1.0 }];
        f.monitors = &hidden;
        f.origin = moved;
        f.now += 1.0;
        let out = e.tick(&f, &mut d);
        assert_eq!(e.kind(), DISPLAY);
        assert!((out.origin.unwrap().y + 220.0 - 1080.0).abs() < 1e-9, "pelvis on the display bottom");
    }

    #[test]
    fn lying_on_the_display_stays_above_the_taskbar_until_a_fullscreen_window_hides_it() {
        let monitors = [monitor()];
        let mut e = engine(1.0);
        let mut d = Fake { windows: vec![] };
        let f = frame(&monitors, 1.0, Point { x: 400.0, y: 700.0 });
        let moved = e.set_mode(MODE_DISPLAY, &f, &mut d).unwrap();
        assert_eq!(e.kind(), DISPLAY);
        assert!((moved.y + 220.0 - 1032.0).abs() < 1e-9, "the taskbar would hide anything below its top");
        let fullscreen = Support { id: 4, rect: monitors[0].frame, taskbar: false };
        assert!(full_screen(&[fullscreen], &monitors[0].frame));
        let mut e = engine(1.0);
        let mut d = Fake { windows: vec![fullscreen] };
        let moved = e.set_mode(MODE_TASKBAR, &f, &mut d).unwrap();
        assert_eq!(e.kind(), DISPLAY, "a fullscreen window covers the taskbar");
        assert!((moved.y + 220.0 - 1080.0).abs() < 1e-9, "the real edge shows again");
    }

    #[test]
    fn taskbar_strip_only_comes_from_a_bottom_reserved_bar() {
        assert!(taskbar_strip(0, &monitor()).is_some());
        let side = Monitor { frame: monitor().frame, work: Rect::new(60.0, 0.0, 1860.0, 1080.0), scale: 1.0 };
        assert!(taskbar_strip(0, &side).is_none(), "a side taskbar is not a seat");
        let top = Monitor { frame: monitor().frame, work: Rect::new(0.0, 48.0, 1920.0, 1032.0), scale: 1.0 };
        assert!(taskbar_strip(0, &top).is_none());
        let none = Monitor { frame: monitor().frame, work: monitor().frame, scale: 1.0 };
        assert!(taskbar_strip(0, &none).is_none());
    }

    #[test]
    fn a_seated_avatar_follows_a_moving_window_and_lets_go_of_a_closed_one() {
        let monitors = [monitor()];
        let mut e = engine(1.0);
        let window = Support { id: 7, rect: Rect::new(400.0, 600.0, 800.0, 300.0), taskbar: false };
        let mut d = Fake { windows: vec![window] };
        let mut f = frame(&monitors, 1.0, Point { x: 200.0, y: 400.0 });
        e.set_regions(vec![geometry(None).hit], Point { x: 1000.0, y: 800.0 }, &f).unwrap();
        e.seat_kind = WINDOW;
        e.target_id = Some(7);
        e.fraction = 0.5;
        f.now += 1.0;
        let out = e.tick(&f, &mut d);
        let origin = out.origin.expect("snaps onto the window");
        f.origin = origin;
        assert!((origin.y + 220.0 - 600.0).abs() < 1e-9);
        d.windows[0].rect.y += 50.0;
        f.now += 0.02;
        let origin = e.tick(&f, &mut d).origin.expect("follows between discoveries");
        f.origin = origin;
        assert!((origin.y + 220.0 - 650.0).abs() < 1e-9);
        d.windows.clear();
        f.now += 0.2;
        e.tick(&f, &mut d);
        assert_eq!(e.kind(), FREE, "closed support releases the avatar");
    }

    #[test]
    fn pose_not_ready_defers_the_move_until_the_renderer_switches() {
        let monitors = [monitor()];
        let mut e = Engine::new();
        let mut g = geometry(Some(FREE));
        g.support_ready = Some(false);
        assert!(e.set_geometry(g, Point { x: 1000.0, y: 800.0 }, 1.0));
        let mut d = Fake { windows: vec![] };
        let f = frame(&monitors, 1.0, Point { x: 400.0, y: 100.0 });
        assert!(e.set_mode(MODE_DISPLAY, &f, &mut d).is_none(), "standing pose cannot sit yet");
        assert_eq!(e.kind(), DISPLAY);
        assert!(e.set_geometry(geometry(Some(DISPLAY)), Point { x: 1000.0, y: 800.0 }, 1.0));
        let mut f = f;
        f.now += 1.0;
        assert!(e.tick(&f, &mut d).origin.is_some());
    }

    #[test]
    fn the_character_stays_horizontally_on_its_display() {
        let monitors = [monitor()];
        let mut e = engine(1.0);
        let mut d = Fake { windows: vec![] };
        let f = frame(&monitors, 1.0, Point { x: 1700.0, y: 100.0 });
        e.set_mode(MODE_DISPLAY, &f, &mut d);
        // Pelvis fraction placed beyond the right edge is clamped so the hit box fits.
        e.fraction = 1.5;
        let m = monitors[0];
        let mut f2 = frame(&monitors, 1.0, e.origin);
        f2.now += 1.0;
        let out = e.place(&f2, 2400.0, m.frame.bottom(), None, Some(m)).unwrap_or(e.origin);
        assert!(out.x + 450.0 + 100.0 <= 1920.0 + 1e-9);
    }

    #[test]
    fn dragging_moves_the_window_with_the_pointer_and_never_counts_as_a_click() {
        let monitors = [monitor()];
        let mut e = engine(1.0);
        let mut d = Fake { windows: vec![] };
        let mut f = frame(&monitors, 1.0, Point { x: 200.0, y: 100.0 });
        e.set_regions(vec![geometry(None).hit], Point { x: 1000.0, y: 800.0 }, &f).unwrap();
        e.set_mode(MODE_FREE, &f, &mut d);
        f.cursor = Point { x: 700.0, y: 350.0 };
        f.cursor_over_overlay = true;
        f.primary_down = true;
        e.tick(&f, &mut d);
        assert!(!e.dragging(), "below the slop the press is still a click candidate");
        f.cursor = Point { x: 760.0, y: 380.0 };
        let out = e.tick(&f, &mut d);
        assert!(e.dragging());
        assert_eq!(out.origin, Some(Point { x: 260.0, y: 130.0 }));
        f.origin = out.origin.unwrap();
        f.cursor = Point { x: 780.0, y: 400.0 };
        assert_eq!(e.tick(&f, &mut d).origin, Some(Point { x: 280.0, y: 150.0 }));
        f.primary_down = false;
        e.tick(&f, &mut d);
        assert_eq!(e.avatar_clicks, 0);
        assert!(!e.dragging());
    }

    #[test]
    fn scene_reports_the_visible_work_area_in_css_pixels_and_only_on_change() {
        let monitors = [monitor()];
        let mut e = engine(1.25);
        let mut d = Fake { windows: vec![] };
        let f = frame(&monitors, 1.25, Point { x: -250.0, y: 200.0 });
        e.set_mode(MODE_FREE, &f, &mut d);
        let scene = e.tick(&f, &mut d).scene.expect("first observation is published");
        assert_eq!(scene.revision, 1);
        // Left 250 physical px are off-screen; the work area ends at y = 1032.
        assert!((scene.visible.x - 200.0).abs() < 1e-9 && (scene.visible.y - 0.0).abs() < 1e-9);
        assert!((scene.visible.height - (1032.0 - 200.0) / 1.25).abs() < 1e-9);
        assert_eq!(scene.position, Point { x: -200.0, y: 160.0 });
        assert!(e.tick(&f, &mut d).scene.is_none(), "unchanged scene is not republished");
        let mut f = f;
        f.origin.x += 25.0;
        assert_eq!(e.tick(&f, &mut d).scene.unwrap().revision, 2);
    }

    #[test]
    fn resize_keeps_the_pelvis_or_feet_in_place_on_screen() {
        let monitors = [monitor()];
        let mut e = engine(1.0);
        let f = frame(&monitors, 1.0, Point { x: 300.0, y: 100.0 });
        // Standing: feet-centre (500, 400) in CSS stays at the same screen point.
        let origin = e.resize(2000.0, 1600.0, &f).unwrap();
        assert!((origin.x + 500.0 * 2.0 - (300.0 + 500.0)).abs() < 1e-9, "x contact fixed: {origin:?}");
        assert!((origin.y + 400.0 * 2.0 - (100.0 + 400.0)).abs() < 1e-9);
        assert!(!e.has_geometry(), "geometry is republished after a resize");
        assert!(e.resize(f64::NAN, 10.0, &f).is_none());
        assert!(e.resize(0.0, 10.0, &f).is_none());
        // Same size is a no-op.
        let mut e = engine(1.0);
        assert_eq!(e.resize(1000.0, 800.0, &f), Some(f.origin));
        assert!(e.has_geometry());
    }

    #[test]
    fn next_display_uses_actor_centre_negative_coordinates_and_live_topology(){
        let mut e=Engine::new();
        let mut first=monitor();
        first.scale=1.5;
        let mut second=monitor();
        second.work.x=-1920.; second.frame.x=-1920.; second.scale=1.5;
        let screens=[first,second];
        let f=frame(&screens,1.5,Point{x:0.,y:0.});
        assert!(e.set_geometry(geometry(None),f.size,f.scale));
        let to=e.next_display(&f).unwrap();
        assert_eq!(to.x+500.*1.5,-960.);
        assert_eq!(to.y+250.*1.5,516.);
        assert!(e.next_display(&frame(&screens[..1],1.,to)).is_none());
    }

    #[test]
    fn mixed_dpi_round_trip_between_displays_preserves_centering_viewport_and_hit_testing() {
        let screens = [
            Monitor { frame: Rect::new(-1920.0, 0.0, 1920.0, 1080.0), work: Rect::new(-1920.0, 0.0, 1920.0, 1032.0), scale: 1.0 },
            Monitor { frame: Rect::new(0.0, 0.0, 2880.0, 1620.0), work: Rect::new(0.0, 0.0, 2880.0, 1548.0), scale: 1.5 },
            Monitor { frame: Rect::new(2880.0, 0.0, 3840.0, 2160.0), work: Rect::new(2880.0, 0.0, 3840.0, 2064.0), scale: 2.0 },
        ];
        let mut e = Engine::new();
        let mut d = Fake { windows: vec![] };
        let g = geometry(None); // 1000x800 CSS, hit center = (500, 250)
        let ui = Rect::new(40.0, 40.0, 80.0, 32.0);
        let mut cur_scale = screens[0].scale;
        let mut cur_origin = Point { x: -1460.0, y: 266.0 };
        let mut cur_size = Point { x: 1000.0 * cur_scale, y: 800.0 * cur_scale };
        assert!(e.set_geometry(g, cur_size, cur_scale));

        // Walk the full loop: 1.0x (negative X) -> 1.5x -> 2.0x -> 1.0x (both directions covered).
        for expected_idx in [1usize, 2, 0] {
            let before = Frame { size: cur_size, ..frame(&screens, cur_scale, cur_origin) };
            let (next_origin, next_size, next_scale) = e.next_display_transfer(&before).expect("display transfer succeeds");
            let dest = screens[expected_idx];
            assert_eq!(next_scale, dest.scale);
            // Physical size scales proportionally so logical CSS viewport stays exactly 1000x800.
            assert!((next_size.x / next_scale - 1000.0).abs() < 1e-9);
            assert!((next_size.y / next_scale - 800.0).abs() < 1e-9);
            // Actor hit center lands exactly on the destination monitor's work-area center.
            let actor_cx = next_origin.x + 500.0 * next_scale;
            let actor_cy = next_origin.y + 250.0 * next_scale;
            assert!((actor_cx - (dest.work.x + dest.work.width * 0.5)).abs() < 1e-9);
            assert!((actor_cy - (dest.work.y + dest.work.height * 0.5)).abs() < 1e-9);

            let mut landed = Frame { size: next_size, ..frame(&screens, next_scale, next_origin) };
            assert!(std::ptr::eq(e.current_monitor(&landed).unwrap(), &screens[expected_idx]));
            assert!(e.set_regions(vec![ui, g.hit], Point { x: 1000.0, y: 800.0 }, &landed).is_ok());
            // Visible viewport reflects the destination display in CSS pixels.
            let reply = e.reply(&landed, &mut Fake { windows: vec![] });
            let vis = reply.visible_viewport.expect("visible viewport present");
            assert!(vis.width > 0.0 && vis.height > 0.0 && vis.width <= 1000.0 + 1e-9 && vis.height <= 800.0 + 1e-9);
            // Hit testing: interactive on avatar & UI HUD, click-through outside.
            landed.cursor = Point { x: next_origin.x + 500.0 * next_scale, y: next_origin.y + 250.0 * next_scale };
            assert!(!e.tick(&landed, &mut d).ignore_cursor, "avatar interactive at scale {next_scale}");
            landed.cursor = Point { x: next_origin.x + 60.0 * next_scale, y: next_origin.y + 52.0 * next_scale };
            assert!(!e.tick(&landed, &mut d).ignore_cursor, "ui interactive at scale {next_scale}");
            landed.cursor = Point { x: next_origin.x + 420.0 * next_scale, y: next_origin.y + 250.0 * next_scale };
            assert!(e.tick(&landed, &mut d).ignore_cursor, "transparent margin clicks through at scale {next_scale}");

            cur_origin = next_origin;
            cur_size = next_size;
            cur_scale = next_scale;
        }
    }
    #[test]
    fn move_by_scales_with_dpi_and_releases_the_seat() {
        let monitors = [monitor()];
        let mut e = engine(1.5);
        e.seat_kind = WINDOW;
        e.target_id = Some(1);
        let f = frame(&monitors, 1.5, Point { x: 100.0, y: 100.0 });
        assert_eq!(e.move_by(-20.0, 20.0, &f), Some(Point { x: 70.0, y: 130.0 }));
        assert_eq!(e.kind(), FREE);
        assert!(e.move_by(f64::INFINITY, 0.0, &f).is_none());
        assert!(e.move_by(5000.0, 0.0, &f).is_none());
    }

    #[test]
    fn visible_viewport_uses_the_display_holding_most_of_the_overlay() {
        let monitors = [
            Monitor { frame: Rect::new(0.0, 0.0, 1920.0, 1080.0), work: Rect::new(0.0, 0.0, 1920.0, 1032.0), scale: 1.0 },
            Monitor { frame: Rect::new(1920.0, 0.0, 2560.0, 1440.0), work: Rect::new(1920.0, 0.0, 2560.0, 1392.0), scale: 1.5 },
        ];
        let mut e = engine(1.0);
        let f = frame(&monitors, 1.0, Point { x: 1700.0, y: 100.0 });
        let reply = e.reply(&f, &mut Fake { windows: vec![] });
        // 1000x800 overlay at x=1700: 220px on monitor 0, 780px on monitor 1.
        let v = reply.visible_viewport.unwrap();
        assert!((v.x - 220.0).abs() < 1e-9 && (v.width - 780.0).abs() < 1e-9);
        let _ = &mut e;
    }

    #[test]
    fn support_anchor_eases_a_changed_contact_and_snaps_when_motion_is_reduced() {
        let mut a = SupportAnchor::default();
        a.reset(Point { x: 0.0, y: 0.0 }, Point { x: 10.0, y: 20.0 }, 0.0);
        assert_eq!(a.value(0.0, false), Point { x: 0.0, y: 0.0 });
        let mid = a.value(EASE_SECONDS / 2.0, false);
        assert!((mid.x - 5.0).abs() < 1e-9 && (mid.y - 10.0).abs() < 1e-9);
        assert_eq!(a.value(1.0, false), Point { x: 10.0, y: 20.0 });
        assert_eq!(a.value(0.0, true), Point { x: 10.0, y: 20.0 });
        a.retarget(Point { x: 10.05, y: 20.0 }, 1.0);
        assert_eq!(a.target, Point { x: 10.0, y: 20.0 }, "sub-pixel retarget is ignored");
        a.retarget(Point { x: 30.0, y: 20.0 }, 1.0);
        assert_eq!(a.value(1.0, false), Point { x: 10.0, y: 20.0 });
    }

    #[test]
    fn click_counter_requires_time_and_distance() {
        let mut c = ClickCounter::default();
        let p = Point { x: 10.0, y: 10.0 };
        assert_eq!(c.press(1.0, p, 0.5, 2.0), 1);
        assert_eq!(c.press(1.3, Point { x: 11.0, y: 11.0 }, 0.5, 2.0), 2);
        assert_eq!(c.press(1.4, p, 0.5, 2.0), 3);
        assert_eq!(c.press(2.5, p, 0.5, 2.0), 1, "too slow");
        assert_eq!(c.press(2.6, Point { x: 50.0, y: 10.0 }, 0.5, 2.0), 1, "too far");
    }
}
