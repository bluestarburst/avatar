//! Autonomous movement: strolling along the seat edge, hopping to another window,
//! falling when the seat disappears, and flying after a throw.
//!
//! Every move is expressed as the screen position of the avatar's contact point.
//! While moving the renderer stands (`seat_kind` is `FREE`), so the contact is the
//! standing feet point; the shared `SupportAnchor` eases it from the seated pelvis
//! as she stands up. A move ends by seating her on a support exactly as a released
//! drag would, and the existing `place` rules finish the transition.
use super::*;

/// Downward acceleration in CSS pixels per second squared.
const GRAVITY: f64 = 3000.0;
/// Release speed (CSS px/s) that turns a drag into a throw.
const THROW_SPEED: f64 = 1100.0;
/// Walking speed in body heights per second.
const WALK_HEIGHTS: f64 = 0.45;
/// Crouch before leaving the ground.
const HOP_WINDUP: f64 = 0.18;
/// Seconds to wait for the renderer to stand before moving anyway.
const STAND_TIMEOUT: f64 = 1.5;
/// A flight is two bursts with a pose held in the air between them. The renderer's
/// travel motions (`motionLibrary.mjs`) are keyed to the same fractions.
const COIL_END: f64 = 0.10;
const DASH_END: f64 = 0.30;
const HANG_END: f64 = 0.66;
const ARRIVE_END: f64 = 0.86;
/// Rising from a seat for a standing motion, and coming back down to it.
const RISE: f64 = 0.35;
const RISE_HEIGHTS: f64 = 0.45;
const MOTION_ANCHOR: i32 = -1;
/// Where she hovers beside something she is working on, in standing heights from
/// it: near enough to touch, with her shoulder a little above it.
const REACH_X: f64 = 0.40;
const REACH_Y: f64 = 0.66;
/// How far inside a wide control she touches it, in CSS pixels (`TOUCH_INSET`).
const TOUCH_INSET: f64 = 26.0;
/// The travel motion `travel-dash` is keyed to the same fraction.
const LEAN_END: f64 = 0.16;

/// A place the avatar can rest: a window or taskbar edge, or a display floor.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Seat {
    pub target: Option<isize>,
    pub kind: i32,
    pub fraction: f64,
    pub monitor: usize,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Plan {
    Walk { to: f64 },
    Hop { landing: Seat },
    /// Far or high destinations: she flies there, stopping to hang in the air.
    Float { landing: Seat },
    /// Up on her feet above her own seat for a while; `lift` clears the edge for turning over.
    Stand { seconds: f64, lift: bool },
    /// Off to hover beside the thing she is working on (`Engine::errand`).
    Visit,
}

#[derive(Clone, Copy, Debug)]
pub struct Pending {
    pub plan: Plan,
    /// Where she stands while getting up: a seat that may move, or a fixed screen point.
    pub seat: Option<Seat>,
    pub point: Point,
    pub since: f64,
}

#[derive(Clone, Copy, Debug)]
pub enum Motion {
    Walk { seat: Seat, from: f64, to: f64, start: f64, duration: f64 },
    Hop { from: Point, landing: Seat, start: f64, duration: f64, apex: f64 },
    Float { from: Point, via: Point, landing: Seat, start: f64, duration: f64 },
    Stand { seat: Seat, start: f64, duration: f64, lift: f64 },
    /// `side` is -1 when she is left of the target.
    Visit { from: Point, side: f64, target: Point, start: f64, duration: f64 },
    Air { thrown: bool, position: Point, velocity: Point, last: f64, start: f64 },
}

/// What the renderer animates; reported with each scene.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct MotionState {
    pub kind: &'static str,
    /// -1 moving left, 1 moving right.
    pub facing: f64,
    /// 0..1 through the move; negative during a hop's windup. Seconds in the air for falls.
    pub progress: f64,
    pub duration: f64,
    /// Horizontal speed in CSS px/s, for leg cadence.
    pub speed: f64,
}

/// There in under half the time, slightly past it, then still. Matches the
/// renderer's `snap` ease so the body and the window arrive together.
fn snap(t: f64) -> f64 {
    let t = t.clamp(0.0, 1.0);
    1.0 - (-5.5 * t).exp() * (6.3 * t).cos() + t * 0.004086
}

/// The contact point `t` (0..1) through a flight.
fn flight(from: Point, via: Point, to: Point, h: f64, t: f64) -> Point {
    let mix = |a: Point, b: Point, f: f64| Point { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f };
    let ahead = (to.x - from.x).signum() * h;
    let coiled = Point { x: from.x - 0.08 * ahead, y: from.y };
    // A slow drift while she hangs there, so the hold is never quite still.
    let drifted = Point { x: via.x + 0.06 * ahead, y: via.y - 0.03 * h };
    let above = Point { x: to.x, y: to.y - 0.16 * h };
    let part = |a: f64, b: f64| ((t - a) / (b - a)).clamp(0.0, 1.0);
    if t < COIL_END {
        let f = part(0.0, COIL_END);
        mix(from, coiled, f * f * (3.0 - 2.0 * f))
    } else if t < DASH_END {
        mix(coiled, via, snap(part(COIL_END, DASH_END)))
    } else if t < HANG_END {
        mix(via, drifted, part(DASH_END, HANG_END))
    } else if t < ARRIVE_END {
        mix(drifted, above, snap(part(HANG_END, ARRIVE_END)))
    } else {
        let f = part(ARRIVE_END, 1.0);
        mix(above, to, f * f)
    }
}

/// Small deterministic generator; the engine seeds it from the clock.
pub(super) fn next_random(state: &mut u64) -> f64 {
    if *state == 0 {
        *state = 0x9E37_79B9_7F4A_7C15;
    }
    let mut x = *state;
    x ^= x << 13;
    x ^= x >> 7;
    x ^= x << 17;
    *state = x;
    (x >> 11) as f64 / (1u64 << 53) as f64
}

impl Engine {
    /// Movement owns the window while a move is pending or under way.
    pub(super) fn moving(&self) -> bool {
        self.motion.is_some() || self.pending.is_some()
    }

    pub(super) fn cancel_motion(&mut self) {
        self.motion = None;
        self.pending = None;
        if self.anchor_kind == Some(MOTION_ANCHOR) {
            self.anchor_kind = None;
        }
    }

    pub fn motion_state(&self, now: f64) -> Option<MotionState> {
        if let Some(p) = &self.pending {
            let facing = match p.plan {
                Plan::Walk { to } => p.seat.map_or(1.0, |s| if to >= s.fraction { 1.0 } else { -1.0 }),
                Plan::Hop { .. } | Plan::Float { .. } | Plan::Stand { .. } | Plan::Visit => self.facing,
            };
            return Some(MotionState { kind: "ready", facing, progress: 0.0, duration: 0.0, speed: 0.0 });
        }
        let s = self.last_scale.max(0.1);
        match self.motion? {
            Motion::Walk { from, to, start, duration, .. } => Some(MotionState {
                kind: "walk",
                facing: if to >= from { 1.0 } else { -1.0 },
                progress: ((now - start) / duration).clamp(0.0, 1.0),
                duration,
                speed: self.walk_speed / s,
            }),
            Motion::Hop { start, duration, .. } => Some(MotionState {
                kind: "hop",
                facing: self.facing,
                progress: ((now - start) / duration).min(1.0),
                duration,
                speed: 0.0,
            }),
            Motion::Float { start, duration, .. } => Some(MotionState {
                kind: "float",
                facing: self.facing,
                progress: ((now - start) / duration).min(1.0),
                duration,
                speed: (self.float_distance / duration.max(0.1)) / s,
            }),
            Motion::Stand { start, duration, lift, .. } => Some(MotionState {
                kind: if lift > 0.0 { "hover" } else { "stand" },
                facing: self.facing,
                progress: ((now - start) / duration).clamp(0.0, 1.0),
                duration,
                speed: 0.0,
            }),
            Motion::Visit { start, duration, side, .. } => {
                let arrived = now - start >= duration;
                Some(MotionState {
                    kind: if arrived { "hover" } else { "dash" },
                    facing: if arrived { -side } else { self.facing },
                    progress: ((now - start) / duration).clamp(0.0, 1.0),
                    duration,
                    speed: 0.0,
                })
            }
            Motion::Air { thrown, velocity, start, .. } => Some(MotionState {
                kind: if thrown { "thrown" } else { "fall" },
                facing: if velocity.x.abs() > 30.0 { velocity.x.signum() } else { self.facing },
                progress: now - start,
                duration: 0.0,
                speed: velocity.x.abs() / s,
            }),
        }
    }

    fn monitor_index(&self, frame: &Frame) -> usize {
        let current = self.current_monitor(frame).copied();
        frame.monitors.iter().position(|m| Some(*m) == current).unwrap_or(0)
    }

    pub(super) fn current_seat(&self, frame: &Frame) -> Option<Seat> {
        let monitor = self.monitor_index(frame);
        match (self.target_id, self.seat_kind) {
            (Some(id), kind) if kind == WINDOW || kind == TASKBAR => Some(Seat { target: Some(id), kind, fraction: self.fraction, monitor }),
            (None, DISPLAY) => Some(Seat { target: None, kind: DISPLAY, fraction: self.fraction, monitor }),
            _ => None,
        }
    }

    /// The edge a seat stands on, in screen pixels; `None` once it is gone.
    fn seat_rect(&self, seat: &Seat, frame: &Frame, desktop: &mut dyn Desktop) -> Option<Rect> {
        match seat.target {
            None => frame.monitors.get(seat.monitor).map(|m| Rect::new(m.frame.x, m.frame.bottom(), m.frame.width, 0.0)),
            Some(id) if id < 0 => frame.monitors.get((-id - 1) as usize).and_then(|m| taskbar_strip((-id - 1) as usize, m)).map(|s| s.rect),
            Some(id) => desktop.window_rect(id),
        }
    }

    fn edge(seat: &Seat, rect: &Rect) -> Point {
        Point { x: rect.x + seat.fraction * rect.width, y: rect.y }
    }

    /// The contact point in content CSS pixels: standing feet once the renderer
    /// stands, eased from wherever the contact was.
    fn motion_contact(&mut self, frame: &Frame) -> Option<Point> {
        let g = self.geometry?;
        let standing = g.placement.is_none_or(|p| p == FREE);
        let desired = if standing {
            Point { x: g.stand_x.unwrap_or(g.hit.x + g.hit.width / 2.0), y: g.stand_y.unwrap_or(g.feet_y) }
        } else {
            Point { x: g.seat_x, y: g.seat_y }
        };
        if self.anchor_kind != Some(MOTION_ANCHOR) {
            let from = if self.anchor_kind.is_some() { self.anchor.value(frame.now, frame.reduced_motion) } else { Point { x: g.seat_x, y: g.seat_y } };
            self.anchor.reset(from, desired, frame.now);
            self.anchor_kind = Some(MOTION_ANCHOR);
        } else {
            self.anchor.retarget(desired, frame.now);
        }
        Some(self.anchor.value(frame.now, frame.reduced_motion))
    }

    /// Screen position of the contact point right now.
    fn contact_now(&mut self, frame: &Frame) -> Option<Point> {
        let local = self.motion_contact(frame)?;
        Some(Point { x: self.origin.x + local.x * frame.scale, y: self.origin.y + local.y * frame.scale })
    }

    /// Where she is, without disturbing a seated contact's easing.
    fn here(&mut self, frame: &Frame) -> Option<Point> {
        if self.moving() { self.contact_now(frame) } else { self.contact_screen(frame) }
    }

    fn origin_for(&mut self, frame: &Frame, screen: Point) -> Option<Point> {
        let local = self.motion_contact(frame)?;
        let next = Point { x: screen.x - local.x * frame.scale, y: screen.y - local.y * frame.scale };
        if (self.origin.x - next.x).abs() >= 0.5 || (self.origin.y - next.y).abs() >= 0.5 {
            self.origin = next;
            return Some(next);
        }
        None
    }

    fn body_height(&self, frame: &Frame) -> f64 {
        self.geometry.map_or(300.0, |g| g.hit.height) * frame.scale
    }

    /// Her standing height, steady while a pose swells towards the viewer.
    fn stand_height(&self, frame: &Frame) -> f64 {
        if self.flight_height > 0.0 { self.flight_height } else { self.body_height(frame) }
    }

    /// Get up from her seat for a standing motion the renderer wants to play.
    pub(super) fn rise(&mut self, frame: &Frame) {
        let Some(g) = self.geometry else { return };
        let Some(seconds) = g.stand_for.filter(|s| *s > 0.0) else { return };
        if frame.reduced_motion || self.drag.is_some() || self.current_seat(frame).is_none() || frame.now - self.landed_at < 0.6 {
            return;
        }
        self.begin(Plan::Stand { seconds: seconds.min(121.0), lift: g.lift.unwrap_or(0.0) > 0.0 }, frame);
    }

    fn settle(&mut self, seat: Seat, frame: &Frame) {
        self.motion = None;
        self.pending = None;
        self.target_id = seat.target;
        self.seat_kind = seat.kind;
        self.fraction = seat.fraction.clamp(0.0, 1.0);
        self.anchor_kind = None;
        self.landed_at = frame.now;
        self.last_discovery = frame.now;
    }

    /// Begin a planned move: stand up first, keeping the contact where it is.
    pub(super) fn begin(&mut self, plan: Plan, frame: &Frame) {
        let seat = self.current_seat(frame);
        let point = self.contact_now(frame).unwrap_or(self.origin);
        if let (Plan::Walk { to }, Some(s)) = (plan, seat) {
            self.facing = if to >= s.fraction { 1.0 } else { -1.0 };
        }
        self.pending = Some(Pending { plan, seat, point, since: frame.now });
        self.target_id = None;
        self.seat_kind = FREE;
        self.motion = None;
    }

    /// Start falling from the current contact (a vanished seat, or a release mid-air).
    pub(super) fn start_air(&mut self, frame: &Frame, velocity: Point, thrown: bool) {
        if frame.reduced_motion {
            return;
        }
        let Some(position) = self.contact_now(frame) else { return };
        self.pending = None;
        self.target_id = None;
        self.seat_kind = FREE;
        if velocity.x.abs() > 30.0 {
            self.facing = velocity.x.signum();
        }
        self.motion = Some(Motion::Air { thrown, position, velocity, last: frame.now, start: frame.now });
    }

    /// A drag released fast enough becomes a throw (automatic placement only).
    pub(super) fn throw_on_release(&mut self, frame: &Frame, velocity: Point) -> bool {
        let speed = velocity.x.hypot(velocity.y) / frame.scale;
        if self.mode != MODE_AUTO || frame.reduced_motion || speed < THROW_SPEED || self.geometry.is_none() {
            return false;
        }
        let cap = 4500.0 * frame.scale;
        let k = if speed * frame.scale > cap { cap / (speed * frame.scale) } else { 1.0 };
        self.start_air(frame, Point { x: velocity.x * k, y: velocity.y * k }, true);
        self.motion.is_some()
    }

    /// Advance a pending or running move. Returns `None` when nothing is moving.
    pub(super) fn locomote(&mut self, frame: &Frame, desktop: &mut dyn Desktop) -> Option<Option<Point>> {
        if let Some(p) = self.pending {
            let point = match p.seat {
                Some(seat) => match self.seat_rect(&seat, frame, desktop) {
                    Some(rect) => Self::edge(&seat, &rect),
                    None => {
                        self.pending = None;
                        self.start_air(frame, Point::default(), false);
                        return Some(None);
                    }
                },
                None => p.point,
            };
            let ready = self.geometry.is_some_and(|g| g.placement.is_none_or(|k| k == FREE) && g.support_ready != Some(false));
            let waited = frame.now - p.since;
            if (ready && waited >= 0.35) || waited >= STAND_TIMEOUT {
                self.pending = None;
                let h = self.body_height(frame);
                self.flight_height = h;
                match (p.plan, p.seat) {
                    (Plan::Walk { to }, Some(seat)) => {
                        let rect = self.seat_rect(&seat, frame, desktop).unwrap_or_default();
                        let distance = ((to - seat.fraction) * rect.width).abs();
                        self.walk_speed = (WALK_HEIGHTS * h).max(60.0 * frame.scale);
                        let duration = (distance / self.walk_speed).clamp(0.4, 12.0);
                        self.motion = Some(Motion::Walk { seat, from: seat.fraction, to, start: frame.now, duration });
                    }
                    (Plan::Hop { landing }, _) => {
                        let to = self.seat_rect(&landing, frame, desktop).map(|r| Self::edge(&landing, &r)).unwrap_or(point);
                        let distance = (to.x - point.x).hypot(to.y - point.y);
                        self.facing = if to.x >= point.x { 1.0 } else { -1.0 };
                        let duration = (0.45 + distance / (2600.0 * frame.scale)).clamp(0.5, 1.2);
                        let apex = (0.35 * h).max(0.18 * (to.x - point.x).abs().min(1200.0 * frame.scale));
                        self.motion = Some(Motion::Hop { from: point, landing, start: frame.now + HOP_WINDUP, duration, apex });
                    }
                    (Plan::Float { landing }, _) => {
                        let to = self.seat_rect(&landing, frame, desktop).map(|r| Self::edge(&landing, &r)).unwrap_or(point);
                        let distance = (to.x - point.x).hypot(to.y - point.y);
                        self.facing = if to.x >= point.x { 1.0 } else { -1.0 };
                        self.float_distance = distance;
                        let duration = (2.3 + distance / (3000.0 * frame.scale)).clamp(2.4, 3.2);
                        // Hang halfway, above the line between the seats and inside the display.
                        let top = self.current_monitor(frame).map_or(f64::MIN, |m| m.frame.y);
                        let via = Point { x: (point.x + to.x) / 2.0, y: ((point.y + to.y) / 2.0 - 0.35 * h).max(top + 1.3 * h) };
                        self.motion = Some(Motion::Float { from: point, via, landing, start: frame.now, duration });
                    }
                    (Plan::Stand { seconds, lift }, Some(seat)) => {
                        let lift = if lift { RISE_HEIGHTS * h } else { 0.0 };
                        self.motion = Some(Motion::Stand { seat, start: frame.now, duration: seconds + 2.0 * RISE, lift });
                    }
                    (Plan::Stand { .. }, None) => {}
                    (Plan::Visit, _) => self.dash(frame, desktop, point),
                    (Plan::Walk { .. }, None) => {}
                }
            }
            return Some(self.origin_for(frame, point));
        }
        let motion = self.motion?;
        match motion {
            Motion::Walk { seat, from, to, start, duration } => {
                let Some(rect) = self.seat_rect(&seat, frame, desktop) else {
                    self.motion = None;
                    self.start_air(frame, Point::default(), false);
                    return Some(None);
                };
                let t = ((frame.now - start) / duration).clamp(0.0, 1.0);
                let fraction = from + (to - from) * t;
                let at = Seat { fraction, ..seat };
                let moved = self.origin_for(frame, Self::edge(&at, &rect));
                if t >= 1.0 {
                    self.settle(at, frame);
                }
                Some(moved)
            }
            Motion::Hop { from, landing, start, duration, apex } => {
                let Some(rect) = self.seat_rect(&landing, frame, desktop) else {
                    self.motion = None;
                    self.start_air(frame, Point::default(), false);
                    return Some(None);
                };
                let to = Self::edge(&landing, &rect);
                let t = ((frame.now - start) / duration).clamp(0.0, 1.0);
                let lift = apex + (to.y - from.y).abs() / 2.0;
                let x = from.x + (to.x - from.x) * t;
                let y = from.y + (to.y - from.y) * t - 4.0 * lift * t * (1.0 - t);
                let moved = self.origin_for(frame, Point { x, y });
                if t >= 1.0 {
                    let moved = self.origin_for(frame, to).or(moved);
                    self.settle(landing, frame);
                    return Some(moved);
                }
                Some(moved)
            }
            Motion::Float { from, via, landing, start, duration } => {
                let Some(rect) = self.seat_rect(&landing, frame, desktop) else {
                    self.motion = None;
                    self.start_air(frame, Point::default(), false);
                    return Some(None);
                };
                let to = Self::edge(&landing, &rect);
                let t = ((frame.now - start) / duration).clamp(0.0, 1.0);
                let moved = self.origin_for(frame, flight(from, via, to, self.stand_height(frame), t));
                if t >= 1.0 {
                    let moved = self.origin_for(frame, to).or(moved);
                    self.settle(landing, frame);
                    return Some(moved);
                }
                Some(moved)
            }
            Motion::Stand { seat, start, mut duration, lift } => {
                let Some(rect) = self.seat_rect(&seat, frame, desktop) else {
                    self.motion = None;
                    self.start_air(frame, Point::default(), false);
                    return Some(None);
                };
                let passed = frame.now - start;
                // The renderer says when its motion is over; come down then, not later.
                if passed > 2.0 * RISE && passed < duration - RISE && self.geometry.and_then(|g| g.stand_for) == Some(0.0) {
                    duration = passed + RISE;
                    self.motion = Some(Motion::Stand { seat, start, duration, lift });
                }
                let left = ((duration - passed) / RISE).clamp(0.0, 1.0);
                let raised = snap(passed / RISE) * (1.0 - (1.0 - left) * (1.0 - left));
                let edge = Self::edge(&seat, &rect);
                let moved = self.origin_for(frame, Point { x: edge.x, y: edge.y - lift * raised });
                if passed >= duration {
                    self.settle(seat, frame);
                }
                Some(moved)
            }
            Motion::Visit { from, side, target, start, duration } => {
                let Some(rect) = self.errand_rect(frame, desktop) else {
                    self.go_home(frame, desktop);
                    return Some(None);
                };
                let aim = Self::touch(&rect, side, frame.scale);
                let h = self.stand_height(frame);
                let arrived = frame.now - start >= duration;
                // A new thing out of reach: dash again. A window dragged along keeps her beside it.
                if arrived && (aim.x - target.x).hypot(aim.y - target.y) > 0.12 * h {
                    if let Some(here) = self.contact_now(frame) {
                        self.dash(frame, desktop, here);
                    }
                    return Some(None);
                }
                let to = self.beside(aim, side, h, frame);
                let t = ((frame.now - start) / duration).clamp(0.0, 1.0);
                let back = Point { x: from.x - (to.x - from.x).signum() * 0.05 * h, y: from.y + 0.03 * h };
                let mut at = if t < LEAN_END {
                    let f = t / LEAN_END;
                    let f = f * f * (3.0 - 2.0 * f);
                    Point { x: from.x + (back.x - from.x) * f, y: from.y + (back.y - from.y) * f }
                } else {
                    let f = snap((t - LEAN_END) / (1.0 - LEAN_END));
                    Point { x: back.x + (to.x - back.x) * f, y: back.y + (to.y - back.y) * f }
                };
                if arrived {
                    self.motion = Some(Motion::Visit { from, side, target: aim, start, duration });
                    at.y -= 0.012 * h * ((frame.now - start - duration) * 1.7).sin();
                }
                Some(self.origin_for(frame, at))
            }
            Motion::Air { thrown, position, velocity, last, start } => {
                let dt = (frame.now - last).clamp(0.0, 0.05);
                let s = frame.scale;
                let mut v = Point { x: velocity.x * (1.0 - 0.5 * dt), y: velocity.y + GRAVITY * s * dt };
                let mut p = Point { x: position.x + v.x * dt, y: position.y + v.y * dt };
                let monitor = frame
                    .monitors
                    .iter()
                    .find(|m| m.frame.contains(p.x, p.y.min(m.frame.bottom() - 1.0)))
                    .or_else(|| self.current_monitor(frame))
                    .copied();
                let Some(m) = monitor else {
                    self.motion = None;
                    return Some(None);
                };
                let half = self.geometry.map_or(50.0, |g| g.hit.width / 2.0) * s;
                if p.x < m.frame.x + half {
                    p.x = m.frame.x + half;
                    v.x = v.x.abs() * 0.5;
                } else if p.x > m.frame.right() - half {
                    p.x = m.frame.right() - half;
                    v.x = -v.x.abs() * 0.5;
                }
                let head_room = m.frame.y + self.body_height(frame);
                if p.y < head_room && v.y < 0.0 {
                    p.y = head_room;
                    v.y = v.y.abs() * 0.3;
                }
                let landing = if v.y > 0.0 { self.air_landing(frame, desktop, &m, p.x, position.y, p.y) } else { None };
                let timeout = frame.now - start > 6.0;
                if let Some((seat, top)) = landing.or_else(|| timeout.then(|| self.floor_of(frame, desktop, &m, p.x)).flatten()) {
                    let moved = self.origin_for(frame, Point { x: p.x, y: top });
                    self.settle(seat, frame);
                    return Some(moved);
                }
                self.motion = Some(Motion::Air { thrown, position: p, velocity: v, last: frame.now, start });
                Some(self.origin_for(frame, p))
            }
        }
    }

    /// Where the thing she is working on is now, while the renderer is willing to go.
    fn errand_rect(&self, frame: &Frame, desktop: &mut dyn Desktop) -> Option<Rect> {
        if self.geometry.and_then(|g| g.errand) != Some(true) || frame.reduced_motion || self.mode == MODE_FREE {
            return None;
        }
        let rect = self.errand?.on_screen(desktop)?;
        let (x, y) = (rect.x + rect.width / 2.0, rect.y + rect.height / 2.0);
        frame.monitors.iter().any(|m| m.frame.contains(x, y)).then_some(rect)
    }

    fn touch(rect: &Rect, side: f64, scale: f64) -> Point {
        let inset = (rect.width / 2.0).min(TOUCH_INSET * scale);
        Point { x: if side < 0.0 { rect.x + inset } else { rect.right() - inset }, y: rect.y + rect.height / 2.0 }
    }

    /// Her feet, when she hovers on `side` of a point and stays inside its display.
    fn beside(&self, aim: Point, side: f64, h: f64, frame: &Frame) -> Point {
        let y = aim.y + REACH_Y * h;
        let y = frame.monitors.iter().find(|m| m.frame.contains(aim.x, aim.y)).map_or(y, |m| y.min(m.work.bottom()).max(m.work.y + 1.02 * h));
        Point { x: aim.x + side * REACH_X * h, y }
    }

    /// Dash from `from` to the side of the errand she comes from.
    fn dash(&mut self, frame: &Frame, desktop: &mut dyn Desktop, from: Point) {
        let Some(rect) = self.errand_rect(frame, desktop) else {
            self.go_home(frame, desktop);
            return;
        };
        let h = self.stand_height(frame);
        let mut side = if from.x <= rect.x + rect.width / 2.0 { -1.0 } else { 1.0 };
        let mut target = Self::touch(&rect, side, frame.scale);
        // Not where part of her would leave the display.
        if let Some(m) = frame.monitors.iter().find(|m| m.frame.contains(target.x, target.y)) {
            let x = target.x + side * REACH_X * h;
            if x - 0.22 * h < m.frame.x || x + 0.22 * h > m.frame.right() {
                side = -side;
                target = Self::touch(&rect, side, frame.scale);
            }
        }
        let to = self.beside(target, side, h, frame);
        let distance = (to.x - from.x).hypot(to.y - from.y) / h;
        self.facing = if to.x >= from.x { 1.0 } else { -1.0 };
        let duration = (0.42 + 0.12 * distance).clamp(0.45, 1.1);
        self.motion = Some(Motion::Visit { from, side, target, start: frame.now, duration });
    }

    /// Where on its edge an unhurried walk has got to.
    pub(super) fn stroll(&self, now: f64) -> Option<Seat> {
        match (self.motion, self.pending) {
            (Some(Motion::Walk { seat, from, to, start, duration }), _) => {
                Some(Seat { fraction: from + (to - from) * ((now - start) / duration).clamp(0.0, 1.0), ..seat })
            }
            (None, Some(Pending { plan: Plan::Walk { .. }, seat, .. })) => seat,
            _ => None,
        }
    }

    /// Leave her seat, or a stroll, for the errand.
    pub(super) fn run_errand(&mut self, frame: &Frame, desktop: &mut dyn Desktop) {
        if self.drag.is_some() || self.errand_rect(frame, desktop).is_none() {
            return;
        }
        if let Some(at) = self.stroll(frame.now) {
            self.settle(at, frame);
        }
        self.home = self.current_seat(frame);
        self.begin(Plan::Visit, frame);
    }

    /// Back to the seat she left, the nearest other one, or down onto whatever is below.
    fn go_home(&mut self, frame: &Frame, desktop: &mut dyn Desktop) {
        self.motion = None;
        let home = self.home.take().filter(|seat| match seat.target {
            Some(id) => visible_target(id, seat.fraction, &self.snapshot(frame, desktop)).is_some(),
            None => true,
        });
        let plan = match home {
            Some(landing) => Some(Plan::Float { landing }),
            None => self.plan_hop(frame, desktop, None),
        };
        match plan {
            Some(plan) => {
                let point = self.contact_now(frame).unwrap_or(self.origin);
                self.pending = Some(Pending { plan, seat: None, point, since: frame.now });
            }
            None => self.start_air(frame, Point::default(), false),
        }
    }

    /// The display floor beneath x: the taskbar's top, or the display bottom.
    fn floor_of(&self, frame: &Frame, desktop: &mut dyn Desktop, m: &Monitor, x: f64) -> Option<(Seat, f64)> {
        let index = frame.monitors.iter().position(|o| o == m)?;
        let windows = self.snapshot(frame, desktop);
        let taskbar = windows.iter().find(|w| w.taskbar && is_bottom_strip(&w.rect, &m.frame) && w.rect.intersects(&m.frame));
        match taskbar {
            Some(t) if self.mode != MODE_DISPLAY && !full_screen(&windows, &m.frame) => {
                Some((Seat { target: Some(t.id), kind: TASKBAR, fraction: ((x - t.rect.x) / t.rect.width).clamp(0.0, 1.0), monitor: index }, t.rect.y))
            }
            _ => Some((Seat { target: None, kind: DISPLAY, fraction: ((x - m.frame.x) / m.frame.width).clamp(0.0, 1.0), monitor: index }, m.frame.bottom())),
        }
    }

    /// The first visible edge crossed while falling from `y0` to `y1` at `x`.
    fn air_landing(&self, frame: &Frame, desktop: &mut dyn Desktop, m: &Monitor, x: f64, y0: f64, y1: f64) -> Option<(Seat, f64)> {
        let index = frame.monitors.iter().position(|o| o == m)?;
        let windows = self.snapshot(frame, desktop);
        let mut best: Option<(Seat, f64)> = None;
        for (i, w) in windows.iter().enumerate() {
            let r = w.rect;
            if w.taskbar && !is_bottom_strip(&r, &m.frame) {
                continue;
            }
            if x < r.x || x > r.right() || r.y < y0 - 1.0 || r.y > y1 || !self.roomy(w, m, frame.scale) {
                continue;
            }
            if windows[..i].iter().any(|f| !f.taskbar && f.rect.contains(x, r.y - 1.0)) {
                continue;
            }
            if best.is_none_or(|(_, top)| r.y < top) {
                let kind = if w.taskbar { TASKBAR } else { WINDOW };
                best = Some((Seat { target: Some(w.id), kind, fraction: ((x - r.x) / r.width).clamp(0.0, 1.0), monitor: index }, r.y));
            }
        }
        best.or_else(|| self.floor_of(frame, desktop, m, x).filter(|(_, top)| y1 >= *top))
    }

    /// Now and then, choose a stroll or a hop on her own. The renderer's energy
    /// (`Geometry::autonomy`) scales how often; zero turns autonomy off.
    pub(super) fn wander(&mut self, frame: &Frame, desktop: &mut dyn Desktop) {
        let energy = self.geometry.and_then(|g| g.autonomy).unwrap_or(0.0).clamp(0.0, 1.0);
        if self.rng == 0 {
            self.rng = (frame.now.to_bits() ^ 0xA076_1D64_78BD_642F) | 1;
        }
        if energy <= 0.0 || frame.reduced_motion || self.mode == MODE_FREE || self.drag.is_some() || frame.now - self.landed_at < 4.0 {
            self.next_wander = self.next_wander.max(frame.now + 6.0);
            return;
        }
        if self.next_wander == 0.0 {
            self.next_wander = frame.now + 12.0 + next_random(&mut self.rng) * 18.0;
            return;
        }
        if frame.now < self.next_wander {
            return;
        }
        self.next_wander = frame.now + (18.0 + 40.0 * next_random(&mut self.rng)) / energy.max(0.25);
        let roll = next_random(&mut self.rng);
        let seat = self.current_seat(frame);
        let hop_allowed = self.mode == MODE_AUTO;
        if seat.is_some() && (roll < 0.6 || !hop_allowed) {
            if let Some(plan) = self.plan_walk(frame, desktop, None) {
                self.begin(plan, frame);
            }
        } else if hop_allowed && roll < 0.92 {
            if let Some(plan) = self.plan_hop(frame, desktop, None) {
                self.begin(plan, frame);
            }
        }
    }

    /// Walk somewhere along the current edge, or towards `goal_x` (screen px).
    pub(super) fn plan_walk(&mut self, frame: &Frame, desktop: &mut dyn Desktop, goal_x: Option<f64>) -> Option<Plan> {
        let seat = self.current_seat(frame)?;
        let rect = self.seat_rect(&seat, frame, desktop)?;
        let m = *frame.monitors.get(seat.monitor)?;
        let half = self.geometry.map_or(50.0, |g| g.hit.width / 2.0) * frame.scale;
        let (lo, hi) = (rect.x.max(m.frame.x) + half, rect.right().min(m.frame.right()) - half);
        if hi - lo < 4.0 * half || rect.width <= 0.0 {
            return None;
        }
        let here = rect.x + seat.fraction * rect.width;
        let min_step = (0.6 * self.body_height(frame)).max(80.0 * frame.scale);
        let to_x = match goal_x {
            Some(goal) => goal.clamp(lo, hi),
            None => {
                let mut pick = lo + next_random(&mut self.rng) * (hi - lo);
                if (pick - here).abs() < min_step {
                    pick = if here - lo > hi - here { (here - min_step).max(lo) } else { (here + min_step).min(hi) };
                }
                pick
            }
        };
        if (to_x - here).abs() < min_step * 0.5 {
            return None;
        }
        let to = (to_x - rect.x) / rect.width;
        if let Some(id) = seat.target.filter(|id| *id >= 0) {
            let windows = self.snapshot(frame, desktop);
            visible_target(id, to, &windows)?;
        }
        Some(Plan::Walk { to })
    }

    /// Hop to another visible edge on this display, preferring nearby ones, or the
    /// edge nearest a screen-space goal.
    pub(super) fn plan_hop(&mut self, frame: &Frame, desktop: &mut dyn Desktop, goal: Option<Point>) -> Option<Plan> {
        let index = self.monitor_index(frame);
        let m = *frame.monitors.get(index)?;
        let here = self.here(frame)?;
        let windows = self.snapshot(frame, desktop);
        let half = self.geometry.map_or(50.0, |g| g.hit.width / 2.0) * frame.scale;
        let mut options: Vec<(f64, Seat)> = Vec::new();
        for (i, w) in windows.iter().enumerate() {
            if Some(w.id) == self.target_id || (w.taskbar && !is_bottom_strip(&w.rect, &m.frame)) || !w.rect.intersects(&m.frame) {
                continue;
            }
            let (lo, hi) = (w.rect.x.max(m.frame.x) + half, w.rect.right().min(m.frame.right()) - half);
            if hi - lo < 2.0 * half || !self.roomy(w, &m, frame.scale) {
                continue;
            }
            let x = match goal {
                Some(g) => g.x.clamp(lo, hi),
                None => lo + (0.2 + 0.6 * next_random(&mut self.rng)) * (hi - lo),
            };
            if windows[..i].iter().any(|f| !f.taskbar && f.rect.contains(x, w.rect.y - 1.0)) {
                continue;
            }
            let distance = match goal {
                Some(g) => (x - g.x).hypot(w.rect.y - g.y),
                None => (x - here.x).hypot(w.rect.y - here.y),
            };
            if goal.is_none() && distance < 2.0 * half {
                continue;
            }
            let kind = if w.taskbar { TASKBAR } else { WINDOW };
            options.push((distance, Seat { target: Some(w.id), kind, fraction: (x - w.rect.x) / w.rect.width, monitor: index }));
        }
        options.sort_by(|a, b| a.0.total_cmp(&b.0));
        // Usually one of the three nearest; now and then anywhere on the display.
        let reach = if goal.is_none() && next_random(&mut self.rng) < 0.3 { options.len() } else { options.len().min(3) };
        let pick = if goal.is_some() { 0 } else { ((next_random(&mut self.rng) * reach as f64) as usize).min(options.len().saturating_sub(1)) };
        let landing = options.get(pick)?.1;
        // Hop to nearby edges; float to far ones or ones well above her.
        let to = self.seat_rect(&landing, frame, desktop).map(|r| Self::edge(&landing, &r))?;
        let h = self.body_height(frame);
        let far = (to.x - here.x).hypot(to.y - here.y) > 2.4 * h || here.y - to.y > 1.1 * h;
        Some(if far { Plan::Float { landing } } else { Plan::Hop { landing } })
    }

    /// Go towards a point the renderer wants her near (content CSS pixels).
    pub(super) fn seek(&mut self, frame: &Frame, desktop: &mut dyn Desktop) {
        let Some(goal) = self.geometry.and_then(|g| g.goal_x.zip(g.goal_y)) else {
            self.last_goal = None;
            return;
        };
        let screen = Point { x: self.origin.x + goal.0 * frame.scale, y: self.origin.y + goal.1 * frame.scale };
        let fresh = self.last_goal.is_none_or(|p| (p.x - screen.x).hypot(p.y - screen.y) > 120.0 * frame.scale);
        if !fresh || frame.reduced_motion || self.mode == MODE_FREE || self.drag.is_some() {
            return;
        }
        self.last_goal = Some(screen);
        let Some(here) = self.here(frame) else { return };
        let h = self.body_height(frame);
        if (screen.x - here.x).abs() < 0.8 * h && (screen.y - here.y).abs() < 1.2 * h {
            return;
        }
        // Stand beside the goal, on the side she is coming from.
        let side = if screen.x >= here.x { -1.0 } else { 1.0 };
        let beside = screen.x + side * 0.6 * h;
        // Walk only when the goal lies over the edge she is on; otherwise hop.
        let same_edge = self
            .current_seat(frame)
            .and_then(|seat| self.seat_rect(&seat, frame, desktop))
            .is_some_and(|r| beside >= r.x && beside <= r.right() && (screen.y - r.y).abs() < 0.5 * h);
        let plan = if same_edge { self.plan_walk(frame, desktop, Some(beside)) } else { None };
        let plan = plan.or_else(|| if self.mode == MODE_AUTO { self.plan_hop(frame, desktop, Some(Point { x: beside, y: screen.y })) } else { None });
        if let Some(plan) = plan {
            self.begin(plan, frame);
        }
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

    const MONITORS: [Monitor; 1] = [Monitor { frame: Rect { x: 0.0, y: 0.0, width: 1920.0, height: 1080.0 }, work: Rect { x: 0.0, y: 0.0, width: 1920.0, height: 1032.0 }, scale: 1.0 }];

    // Pelvis at (500, 220), feet at (500, 390) in a 1000x800 CSS overlay.
    fn geometry(placement: i32, autonomy: f64) -> Geometry {
        Geometry {
            seat_x: 500.0,
            seat_y: 220.0,
            feet_y: 400.0,
            hit: Rect::new(450.0, 100.0, 100.0, 300.0),
            placement: Some(placement),
            support_ready: Some(true),
            stand_x: Some(500.0),
            stand_y: Some(390.0),
            autonomy: Some(autonomy),
            goal_x: None,
            goal_y: None,
            errand: None,
            stand_for: None,
            lift: None,
        }
    }

    fn frame(now: f64, origin: Point) -> Frame<'static> {
        Frame {
            now,
            scale: 1.0,
            origin,
            size: Point { x: 1000.0, y: 800.0 },
            cursor: Point { x: -50.0, y: -50.0 },
            primary_down: false,
            secondary_down: false,
            cursor_over_overlay: false,
            reduced_motion: false,
            monitors: &MONITORS,
            double_click_seconds: 0.5,
            double_click_slop: 2.0,
        }
    }

    /// Seat the engine on `window` at `fraction` with its renderer seated.
    fn seated(window: Support, fraction: f64) -> (Engine, Point) {
        let mut e = Engine::new();
        e.geometry = Some(geometry(WINDOW, 1.0));
        e.target_id = Some(window.id);
        e.seat_kind = WINDOW;
        e.fraction = fraction;
        let contact = Point { x: window.rect.x + fraction * window.rect.width, y: window.rect.y };
        let origin = Point { x: contact.x - 500.0, y: contact.y - 220.0 };
        e.origin = origin;
        (e, origin)
    }

    /// Run ticks, applying each move, with the renderer standing whenever native says FREE.
    fn run(e: &mut Engine, d: &mut Fake, origin: &mut Point, from: f64, seconds: f64) -> f64 {
        let mut now = from;
        while now < from + seconds {
            now += 1.0 / 60.0;
            let placement = if e.kind() == FREE { FREE } else { e.kind() };
            let autonomy = e.geometry.and_then(|g| g.autonomy).unwrap_or(0.0);
            e.geometry = Some(Geometry { placement: Some(placement), ..geometry(placement, autonomy) });
            let out = e.tick(&frame(now, *origin), d);
            if let Some(o) = out.origin {
                *origin = o;
            }
        }
        now
    }

    #[test]
    fn she_stands_walks_along_the_edge_with_feet_on_it_and_sits_at_the_destination() {
        let window = Support { id: 7, rect: Rect::new(200.0, 600.0, 1200.0, 300.0), taskbar: false };
        let mut d = Fake { windows: vec![window] };
        let (mut e, mut origin) = seated(window, 0.25);
        let f = frame(10.0, origin);
        e.begin(Plan::Walk { to: 0.75 }, &f);
        assert_eq!(e.kind(), FREE, "she stands before moving");
        assert_eq!(e.motion_state(10.0).unwrap().kind, "ready");
        let now = run(&mut e, &mut d, &mut origin, 10.0, 0.6);
        let state = e.motion_state(now).expect("walking");
        assert_eq!(state.kind, "walk");
        assert_eq!(state.facing, 1.0);
        let feet = Point { x: origin.x + 500.0, y: origin.y + 390.0 };
        assert!((feet.y - window.rect.y).abs() < 1.0, "feet on the edge: {}", feet.y);
        let now = run(&mut e, &mut d, &mut origin, now, 12.0);
        assert!(e.motion_state(now).is_none());
        assert_eq!(e.kind(), WINDOW);
        assert!((e.fraction - 0.75).abs() < 1e-6);
    }

    #[test]
    fn a_walking_avatar_follows_a_moving_window() {
        let mut window = Support { id: 7, rect: Rect::new(200.0, 600.0, 1200.0, 300.0), taskbar: false };
        let mut d = Fake { windows: vec![window] };
        let (mut e, mut origin) = seated(window, 0.2);
        e.begin(Plan::Walk { to: 0.8 }, &frame(10.0, origin));
        let now = run(&mut e, &mut d, &mut origin, 10.0, 1.0);
        window.rect.y = 500.0;
        d.windows = vec![window];
        run(&mut e, &mut d, &mut origin, now, 0.1);
        assert!((origin.y + 390.0 - 500.0).abs() < 1.0);
    }

    #[test]
    fn a_hop_arcs_above_both_edges_and_lands_on_the_other_window() {
        let a = Support { id: 1, rect: Rect::new(100.0, 700.0, 600.0, 300.0), taskbar: false };
        let b = Support { id: 2, rect: Rect::new(1000.0, 500.0, 600.0, 300.0), taskbar: false };
        let mut d = Fake { windows: vec![a, b] };
        let (mut e, mut origin) = seated(a, 0.5);
        let landing = Seat { target: Some(2), kind: WINDOW, fraction: 0.5, monitor: 0 };
        e.begin(Plan::Hop { landing }, &frame(10.0, origin));
        let mut highest = f64::MAX;
        let mut now = 10.0;
        for _ in 0..240 {
            now = run(&mut e, &mut d, &mut origin, now, 1.0 / 60.0);
            highest = highest.min(origin.y + 390.0);
        }
        assert!(highest < b.rect.y - 50.0, "arc rises above the higher edge: {highest}");
        assert_eq!(e.kind(), WINDOW);
        assert_eq!(e.target_id, Some(2));
    }

    #[test]
    fn when_her_window_closes_she_falls_onto_the_window_below_instead_of_floating() {
        let top = Support { id: 1, rect: Rect::new(300.0, 300.0, 800.0, 200.0), taskbar: false };
        let below = Support { id: 2, rect: Rect::new(200.0, 800.0, 1000.0, 200.0), taskbar: false };
        let mut d = Fake { windows: vec![top, below] };
        let (mut e, mut origin) = seated(top, 0.5);
        let now = run(&mut e, &mut d, &mut origin, 10.0, 0.2);
        d.windows = vec![below];
        let now = run(&mut e, &mut d, &mut origin, now, 0.2);
        assert_eq!(e.motion_state(now).map(|s| s.kind), Some("fall"));
        run(&mut e, &mut d, &mut origin, now, 3.0);
        assert_eq!(e.kind(), WINDOW);
        assert_eq!(e.target_id, Some(2));
    }

    #[test]
    fn a_throw_bounces_off_the_display_side_and_lands_on_the_floor() {
        let mut d = Fake { windows: vec![] };
        let mut e = Engine::new();
        e.geometry = Some(geometry(FREE, 0.0));
        let mut origin = Point { x: 1300.0, y: 100.0 };
        e.origin = origin;
        e.mode = MODE_AUTO;
        assert!(e.throw_on_release(&frame(10.0, origin), Point { x: 3000.0, y: -400.0 }));
        let mut touched_wall = false;
        let mut now = 10.0;
        for _ in 0..400 {
            now = run(&mut e, &mut d, &mut origin, now, 1.0 / 60.0);
            if origin.x + 500.0 >= 1920.0 - 51.0 {
                touched_wall = true;
            }
            if e.motion_state(now).is_none() {
                break;
            }
        }
        assert!(touched_wall);
        assert_eq!(e.kind(), TASKBAR, "lands on the taskbar above the display bottom");
        assert!(origin.x + 500.0 <= 1920.0);
    }

    #[test]
    fn slow_releases_reduced_motion_and_free_mode_never_throw() {
        let mut e = Engine::new();
        e.geometry = Some(geometry(FREE, 0.0));
        e.mode = MODE_AUTO;
        assert!(!e.throw_on_release(&frame(1.0, Point::default()), Point { x: 300.0, y: 0.0 }));
        let mut f = frame(1.0, Point::default());
        f.reduced_motion = true;
        assert!(!e.throw_on_release(&f, Point { x: 3000.0, y: 0.0 }));
        e.mode = MODE_FREE;
        assert!(!e.throw_on_release(&frame(1.0, Point::default()), Point { x: 3000.0, y: 0.0 }));
    }

    #[test]
    fn with_energy_she_eventually_moves_on_her_own_and_never_without_it() {
        let a = Support { id: 1, rect: Rect::new(100.0, 700.0, 1400.0, 300.0), taskbar: false };
        let mut d = Fake { windows: vec![a] };
        let (mut e, mut origin) = seated(a, 0.5);
        e.geometry = Some(geometry(WINDOW, 0.0));
        let mut moved = false;
        let mut now = 10.0;
        for _ in 0..300 {
            now = run(&mut e, &mut d, &mut origin, now, 0.5);
            moved |= e.moving();
        }
        assert!(!moved, "no autonomy without energy");
        e.geometry = Some(geometry(WINDOW, 1.0));
        for _ in 0..400 {
            now = run(&mut e, &mut d, &mut origin, now, 0.5);
            moved |= e.moving();
        }
        assert!(moved, "she wanders with energy");
    }

    #[test]
    fn a_goal_on_another_window_makes_her_hop_beside_it() {
        let a = Support { id: 1, rect: Rect::new(100.0, 700.0, 600.0, 300.0), taskbar: false };
        let b = Support { id: 2, rect: Rect::new(1000.0, 400.0, 800.0, 300.0), taskbar: false };
        let mut d = Fake { windows: vec![a, b] };
        let (mut e, mut origin) = seated(a, 0.5);
        let goal = Point { x: 1400.0 - origin.x, y: 420.0 - origin.y };
        e.geometry = Some(Geometry { goal_x: Some(goal.x), goal_y: Some(goal.y), ..geometry(WINDOW, 0.0) });
        e.seek(&frame(10.0, origin), &mut d);
        assert!(matches!(e.pending.map(|p| p.plan), Some(Plan::Hop { landing } | Plan::Float { landing }) if landing.target == Some(2)));
        e.geometry = Some(Geometry { goal_x: None, goal_y: None, ..geometry(FREE, 0.0) });
        run(&mut e, &mut d, &mut origin, 10.0, 6.0);
        assert_eq!(e.target_id, Some(2));
    }

    #[test]
    fn a_far_window_makes_her_float_there_on_an_arc_and_land() {
        let a = Support { id: 1, rect: Rect::new(50.0, 900.0, 400.0, 100.0), taskbar: false };
        let b = Support { id: 2, rect: Rect::new(1400.0, 250.0, 450.0, 300.0), taskbar: false };
        let mut d = Fake { windows: vec![a, b] };
        let (mut e, mut origin) = seated(a, 0.5);
        let landing = Seat { target: Some(2), kind: WINDOW, fraction: 0.5, monitor: 0 };
        let goal = Point { x: 1625.0 - origin.x, y: 260.0 - origin.y };
        e.geometry = Some(Geometry { goal_x: Some(goal.x), goal_y: Some(goal.y), ..geometry(WINDOW, 0.0) });
        e.seek(&frame(10.0, origin), &mut d);
        assert!(matches!(e.pending.map(|p| p.plan), Some(Plan::Float { landing: l }) if l.target == landing.target));
        e.geometry = Some(Geometry { goal_x: None, goal_y: None, ..geometry(FREE, 0.0) });
        let mut now = 10.0;
        let mut floated = false;
        let mut highest = f64::MAX;
        for _ in 0..600 {
            now = run(&mut e, &mut d, &mut origin, now, 1.0 / 60.0);
            if e.motion_state(now).is_some_and(|m| m.kind == "float" && m.speed > 0.0) { floated = true; }
            highest = highest.min(origin.y + 390.0);
        }
        assert!(floated, "reports a float to the renderer");
        assert!(highest < b.rect.y, "the arc rises above the destination edge: {highest}");
        assert_eq!(e.target_id, Some(2));
        assert_eq!(e.kind(), WINDOW);
    }

    #[test]
    fn a_flight_bursts_hangs_and_bursts_again_instead_of_gliding() {
        let (from, via, to) = (Point { x: 200.0, y: 900.0 }, Point { x: 800.0, y: 470.0 }, Point { x: 1500.0, y: 250.0 });
        let at = |t: f64| flight(from, via, to, 300.0, t);
        let gone = |a: f64, b: f64| (at(b).x - at(a).x).hypot(at(b).y - at(a).y);
        assert!(at(COIL_END).x < from.x, "draws back first");
        assert!(gone(COIL_END, DASH_END) > 600.0);
        assert!(gone(DASH_END + 0.01, HANG_END) < 30.0, "stays in the air: {}", gone(DASH_END + 0.01, HANG_END));
        assert!(gone(HANG_END, HANG_END + 0.08) > 0.75 * gone(HANG_END, ARRIVE_END), "leaves fast");
        assert!((at(0.0).x - from.x).abs() < 1e-6 && (at(1.0).x - to.x).abs() < 1e-6 && (at(1.0).y - to.y).abs() < 1e-6);
        // No jump where one part hands over to the next.
        for edge in [COIL_END, DASH_END, HANG_END, ARRIVE_END] {
            assert!(gone(edge - 1e-6, edge + 1e-6) < 0.1, "{edge}");
        }
    }

    #[test]
    fn a_standing_motion_lifts_her_off_her_seat_and_puts_her_back_when_it_ends() {
        let mut window = Support { id: 7, rect: Rect::new(200.0, 600.0, 1200.0, 300.0), taskbar: false };
        let mut d = Fake { windows: vec![window] };
        let (mut e, mut origin) = seated(window, 0.5);
        let asked = |seconds| Geometry { stand_for: Some(seconds), lift: Some(1.0), ..geometry(FREE, 0.0) };
        e.geometry = Some(Geometry { placement: Some(WINDOW), ..asked(3.0) });
        e.rise(&frame(10.0, origin));
        assert!(e.moving() && e.kind() == FREE);
        let mut now = 10.0;
        let mut tick = |e: &mut Engine, d: &mut Fake, now: &mut f64, seconds: f64, says: f64| {
            for _ in 0..(seconds * 60.0) as usize {
                *now += 1.0 / 60.0;
                e.geometry = Some(asked(says));
                if let Some(o) = e.tick(&frame(*now, origin), d).origin {
                    origin = o;
                }
            }
            origin
        };
        let high = tick(&mut e, &mut d, &mut now, 1.5, 3.0);
        assert_eq!(e.motion_state(now).unwrap().kind, "hover");
        assert!((high.y + 390.0 - (600.0 - 135.0)).abs() < 2.0, "above the edge: {}", high.y + 390.0);
        window.rect.x += 80.0;
        d.windows = vec![window];
        let moved = tick(&mut e, &mut d, &mut now, 0.1, 3.0);
        assert!((moved.x - high.x - 80.0).abs() < 1.0, "stays over a window that moves");
        tick(&mut e, &mut d, &mut now, 0.6, 0.0);
        assert!(!e.moving(), "comes down as soon as the motion is over");
        assert_eq!((e.kind(), e.target_id), (WINDOW, Some(7)));
    }

    #[test]
    fn she_dashes_beside_what_is_being_operated_follows_it_and_goes_back_to_her_seat() {
        let seat = Support { id: 7, rect: Rect::new(60.0, 800.0, 500.0, 200.0), taskbar: false };
        let mut app = Support { id: 9, rect: Rect::new(900.0, 300.0, 800.0, 500.0), taskbar: false };
        let mut d = Fake { windows: vec![app, seat] };
        let (mut e, mut origin) = seated(seat, 0.5);
        // A button in the middle of the app: 40 x 20 px at (400, 250) inside it.
        e.errand = Some(Errand { window: Some(9), part: Rect::new(380.0, 240.0, 40.0, 20.0) });
        let mut now = 10.0;
        let mut tick = |e: &mut Engine, d: &mut Fake, now: &mut f64, seconds: f64, willing: bool| {
            let mut kinds = Vec::new();
            for _ in 0..(seconds * 60.0) as usize {
                *now += 1.0 / 60.0;
                let placement = e.kind();
                e.geometry = Some(Geometry { errand: Some(willing), ..geometry(placement, 0.0) });
                if let Some(o) = e.tick(&frame(*now, origin), d).origin {
                    origin = o;
                }
                kinds.extend(e.motion_state(*now).map(|m| m.kind));
            }
            (Point { x: origin.x + 500.0, y: origin.y + 390.0 }, kinds)
        };
        let (feet, _) = tick(&mut e, &mut d, &mut now, 0.3, false);
        assert!(!e.moving() && (feet.y - 390.0 + 390.0).is_finite(), "stays put until the renderer is willing");
        let (feet, kinds) = tick(&mut e, &mut d, &mut now, 2.5, true);
        assert!(kinds.contains(&"dash"));
        assert_eq!(e.motion_state(now).unwrap().kind, "hover");
        assert_eq!(e.motion_state(now).unwrap().facing, 1.0, "faces the thing she works on");
        let (dx, dy) = (1300.0 - feet.x, feet.y - 550.0);
        assert!((dx - 120.0).abs() < 3.0 && (dy - 198.0).abs() < 6.0, "beside it, not on it: {dx} {dy}");
        app.rect.x -= 6.0;
        d.windows = vec![app, seat];
        let (moved, _) = tick(&mut e, &mut d, &mut now, 0.1, true);
        assert!((moved.x - feet.x + 6.0).abs() < 1.5, "stays beside a window that moves");
        e.errand = Some(Errand { window: Some(9), part: Rect::new(700.0, 60.0, 40.0, 20.0) });
        let (feet, kinds) = tick(&mut e, &mut d, &mut now, 1.6, true);
        assert!(kinds.contains(&"dash"), "dashes to the next control");
        assert!((feet.x - (894.0 + 720.0 - 120.0)).abs() < 3.0);
        e.errand = None;
        tick(&mut e, &mut d, &mut now, 5.0, true);
        assert_eq!((e.kind(), e.target_id), (WINDOW, Some(7)), "back where she sat");
    }

    #[test]
    fn work_interrupts_a_stroll_where_she_is() {
        let seat = Support { id: 7, rect: Rect::new(60.0, 800.0, 1500.0, 200.0), taskbar: false };
        let app = Support { id: 9, rect: Rect::new(900.0, 300.0, 800.0, 400.0), taskbar: false };
        let mut d = Fake { windows: vec![app, seat] };
        let (mut e, mut origin) = seated(seat, 0.1);
        e.begin(Plan::Walk { to: 0.9 }, &frame(10.0, origin));
        let (mut now, mut kinds) = (10.0, Vec::new());
        for i in 0..240 {
            now += 1.0 / 60.0;
            if i == 90 {
                e.errand = Some(Errand { window: Some(9), part: Rect::new(380.0, 240.0, 40.0, 20.0) });
            }
            e.geometry = Some(Geometry { errand: Some(true), ..geometry(e.kind(), 0.0) });
            if let Some(o) = e.tick(&frame(now, origin), &mut d).origin {
                origin = o;
            }
            kinds.extend(e.motion_state(now).map(|m| m.kind));
        }
        assert!(kinds.contains(&"walk") && kinds.contains(&"dash"));
        assert_eq!(e.motion_state(now).unwrap().kind, "hover", "does not finish the walk first");
        let home = e.home.expect("remembers the edge she was on");
        assert!(home.target == Some(7) && home.fraction > 0.1 && home.fraction < 0.5, "{}", home.fraction);
    }

    #[test]
    fn dragging_cancels_any_move() {
        let window = Support { id: 7, rect: Rect::new(200.0, 600.0, 1200.0, 300.0), taskbar: false };
        let (mut e, origin) = seated(window, 0.25);
        e.begin(Plan::Walk { to: 0.75 }, &frame(10.0, origin));
        e.cancel_motion();
        assert!(!e.moving());
    }
}
