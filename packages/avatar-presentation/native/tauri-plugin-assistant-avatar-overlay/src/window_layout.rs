//! What she does with the person's windows: drag, carry, resize, and put back. The person's setting
//! allows it (`WindowPermission`); no single action asks. The webview names an action and never a
//! window, handle or bounds: this file picks the window, says where it goes and runs the clock.
use std::cell::RefCell;
use std::time::{Duration, Instant};
use windows_sys::Win32::{
    Foundation::{HWND, RECT},
    Graphics::Gdi::{GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONULL},
    UI::WindowsAndMessaging::*,
};

#[derive(Clone, Copy, PartialEq, Debug)]
struct Bounds {
    x: i32,
    y: i32,
    w: i32,
    h: i32,
}
impl From<RECT> for Bounds {
    fn from(r: RECT) -> Self {
        Self {
            x: r.left,
            y: r.top,
            w: r.right - r.left,
            h: r.bottom - r.top,
        }
    }
}
#[derive(Clone, Copy, PartialEq, Debug)]
struct Snapshot {
    hwnd: isize,
    pid: u32,
    thread: u32,
    rect: Bounds,
    work: Bounds,
}
#[derive(Clone, Copy)]
struct Operation {
    before: Snapshot,
    after: Snapshot,
    undo: bool,
}

impl Snapshot {
    /// The same window on the same display, wherever it is there.
    fn same_place(&self, other: &Self) -> bool {
        Self { rect: self.rect, ..*other } == *self
    }
}

impl Operation {
    /// Back to where the person had it, from wherever this got to.
    fn way_back(self, observed: Snapshot) -> Self {
        let after = if self.undo { self.after } else { self.before };
        Self { before: observed, after, undo: true }
    }
}
#[derive(Default)]
struct State {
    animation: Option<Animation>,
    serial: u64,
    undo: Option<(Instant, Operation)>,
    watch: Option<Snapshot>,
}
thread_local! {static STATE:RefCell<State>=RefCell::default();}

/// How long she can still put the last window back.
const REMEMBERS: Duration = Duration::from_secs(1800);
/// For fun she waits for a pause in what the person is doing, and leaves the window
/// they are in alone until they have been away from it this long.
const PAUSE: u32 = 4_000;
const AWAY: u32 = 120_000;

struct Animation {
    id: String,
    op: Operation,
    expected: Snapshot,
    armed_at: Instant,
    last: Instant,
    start: Option<Instant>,
}

fn destination(before: Snapshot, kind: &str) -> Option<Operation> {
    let (mut r, w) = (before.rect, before.work);
    if r.w > w.w || r.h > w.h || r.w < 160 || r.h < 100 {
        return None;
    }
    let right = r.x + r.w;
    let bottom = r.y + r.h;
    match kind {
        "drag" | "carry" => {
            let margin = (w.w - r.w) / 6;
            r.x = if r.x + r.w / 2 < w.x + w.w / 2 {
                w.x + w.w - r.w - margin
            } else {
                w.x + margin
            };
            let room = w.h - r.h;
            if kind == "carry" && (room < 220 || bottom > w.y + w.h - 180) {
                return None;
            }
            r.y = w.y + room / if kind == "carry" { 5 } else { 2 };
        }
        "resize" => {
            // She holds the corner from outside, so it needs room around it all the way.
            let beside = w.w / 12;
            let left = r.x - w.x >= beside;
            let room = if left {
                (r.x - w.x - beside, r.y - w.y)
            } else if w.y + w.h - bottom >= w.h / 8 {
                (w.x + w.w - right, w.y + w.h - w.h / 8 - bottom)
            } else {
                return None;
            };
            let more = |room: i32, size: i32, whole: i32| {
                let step = (whole / 6).min(room).min(whole * 5 / 6 - size);
                if step >= 60 { step } else { 0 }
            };
            let grown = (more(room.0, r.w, w.w), more(room.1, r.h, w.h));
            if grown == (0, 0) {
                r.w = (r.w - w.w / 6).max(r.w.min(320));
                r.h = (r.h - w.h / 6).max(r.h.min(200));
            } else {
                r.w += grown.0;
                r.h += grown.1;
            }
            if left {
                r.x = right - r.w;
                r.y = bottom - r.h;
            }
            if right > w.x + w.w || bottom > w.y + w.h || r.y < w.y {
                return None;
            }
        }
        _ => return None,
    }
    (r != before.rect).then_some(Operation {
        before,
        after: Snapshot { rect: r, ..before },
        undo: false,
    })
}

fn interpolate(a: Bounds, b: Bounds, t: f64, lift: bool, top: i32) -> Bounds {
    let u = t * t * t * (10.0 + t * (6.0 * t - 15.0));
    let mix = |x: i32, y: i32| x + ((y - x) as f64 * u).round() as i32;
    let bow = if lift {
        (48.0 * (std::f64::consts::PI * u).sin()).round() as i32
    } else {
        0
    };
    let (x, y) = (mix(a.x, b.x), mix(a.y, b.y));
    // An edge that stays put must not shake by a pixel while the other one moves.
    let size = |start: i32, from: i32, to: i32, from_size: i32, to_size: i32| {
        if from_size == to_size { from_size } else { mix(from + from_size, to + to_size) - start }
    };
    Bounds {
        x,
        y: (y - bow).max(top.min(a.y.min(b.y))),
        w: size(x, a.x, b.x, a.w, b.w),
        h: size(y, a.y, b.y, a.h, b.h),
    }
}

/// One frame of a change, in screen pixels.
pub struct Step {
    rect: Bounds,
    to: Bounds,
    work: Bounds,
    lower_right: bool,
    done: bool,
    /// How far the part she holds moved. The overlay moves with it in the same turn.
    pub shift: (i32, i32),
}

impl Step {
    pub fn report(&self, (x, y, scale): (f64, f64, f64)) -> serde_json::Value {
        let css = |r: Bounds| serde_json::json!({"x":(r.x as f64-x)/scale,"y":(r.y as f64-y)/scale,"width":r.w as f64/scale,"height":r.h as f64/scale});
        let mut reply = css(self.rect);
        reply["to"] = css(self.to);
        reply["work"] = css(self.work);
        reply["panel"] = serde_json::json!({"x": x / scale, "y": y / scale});
        reply["done"] = self.done.into();
        if self.lower_right {
            reply["corner"] = "bottom-right".into();
        }
        reply
    }
}

/// Milliseconds since the person last touched the mouse or keyboard.
fn idle() -> u32 {
    use windows_sys::Win32::{System::SystemInformation::GetTickCount, UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO}};
    let mut last = LASTINPUTINFO { cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32, dwTime: 0 };
    if unsafe { GetLastInputInfo(&mut last) } == 0 { 0 } else { unsafe { GetTickCount() }.wrapping_sub(last.dwTime) }
}

/// Whether a window is hers to play with now, or the person is busy with it.
fn left_alone(foreground: bool, idle: u32) -> bool {
    idle >= if foreground { AWAY } else { PAUSE }
}

/// Starts one action and returns its id. `windows` are the ones in plain view on her
/// display, front to back. Asked for, she takes the front one it can be done with.
pub fn begin(kind: &str, for_fun: bool, windows: &[isize]) -> Result<String, String> {
    if !["drag", "carry", "resize", "undo"].contains(&kind) {
        return Err("Unknown window action.".into());
    }
    let hers = |hwnd: isize| !for_fun || left_alone(unsafe { GetForegroundWindow() } as isize == hwnd, idle());
    STATE.with_borrow_mut(|m| {
        if m.animation.as_ref().is_some_and(|a| a.last.elapsed() < Duration::from_millis(500)) {
            return Err("She is already moving a window.".into());
        }
        let op = if kind == "undo" {
            m.undo
                .filter(|(at, op)| at.elapsed() < REMEMBERS && snapshot(op.before.hwnd as HWND) == Some(op.before) && hers(op.before.hwnd))
                .map(|(_, op)| op)
                .ok_or("There is no window to put back, or it has been moved since.")?
        } else {
            windows
                .iter()
                .filter(|hwnd| hers(**hwnd))
                .filter_map(|hwnd| snapshot(*hwnd as HWND))
                .filter(|s| kind != "resize" || unsafe { GetWindowLongPtrW(s.hwnd as HWND, GWL_STYLE) } as u32 & WS_THICKFRAME != 0)
                .find_map(|s| destination(s, kind))
                .ok_or("No window here has room for that. Maximized and full-screen windows stay where they are.")?
        };
        m.serial = m.serial.wrapping_add(1);
        let id = format!("window-{kind}-{}", m.serial);
        let now = Instant::now();
        m.animation = Some(Animation { id: id.clone(), op, expected: op.before, armed_at: now, last: now, start: None });
        Ok(id)
    })
}

pub fn advance(id: &str, run: bool) -> Result<Step, String> {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        GetAsyncKeyState, VK_ESCAPE, VK_LBUTTON, VK_RBUTTON,
    };
    STATE.with_borrow_mut(|m|{
        let mut a=m.animation.take().ok_or("Window action expired.")?;
        let hwnd=a.expected.hwnd as HWND;
        let now=Instant::now();
        if id!=a.id || now.duration_since(a.armed_at)>Duration::from_secs(8) || now.duration_since(a.last).as_millis()>500 ||
           unsafe{[VK_ESCAPE,VK_LBUTTON,VK_RBUTTON].iter().any(|k|GetAsyncKeyState(*k as i32)<0)} || snapshot(hwnd)!=Some(a.expected) {
            return Err("Window changed or movement interrupted.".into());
        }
        a.last=now;
        let mut done=false;
        let from=a.expected.rect;
        let (before,to)=(a.op.before.rect,a.op.after.rect);
        let lower_right=!a.op.undo && (before.x,before.y)==(to.x,to.y);
        if run {
            let t=(now.duration_since(*a.start.get_or_insert(now)).as_secs_f64()/1.25).min(1.0);
            let dest=interpolate(a.op.before.rect,a.op.after.rect,t,id.starts_with("window-carry-"),a.expected.work.y);
            if dest!=a.expected.rect {
                let next=Snapshot{rect:dest,..a.expected};
                let moved=reposition(hwnd,dest);
                // An application may round or limit its size. Stop there, still able to go back.
                let actual=snapshot(hwnd).filter(|s|a.expected.same_place(s));
                if let Some(actual)=actual{m.undo=Some((now,a.op.way_back(actual)));}
                if !moved || actual!=Some(next){return Err("Application declined the requested bounds.".into());}
                a.expected=next;
            }
            done=t>=1.0;
            if done && a.op.undo{m.undo=None;}
        }
        let (r,work)=(a.expected.rect,a.expected.work);
        if !done{m.animation=Some(a);}
        let held=|b:Bounds|if lower_right {(b.x+b.w,b.y+b.h)} else {(b.x,b.y)};
        let ((x0,y0),(x1,y1))=(held(from),held(r));
        Ok(Step{rect:r,to,work,lower_right,done,shift:(x1-x0,y1-y0)})
    })
}

fn snapshot(hwnd: HWND) -> Option<Snapshot> {
    unsafe {
        if hwnd.is_null()
            || IsWindowVisible(hwnd) == 0
            || IsZoomed(hwnd) != 0
            || IsIconic(hwnd) != 0
            || GetWindowLongPtrW(hwnd, GWL_STYLE) as u32 & WS_CAPTION != WS_CAPTION
            || GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32 & (WS_EX_TOOLWINDOW | WS_EX_TOPMOST) != 0
            || !GetWindow(hwnd, GW_OWNER).is_null()
        {
            return None;
        }
        let mut pid = 0;
        let thread = GetWindowThreadProcessId(hwnd, &mut pid);
        if pid == 0 || pid == std::process::id() || thread == 0 {
            return None;
        }
        let mut rect: RECT = std::mem::zeroed();
        let mut monitor: MONITORINFO = std::mem::zeroed();
        monitor.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
        if GetWindowRect(hwnd, &mut rect) == 0
            || GetMonitorInfoW(MonitorFromWindow(hwnd, MONITOR_DEFAULTTONULL), &mut monitor) == 0
        {
            return None;
        }
        Some(Snapshot {
            hwnd: hwnd as isize,
            pid,
            thread,
            rect: rect.into(),
            work: monitor.rcWork.into(),
        })
    }
}

fn change(old: Snapshot, next: Snapshot) -> Option<&'static str> {
    if (next.pid, next.thread, next.hwnd) != (old.pid, old.thread, old.hwnd) {
        None
    } else if (next.rect.w, next.rect.h) != (old.rect.w, old.rect.h) {
        Some("resized")
    } else {
        (next.rect != old.rect).then_some("moved")
    }
}

/// What the person just did with the window they are in, so she can look up at it. Only the
/// kind of event leaves here: no identifiers, names, pixels or bounds. Her own moves are not news.
pub fn notice(cancel: bool) -> Option<&'static str> {
    STATE.with_borrow_mut(|m| {
        let next = snapshot(unsafe { GetForegroundWindow() });
        let prior = std::mem::replace(&mut m.watch, next)?;
        if cancel || m.animation.as_ref().is_some_and(|a| a.last.elapsed() < Duration::from_secs(1)) {
            return None;
        }
        if unsafe { IsWindow(prior.hwnd as HWND) } == 0 {
            return Some("lost");
        }
        change(prior, next?)
    })
}

fn reposition(hwnd: HWND, dest: Bounds) -> bool {
    let ok = unsafe {
        SetWindowPos(
            hwnd,
            std::ptr::null_mut(),
            dest.x,
            dest.y,
            dest.w,
            dest.h,
            SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOOWNERZORDER,
        )
    };
    ok != 0
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    #[ignore = "local renderer integration with a disposable native window"]
    fn renderer_window_fixture() {
        use std::io::{BufRead, Write};
        unsafe {
            let class: Vec<u16> = "STATIC\0".encode_utf16().collect();
            let null = std::ptr::null_mut();
            let hwnd = CreateWindowExW(0,class.as_ptr(),std::ptr::null(),WS_POPUP,570,140,520,310,null,null,null,null);
            assert!(!hwnd.is_null());
            let from=Bounds{x:570,y:140,w:520,h:310};
            let snapshot=Snapshot{hwnd:hwnd as isize,pid:std::process::id(),thread:1,rect:from,work:Bounds{x:0,y:0,w:1920,h:1080}};
            for line in std::io::stdin().lock().lines(){
                let line=line.unwrap();
                let (kind,t)=line.split_once(' ').unwrap();
                let to=destination(snapshot,kind).unwrap().after.rect;
                let from=interpolate(snapshot.rect,to,t.parse::<f64>().unwrap().clamp(0.,1.),kind=="carry",0);
                assert!(reposition(hwnd,from));
                let mut rect:RECT=std::mem::zeroed();
                assert_ne!(GetWindowRect(hwnd,&mut rect),0);
                let actual=Bounds::from(rect);
                assert_eq!(actual,from);
                println!("RECT {} {} {} {}",actual.x,actual.y,actual.w,actual.h);
                std::io::stdout().flush().unwrap();
            }
            DestroyWindow(hwnd);
        }
    }
    /// Every action from start to undo, frame by frame. The only
    /// window touched belongs to the child process this test starts.
    #[test]
    #[ignore = "takes the foreground for about 15 seconds; run by hand"]
    fn live_window_of_another_process() {
        use windows_sys::Win32::UI::HiDpi::{SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2};
        const TITLE: &str = "Avatar disposable window";
        let wide = |s: &str| s.encode_utf16().chain([0]).collect::<Vec<u16>>();
        struct Child(std::process::Child);
        impl Drop for Child {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }
        unsafe { SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        let script = format!("Add-Type -AssemblyName System.Windows.Forms;$f=New-Object Windows.Forms.Form;$f.Text='{TITLE}';$f.StartPosition='Manual';$f.SetBounds(200,140,700,420);$f.MinimumSize=New-Object Drawing.Size 300,200;[void]$f.ShowDialog()");
        let _child = Child(std::process::Command::new("powershell").args(["-NoProfile", "-STA", "-Command", &script]).spawn().unwrap());
        let pid = _child.0.id();
        let title = wide(TITLE);
        let started = Instant::now();
        let hwnd = loop {
            assert!(started.elapsed().as_secs() < 20, "the disposable window never opened");
            std::thread::sleep(Duration::from_millis(100));
            let hwnd = unsafe { FindWindowW(std::ptr::null(), title.as_ptr()) };
            let mut owner = 0;
            unsafe { GetWindowThreadProcessId(hwnd, &mut owner) };
            if !hwnd.is_null() && owner == pid {
                break hwnd;
            }
        };
        let focus = || {
            unsafe { ShowWindow(hwnd, SW_MINIMIZE); ShowWindow(hwnd, SW_RESTORE) };
            std::thread::sleep(Duration::from_millis(400));
        };
        focus();
        let first = snapshot(hwnd).unwrap();
        // Named by its handle, so nothing else on this desktop can be picked.
        let choose = |kind: &str| begin(kind, false, &[hwnd as isize]).unwrap_or_else(|error| panic!("{kind}: {error}"));
        // Follows the window to the end, or for a number of frames.
        let run = |id: &str, frames: usize| {
            let (mut path, mut worst) = (vec![snapshot(hwnd).unwrap().rect], Duration::ZERO);
            assert!(!advance(id, false).unwrap().done);
            for _ in 0..frames {
                let at = Instant::now();
                let step = advance(id, true).unwrap();
                let reply = step.report((0.0, 0.0, 1.0));
                worst = worst.max(at.elapsed());
                let r = snapshot(hwnd).unwrap().rect;
                assert_eq!((reply["x"].as_f64(), reply["y"].as_f64()), (Some(r.x as f64), Some(r.y as f64)));
                path.push(r);
                if reply["done"] == true {
                    break;
                }
                std::thread::sleep(Duration::from_millis(12));
            }
            let jump = path.windows(2).map(|p| (p[1].x - p[0].x).abs().max((p[1].y - p[0].y).abs())).max().unwrap();
            println!("{id}: {} frames, largest step {jump}px, slowest frame {worst:?}, {:?} -> {:?}", path.len(), path[0], path[path.len() - 1]);
            assert!(jump < 120, "the window jumped");
        };
        for kind in ["drag", "carry", "resize"] {
            run(&choose(kind), 400);
            assert_ne!(snapshot(hwnd).unwrap().rect, first.rect);
            run(&choose("undo"), 400);
            assert_eq!(snapshot(hwnd), Some(first), "{kind} was not undone exactly");
        }
        // Dropped half way: the step expires, and undo still goes back.
        let id = choose("drag");
        run(&id, 40);
        std::thread::sleep(Duration::from_millis(600));
        assert!(advance(&id, true).is_err());
        assert_ne!(snapshot(hwnd), Some(first));
        run(&choose("undo"), 400);
        assert_eq!(snapshot(hwnd), Some(first));
        // Moved by someone else half way: it stops and leaves the window alone.
        let id = choose("drag");
        run(&id, 20);
        let elsewhere = Bounds { x: first.rect.x + 7, y: first.rect.y + 9, ..first.rect };
        assert!(reposition(hwnd, elsewhere));
        assert!(advance(&id, true).is_err());
        assert_eq!(snapshot(hwnd).unwrap().rect, elsewhere);
        assert!(begin("undo", false, &[]).is_err());
        // The person is at the computer running this, or was a moment ago.
        assert!(begin("window", false, &[hwnd as isize]).is_err());
    }
    #[test]
    fn real_hidden_test_window_moves_and_restores_without_resizing() {
        unsafe {
            let class: Vec<u16> = "STATIC\0".encode_utf16().collect();
            let null = std::ptr::null_mut();
            let hwnd = CreateWindowExW(
                0,
                class.as_ptr(),
                std::ptr::null(),
                WS_POPUP,
                20,
                30,
                240,
                145,
                null,
                null,
                null,
                null,
            );
            assert!(!hwnd.is_null());
            struct Owned(HWND);
            impl Drop for Owned {
                fn drop(&mut self) {
                    unsafe {
                        DestroyWindow(self.0);
                    }
                }
            }
            let _owned = Owned(hwnd);
            let read = || {
                let mut r: RECT = std::mem::zeroed();
                assert_ne!(GetWindowRect(hwnd, &mut r), 0);
                Bounds::from(r)
            };
            let before = read();
            let mut monitor: MONITORINFO = std::mem::zeroed();
            monitor.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
            assert_ne!(
                GetMonitorInfoW(MonitorFromWindow(hwnd, MONITOR_DEFAULTTONULL), &mut monitor),
                0
            );
            let work = Bounds::from(monitor.rcWork);
            let start = Snapshot {
                hwnd: hwnd as isize,
                pid: 4242,
                thread: 7,
                rect: before,
                work,
            };
            // Exercise every intermediate native move, including size changes, on
            // an owned HWND. Never target another program from a test.
            let initial = Bounds {
                x: work.x + work.w / 3,
                y: work.y + work.h / 4,
                w: work.w / 3,
                h: work.h / 3,
            };
            for kind in ["drag", "carry", "resize"] {
                let Some(plan) = destination(
                    Snapshot {
                        rect: initial,
                        ..start
                    },
                    kind,
                ) else {
                    continue;
                };
                assert!(reposition(hwnd, initial));
                for i in 0..=75 {
                    let next = interpolate(
                        initial,
                        plan.after.rect,
                        i as f64 / 75.,
                        kind == "carry",
                        work.y,
                    );
                    assert!(reposition(hwnd, next));
                    assert_eq!(read(), next);
                }
                assert_eq!(read(), plan.after.rect);
                assert!(reposition(hwnd, before));
                assert_eq!(read(), before);
            }
            assert_eq!(IsWindowVisible(hwnd), 0);
        }
    }

    fn sample() -> Operation {
        let rect = Bounds {
            x: -900,
            y: 10,
            w: 400,
            h: 300,
        };
        let before = Snapshot {
            hwnd: 1,
            pid: 2,
            thread: 3,
            rect,
            work: Bounds {
                x: -1000,
                y: 0,
                w: 1000,
                h: 900,
            },
        };
        let rect = Bounds { x: -700, y: 300, ..rect };
        Operation { before, after: Snapshot { rect, ..before }, undo: false }
    }

    #[test]
    fn she_only_notices_the_window_the_person_stays_in() {
        let op = sample();
        assert_eq!(change(op.before, op.after), Some("moved"));
        assert_eq!(change(op.before, op.before), None);
        assert_eq!(change(op.before, Snapshot { rect: Bounds { w: 9, ..op.before.rect }, ..op.before }), Some("resized"));
        assert_eq!(change(op.before, Snapshot { pid: 45, ..op.after }), None);
    }
    #[test]
    fn for_fun_she_leaves_the_window_in_use_alone() {
        assert!(!left_alone(false, 500) && left_alone(false, 5_000));
        assert!(!left_alone(true, 5_000) && left_alone(true, 130_000));
    }
    #[test]
    fn nothing_begins_without_a_window_or_a_known_action() {
        assert!(begin("drag", false, &[]).is_err());
        assert!(begin("undo", false, &[]).is_err());
        assert!(begin("close", false, &[]).is_err());
    }
    #[test]
    fn a_resize_leaves_her_room_to_hold_the_corner() {
        let work = Bounds { x: 0, y: 0, w: 1920, h: 1032 };
        let resized = |x, y, w, h| destination(Snapshot { rect: Bounds { x, y, w, h }, work, ..sample().before }, "resize").map(|op| op.after.rect);
        // Room at the left: that corner moves and the opposite one stays.
        let r = resized(790, 330, 640, 380).unwrap();
        assert!(r.x >= 160 && r.x < 790 && r.y >= 0 && r.w > 640);
        assert_eq!((r.x + r.w, r.y + r.h), (1430, 710));
        // Against the left edge she takes the lower right corner.
        let r = resized(0, 100, 800, 500).unwrap();
        assert_eq!((r.x, r.y), (0, 100));
        assert!(r.w > 800 && r.y + r.h <= 1032 - 129);
        // No room to one side: it only grows the other way.
        let r = resized(200, 140, 700, 420).unwrap();
        assert!(r.w == 700 && r.h > 420);
        // No room at all: smaller both ways.
        let r = resized(170, 10, 1700, 1000).unwrap();
        assert!(r.w < 1700 && r.h < 1000);
        // Filling the display there is no corner to hold.
        assert_eq!(resized(0, 0, 1920, 1032), None);
        // A corner that stays does so in every frame.
        let (a, b) = (Bounds { x: 790, y: 330, w: 640, h: 380 }, Bounds { x: 471, y: 159, w: 959, h: 551 });
        for i in 0..=90 {
            let r = interpolate(a, b, i as f64 / 90.0, false, 0);
            assert_eq!((r.x + r.w, r.y + r.h), (1430, 710));
        }
        assert_eq!(interpolate(a, b, 1.0, false, 0), b);
    }
    #[test]
    fn an_interrupted_change_or_undo_still_leads_back_to_the_original_place() {
        let op = sample();
        let halfway = Snapshot { rect: Bounds { x: -800, ..op.before.rect }, ..op.before };
        let undo = op.way_back(halfway);
        assert_eq!((undo.before, undo.after, undo.undo), (halfway, op.before, true));
        let again = undo.way_back(op.after);
        assert_eq!((again.before, again.after), (op.after, op.before));
        assert!(op.before.same_place(&halfway));
        assert!(!op.before.same_place(&Snapshot { pid: 9, ..halfway }));
    }
}
