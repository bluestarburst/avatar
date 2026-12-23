//! One local menu operation. The webview cannot supply a handle, bounds or confirmation.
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

impl Operation {
    fn center(before: Snapshot) -> Option<Self> {
        let Snapshot { work, rect, .. } = before;
        if rect.w > work.w || rect.h > work.h || rect.w < 120 || rect.h < 80 {
            return None;
        }
        let centered = Bounds {
            x: work.x + (work.w - rect.w) / 2,
            y: work.y + (work.h - rect.h) / 2,
            ..rect
        };
        if centered == rect {
            return None;
        }
        Some(Self {
            before,
            after: Snapshot {
                rect: centered,
                ..before
            },
            undo: false,
        })
    }
    fn reverse(self, observed: Snapshot) -> Option<Self> {
        (!self.undo && observed == self.after).then_some(Self {
            before: self.after,
            after: self.before,
            undo: true,
        })
    }
}
#[derive(Default)]
struct Menu {
    serial: u64,
    pending: Option<(String, Instant, Operation)>,
    undo: Option<(Instant, Operation)>,
    confirming: bool,
    armed: Option<(String, Instant, Operation, Vec<u16>)>,
    candidate: Option<(Instant, Snapshot)>,
    watch: Option<(Instant, Snapshot)>,
}
thread_local! {static MENU:RefCell<Menu>=RefCell::default();}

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

pub fn offer() -> Option<(String, &'static str)> {
    let current = snapshot(unsafe { GetForegroundWindow() });
    MENU.with_borrow_mut(|m| {
        m.pending = None;
        m.armed = None;
        m.candidate = current.map(|snapshot| (Instant::now(), snapshot));
        if m.confirming {
            return None;
        }
        let observed = current?;
        let op = m
            .undo
            .filter(|(time, op)| time.elapsed() < Duration::from_secs(300) && op.before == observed)
            .map(|(_, op)| op)
            .or_else(|| Operation::center(observed))?;
        m.serial = m.serial.wrapping_add(1);
        let id = format!("layout-confirm-{}", m.serial);
        m.pending = Some((id.clone(), Instant::now(), op));
        Some((
            id,
            if op.undo {
                "Undo window centering…"
            } else {
                "Center active window…"
            },
        ))
    })
}

impl Menu {
    fn take_offer(&mut self, id: &str) -> Option<Operation> {
        let (token, time, op) = self.pending.take()?;
        if self.confirming || id != token || time.elapsed() > Duration::from_secs(20) {
            return None;
        }
        self.confirming = true;
        Some(op)
    }
}

pub fn watch_menu() -> Option<(&'static str, &'static str)> {
    MENU.with_borrow(|m| {
        if m.watch.is_some() {
            Some(("notice-stop", "Stop watching window"))
        } else {
            m.candidate
                .map(|_| ("notice-start", "Notice this window’s movement for 1 minute"))
        }
    })
}

pub fn watch(start: bool) -> Result<(), String> {
    MENU.with_borrow_mut(|m| {
        m.watch = None;
        if start {
            let (at, s) = m.candidate.take().ok_or("Reopen the menu.")?;
            if at.elapsed() > Duration::from_secs(20)
                || snapshot(unsafe { GetForegroundWindow() }) != Some(s)
            {
                return Err("The foreground window changed.".into());
            }
            m.watch = Some((Instant::now(), s));
        }
        Ok(())
    })
}

fn change(old: Snapshot, next: Option<Snapshot>) -> Option<&'static str> {
    match next {
        Some(n) if n.pid == old.pid && n.thread == old.thread && n.hwnd == old.hwnd => {
            if n.rect.w != old.rect.w || n.rect.h != old.rect.h {
                Some("resized")
            } else if n.rect != old.rect {
                Some("moved")
            } else {
                None
            }
        }
        _ => Some("lost"),
    }
}

// Only disclose the event class. No identifiers, names, pixels or bounds.
pub fn notice(cancel: bool) -> Option<&'static str> {
    MENU.with_borrow_mut(|m| {
        if cancel
            || m.armed
                .as_ref()
                .is_some_and(|(_, at, _, _)| at.elapsed() >= Duration::from_secs(2))
        {
            m.armed = None;
        }
        if m.candidate
            .is_some_and(|(at, _)| at.elapsed() >= Duration::from_secs(20))
        {
            m.candidate = None;
        }
        let (at, prior) = m.watch.take()?;
        if cancel || at.elapsed() >= Duration::from_secs(60) {
            return None;
        }
        let next = snapshot(unsafe { GetForegroundWindow() });
        let event = change(prior, next);
        if event != Some("lost") {
            m.watch = next.map(|s| (at, s));
        }
        event
    })
}

pub fn confirm(id: &str) -> Result<bool, String> {
    let op = MENU
        .with_borrow_mut(|m| m.take_offer(id))
        .ok_or("Reopen Avatar's menu and select the window again.")?;
    let result = ask(op, id);
    MENU.with_borrow_mut(|m| m.confirming = false);
    result
}

/// Closing the confirmation can leave another window active. The person just
/// approved this one by name, so hand focus back to it before moving it.
fn refocus(hwnd: HWND) -> bool {
    for _ in 0..10 {
        if unsafe { GetForegroundWindow() } == hwnd {
            return true;
        }
        unsafe { SetForegroundWindow(hwnd) };
        std::thread::sleep(Duration::from_millis(10));
    }
    unsafe { GetForegroundWindow() == hwnd }
}

fn ask(op: Operation, id: &str) -> Result<bool, String> {
    let hwnd = op.before.hwnd as HWND;
    let stale = "The active window changed. Nothing was moved.";
    if unsafe { GetForegroundWindow() } != hwnd || snapshot(hwnd) != Some(op.before) {
        return Err(stale.into());
    }
    let mut title = [0u16; 512];
    let len = unsafe { GetWindowTextW(hwnd, title.as_mut_ptr(), title.len() as i32) };
    if len <= 0 || len as usize >= title.len() - 1 {
        return Err(stale.into());
    }
    let name = String::from_utf16_lossy(&title[..len as usize]).replace(char::is_control, " ");
    let action = if op.undo {
        "Restore the previous position of"
    } else {
        "Center"
    };
    let text: Vec<u16> = format!("{action} this window on its current display?\n\n{name}\0")
        .encode_utf16()
        .collect();
    let caption: Vec<u16> = "Avatar • Confirm window move\0".encode_utf16().collect();
    let opened = Instant::now();
    let answer = unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            text.as_ptr(),
            caption.as_ptr(),
            MB_YESNO | MB_DEFBUTTON2 | MB_ICONQUESTION | MB_TOPMOST,
        )
    };
    if answer == 0 {
        return Err("Could not display the confirmation.".into());
    }
    if answer != IDYES {
        return Ok(false);
    }
    let mut rechecked = [0u16; 512];
    if opened.elapsed() > Duration::from_secs(30)
        || snapshot(hwnd) != Some(op.before)
        || unsafe { GetWindowTextW(hwnd, rechecked.as_mut_ptr(), rechecked.len() as i32) } != len
        || rechecked != title
        || !refocus(hwnd)
    {
        return Err(stale.into());
    }
    MENU.with_borrow_mut(|m| {
        m.armed = Some((
            id.into(),
            Instant::now(),
            op,
            title[..len as usize].to_vec(),
        ))
    });
    Ok(true)
}

fn consume(m: &mut Menu, id: &str) -> Option<(Operation, Vec<u16>)> {
    let (token, at, op, title) = m.armed.take()?;
    (id == token && at.elapsed() < Duration::from_secs(2)).then_some((op, title))
}

pub fn finish(id: &str) -> Result<bool, String> {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        GetAsyncKeyState, VK_ESCAPE, VK_LBUTTON,
    };
    let (op, title) = MENU
        .with_borrow_mut(|m| consume(m, id))
        .ok_or("Confirmation expired.")?;
    let hwnd = op.before.hwnd as HWND;
    let mut rechecked = [0u16; 512];
    let len = unsafe { GetWindowTextW(hwnd, rechecked.as_mut_ptr(), 512) };
    if len <= 0
        || rechecked[..len as usize] != title
        || unsafe { GetForegroundWindow() } != hwnd
        || unsafe {
            GetAsyncKeyState(VK_LBUTTON as i32) < 0 || GetAsyncKeyState(VK_ESCAPE as i32) < 0
        }
        || snapshot(hwnd) != Some(op.before)
    {
        return Err("Window or input changed. Nothing moved.".into());
    }
    if !reposition(hwnd, op.after.rect) || snapshot(hwnd) != Some(op.after) {
        return Err("Could not verify the new window position.".into());
    }
    MENU.with_borrow_mut(|m| m.undo = op.reverse(op.after).map(|op| (Instant::now(), op)));
    Ok(true)
}

fn reposition(hwnd: HWND, dest: Bounds) -> bool {
    let ok = unsafe {
        SetWindowPos(
            hwnd,
            std::ptr::null_mut(),
            dest.x,
            dest.y,
            0,
            0,
            SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOOWNERZORDER,
        )
    };
    ok != 0
}

#[cfg(test)]
mod tests {
    use super::*;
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
            let center = Operation::center(start).expect("disposable window should be centerable");
            assert!(reposition(hwnd, center.after.rect));
            let centered = read();
            assert_eq!(centered, center.after.rect);
            assert_eq!((centered.w, centered.h), (before.w, before.h));
            let undo = center
                .reverse(Snapshot {
                    rect: centered,
                    ..start
                })
                .expect("centered disposable window should allow undo");
            assert!(reposition(hwnd, undo.after.rect));
            assert_eq!(read(), before);
            // Re-center, then independently move the disposable window: stale undo must be rejected.
            assert!(reposition(hwnd, center.after.rect));
            let moved_independently = Bounds { x: 90, y: 95, ..before };
            assert!(reposition(hwnd, moved_independently));
            let observed_moved = read();
            assert_eq!(observed_moved, moved_independently);
            assert!(
                center
                    .reverse(Snapshot {
                        rect: observed_moved,
                        ..start
                    })
                    .is_none(),
                "independent window movement must invalidate stale undo"
            );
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
        Operation::center(before).unwrap()
    }

    #[test]
    fn notice_scope_and_final_authorization_are_bounded() {
        let op = sample();
        assert_eq!(change(op.before, Some(op.after)), Some("moved"));
        assert_eq!(change(op.before, Some(op.before)), None);
        assert_eq!(
            change(
                op.before,
                Some(Snapshot {
                    pid: 45,
                    ..op.before
                })
            ),
            Some("lost")
        );
        assert_eq!(change(op.before, None), Some("lost"));
        let mut m = Menu::default();
        let arm = |time| Some(("choice".into(), time, op, vec![1u16]));
        m.armed = arm(Instant::now());
        assert!(consume(&mut m, "other").is_none());
        assert!(consume(&mut m, "choice").is_none());
        m.armed = arm(Instant::now() - Duration::from_secs(3));
        assert!(consume(&mut m, "choice").is_none());
        m.armed = arm(Instant::now());
        assert!(consume(&mut m, "choice").is_some());
        assert!(consume(&mut m, "choice").is_none());
    }
    #[test]
    fn offers_expire_and_cannot_be_forged_replayed_or_nested() {
        let mut menu = Menu::default();
        let fresh = || Some(("local".into(), Instant::now(), sample()));
        menu.pending = fresh();
        assert!(menu.take_offer("different").is_none());
        assert!(menu.take_offer("local").is_none());
        menu.pending = Some((
            "local".into(),
            Instant::now() - Duration::from_secs(21),
            sample(),
        ));
        assert!(menu.take_offer("local").is_none());
        menu.pending = fresh();
        assert!(menu.take_offer("local").is_some());
        assert!(menu.take_offer("local").is_none());
        menu.pending = fresh();
        assert!(menu.take_offer("local").is_none());
    }

    #[test]
    fn undo_requires_unchanged_identity_geometry_and_monitor() {
        let op = sample();
        let before = op.before;
        let rect = before.rect;
        assert_eq!(
            op.after.rect,
            Bounds {
                x: -700,
                y: 300,
                ..rect
            }
        );
        assert_eq!(op.reverse(op.after).unwrap().after, before);
        assert!(op.reverse(Snapshot { pid: 9, ..op.after }).is_none());
        assert!(op.reverse(before).is_none());
        assert!(op
            .reverse(Snapshot {
                work: rect,
                ..op.after
            })
            .is_none());
        assert!(Operation::center(op.after).is_none());
        assert!(Operation::center(Snapshot {
            rect: Bounds { w: 1001, ..rect },
            ..before
        })
        .is_none());
    }
}
