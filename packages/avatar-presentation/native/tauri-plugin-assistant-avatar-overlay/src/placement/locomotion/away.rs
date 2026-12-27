//! Places in the room behind the screen. The screen is a window onto a deep room,
//! and the other windows stand in it one behind the other. She is always somewhere
//! in there: on an edge, or out in the air at her own distance from the glass.
//!
//! The renderer decides what she is about, so what kind of place she wants and how
//! near (`Geometry::spot`); this file knows the real windows, so it finds the spot
//! and takes her there. She stays until the renderer wants another. How large she is
//! drawn follows from how near she is and from nothing else. Being behind a window is
//! not drawn: her own window takes its place in the desktop's stack just below it
//! (`Engine::layer`), so what hides her is the window itself.
use super::*;

/// Where the renderer wants her. A new `id` is another place; none is any seat.
#[derive(Clone, Copy, Debug, PartialEq, Deserialize)]
pub struct Spot {
    pub id: u32,
    pub place: Place,
    /// How large she looks there; 1 is the size she is modelled for.
    pub nearness: f64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Place {
    /// Another edge to sit on.
    Seat,
    /// Empty space, in the middle distance.
    Open,
    /// Out of the way at the side.
    Corner,
    /// Up and far off.
    Back,
    /// Right in front of the person.
    Near,
    /// Behind a window, looking over it.
    Behind,
}

const STOPS: usize = 4;
/// This much nearer than usual she is in the way of whatever is under her: a click
/// anywhere sends her off.
const IN_THE_WAY: f64 = 1.6;
/// How closely she follows her route, per second: loose enough to round its corners.
const FOLLOW: f64 = 7.0;
/// Until the last of that has died away, in seconds.
const ARRIVE: f64 = 0.8;
/// Beside or above a window she is about to go behind, in standing heights.
const CLEAR: f64 = 0.58;
/// Each window in front of the one she sits on is this much of a step back.
const LAYER_DEPTH: f64 = 0.94;
/// How long she looks out of one place over a window before she tries another, in seconds.
const PEEK: f64 = 16.0;
/// Seconds the window in use has to be on top of her before she makes room for it.
const PATIENCE: f64 = 6.0;

/// A point on the way: where the middle of her canvas is, and how near she is there.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Stop {
    /// Screen pixels, from the corner of `on` when that is set.
    at: Point,
    nearness: f64,
    stay: f64,
    /// The window she is behind while she heads for this stop and stays there.
    layer: Option<isize>,
    /// The window `at` is measured from.
    on: Option<isize>,
    stage: &'static str,
}

const NOWHERE: Stop = Stop { at: Point { x: 0.0, y: 0.0 }, nearness: 1.0, stay: 0.0, layer: None, on: None, stage: "" };

/// A way to a place: she stays at the last stop.
#[derive(Clone, Copy, Debug)]
struct Route {
    stops: [Stop; STOPS],
    len: usize,
    /// Out from behind the window, the way she would have come.
    exit: Option<Stop>,
}

impl Route {
    fn to(stop: Stop) -> Self {
        let mut stops = [NOWHERE; STOPS];
        stops[0] = stop;
        Self { stops, len: 1, exit: None }
    }
    fn first(mut self, stop: Stop) -> Self {
        self.stops.rotate_right(1);
        self.stops[0] = stop;
        self.len = (self.len + 1).min(STOPS);
        self
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Journey {
    place: Place,
    route: Route,
    /// The stop she is heading for or at; past the last one she is on her way to `landing`.
    index: usize,
    landing: Option<Seat>,
    from: Point,
    from_nearness: f64,
    clearance: f64,
    depth_only: bool,
    start: f64,
    duration: f64,
    /// Where she is and how near (as a logarithm), trailing the route on a spring so
    /// that a change of mind bends her way instead of breaking it.
    at: Point,
    speed: Point,
    log: f64,
    log_speed: f64,
    last: f64,
    looked: f64,
    covered: Option<f64>,
}

impl Journey {
    fn stop(&self) -> Option<&Stop> {
        self.route.stops[..self.route.len].get(self.index)
    }
    fn layer(&self) -> Option<isize> {
        self.stop().and_then(|s| s.layer)
    }
    fn nearness(&self) -> f64 {
        self.log.exp()
    }
    /// She has got to where she stays, or stays for a while.
    fn there(&self, now: f64) -> bool {
        let stays = self.index + 1 == self.route.len || self.stop().is_some_and(|s| s.stay >= PEEK);
        self.landing.is_none() && stays && now - self.start >= self.duration
    }
    /// One step of the spring towards a point on the route.
    fn trail(&mut self, to: Point, log: f64, now: f64) {
        let dt = (now - self.last).clamp(0.0, 0.1);
        self.last = now;
        let decay = (-FOLLOW * dt).exp();
        let step = |x: &mut f64, v: &mut f64, to: f64| {
            let (d, c) = (*x - to, *v + FOLLOW * (*x - to));
            *x = to + (d + c * dt) * decay;
            *v = (*v - FOLLOW * c * dt) * decay;
        };
        step(&mut self.at.x, &mut self.speed.x, to.x);
        step(&mut self.at.y, &mut self.speed.y, to.y);
        step(&mut self.log, &mut self.log_speed, log);
    }
    pub fn state(&self, now: f64, facing: f64) -> MotionState {
        MotionState {
            kind: if self.depth_only || self.there(now) { "there" } else { "away" },
            facing,
            progress: ((now - self.start) / self.duration).clamp(0.0, 1.0),
            duration: self.duration,
            nearness: Some(self.nearness()),
            stage: self.stop().map_or("home", |s| s.stage),
        }
    }
}

/// How much of `body` the windows' rectangle hides, 0..1.
fn hidden(body: &Rect, window: &Rect) -> f64 {
    body.intersection(window).map_or(0.0, |r| r.width * r.height / (body.width * body.height).max(1.0))
}

impl Engine {
    /// The window she is behind, if any. Everywhere else she is in front of them all.
    pub fn layer(&self) -> Option<isize> {
        match self.motion {
            Some(Motion::Away(journey)) => journey.layer(),
            _ => None,
        }
    }

    /// At rest somewhere in the air, in front of the windows: free for whatever comes up.
    pub(in crate::placement) fn hanging(&self, now: f64) -> bool {
        matches!(self.motion, Some(Motion::Away(journey)) if journey.there(now) && journey.layer().is_none())
    }

    fn wanted(&self) -> Option<Spot> {
        self.geometry.and_then(|g| g.spot)
    }

    /// How near she usually is.
    fn home_nearness(&self) -> f64 {
        self.geometry.and_then(|g| g.home).unwrap_or(1.0)
    }

    /// Take up the place the renderer wants, if it is another one.
    pub(in crate::placement) fn set_off(&mut self, frame: &Frame, desktop: &mut dyn Desktop) {
        if frame.reduced_motion || self.mode == MODE_FREE || self.drag.is_some() || self.geometry.is_none_or(|g| g.centre_x.is_none() || g.centre_y.is_none()) {
            return;
        }
        if self.rng == 0 {
            self.rng = (frame.now.to_bits() ^ 0xA076_1D64_78BD_642F) | 1;
        }
        let away = match self.motion {
            Some(Motion::Away(journey)) => Some(journey),
            _ => None,
        };
        let Some(spot) = self.wanted() else {
            // Nothing keeps her out there.
            if let Some(journey) = away.filter(|j| j.landing.is_none()) {
                self.go_down(journey, frame, desktop);
            }
            return;
        };
        if spot.id == self.last_spot {
            return;
        }
        self.last_spot = spot.id;
        match (spot.place, away) {
            (Place::Seat, Some(journey)) if journey.landing.is_none() => self.go_down(journey, frame, desktop),
            (Place::Seat, Some(_)) => {}
            (Place::Seat, None) => {
                let along = next_random(&mut self.rng) < 0.45 || self.mode != MODE_AUTO;
                let plan = if along { self.plan_drift(frame, desktop, None) } else { None };
                let plan = plan.or_else(|| if self.mode == MODE_AUTO { self.plan_flight(frame, desktop, None) } else { None });
                if let Some(plan) = plan.or_else(|| self.plan_drift(frame, desktop, None)) {
                    self.begin(plan, frame);
                }
            }
            _ if self.mode != MODE_AUTO => {}
            (_, Some(journey)) => self.turn_to(spot, journey, frame, desktop),
            (_, None) => self.begin(Plan::Away(spot), frame),
        }
    }

    /// The middle of her canvas on screen. It does not move in the canvas, whatever her pose and distance.
    fn middle(&self, frame: &Frame) -> Option<Point> {
        let g = self.geometry?;
        Some(Point { x: self.origin.x + g.centre_x? * frame.scale, y: self.origin.y + g.centre_y? * frame.scale })
    }

    /// She is on her feet: go. False when she cannot be placed at all.
    pub(super) fn depart(&mut self, spot: Spot, frame: &Frame, desktop: &mut dyn Desktop) -> bool {
        let Some(at) = self.middle(frame) else { return false };
        let nearness = self.geometry.and_then(|g| g.nearness).unwrap_or(1.0).max(0.01);
        let journey = Journey {
            place: spot.place,
            route: Route::to(NOWHERE),
            index: 0,
            landing: None,
            from: at,
            from_nearness: nearness,
            clearance: 1.0,
            depth_only: false,
            start: frame.now,
            duration: 1.0,
            at,
            speed: Point::default(),
            log: nearness.ln(),
            log_speed: 0.0,
            last: frame.now,
            looked: frame.now,
            covered: None,
        };
        self.turn_to(spot, journey, frame, desktop);
        true
    }

    /// Off to another place from wherever she is.
    fn turn_to(&mut self, spot: Spot, mut journey: Journey, frame: &Frame, desktop: &mut dyn Desktop) {
        let out = journey.layer().and(journey.route.exit);
        let from = out.and_then(|stop| Self::stop_point(&stop, desktop)).unwrap_or(journey.at);
        let Some(m) = Self::monitor_at(from, frame).or_else(|| self.current_monitor(frame).copied()) else { return };
        let behind = if spot.place == Place::Behind { self.plan_behind(from, spot.nearness, &m, frame, desktop) } else { None };
        let place = if spot.place == Place::Behind && behind.is_none() { Place::Open } else { spot.place };
        journey.clearance = 1.0;
        let route = behind.unwrap_or_else(|| {
            let windows = desktop.windows();
            let (at, ratio) = self.best_depth(place, spot.nearness, from, &m, frame, &windows);
            journey.clearance = ratio;
            Route::to(Stop { at, nearness: spot.nearness * journey.clearance, stage: stage_of(place), ..NOWHERE })
        });
        journey.place = place;
        journey.route = match out {
            Some(stop) => route.first(stop),
            None => route,
        };
        journey.index = 0;
        journey.landing = None;
        journey.covered = None;
        self.leg(journey, frame, desktop);
    }

    /// Down onto an edge again, out from behind the window first.
    fn go_down(&mut self, mut journey: Journey, frame: &Frame, desktop: &mut dyn Desktop) {
        let seat = match self.plan_flight(frame, desktop, None) {
            Some(Plan::Float { landing }) => Some(landing),
            _ => self.current_monitor(frame).copied().and_then(|m| self.floor_of(frame, desktop, &m, journey.at.x)).map(|(seat, _)| seat),
        };
        let Some(seat) = seat else { return };
        self.seat_depth = Self::depth_of(seat.target, &desktop.windows());
        match journey.layer().and(journey.route.exit) {
            Some(stop) => {
                journey.route = Route::to(stop);
                journey.index = 0;
            }
            None => journey.index = journey.route.len,
        }
        journey.landing = Some(seat);
        self.leg(journey, frame, desktop);
    }

    /// Someone clicked: if she is in front of their work, she goes.
    pub(in crate::placement) fn shoo(&mut self, frame: &Frame, desktop: &mut dyn Desktop) {
        if let Some(Motion::Away(journey)) = self.motion {
            if journey.landing.is_none() && journey.nearness() > IN_THE_WAY * self.home_nearness() {
                self.go_down(journey, frame, desktop);
            }
        }
    }

    /// Something to do in another window while she is behind one: out over its edge first.
    pub(in crate::placement) fn come_out(&mut self, frame: &Frame, desktop: &mut dyn Desktop) {
        let Some(Motion::Away(mut journey)) = self.motion else { return };
        let Some(out) = journey.layer().and(journey.route.exit) else { return };
        if journey.stop() == Some(&out) || self.errand_rect(frame, desktop).is_none() {
            return;
        }
        journey.route = Route::to(Stop { layer: None, stay: 0.0, stage: "open", ..out }).first(out);
        journey.index = 0;
        journey.landing = None;
        self.leg(journey, frame, desktop);
    }

    /// Head for the journey's current stop from where she is.
    fn leg(&mut self, mut journey: Journey, frame: &Frame, desktop: &mut dyn Desktop) {
        let (from, nearness) = (journey.at, journey.nearness());
        let (to, to_nearness) = self.heading(&journey, frame, desktop).unwrap_or((from, nearness));
        let distance = (to.x - from.x).hypot(to.y - from.y) / frame.scale;
        // A small correction to distance needs no takeoff or landing pose.
        journey.depth_only = distance < 8.0 && matches!(journey.place, Place::Open | Place::Corner | Place::Back)
            && journey.landing.is_none() && journey.route.len == 1;
        journey.from = from;
        journey.from_nearness = nearness;
        journey.start = frame.now;
        // Unhurried: she has all day.
        journey.duration = (1.6 + distance / 420.0 + 1.1 * (to_nearness / nearness).ln().abs()).clamp(1.8, 6.5);
        if (to.x - from.x).abs() > 8.0 * frame.scale {
            self.facing = (to.x - from.x).signum();
        }
        self.motion = Some(Motion::Away(journey));
    }

    /// The point she is heading for, and how near she is to be there.
    fn heading(&self, journey: &Journey, frame: &Frame, desktop: &mut dyn Desktop) -> Option<(Point, f64)> {
        match (journey.stop(), journey.landing) {
            (Some(stop), _) => Self::stop_point(stop, desktop).map(|at| (at, stop.nearness)),
            (None, Some(seat)) => {
                let nearness = self.home_nearness() * self.seat_depth;
                self.seat_middle(&seat, nearness, frame, desktop).map(|at| (at, nearness))
            }
            (None, None) => None,
        }
    }

    fn stop_point(stop: &Stop, desktop: &mut dyn Desktop) -> Option<Point> {
        match stop.on {
            None => Some(stop.at),
            Some(id) => desktop.window_rect(id).map(|r| Point { x: r.x + stop.at.x, y: r.y + stop.at.y }),
        }
    }

    /// Where the middle of her canvas is when she stands on a seat, that near.
    fn seat_middle(&self, seat: &Seat, nearness: f64, frame: &Frame, desktop: &mut dyn Desktop) -> Option<Point> {
        let g = self.geometry?;
        let edge = Self::edge(seat, &self.seat_rect(seat, frame, desktop)?);
        let k = frame.scale * nearness / g.nearness.unwrap_or(nearness).max(0.01);
        Some(Point { x: edge.x - (g.stand_x? - g.centre_x?) * k, y: edge.y - (g.stand_y? - g.centre_y?) * k })
    }

    /// How far into the room a seat is: each window in front of it is a step back.
    pub(in crate::placement) fn depth_of(target: Option<isize>, windows: &[Support]) -> f64 {
        let front = windows.iter().filter(|w| !w.taskbar).position(|w| Some(w.id) == target).unwrap_or(0);
        LAYER_DEPTH.powi(front.min(4) as i32)
    }

    /// One tick away from any seat. The result is the overlay's new origin.
    pub(super) fn travel(&mut self, mut journey: Journey, frame: &Frame, desktop: &mut dyn Desktop) -> Option<Point> {
        let last = journey.index + 1 == journey.route.len && journey.landing.is_none();
        if last && journey.place != Place::Behind {
            // The distance she keeps can change while she is there.
            if let Some(spot) = self.wanted().filter(|s| s.id == self.last_spot) {
                journey.route.stops[journey.index].nearness = spot.nearness * journey.clearance;
            }
        }
        let Some((to, to_nearness)) = self.heading(&journey, frame, desktop) else {
            // What she was behind, or going down to, is gone.
            if journey.layer().is_some() || journey.landing.is_none() {
                journey.route.exit = None;
                self.go_down(Journey { index: journey.route.len, ..journey }, frame, desktop);
            } else {
                self.motion = None;
                self.start_air(frame, Point::default(), false);
            }
            return None;
        };
        let eased = ease((frame.now - journey.start) / journey.duration);
        // A little over the top, except where that would show her from behind something.
        let bow = if journey.layer().is_some() { 0.0 } else { 0.06 * (to.x - journey.from.x).abs() * (std::f64::consts::PI * eased).sin() };
        let route = Point { x: journey.from.x + (to.x - journey.from.x) * eased, y: journey.from.y + (to.y - journey.from.y) * eased - bow };
        // Even steps in how large she looks read as an even approach.
        let log = journey.from_nearness.ln() + (to_nearness.ln() - journey.from_nearness.ln()) * eased;
        journey.trail(route, log, frame.now);
        self.motion = Some(Motion::Away(journey));
        let moved = self.centre_on(journey.at, frame);
        let passed = frame.now - journey.start - journey.duration;
        match (journey.stop(), journey.landing) {
            (None, Some(seat)) if passed >= ARRIVE => self.settle(seat, frame),
            (Some(_), None) if last => {
                if passed >= 0.0 {
                    self.make_room(journey, frame, desktop);
                }
            }
            // She only changes sides of a window's edge once she is really clear of it.
            (Some(stop), _) if passed >= stop.stay.max(if stop.stage == "over" { ARRIVE } else { 0.0 }) => {
                journey.index += 1;
                self.leg(journey, frame, desktop);
            }
            _ => {}
        }
        moved
    }

    /// While she stays somewhere: out of the way of a window that is in use where she is.
    fn make_room(&mut self, mut journey: Journey, frame: &Frame, desktop: &mut dyn Desktop) {
        if frame.now - journey.looked < 1.0 || matches!(journey.place, Place::Near | Place::Behind | Place::Seat) {
            return;
        }
        journey.looked = frame.now;
        let windows = desktop.windows();
        self.look(frame, &windows);
        let nearness = journey.route.stops[journey.index].nearness;
        let monitor = Self::monitor_at(journey.at, frame);
        let covering = |at: Point, m: &Monitor| self.front_on(m, &windows).map_or(0.0, |w| hidden(&self.body(at, nearness, frame), &w));
        let lost = monitor.is_none();
        let preferred = nearness / journey.clearance;
        let crowded = monitor.is_some_and(|m| covering(journey.at, &m) > 0.35);
        // Wait for a stable gap before coming forward again.
        let restore = journey.clearance < 1.0 && !crowded;
        journey.covered = if crowded || restore { journey.covered.or(Some(frame.now)) } else { None };
        if lost || journey.covered.is_some_and(|since| frame.now - since >= PATIENCE) {
            if let Some(m) = monitor.or_else(|| frame.monitors.first().copied()) {
                let (mut at, ratio) = self.best_depth(journey.place, preferred, journey.at, &m, frame, &windows);
                // If the whole work area is occupied, only change depth.
                if self.front_on(&m, &windows).is_some_and(|w| hidden(&m.work, &w) > 0.995) {
                    at = journey.at;
                }
                let restore = restore && ratio > journey.clearance && !windows.iter().any(|w|
                    !w.taskbar && hidden(&self.body(at, preferred * ratio, frame), &w.rect) > 0.15);
                let next = preferred * ratio;
                let better = self.front_on(&m, &windows).is_none_or(|w| {
                    let obscured = |p, n| self.body(p, n, frame).intersection(&w).map_or(0.0, |r| r.width*r.height);
                    obscured(at, next) < 0.75 * obscured(journey.at, nearness)
                });
                journey.covered = None;
                if lost || (crowded && better) || restore {
                    journey.clearance = ratio;
                    journey.route = Route::to(Stop { at, nearness: next, ..journey.route.stops[journey.index] });
                    journey.index = 0;
                    self.leg(journey, frame, desktop);
                    return;
                }
            }
        }
        self.motion = Some(Motion::Away(journey));
    }

    fn centre_on(&mut self, at: Point, frame: &Frame) -> Option<Point> {
        let g = self.geometry?;
        let next = Point { x: at.x - g.centre_x? * frame.scale, y: at.y - g.centre_y? * frame.scale };
        if (self.origin.x - next.x).abs() >= 0.5 || (self.origin.y - next.y).abs() >= 0.5 {
            self.origin = next;
            return Some(next);
        }
        None
    }

    fn monitor_at(at: Point, frame: &Frame) -> Option<Monitor> {
        frame.monitors.iter().find(|m| m.frame.contains(at.x, at.y)).copied()
    }

    fn tall_at(&self, nearness: f64, frame: &Frame) -> f64 {
        self.geometry.and_then(|g| g.tall).unwrap_or(300.0) * nearness * frame.scale
    }

    /// What she takes up on screen.
    fn body(&self, at: Point, nearness: f64, frame: &Frame) -> Rect {
        let h = self.tall_at(nearness, frame);
        Rect::new(at.x - 0.24 * h, at.y - 0.5 * h, 0.48 * h, h)
    }

    /// The window in use on a display: the one in front of the others there.
    fn front_on(&self, m: &Monitor, windows: &[Support]) -> Option<Rect> {
        windows.iter().find(|w| !w.taskbar && w.rect.intersects(&m.work)).map(|w| w.rect)
    }

    // Compare the space occupied at each distance. A clear place at the
    // requested distance wins. With a maximized app, obscure less of its area.
    fn best_depth(&mut self, place: Place, desired: f64, from: Point, m: &Monitor, frame: &Frame, windows: &[Support]) -> (Point, f64) {
        let (at, cost) = self.find(place, desired, from, m, frame, windows);
        let mut best = (at, 1.0, cost);
        if place == Place::Near || self.front_on(m, windows).is_none() { return (at, 1.0); }
        let floor = (88.0 * frame.scale / self.tall_at(desired, frame)).min(1.0);
        let favourite = self.favourites[place as usize];
        for ratio in [0.8_f64, 0.6] {
            let ratio = ratio.max(floor);
            if ratio >= best.1 { continue; }
            self.favourites[place as usize] = favourite;
            let (candidate, score) = self.find(place, desired * ratio, from, m, frame, windows);
            let area = self.front_on(m, windows).map_or(0.0, |w| hidden(&self.body(candidate, desired * ratio, frame), &w));
            let score = score + (1.0 - ratio) * 1.6 - 3.0 * area * (1.0 - ratio * ratio);
            if score < best.2 { best = (candidate, ratio, score); }
        }
        self.favourites[place as usize] = Some(Point { x: (best.0.x - m.work.x) / m.work.width, y: (best.0.y - m.work.y) / m.work.height });
        (best.0, best.1)
    }

    /// The best spot of a kind: clear of the window in use and of the pointer, not a
    /// long way off, and rather where she has been before.
    fn find(&mut self, place: Place, nearness: f64, from: Point, m: &Monitor, frame: &Frame, windows: &[Support]) -> (Point, f64) {
        let (h, work) = (self.tall_at(nearness, frame), m.work);
        let half = (0.3 * h).min(work.width / 2.0);
        if place == Place::Near {
            // In front of the person, and her face on the display whatever becomes of her feet.
            let inset = (0.3 * work.width).max(half).min(work.width / 2.0);
            let y = if h > 0.9 * work.height { 0.06 * work.height + 0.5 * h } else { 0.52 * work.height };
            return (Point { x: from.x.clamp(work.x + inset, work.right() - inset), y: work.y + y }, 0.0);
        }
        let front = self.front_on(m, windows);
        let favourite = self.favourites[place as usize].map(|p| Point { x: work.x + p.x * work.width, y: work.y + p.y * work.height });
        let top = (0.54 * h).min(work.height / 2.0);
        let mut best: Option<(f64, Point)> = None;
        const ACROSS: usize = 14;
        const DOWN: usize = 9;
        for i in 0..ACROSS * DOWN {
            let (u, v) = ((i % ACROSS) as f64 / (ACROSS - 1) as f64, (i / ACROSS) as f64 / (DOWN - 1) as f64);
            let at = Point { x: work.x + half + u * (work.width - 2.0 * half), y: work.y + top + v * (work.height - 2.0 * top) };
            let body = self.body(at, nearness, frame);
            let away = |p: Point| (at.x - p.x).hypot(at.y - p.y) / work.width;
            let mut cost = 0.4 * away(from) + 0.9 * (-(away(frame.cursor) / 0.18).powi(2)).exp() + 0.25 * next_random(&mut self.rng);
            if let Some(front) = front {
                cost += 3.0 * hidden(&body, &front);
                // With no room beside it, by its edge rather than over the middle of it.
                let (x, y) = ((at.x - front.x) / front.width * 2.0 - 1.0, (at.y - front.y) / front.height * 2.0 - 1.0);
                cost += 1.2 * (1.0 - x.abs().max(y.abs())).clamp(0.0, 1.0);
            }
            cost += 0.4 * windows.iter().filter(|w| !w.taskbar && Some(w.rect) != front).map(|w| hidden(&body, &w.rect)).fold(0.0, f64::max);
            if let Some(favourite) = favourite {
                cost += 0.9 * (away(favourite) / 0.25).min(1.0);
            }
            cost += match place {
                Place::Corner => 1.6 * u.min(1.0 - u) + 0.8 * (v - 0.7).abs(),
                Place::Back => 1.1 * (v - 0.15).max(0.0) + 0.5 * (u - 0.5).abs(),
                _ => 0.5 * (v - 0.5).abs(),
            };
            if best.is_none_or(|(lowest, _)| cost < lowest) {
                best = Some((cost, at));
            }
        }
        let (cost, at) = best.unwrap_or((0.0, from));
        self.favourites[place as usize] = Some(Point { x: (at.x - work.x) / work.width, y: (at.y - work.y) / work.height });
        (at, cost)
    }

    /// Up over a window's top edge and down behind it until only her head shows, and
    /// later along it. Beside it when there is no room above.
    fn plan_behind(&mut self, from: Point, nearness: f64, m: &Monitor, frame: &Frame, desktop: &mut dyn Desktop) -> Option<Route> {
        let work = m.work;
        let tall = self.tall_at(nearness, frame);
        let half = 0.45 * tall;
        let windows = desktop.windows();
        // Behind this one is also behind every window in front of it.
        let open = |index: usize, area: Rect| !windows[..index].iter().any(|w| w.rect.intersects(&area));
        let mut best: Option<(f64, Route)> = None;
        for (index, w) in windows.iter().enumerate() {
            let r = w.rect;
            if w.taskbar || !r.intersects(&work) || r.width < 1.4 * tall || r.height < 0.8 * tall {
                continue;
            }
            let (lo, hi) = (r.x.max(work.x) + half, r.right().min(work.right()) - half);
            let stop = |at: Point, layer: Option<isize>, stay: f64, stage: &'static str| Stop { at: Point { x: at.x - r.x, y: at.y - r.y }, nearness, stay, layer, on: Some(w.id), stage };
            let (mut stops, len, entry, out) = if r.y - work.y >= 1.04 * tall && hi > lo && open(index, Rect::new(lo - half, r.y - tall, hi - lo + 2.0 * half, 1.6 * tall)) {
                let first = from.x.clamp(lo, hi);
                let step = (1.5 * tall).min(hi - lo);
                let second = if first + step <= hi { first + step } else { (first - step).max(lo) };
                let (over, peek) = (r.y - CLEAR * tall, r.y + 0.16 * tall);
                let entry = Point { x: first, y: over };
                let stops = [
                    stop(entry, None, 0.15, "over"),
                    stop(Point { x: first, y: peek }, Some(w.id), PEEK, "behind"),
                    stop(Point { x: second, y: peek }, Some(w.id), 0.0, "behind"),
                    NOWHERE,
                ];
                (stops, 3, entry, Point { x: second, y: over })
            } else {
                let y = from.y.clamp((r.y + 0.52 * tall).max(work.y + 0.52 * tall), (r.bottom() - 0.52 * tall).min(work.bottom() - 0.5 * tall).max((r.y + 0.52 * tall).max(work.y + 0.52 * tall)));
                let left = r.x - work.x >= 2.0 * CLEAR * tall && open(index, Rect::new(r.x - 2.0 * CLEAR * tall, y - tall / 2.0, 3.0 * CLEAR * tall, tall));
                let right = work.right() - r.right() >= 2.0 * CLEAR * tall && open(index, Rect::new(r.right() - CLEAR * tall, y - tall / 2.0, 3.0 * CLEAR * tall, tall));
                let side = match (left, right) {
                    (true, true) => if from.x < r.x + r.width / 2.0 { -1.0 } else { 1.0 },
                    (true, false) => -1.0,
                    (false, true) => 1.0,
                    _ => continue,
                };
                let edge = if side < 0.0 { r.x } else { r.right() };
                let entry = Point { x: edge + side * CLEAR * tall, y };
                let peek = Point { x: edge - side * 0.06 * tall, y };
                ([stop(entry, None, 0.15, "over"), stop(peek, Some(w.id), 0.0, if side < 0.0 { "peek-left" } else { "peek-right" }), NOWHERE, NOWHERE], 2, entry, entry)
            };
            let exit = Some(stop(out, Some(w.id), 0.1, "over"));
            stops[len - 1].stay = 0.0;
            let distance = (entry.x - from.x).hypot(entry.y - from.y);
            if best.is_none_or(|(d, _)| distance < d) {
                best = Some((distance, Route { stops, len, exit }));
            }
        }
        best.map(|(_, route)| route)
    }
}

fn stage_of(place: Place) -> &'static str {
    match place {
        Place::Seat => "home",
        Place::Open => "open",
        Place::Corner => "corner",
        Place::Back => "back",
        Place::Near => "near",
        Place::Behind => "behind",
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::{frame, geometry, seated, Fake};
    use super::*;

    const HALF: f64 = 150.0;

    fn window(id: isize, x: f64, y: f64, width: f64, height: f64) -> Support {
        Support { id, rect: Rect::new(x, y, width, height), taskbar: false }
    }

    /// The desktop with her in it, run at 60 frames a second.
    struct Room {
        e: Engine,
        d: Fake,
        origin: Point,
        now: f64,
        spot: Option<Spot>,
        press: bool,
        log: Vec<Moment>,
    }
    #[derive(Clone, Copy, Debug)]
    struct Moment {
        at: Point,
        nearness: f64,
        layer: Option<isize>,
        away: bool,
    }

    impl Room {
        fn new(windows: Vec<Support>, seat: Support, fraction: f64) -> Self {
            let (e, origin) = seated(seat, fraction);
            Self { e, d: Fake { windows }, origin, now: 10.0, spot: None, press: false, log: Vec::new() }
        }
        fn want(&mut self, id: u32, place: Place, nearness: f64) {
            self.spot = Some(Spot { id, place, nearness });
        }
        fn run(&mut self, seconds: f64) {
            for _ in 0..(seconds * 60.0) as usize {
                self.now += 1.0 / 60.0;
                self.e.geometry = Some(Geometry { spot: self.spot, errand: Some(self.e.errand.is_some()), ..geometry(self.e.kind()) });
                let mut frame = frame(self.now, self.origin);
                frame.primary_down = self.press;
                let out = self.e.tick(&frame, &mut self.d);
                if let Some(origin) = out.origin {
                    self.origin = origin;
                }
                let nearness = self.e.motion_state(self.now).and_then(|m| m.nearness);
                self.log.push(Moment { at: Point { x: self.origin.x + 500.0, y: self.origin.y + 250.0 }, nearness: nearness.unwrap_or(1.0), layer: out.layer, away: nearness.is_some() });
            }
        }
        fn kind(&self) -> &'static str {
            self.e.motion_state(self.now).map_or("seated", |m| m.kind)
        }
        fn stage(&self) -> &'static str {
            self.e.motion_state(self.now).map_or("", |m| m.stage)
        }
        fn last(&self) -> Moment {
            *self.log.last().unwrap()
        }
        /// Her way through the air never breaks, in place or in distance.
        fn smooth(&self) {
            for m in self.log.windows(3).filter(|m| m.iter().all(|m| m.away)) {
                let step = |a: Point, b: Point| Point { x: b.x - a.x, y: b.y - a.y };
                let (a, b) = (step(m[0].at, m[1].at), step(m[1].at, m[2].at));
                assert!((a.x - b.x).hypot(a.y - b.y) < 3.0, "her way breaks: {a:?} {b:?}");
                assert!((m[1].nearness.ln() - m[2].nearness.ln()).abs() < 0.03, "her distance jumps");
            }
        }
    }

    /// Export deterministic desktop events for the local inline motion reviewer.
    #[test]
    #[ignore = "run by avatar:review windows"]
    fn export_window_review() {
        let seat = window(7, 1200.0, 900.0, 600.0, 132.0);
        let left = window(8, 0.0, 0.0, 1100.0, 1032.0);
        let right = window(9, 1000.0, 0.0, 920.0, 1032.0);
        let full = window(9, 0.0, 0.0, 1920.0, 1032.0);
        let wall = window(8, 700.0, 450.0, 1000.0, 450.0);
        let mut room = Room::new(vec![left, seat], seat, 0.5);
        room.want(1, Place::Open, 1.0);
        room.run(12.0);
        let mut frames = vec![];
        for (chapter, windows, seconds) in [
            (0, vec![left], 2),
            (1, vec![right], 13),
            (2, vec![full], 12),
            (3, vec![left], 13),
            (4, vec![wall], 14),
        ] {
            if chapter == 4 { room.want(2, Place::Behind, 0.9); }
            let rect = windows[0].rect;
            room.d.windows = windows;
            for _ in 0..seconds * 15 {
                room.run(4.0 / 60.0);
                let m = room.last();
                let state = room.e.motion_state(room.now).unwrap();
                frames.push(serde_json::json!({
                    "chapter":chapter, "rect":[rect.x,rect.y,rect.width,rect.height],
                    "x":m.at.x, "y":m.at.y, "behind":m.layer.is_some(),
                    "motion":{"kind":state.kind,"stage":state.stage,"nearness":m.nearness,
                        "duration":state.duration,"progress":state.progress,"facing":state.facing}
                }));
            }
        }
        assert_eq!(room.last().layer, Some(8));
        println!("WINDOW_REVIEW={}", serde_json::to_string(&frames).unwrap());
    }

    #[test]
    fn a_maximized_window_pushes_her_back_until_the_space_clears() {
        let seat = window(7, 100.0, 700.0, 900.0, 300.0);
        let full = window(8, -100.0, -100.0, 4000.0, 3000.0);
        let mut room = Room::new(vec![full, seat], seat, 0.5);
        room.want(1, Place::Open, 1.0);
        room.run(14.0);
        assert!(room.last().nearness < 0.9);
        room.d.windows.clear();
        room.run(24.0);
        assert!((room.last().nearness - 1.0).abs() < 0.01);
        room.smooth();
    }

    #[test]
    fn she_stays_where_she_went_until_she_is_wanted_elsewhere() {
        let seat = window(7, 100.0, 700.0, 900.0, 300.0);
        let mut room = Room::new(vec![seat], seat, 0.5);
        room.want(1, Place::Back, 0.5);
        room.run(12.0);
        assert_eq!((room.kind(), room.stage()), ("there", "back"));
        let there = room.last();
        assert!((there.nearness - 0.5).abs() < 1e-3);
        room.run(600.0);
        assert_eq!(room.kind(), "there");
        assert!((room.last().at.x - there.at.x).hypot(room.last().at.y - there.at.y) < 1.0, "not a step in ten minutes");
        // Nearer, but where she is.
        room.want(1, Place::Back, 0.7);
        room.run(3.0);
        assert!((room.last().nearness - 0.7).abs() < 1e-2 && (room.last().at.x - there.at.x).abs() < 1.0);
        room.want(2, Place::Near, 2.0);
        room.run(10.0);
        assert_eq!((room.kind(), room.stage()), ("there", "near"));
        room.want(3, Place::Seat, 1.0);
        room.run(12.0);
        assert_eq!(room.kind(), "seated");
        assert!(room.e.current_seat(&frame(room.now, room.origin)).is_some());
        room.smooth();
    }

    #[test]
    fn wanted_nowhere_in_particular_she_comes_down() {
        let seat = window(7, 100.0, 700.0, 900.0, 300.0);
        let mut room = Room::new(vec![seat], seat, 0.5);
        room.want(1, Place::Open, 0.9);
        room.run(10.0);
        assert_eq!(room.kind(), "there");
        room.spot = None;
        room.run(12.0);
        assert_eq!(room.kind(), "seated");
        room.smooth();
    }

    #[test]
    fn she_keeps_clear_of_the_window_in_use_and_makes_room_for_it() {
        let work = window(8, 0.0, 0.0, 1100.0, 1032.0);
        let seat = window(7, 1200.0, 900.0, 600.0, 132.0);
        let mut room = Room::new(vec![work, seat], seat, 0.5);
        room.want(1, Place::Open, 0.8);
        room.run(12.0);
        let first = room.last().at;
        assert!(first.x - 0.24 * 240.0 > 1100.0, "beside it: {first:?}");
        room.d.windows = vec![window(9, 1000.0, 0.0, 920.0, 1032.0), work, seat];
        room.run(4.0);
        assert!((room.last().at.x - first.x).abs() < 1.0, "not at once");
        room.run(12.0);
        assert!(room.last().at.x + 0.24 * 240.0 < 1000.0 + 0.4 * 115.0, "out of its way: {:?}", room.last().at);
        assert_eq!(room.kind(), "there");
        // Everything is covered: moving would not help, so she stays.
        let at = room.last().at;
        room.d.windows = vec![window(10, 0.0, 0.0, 1920.0, 1032.0)];
        room.run(40.0);
        assert!((room.last().at.x - at.x).hypot(room.last().at.y - at.y) < 1.0);
        room.smooth();
    }

    #[test]
    fn she_goes_back_to_the_places_she_likes() {
        let seat = window(7, 100.0, 900.0, 900.0, 132.0);
        let mut room = Room::new(vec![seat], seat, 0.5);
        let mut found = Vec::new();
        for i in 0..6 {
            room.want(2 * i + 1, Place::Corner, 0.7);
            room.run(12.0);
            found.push(room.last().at);
            room.want(2 * i + 2, Place::Back, 0.5);
            room.run(12.0);
        }
        assert!(found.iter().all(|at| at.x < 0.25 * 1920.0 || at.x > 0.75 * 1920.0), "at the side: {found:?}");
        let near = found.iter().skip(1).filter(|at| (at.x - found[0].x).hypot(at.y - found[0].y) < 450.0).count();
        assert!(near >= 4, "mostly the same corner: {found:?}");
    }

    #[test]
    fn peek_uses_the_exposed_side_when_the_top_is_blocked() {
        for (x, stage) in [(0.0, "peek-right"), (920.0, "peek-left")] {
            let seat = window(7, 700.0, 960.0, 500.0, 72.0);
            let wall = window(8, x, 0.0, 1000.0, 770.0);
            let mut room = Room::new(vec![wall, seat], seat, 0.5);
            room.want(1, Place::Behind, 0.9);
            room.run(16.0);
            assert_eq!((room.stage(), room.last().layer), (stage, Some(8)));
        }
    }

    #[test]
    fn she_goes_behind_a_window_only_where_she_is_clear_of_it() {
        let seat = window(7, 100.0, 900.0, 500.0, 100.0);
        let wall = window(8, 700.0, 450.0, 1000.0, 450.0);
        let mut room = Room::new(vec![wall, seat], seat, 0.5);
        room.want(1, Place::Behind, 0.9);
        room.run(40.0);
        assert_eq!((room.kind(), room.stage(), room.last().layer), ("there", "behind", Some(8)));
        let at = room.last().at;
        assert!(at.y > wall.rect.y && at.y - HALF * 0.9 < wall.rect.y - 0.25 * 270.0, "only the top of her shows");
        room.want(2, Place::Corner, 0.7);
        room.run(15.0);
        assert_eq!((room.kind(), room.stage(), room.last().layer), ("there", "corner", None));
        let switches: Vec<_> = room.log.windows(2).filter(|p| p[0].layer != p[1].layer).map(|p| p[1]).collect();
        assert_eq!(switches.len(), 2, "behind once, and out once");
        for m in switches {
            assert!(m.at.y + HALF * m.nearness <= wall.rect.y, "she changes sides clear of the edge: {m:?}");
        }
        room.smooth();
    }

    #[test]
    fn a_window_that_closes_in_front_of_her_or_a_click_under_her_sends_her_down() {
        let seat = window(7, 100.0, 900.0, 500.0, 100.0);
        let wall = window(8, 700.0, 450.0, 1000.0, 450.0);
        let mut room = Room::new(vec![wall, seat], seat, 0.5);
        room.want(1, Place::Behind, 0.9);
        room.run(12.0);
        assert_eq!(room.last().layer, Some(8));
        room.d.windows = vec![seat];
        room.run(12.0);
        assert_eq!((room.kind(), room.last().layer), ("seated", None));

        room.want(2, Place::Near, 2.4);
        room.run(12.0);
        assert_eq!(room.kind(), "there");
        room.press = true;
        room.run(0.1);
        room.press = false;
        room.run(12.0);
        assert_eq!(room.kind(), "seated", "and she does not come back by herself");
        room.want(3, Place::Open, 0.9);
        room.run(10.0);
        let at = room.last().at;
        room.press = true;
        room.run(0.1);
        room.press = false;
        room.run(5.0);
        assert!((room.last().at.x - at.x).abs() < 1.0, "in nobody's way, she stays");
        room.smooth();
    }

    #[test]
    fn work_calls_her_from_her_place_and_she_goes_back_to_it() {
        let seat = window(7, 60.0, 900.0, 500.0, 100.0);
        let app = window(9, 700.0, 450.0, 1000.0, 450.0);
        for place in [Place::Back, Place::Behind] {
            let mut room = Room::new(vec![app, seat], seat, 0.5);
            room.want(1, place, 0.8);
            room.run(12.0);
            assert_eq!(room.kind(), "there");
            room.e.errand = Some(Errand { window: Some(9), part: Rect::new(480.0, 240.0, 40.0, 20.0) });
            room.run(9.0);
            assert_eq!((room.kind(), room.last().layer), ("hover", None), "{place:?}");
            room.e.errand = None;
            room.run(14.0);
            assert_eq!((room.kind(), room.stage()), ("there", stage_of(place)));
        }
    }

    #[test]
    fn with_no_window_to_go_behind_she_stays_in_the_open() {
        let wall = window(9, 0.0, 0.0, 1920.0, 1032.0);
        let mut e = Engine::new();
        e.geometry = Some(geometry(TASKBAR));
        e.seat_kind = DISPLAY;
        let mut room = Room { e, d: Fake { windows: vec![wall] }, origin: Point { x: 300.0, y: 860.0 }, now: 10.0, spot: None, press: false, log: Vec::new() };
        room.want(1, Place::Behind, 0.9);
        room.run(12.0);
        assert_eq!((room.kind(), room.stage(), room.last().layer), ("there", "open", None));
        room.smooth();
    }

    #[test]
    fn each_window_in_front_of_her_seat_is_a_step_back() {
        let windows = [window(1, 0.0, 0.0, 500.0, 500.0), window(2, 0.0, 0.0, 500.0, 500.0), window(3, 0.0, 0.0, 500.0, 500.0)];
        assert_eq!(Engine::depth_of(Some(1), &windows), 1.0);
        assert!(Engine::depth_of(Some(3), &windows) < Engine::depth_of(Some(2), &windows));
        assert_eq!(Engine::depth_of(None, &windows), 1.0);
        assert_eq!(Engine::depth_of(Some(-1), &windows), 1.0, "the taskbar is in front of them all");
    }
}
