//! Trips through the depth of the screen, as if it were the front pane of a deep
//! box she lives in: up to the glass, far off, round the room, or behind one of
//! the windows with only her head showing.
//!
//! The renderer decides when she goes and which way (`Geometry::trip`); this file
//! knows the real windows, so it decides where. A trip is a few stops with a size
//! at each, and ends on a seat. Being behind a window is not drawn: her own window
//! takes its place in the desktop's stack just below it (`Engine::layer`), so what
//! hides her is the window itself.
use super::*;

/// What the renderer asks for. A new `id` is a new trip; none asks her back.
#[derive(Clone, Copy, Debug, PartialEq, Deserialize)]
pub struct Trip {
    pub id: u32,
    pub kind: Kind,
    /// Seconds to stay where she goes.
    pub stay: f64,
    /// 0..1: how far she takes it.
    pub reach: f64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Near,
    Far,
    Around,
    Behind,
}

const STOPS: usize = 5;
/// Larger than this she is in the way of whatever is under her: a click anywhere sends her back.
const IN_THE_WAY: f64 = 1.6;
/// How closely she follows her route, per second: loose enough to round its corners.
const FOLLOW: f64 = 9.0;
/// Until the last of that has died away, in seconds.
const ARRIVE: f64 = 0.6;
/// The largest she can be drawn, in CSS pixels.
const TALLEST: f64 = 3000.0;
/// Beside or above a window she is about to go behind, in standing heights.
const CLEAR: f64 = 0.58;

/// A place on the way: where the middle of her canvas is, and how large she looks there.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Stop {
    /// Screen pixels, from the corner of `layer` when she is behind a window.
    at: Point,
    size: f64,
    stay: f64,
    /// The window she is behind while she heads for this stop and stays there.
    layer: Option<isize>,
    /// The window `at` is measured from.
    on: Option<isize>,
    stage: &'static str,
}

const NOWHERE: Stop = Stop { at: Point { x: 0.0, y: 0.0 }, size: 1.0, stay: 0.0, layer: None, on: None, stage: "back" };

#[derive(Clone, Copy, Debug)]
pub struct Journey {
    id: u32,
    stops: [Stop; STOPS],
    len: usize,
    /// The stop she is heading for or at; `len` is the way back to her seat.
    index: usize,
    from: Point,
    from_size: f64,
    start: f64,
    duration: f64,
    landing: Seat,
    /// Where she is and how large (as a logarithm), trailing the route on a spring
    /// so that a change of mind bends her way instead of breaking it.
    at: Point,
    speed: Point,
    log_size: f64,
    log_speed: f64,
    last: f64,
    called_back: bool,
}

impl Journey {
    fn stop(&self) -> Option<&Stop> {
        self.stops[..self.len].get(self.index)
    }
    pub fn layer(&self) -> Option<isize> {
        self.stop().and_then(|s| s.layer)
    }
    pub fn landing(&self) -> Seat {
        self.landing
    }
    fn size(&self) -> f64 {
        self.log_size.exp()
    }
    /// One step of the spring towards a point on the route.
    fn trail(&mut self, to: Point, log_size: f64, now: f64) {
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
        step(&mut self.log_size, &mut self.log_speed, log_size);
    }
    pub fn state(&self, now: f64, facing: f64) -> MotionState {
        MotionState {
            kind: "trip",
            facing,
            progress: ((now - self.start) / self.duration).clamp(0.0, 1.0),
            duration: self.duration,
            size: self.size(),
            stage: self.stop().map_or("back", |s| s.stage),
        }
    }
}

impl Engine {
    /// The window she is behind, if any. Everywhere else she is in front of them all.
    pub fn layer(&self) -> Option<isize> {
        match self.motion {
            Some(Motion::Trip(journey)) => journey.layer(),
            _ => None,
        }
    }

    /// Set off on a trip the renderer has asked for since the last one.
    pub(in crate::placement) fn set_off(&mut self, frame: &Frame) {
        let Some(trip) = self.geometry.and_then(|g| g.trip).filter(|t| t.id != self.last_trip) else { return };
        if frame.reduced_motion || self.mode != MODE_AUTO || self.drag.is_some() || self.geometry.is_none_or(|g| g.centre_x.is_none()) {
            return;
        }
        self.last_trip = trip.id;
        if self.rng == 0 {
            self.rng = (frame.now.to_bits() ^ 0xA076_1D64_78BD_642F) | 1;
        }
        self.begin(Plan::Trip(trip), frame);
    }

    /// The middle of her canvas on screen. It does not move in the canvas, whatever her pose and size.
    fn middle(&self, frame: &Frame) -> Option<Point> {
        let g = self.geometry?;
        Some(Point { x: self.origin.x + g.centre_x? * frame.scale, y: self.origin.y + g.centre_y? * frame.scale })
    }

    /// She is on her feet: work out where to go. False when there is nowhere for this trip.
    pub(super) fn depart(&mut self, trip: Trip, seat: Option<Seat>, frame: &Frame, desktop: &mut dyn Desktop) -> bool {
        let (Some(from), Some(m)) = (self.middle(frame), self.current_monitor(frame).copied()) else { return false };
        let landing = match seat {
            Some(seat) => seat,
            None => match self.plan_flight(frame, desktop, None) {
                Some(Plan::Float { landing }) => landing,
                _ => match self.floor_of(frame, desktop, &m, from.x) {
                    Some((seat, _)) => seat,
                    None => return false,
                },
            },
        };
        let mut stops = [NOWHERE; STOPS];
        let mut len = self.plan_trip(&trip, from, &m, frame, desktop, &mut stops);
        if len == 0 {
            // No window to go behind.
            len = self.plan_trip(&Trip { kind: Kind::Around, ..trip }, from, &m, frame, desktop, &mut stops);
        }
        let journey = Journey {
            id: trip.id,
            stops,
            len,
            index: 0,
            from,
            from_size: 1.0,
            start: frame.now,
            duration: 1.0,
            landing,
            at: from,
            speed: Point::default(),
            log_size: 0.0,
            log_speed: 0.0,
            last: frame.now,
            called_back: false,
        };
        self.leg(journey, frame, desktop);
        true
    }

    /// Someone clicked: if she is in front of their work, she goes.
    pub(in crate::placement) fn shoo(&mut self) {
        if let Some(Motion::Trip(journey)) = &mut self.motion {
            journey.called_back |= journey.size() > IN_THE_WAY;
        }
    }

    /// Head for the journey's current stop from where she is.
    fn leg(&mut self, mut journey: Journey, frame: &Frame, desktop: &mut dyn Desktop) {
        let (from, size) = (journey.at, journey.size());
        let (to, to_size) = match journey.stop() {
            Some(stop) => (self.stop_point(stop, desktop).unwrap_or(from), stop.size),
            None => (self.seat_middle(&journey.landing, frame, desktop).unwrap_or(from), 1.0),
        };
        let distance = (to.x - from.x).hypot(to.y - from.y) / frame.scale;
        journey.from = from;
        journey.from_size = size;
        journey.start = frame.now;
        journey.duration = (1.3 + distance / 750.0 + 0.75 * (to_size / size).ln().abs()).clamp(1.5, 4.8);
        if (to.x - from.x).abs() > 8.0 * frame.scale {
            self.facing = (to.x - from.x).signum();
        }
        self.motion = Some(Motion::Trip(journey));
    }

    fn stop_point(&self, stop: &Stop, desktop: &mut dyn Desktop) -> Option<Point> {
        match stop.on {
            None => Some(stop.at),
            Some(id) => desktop.window_rect(id).map(|r| Point { x: r.x + stop.at.x, y: r.y + stop.at.y }),
        }
    }

    /// Where the middle of her canvas is when she stands on a seat at her own size.
    fn seat_middle(&self, seat: &Seat, frame: &Frame, desktop: &mut dyn Desktop) -> Option<Point> {
        let g = self.geometry?;
        let edge = Self::edge(seat, &self.seat_rect(seat, frame, desktop)?);
        Some(Point { x: edge.x - (g.stand_x? - g.centre_x?) * frame.scale, y: edge.y - (g.stand_y? - g.centre_y?) * frame.scale })
    }

    /// One tick of a trip. The result is the overlay's new origin.
    pub(super) fn travel(&mut self, mut journey: Journey, frame: &Frame, desktop: &mut dyn Desktop) -> Option<Point> {
        let wanted = !journey.called_back && self.geometry.and_then(|g| g.trip).is_some_and(|t| t.id == journey.id);
        let eased = ease((frame.now - journey.start) / journey.duration);
        let (to, to_size) = match journey.stop() {
            Some(stop) => (self.stop_point(stop, desktop), stop.size),
            None => (self.seat_middle(&journey.landing, frame, desktop), 1.0),
        };
        let Some(to) = to else {
            // What she was behind, or going home to, is gone.
            if journey.index < journey.len {
                journey.index = journey.len;
                self.leg(journey, frame, desktop);
            } else {
                self.motion = None;
                self.start_air(frame, Point::default(), false);
            }
            return None;
        };
        // A little over the top, except where that would show her from behind something.
        let bow = if journey.layer().is_some() { 0.0 } else { 0.06 * (to.x - journey.from.x).abs() * (std::f64::consts::PI * eased).sin() };
        let route = Point { x: journey.from.x + (to.x - journey.from.x) * eased, y: journey.from.y + (to.y - journey.from.y) * eased - bow };
        // Even steps in how large she looks read as an even approach.
        let log_size = journey.from_size.ln() + (to_size.ln() - journey.from_size.ln()) * eased;
        journey.trail(route, log_size, frame.now);
        self.motion = Some(Motion::Trip(journey));
        let moved = self.centre_on(journey.at, frame);
        let passed = frame.now - journey.start - journey.duration;
        match journey.stop() {
            None if passed >= ARRIVE => self.settle(journey.landing, frame),
            // Asked back: out from behind the window first, the way she would have come out.
            Some(stop) if !wanted => {
                let last = (journey.index..journey.len).rev().find(|i| journey.stops[*i].layer.is_some());
                let next = match (stop.layer, last) {
                    (Some(_), Some(last)) if last > journey.index => last,
                    (Some(_), _) if passed < ARRIVE => return moved,
                    _ => journey.len,
                };
                journey.index = next;
                self.leg(journey, frame, desktop);
            }
            // She only changes sides of a window's edge once she is really clear of it.
            Some(stop) if passed >= stop.stay.max(if stop.stage == "over" { ARRIVE } else { 0.0 }) => {
                journey.index += 1;
                self.leg(journey, frame, desktop);
            }
            _ => {}
        }
        moved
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

    fn plan_trip(&mut self, trip: &Trip, from: Point, m: &Monitor, frame: &Frame, desktop: &mut dyn Desktop, stops: &mut [Stop; STOPS]) -> usize {
        let (h, reach, stay) = (self.stand_height(frame), trip.reach.clamp(0.0, 1.0), trip.stay.clamp(0.5, 60.0));
        let work = m.work;
        // The other side of the display from where she is, so a trip crosses it.
        let across = if from.x < work.x + work.width / 2.0 { 1.0 } else { -1.0 };
        let mut spot = |lo: f64, hi: f64| lo + (hi - lo) * next_random(&mut self.rng);
        let far = (0.8 - 0.22 * reach).max(80.0 * frame.scale / h).min(1.0);
        let place = |x: f64, y: f64, size: f64| {
            let half = (0.32 * h * size).min(work.width / 2.0);
            Point { x: x.clamp(work.x + half, work.right() - half), y: work.y + y * work.height }
        };
        match trip.kind {
            Kind::Near => {
                // At full reach her head and shoulders fill the display and the rest of her is below it.
                let size = ((0.6 + 1.6 * reach) * work.height / h).min(TALLEST * frame.scale / h).max(1.0);
                let x = from.x.clamp(work.x + 0.34 * work.width, work.right() - 0.34 * work.width);
                stops[0] = Stop { at: place(x + spot(-0.06, 0.06) * work.width, 0.6, size), size, stay, stage: "near", ..NOWHERE };
                1
            }
            Kind::Far => {
                let x = from.x + across * spot(0.12, 0.3) * work.width;
                stops[0] = Stop { at: place(x, spot(0.3, 0.5), far), size: far, stay, stage: "far", ..NOWHERE };
                1
            }
            Kind::Around => {
                let middle = work.x + work.width / 2.0;
                let close = (0.55 * work.height / h).clamp(1.0, 1.4 + 1.2 * reach);
                let (a, b, c) = (spot(0.2, 0.36), spot(0.16, 0.32), spot(0.05, 0.2));
                stops[0] = Stop { at: place(middle + across * a * work.width, 0.36, far), size: far, stay: 0.3 * stay, stage: "far", ..NOWHERE };
                stops[1] = Stop { at: place(middle - across * b * work.width, 0.52, close), size: close, stay: 0.4 * stay, stage: "mid", ..NOWHERE };
                stops[2] = Stop { at: place(middle + across * c * work.width, 0.4, 1.0), size: 1.0, stay: 0.3 * stay, stage: "far", ..NOWHERE };
                3
            }
            Kind::Behind => self.plan_behind(from, h, stay, m, desktop, stops),
        }
    }

    /// Up over a window's top edge, down behind it until only her head shows, along
    /// it, and out again. Beside it when there is no room above.
    fn plan_behind(&mut self, from: Point, h: f64, stay: f64, m: &Monitor, desktop: &mut dyn Desktop, stops: &mut [Stop; STOPS]) -> usize {
        let (size, work) = (0.9, m.work);
        let tall = h * size;
        let half = 0.45 * tall;
        let windows = desktop.windows();
        // Behind this one is also behind every window in front of it.
        let open = |index: usize, area: Rect| !windows[..index].iter().any(|w| w.rect.intersects(&area));
        let mut best: Option<(f64, [Stop; STOPS], usize)> = None;
        for (index, w) in windows.iter().enumerate() {
            let r = w.rect;
            if w.taskbar || !r.intersects(&work) || r.width < 1.4 * tall || r.height < 0.8 * tall {
                continue;
            }
            let (lo, hi) = (r.x.max(work.x) + half, r.right().min(work.right()) - half);
            let mut found = [NOWHERE; STOPS];
            let hidden = |at: Point, stay: f64, stage: &'static str| Stop { at: Point { x: at.x - r.x, y: at.y - r.y }, size, stay, layer: Some(w.id), on: Some(w.id), stage };
            let len;
            let entry;
            if r.y - work.y >= 1.04 * tall && hi > lo && open(index, Rect::new(lo - half, r.y - tall, hi - lo + 2.0 * half, 1.6 * tall)) {
                let first = from.x.clamp(lo, hi);
                let step = (1.5 * tall).min(hi - lo);
                let second = if first + step <= hi { first + step } else { (first - step).max(lo) };
                let (over, peek) = (r.y - CLEAR * tall, r.y + 0.16 * tall);
                entry = Point { x: first, y: over };
                found[0] = Stop { at: Point { x: first - r.x, y: over - r.y }, size, stay: 0.15, layer: None, on: Some(w.id), stage: "over" };
                found[1] = hidden(Point { x: first, y: peek }, 0.5 * stay, "behind");
                found[2] = hidden(Point { x: second, y: peek }, 0.5 * stay, "behind");
                found[3] = hidden(Point { x: second, y: over }, 0.1, "over");
                len = 4;
            } else {
                let y = from.y.clamp((r.y + 0.52 * tall).max(work.y + 0.52 * tall), (r.bottom() - 0.52 * tall).min(work.bottom() - 0.5 * tall).max(r.y + 0.52 * tall));
                let left = r.x - work.x >= 2.0 * CLEAR * tall && open(index, Rect::new(r.x - 2.0 * CLEAR * tall, y - tall / 2.0, 3.0 * CLEAR * tall, tall));
                let right = work.right() - r.right() >= 2.0 * CLEAR * tall && open(index, Rect::new(r.right() - CLEAR * tall, y - tall / 2.0, 3.0 * CLEAR * tall, tall));
                let side = match (left, right) {
                    (true, true) => if from.x < r.x + r.width / 2.0 { -1.0 } else { 1.0 },
                    (true, false) => -1.0,
                    (false, true) => 1.0,
                    _ => continue,
                };
                let edge = if side < 0.0 { r.x } else { r.right() };
                entry = Point { x: edge + side * CLEAR * tall, y };
                let peek = Point { x: edge - side * 0.06 * tall, y };
                found[0] = Stop { at: Point { x: entry.x - r.x, y: entry.y - r.y }, size, stay: 0.15, layer: None, on: Some(w.id), stage: "over" };
                found[1] = hidden(peek, stay, "beside");
                found[2] = hidden(entry, 0.1, "over");
                len = 3;
            }
            let distance = (entry.x - from.x).hypot(entry.y - from.y);
            if best.as_ref().is_none_or(|(d, _, _)| distance < *d) {
                best = Some((distance, found, len));
            }
        }
        let Some((_, found, len)) = best else { return 0 };
        *stops = found;
        len
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::{frame, geometry, run, seated, Fake};
    use super::*;

    const HALF: f64 = 150.0;

    fn asked(id: u32, kind: Kind) -> Option<Trip> {
        Some(Trip { id, kind, stay: 2.0, reach: 1.0 })
    }

    /// The trip, sampled every 1/60 s until she sat down again.
    struct Log {
        at: Vec<(Point, f64, Option<isize>)>,
        seated: bool,
    }

    fn go(e: &mut Engine, d: &mut Fake, origin: &mut Point, seconds: f64, mut each: impl FnMut(f64, &mut Engine, &mut Fake)) -> Log {
        let (mut now, mut at) = (10.0, Vec::new());
        let mut left = false;
        while now < 10.0 + seconds {
            now += 1.0 / 60.0;
            each(now - 10.0, e, d);
            let trip = e.geometry.and_then(|g| g.trip);
            e.geometry = Some(Geometry { trip, autonomy: Some(0.0), ..geometry(e.kind(), 0.0) });
            let out = e.tick(&frame(now, *origin), d);
            if let Some(o) = out.origin {
                *origin = o;
            }
            let size = e.motion_state(now).map_or(1.0, |m| m.size);
            if matches!(e.motion, Some(Motion::Trip(_))) {
                left = true;
                at.push((Point { x: origin.x + 500.0, y: origin.y + 250.0 }, size, out.layer));
            }
            if left && !e.moving() {
                return Log { at, seated: true };
            }
        }
        Log { at, seated: false }
    }

    fn smooth(log: &Log) {
        for pair in log.at.windows(3) {
            let step = |a: &Point, b: &Point| Point { x: b.x - a.x, y: b.y - a.y };
            let (a, b) = (step(&pair[0].0, &pair[1].0), step(&pair[1].0, &pair[2].0));
            assert!((a.x - b.x).hypot(a.y - b.y) < 3.0, "her way breaks: {a:?} {b:?}");
            assert!((pair[1].1.ln() - pair[2].1.ln()).abs() < 0.05, "her size jumps");
        }
    }

    fn window(id: isize, x: f64, y: f64, width: f64, height: f64) -> Support {
        Support { id, rect: Rect::new(x, y, width, height), taskbar: false }
    }

    #[test]
    fn up_close_she_fills_the_display_and_then_sits_down_where_she_was() {
        let seat = window(7, 200.0, 600.0, 1200.0, 300.0);
        let mut d = Fake { windows: vec![seat] };
        let (mut e, mut origin) = seated(seat, 0.4);
        let log = go(&mut e, &mut d, &mut origin, 20.0, |_, e, _| e.geometry.as_mut().unwrap().trip = asked(1, Kind::Near));
        let largest = log.at.iter().map(|a| a.1).fold(0.0, f64::max);
        assert!(largest * 300.0 > 1032.0, "{largest}");
        assert!(log.at.iter().all(|a| a.2.is_none()));
        assert!(log.seated);
        smooth(&log);
        assert_eq!((e.kind(), e.target_id), (WINDOW, Some(7)));
        assert!((e.fraction - 0.4).abs() < 1e-6);
    }

    #[test]
    fn far_off_she_is_small_but_not_lost() {
        let seat = window(7, 200.0, 600.0, 1200.0, 300.0);
        let mut d = Fake { windows: vec![seat] };
        let (mut e, mut origin) = seated(seat, 0.4);
        let log = go(&mut e, &mut d, &mut origin, 20.0, |_, e, _| e.geometry.as_mut().unwrap().trip = asked(1, Kind::Far));
        let smallest = log.at.iter().map(|a| a.1).fold(9.0, f64::min);
        assert!(smallest > 0.45 && smallest < 0.6 && smallest * 300.0 >= 80.0, "{smallest}");
        assert!(log.seated);
        smooth(&log);
    }

    #[test]
    fn she_goes_behind_a_window_only_where_she_is_clear_of_it() {
        let seat = window(7, 100.0, 900.0, 500.0, 100.0);
        let wall = window(8, 700.0, 450.0, 1000.0, 450.0);
        let mut d = Fake { windows: vec![wall, seat] };
        let (mut e, mut origin) = seated(seat, 0.5);
        let log = go(&mut e, &mut d, &mut origin, 30.0, |_, e, _| e.geometry.as_mut().unwrap().trip = asked(1, Kind::Behind));
        assert!(log.seated);
        smooth(&log);
        let switches: Vec<_> = log.at.windows(2).filter(|p| p[0].2 != p[1].2).collect();
        assert_eq!(switches.len(), 2, "behind once, and out once");
        for pair in switches {
            let (at, size, _) = pair[1];
            assert!(at.y + HALF * size <= wall.rect.y, "she changes sides clear of the edge: {at:?} at {size}");
        }
        let behind: Vec<_> = log.at.iter().filter(|a| a.2 == Some(8)).collect();
        let deepest = behind.iter().map(|a| a.0.y).fold(0.0, f64::max);
        assert!(deepest > wall.rect.y, "only the top of her shows");
        assert!(deepest - HALF * 0.9 < wall.rect.y - 0.25 * 270.0, "but her head does");
    }

    #[test]
    fn a_window_that_closes_or_a_click_ends_the_trip() {
        let seat = window(7, 100.0, 900.0, 500.0, 100.0);
        let wall = window(8, 700.0, 450.0, 1000.0, 450.0);
        let mut d = Fake { windows: vec![wall, seat] };
        let (mut e, mut origin) = seated(seat, 0.5);
        let log = go(&mut e, &mut d, &mut origin, 30.0, |_, e, d| {
            e.geometry.as_mut().unwrap().trip = asked(1, Kind::Behind);
            if e.layer().is_some() {
                d.windows = vec![seat];
            }
        });
        assert!(log.seated && log.at.last().unwrap().2.is_none());
        smooth(&log);

        let mut stay = asked(2, Kind::Near);
        stay.as_mut().unwrap().stay = 60.0;
        let (mut e, mut origin) = seated(seat, 0.5);
        let log = go(&mut e, &mut d, &mut origin, 20.0, |t, e, _| {
            e.geometry.as_mut().unwrap().trip = stay;
            if t > 6.0 && t < 6.02 {
                e.shoo();
            }
        });
        assert!(log.seated, "she does not wait out her stay");
        smooth(&log);
    }

    #[test]
    fn asked_back_from_behind_a_window_she_comes_out_over_its_edge() {
        let seat = window(7, 100.0, 900.0, 500.0, 100.0);
        let wall = window(8, 700.0, 450.0, 1000.0, 450.0);
        let mut d = Fake { windows: vec![wall, seat] };
        let (mut e, mut origin) = seated(seat, 0.5);
        let mut hidden = 0;
        let log = go(&mut e, &mut d, &mut origin, 30.0, |_, e, _| {
            hidden += i32::from(e.layer().is_some());
            e.geometry.as_mut().unwrap().trip = if hidden < 30 { asked(1, Kind::Behind) } else { None };
        });
        assert!(log.seated);
        smooth(&log);
        let out = log.at.windows(2).find(|p| p[0].2.is_some() && p[1].2.is_none()).unwrap();
        assert!(out[1].0.y + HALF * out[1].1 <= wall.rect.y);
    }

    #[test]
    fn with_no_window_to_go_behind_she_goes_round_the_room() {
        let mut d = Fake { windows: vec![window(9, 0.0, 0.0, 1920.0, 1032.0)] };
        let mut e = Engine::new();
        e.geometry = Some(geometry(TASKBAR, 0.0));
        e.seat_kind = DISPLAY;
        e.mode = MODE_AUTO;
        let mut origin = Point { x: 300.0, y: 860.0 };
        let log = go(&mut e, &mut d, &mut origin, 40.0, |_, e, _| e.geometry.as_mut().unwrap().trip = asked(1, Kind::Behind));
        assert!(log.seated && log.at.iter().all(|a| a.2.is_none()));
        assert!(log.at.iter().any(|a| a.1 < 0.7) && log.at.iter().any(|a| a.1 > 1.3));
        smooth(&log);
        // The same request is not another trip.
        run(&mut e, &mut d, &mut origin, 60.0, 2.0);
        assert!(e.motion.is_none());
    }
}
