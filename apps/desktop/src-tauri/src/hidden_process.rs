//! Every process the app starts. A process that must outlive the app says so
//! with [`Command::detached`]; any other child is owned by the app.
//!
//! Windows: owned children join one Job Object whose only handle is this
//! process's, so Windows ends them and everything they started however the app
//! ends: exit, Task Manager or a crash. A member's own
//! `CREATE_BREAKAWAY_FROM_JOB` is refused; Hermes retries without it. The app
//! itself is never a member, so the updater, a restart and programs the app
//! opens for the user are unaffected.
//!
//! Unix (macOS and Linux): owned children join one dedicated process group
//! whose leader is a lightweight pipe-bound guardian process. Only this app
//! holds the write end of the guardian's stdin pipe (`FD_CLOEXEC`), so the
//! kernel closes it the instant the app exits, crashes or is killed (`SIGKILL`).
//! The guardian then terminates every owned process group and, on macOS, boots
//! out any one-off `com.nousresearch.hermes.runtime.*` launchd job tied to a
//! registered `HERMES_HOME`. Detached services (such as Ollama) run in their
//! own process group outside the guardian and keep running.

use std::ffi::OsStr;
use std::io;
use std::path::Path;
use std::process::{Child, ExitStatus, Output, Stdio};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// `std::process::Command` that never opens a console window on Windows and
/// whose child the app owns.
pub(crate) struct Command {
    inner: std::process::Command,
    owned: bool,
    #[cfg(unix)]
    custom_process_group: Option<i32>,
    stdin: bool,
    stdout: bool,
    stderr: bool,
}

pub(crate) fn command(program: impl AsRef<OsStr>) -> Command {
    #[allow(unused_mut)]
    let mut inner = std::process::Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        inner.creation_flags(CREATE_NO_WINDOW);
    }
    Command {
        inner,
        owned: true,
        #[cfg(unix)]
        custom_process_group: None,
        stdin: false,
        stdout: false,
        stderr: false,
    }
}

/// Whether this process is a member of the app's Windows Job Object.
#[cfg(windows)]
pub(crate) fn is_owned_by_app(pid: u32) -> bool {
    job::contains(pid)
}

/// Whether a Unix process belongs to the app. An incomplete lookup is unknown.
#[cfg(unix)]
pub(crate) fn unix_process_is_owned(pid: u32) -> Option<bool> {
    guardian::contains(pid)
}

/// Register an app-managed `HERMES_HOME` so the Unix guardian also cleans up
/// any one-off macOS `com.nousresearch.hermes.runtime.*` launchd job Hermes
/// started for that home if the app dies unexpectedly.
pub(crate) fn register_hermes_home(home: &Path) {
    #[cfg(unix)]
    guardian::register_hermes_home(home);
    #[cfg(not(unix))]
    let _ = home;
}

/// Gracefully close the Unix guardian on normal app exit and wait briefly for
/// it to finish any final sweep and exit.
pub(crate) fn shutdown() {
    #[cfg(unix)]
    guardian::shutdown();
}

impl Command {
    pub(crate) fn arg(&mut self, arg: impl AsRef<OsStr>) -> &mut Self { self.inner.arg(arg); self }
    pub(crate) fn args<I: IntoIterator<Item = S>, S: AsRef<OsStr>>(&mut self, args: I) -> &mut Self { self.inner.args(args); self }
    pub(crate) fn env(&mut self, key: impl AsRef<OsStr>, value: impl AsRef<OsStr>) -> &mut Self { self.inner.env(key, value); self }
    pub(crate) fn envs<I: IntoIterator<Item = (K, V)>, K: AsRef<OsStr>, V: AsRef<OsStr>>(&mut self, vars: I) -> &mut Self { self.inner.envs(vars); self }
    pub(crate) fn env_remove(&mut self, key: impl AsRef<OsStr>) -> &mut Self { self.inner.env_remove(key); self }
    pub(crate) fn env_clear(&mut self) -> &mut Self { self.inner.env_clear(); self }
    pub(crate) fn current_dir(&mut self, directory: impl AsRef<Path>) -> &mut Self { self.inner.current_dir(directory); self }
    pub(crate) fn stdin(&mut self, stdio: impl Into<Stdio>) -> &mut Self { self.stdin = true; self.inner.stdin(stdio); self }
    pub(crate) fn stdout(&mut self, stdio: impl Into<Stdio>) -> &mut Self { self.stdout = true; self.inner.stdout(stdio); self }
    pub(crate) fn stderr(&mut self, stdio: impl Into<Stdio>) -> &mut Self { self.stderr = true; self.inner.stderr(stdio); self }

    #[cfg(unix)]
    pub(crate) fn process_group(&mut self, group: i32) -> &mut Self {
        use std::os::unix::process::CommandExt;
        self.custom_process_group = Some(group);
        self.inner.process_group(group);
        self
    }

    /// Leave this child running after the app: a service the user keeps, such as
    /// Ollama. Never for Hermes, Fabric or their helpers.
    pub(crate) fn detached(&mut self) -> &mut Self { self.owned = false; self }

    pub(crate) fn spawn(&mut self) -> io::Result<Child> {
        #[cfg(windows)]
        if self.owned {
            return job::spawn(&mut self.inner, CREATE_NO_WINDOW);
        }
        #[cfg(unix)]
        {
            if self.owned {
                return guardian::spawn(&mut self.inner, self.custom_process_group);
            }
            if self.custom_process_group.is_none() {
                use std::os::unix::process::CommandExt;
                self.inner.process_group(0);
            }
        }
        self.inner.spawn()
    }

    /// As `std`: stdin is closed and output is captured unless configured.
    pub(crate) fn output(&mut self) -> io::Result<Output> {
        if !self.stdin { self.inner.stdin(Stdio::null()); }
        if !self.stdout { self.inner.stdout(Stdio::piped()); }
        if !self.stderr { self.inner.stderr(Stdio::piped()); }
        self.spawn()?.wait_with_output()
    }

    pub(crate) fn status(&mut self) -> io::Result<ExitStatus> {
        self.spawn()?.wait()
    }
}

#[cfg(windows)]
mod job {
    use std::io;
    use std::os::windows::io::AsRawHandle;
    use std::os::windows::process::CommandExt;
    use std::process::{Child, Command};
    use std::sync::OnceLock;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD, THREADENTRY32,
    };
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Threading::{OpenThread, ResumeThread, CREATE_SUSPENDED, THREAD_SUSPEND_RESUME};

    /// Created once and never closed here: the handle is not inheritable, so it
    /// closes exactly when this process ends.
    fn owner() -> Option<HANDLE> {
        static OWNER: OnceLock<Option<usize>> = OnceLock::new();
        OWNER.get_or_init(|| unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                eprintln!("[processes] could not create the child job: {}", io::Error::last_os_error());
                return None;
            }
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if SetInformationJobObject(job, JobObjectExtendedLimitInformation, std::ptr::from_ref(&limits).cast(),
                std::mem::size_of_val(&limits) as u32) == 0 {
                eprintln!("[processes] could not configure the child job: {}", io::Error::last_os_error());
                CloseHandle(job);
                return None;
            }
            Some(job as usize)
        }).map(|job| job as HANDLE)
    }

    pub(super) fn contains(pid: u32) -> bool {
        use windows_sys::Win32::System::JobObjects::IsProcessInJob;
        use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
        let Some(job) = owner() else { return false };
        unsafe {
            let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if process.is_null() {
                return false;
            }
            let mut inside = 0;
            let known = IsProcessInJob(process, job, &mut inside);
            CloseHandle(process);
            known != 0 && inside != 0
        }
    }

    /// The child starts suspended so nothing it launches can escape the job.
    pub(super) fn spawn(command: &mut Command, flags: u32) -> io::Result<Child> {
        command.creation_flags(flags | CREATE_SUSPENDED);
        let mut child = command.spawn()?;
        if let Some(job) = owner() {
            if unsafe { AssignProcessToJobObject(job, child.as_raw_handle() as HANDLE) } == 0 {
                // The app still works; only cleanup after a crash is lost.
                eprintln!("[processes] child {} is not owned: {}", child.id(), io::Error::last_os_error());
            }
        }
        if let Err(error) = resume(child.id()) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(error);
        }
        Ok(child)
    }

    /// `std` does not expose the main thread handle of the child it created.
    fn resume(process: u32) -> io::Result<()> {
        unsafe {
            let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
            if snapshot == INVALID_HANDLE_VALUE {
                return Err(io::Error::last_os_error());
            }
            let mut entry: THREADENTRY32 = std::mem::zeroed();
            entry.dwSize = std::mem::size_of::<THREADENTRY32>() as u32;
            let mut resumed = false;
            let mut more = Thread32First(snapshot, &mut entry);
            while more != 0 {
                if entry.th32OwnerProcessID == process {
                    let thread = OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID);
                    if !thread.is_null() {
                        resumed |= ResumeThread(thread) != u32::MAX;
                        CloseHandle(thread);
                    }
                }
                more = Thread32Next(snapshot, &mut entry);
            }
            CloseHandle(snapshot);
            if resumed { Ok(()) } else { Err(io::Error::other("The new process could not be started.")) }
        }
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::time::{Duration, Instant};
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, WAIT_OBJECT_0};
    use windows_sys::Win32::System::Threading::{OpenProcess, TerminateProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE};

    /// A held handle keeps naming the same process after its PID is free.
    struct Process(HANDLE);
    impl Process {
        fn open(pid: u32) -> Self {
            let handle = unsafe { OpenProcess(PROCESS_SYNCHRONIZE | PROCESS_TERMINATE, 0, pid) };
            assert!(!handle.is_null(), "process {pid} is not running");
            Self(handle)
        }
        fn exits_within(&self, timeout: Duration) -> bool {
            unsafe { WaitForSingleObject(self.0, timeout.as_millis() as u32) == WAIT_OBJECT_0 }
        }
    }
    impl Drop for Process {
        fn drop(&mut self) {
            unsafe {
                TerminateProcess(self.0, 1);
                CloseHandle(self.0);
            }
        }
    }

    fn long_ping() -> Command {
        let mut ping = command("ping");
        ping.args(["-n", "120", "127.0.0.1"]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        ping
    }

    #[test]
    #[ignore = "stands in for the app in owned_children_end_when_the_app_is_killed"]
    fn app_stand_in() {
        // cmd is a child and its ping a grandchild; the second ping is a service.
        let owned = command("cmd").args(["/D", "/C", "ping -n 120 127.0.0.1"])
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap();
        let service = long_ping().detached().spawn().unwrap();
        println!("\nowned {} {}", owned.id(), service.id());
        std::thread::sleep(Duration::from_secs(120));
    }

    #[test]
    fn owned_children_end_when_the_app_is_killed() {
        let mut app = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "hidden_process::tests::app_stand_in", "--ignored", "--nocapture"])
            .stdin(Stdio::null()).stdout(Stdio::piped()).spawn().unwrap();
        let (owned, service) = BufReader::new(app.stdout.take().unwrap()).lines().map_while(Result::ok)
            .find_map(|line| {
                let mut ids = line.strip_prefix("owned ")?.split(' ').map(|id| id.parse::<u32>().unwrap());
                Some((ids.next()?, ids.next()?))
            })
            .expect("the stand-in must start its children");
        let deadline = Instant::now() + Duration::from_secs(10);
        let grandchild = loop {
            if let Some((pid, _)) = crate::hermes_retirement::process_parents().into_iter().find(|(_, parent)| *parent == owned) {
                break pid;
            }
            assert!(Instant::now() < deadline, "the owned child never started its own child");
            std::thread::sleep(Duration::from_millis(50));
        };
        let (child, grandchild, service) = (Process::open(owned), Process::open(grandchild), Process::open(service));
        // TerminateProcess, as Task Manager's End task: no exit code of the app runs.
        app.kill().unwrap();
        app.wait().unwrap();
        assert!(child.exits_within(Duration::from_secs(10)), "the child survived its app");
        assert!(grandchild.exits_within(Duration::from_secs(10)), "the grandchild survived its app");
        assert!(!service.exits_within(Duration::from_secs(1)), "a detached service must keep running");
    }

    #[test]
    fn owned_commands_run_and_capture_output() {
        let output = command("cmd").args(["/D", "/C", "echo started"]).output().unwrap();
        assert!(output.status.success());
        assert_eq!(String::from_utf8_lossy(&output.stdout).trim(), "started");
        assert_eq!(command("cmd").args(["/D", "/C", "exit 3"]).status().unwrap().code(), Some(3));
    }
}

#[cfg(unix)]
mod guardian {
    use std::collections::HashSet;
    use std::io::{self, Write};
    use std::os::unix::process::CommandExt;
    use std::path::{Path, PathBuf};
    use std::process::{Child, ChildStdin, Command, Stdio};
    use std::sync::{Mutex, OnceLock};
    use std::time::Duration;
    use wait_timeout::ChildExt;

    const GUARDIAN_SCRIPT: &str = r#"trap '' TERM INT HUP
nl='
'
homes=''
extra_pgids=''
while IFS= read -r line; do
  case "$line" in
    HOME\ *)
      h=${line#HOME }
      case "${nl}${homes}" in
        *"${nl}${h}${nl}"*) ;;
        *) homes="${homes}${h}${nl}" ;;
      esac
      ;;
    PGID\ *)
      extra_pgids="${extra_pgids}${line#PGID }${nl}"
      ;;
  esac
done

kill -s TERM -- "-$$" 2>/dev/null || true

if [ -n "$extra_pgids" ]; then
  printf '%s' "$extra_pgids" | while IFS= read -r entry; do
    [ -n "$entry" ] || continue
    pid=${entry%% *}
    expected=${entry#* }
    actual=$(/bin/ps -p "$pid" -o lstart= 2>/dev/null | /usr/bin/sed 's/^ *//;s/ *$//')
    if [ -n "$actual" ] && [ "$actual" = "$expected" ]; then
      kill -s TERM -- "-$pid" 2>/dev/null || true
    fi
  done
fi

if [ -x /bin/launchctl ] && [ -n "$homes" ]; then
  uid=$(/usr/bin/id -u 2>/dev/null || true)
  if [ -n "$uid" ]; then
    /bin/launchctl list 2>/dev/null | /usr/bin/awk '$3 ~ /^com\.nousresearch\.hermes\.runtime\./ { print $3 }' | while IFS= read -r label; do
      [ -n "$label" ] || continue
      desc=$(/bin/launchctl print "gui/$uid/$label" 2>/dev/null || true)
      [ -n "$desc" ] || continue
      printf '%s' "$homes" | while IFS= read -r home; do
        [ -n "$home" ] || continue
        case "${desc}${nl}" in
          *"HERMES_HOME => ${home}${nl}"*|*"path = ${home}/logs/."*) exit 42 ;;
        esac
      done
      if [ "$?" -eq 42 ]; then
        /bin/launchctl bootout "gui/$uid/$label" 2>/dev/null || /bin/launchctl remove "$label" 2>/dev/null || true
      fi
    done
  fi
fi

list_group_survivors() {
  /bin/ps -ax -o pid=,ppid=,pgid= 2>/dev/null | /usr/bin/awk -v me="$$" '
    { p[$1]=$2; g[$1]=$3 }
    END {
      for (id in g) {
        if (g[id] == me && id != me && p[id] != me && p[p[id]] != me) print id
      }
    }
  '
}

i=0
while [ "$i" -lt 30 ]; do
  others=$(list_group_survivors)
  [ -n "$others" ] || break
  /bin/sleep 0.1
  i=$((i + 1))
done

for pid in $(list_group_survivors); do
  kill -KILL "$pid" 2>/dev/null || true
done

if [ -n "$extra_pgids" ]; then
  printf '%s' "$extra_pgids" | while IFS= read -r entry; do
    [ -n "$entry" ] || continue
    pid=${entry%% *}
    expected=${entry#* }
    actual=$(/bin/ps -p "$pid" -o lstart= 2>/dev/null | /usr/bin/sed 's/^ *//;s/ *$//')
    if [ -n "$actual" ] && [ "$actual" = "$expected" ]; then
      kill -s KILL -- "-$pid" 2>/dev/null || true
    fi
  done
fi
"#;

    #[cfg(target_os = "macos")]
    fn parent_and_group(pid: u32) -> Option<(u32, u32)> {
        let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::uninit();
        let len = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
        // SAFETY: proc_pidinfo can write len bytes into info. A complete
        // PROC_PIDTBSDINFO result initializes the entire structure.
        let read = unsafe {
            libc::proc_pidinfo(pid as libc::c_int, libc::PROC_PIDTBSDINFO, 0, info.as_mut_ptr().cast(), len)
        };
        if read != len {
            return None;
        }
        let info = unsafe { info.assume_init() };
        Some((info.pbi_ppid, info.pbi_pgid))
    }

    #[cfg(target_os = "linux")]
    fn parent_and_group(pid: u32) -> Option<(u32, u32)> {
        let stat = std::fs::read(format!("/proc/{pid}/stat")).ok()?;
        // comm can include whitespace, right parentheses, and non-UTF-8 bytes.
        let end = stat.iter().rposition(|&byte| byte == b')')?;
        let mut fields = std::str::from_utf8(&stat[end + 1..]).ok()?.split_whitespace();
        fields.next()?; // state
        Some((fields.next()?.parse().ok()?, fields.next()?.parse().ok()?))
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    fn parent_and_group(_pid: u32) -> Option<(u32, u32)> {
        None
    }

    pub(super) fn contains(mut pid: u32) -> Option<bool> {
        let guard = slot().lock().ok()?;
        let app = std::process::id();
        let mut seen = HashSet::new();
        loop {
            let (parent, group) = parent_and_group(pid)?;
            if guard.as_ref().is_some_and(|guardian| {
                group == guardian.pgid as u32 || guardian.extra_groups.contains(&group)
            }) || parent == app {
                return Some(true);
            }
            if pid == app || pid == 1 || parent == 1 || parent == 0 {
                return Some(false);
            }
            if !seen.insert(pid) {
                return None;
            }
            pid = parent;
        }
    }

    struct Guardian {
        child: Child,
        stdin: ChildStdin,
        pgid: i32,
        homes: HashSet<PathBuf>,
        extra_groups: HashSet<u32>,
    }

    fn slot() -> &'static Mutex<Option<Guardian>> {
        static GUARDIAN: OnceLock<Mutex<Option<Guardian>>> = OnceLock::new();
        GUARDIAN.get_or_init(|| Mutex::new(None))
    }

    fn start_guardian() -> io::Result<Guardian> {
        let mut child = Command::new("/bin/sh")
            .args(["-c", GUARDIAN_SCRIPT])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .process_group(0)
            .spawn()?;
        let pgid = child.id() as i32;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| io::Error::other("Process guardian stdin is unavailable."))?;
        Ok(Guardian { child, stdin, pgid, homes: HashSet::new(), extra_groups: HashSet::new() })
    }

    fn ensure_guardian(guard: &mut Option<Guardian>) -> Option<&mut Guardian> {
        if let Some(existing) = guard.as_mut() {
            if existing.child.try_wait().ok().flatten().is_none() {
                return guard.as_mut();
            }
            *guard = None;
        }
        match start_guardian() {
            Ok(started) => {
                *guard = Some(started);
                guard.as_mut()
            }
            Err(error) => {
                eprintln!("[processes] could not start Unix child guardian: {error}");
                None
            }
        }
    }

    fn pgid() -> Option<i32> {
        let mut guard = slot().lock().ok()?;
        Some(ensure_guardian(&mut guard)?.pgid)
    }

    fn process_lstart(pid: u32) -> Option<String> {
        let output = Command::new("/bin/ps")
            .args(["-p", &pid.to_string(), "-o", "lstart="])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if text.is_empty() || text.contains('\n') || text.contains('\r') {
            return None;
        }
        Some(text)
    }

    fn track_pgid(group: u32) {
        let lstart = process_lstart(group);
        let Ok(mut guard) = slot().lock() else { return; };
        if let Some(guardian) = ensure_guardian(&mut guard) {
            guardian.extra_groups.retain(|&group| {
                // SAFETY: signal 0 only checks whether the group exists.
                unsafe { libc::kill(-(group as libc::pid_t), 0) == 0 }
            });
            guardian.extra_groups.insert(group);
            if let Some(lstart) = lstart {
                let _ = writeln!(guardian.stdin, "PGID {group} {lstart}");
                let _ = guardian.stdin.flush();
            }
        }
    }

    pub(super) fn register_hermes_home(home: &Path) {
        let Some(text) = home.to_str() else { return; };
        if text.is_empty() || text.contains('\n') || text.contains('\r') {
            return;
        }
        let Ok(mut guard) = slot().lock() else { return; };
        if let Some(guardian) = ensure_guardian(&mut guard) {
            if guardian.homes.insert(home.to_path_buf()) {
                let _ = writeln!(guardian.stdin, "HOME {text}");
                let _ = guardian.stdin.flush();
            }
        }
    }

    pub(super) fn spawn(command: &mut Command, custom_process_group: Option<i32>) -> io::Result<Child> {
        if let Some(group) = custom_process_group {
            let child = command.spawn()?;
            if group == 0 {
                track_pgid(child.id());
            }
            return Ok(child);
        }
        if let Some(group) = pgid() {
            command.process_group(group);
        }
        command.spawn()
    }

    pub(super) fn shutdown() {
        let guardian = slot().lock().ok().and_then(|mut guard| guard.take());
        if let Some(Guardian { mut child, stdin, .. }) = guardian {
            drop(stdin);
            match child.wait_timeout(Duration::from_secs(5)) {
                Ok(Some(_)) => {}
                _ => {
                    let _ = child.kill();
                    let _ = child.wait();
                }
            }
        }
    }
}

#[cfg(all(test, unix))]
mod unix_tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::time::{Duration, Instant};

    fn is_alive(pid: u32) -> bool {
        std::process::Command::new("/bin/kill")
            .args(["-0", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|status| status.success())
    }

    fn exits_within(pid: u32, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if !is_alive(pid) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        !is_alive(pid)
    }

    struct CleanupPid(u32);
    impl Drop for CleanupPid {
        fn drop(&mut self) {
            let _ = std::process::Command::new("/bin/kill")
                .args(["-KILL", &self.0.to_string()])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
    }

    #[test]
    #[ignore = "stands in for the app in owned_children_end_when_the_app_is_killed"]
    fn app_stand_in() {
        let mut owned = command("/bin/sh")
            .args(["-c", "/bin/sleep 120 & echo grandchild $!; wait"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let grandchild = BufReader::new(owned.stdout.take().unwrap())
            .lines()
            .map_while(Result::ok)
            .find_map(|line| line.strip_prefix("grandchild ")?.trim().parse::<u32>().ok())
            .expect("owned child must report grandchild pid");
        let custom_group = command("/bin/sh")
            .args(["-c", "/bin/sleep 120"])
            .process_group(0)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let service = command("/bin/sleep")
            .arg("120")
            .detached()
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        println!("\nowned {} {} {} {}", owned.id(), grandchild, custom_group.id(), service.id());
        std::thread::sleep(Duration::from_secs(120));
    }

    #[test]
    fn owned_children_end_when_the_app_is_killed() {
        let mut app = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "hidden_process::unix_tests::app_stand_in", "--ignored", "--nocapture"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let (owned, grandchild, custom_group, service) = BufReader::new(app.stdout.take().unwrap())
            .lines()
            .map_while(Result::ok)
            .find_map(|line| {
                let mut ids = line.strip_prefix("owned ")?.split(' ').map(|id| id.parse::<u32>().unwrap());
                Some((ids.next()?, ids.next()?, ids.next()?, ids.next()?))
            })
            .expect("the stand-in must start its children");
        let _cleanup_owned = CleanupPid(owned);
        let _cleanup_grandchild = CleanupPid(grandchild);
        let _cleanup_custom = CleanupPid(custom_group);
        let _cleanup_service = CleanupPid(service);

        assert!(is_alive(owned) && is_alive(grandchild) && is_alive(custom_group) && is_alive(service));
        // SIGKILL, as Force Quit or crash: no exit code of the app runs.
        app.kill().unwrap();
        app.wait().unwrap();
        assert!(exits_within(owned, Duration::from_secs(10)), "the child survived its app");
        assert!(exits_within(grandchild, Duration::from_secs(10)), "the grandchild survived its app");
        assert!(exits_within(custom_group, Duration::from_secs(10)), "the custom-group child survived its app");
        assert!(!exits_within(service, Duration::from_secs(1)), "a detached service must keep running");
    }

    #[test]
    fn owned_commands_run_and_capture_output() {
        let output = command("/bin/sh").args(["-c", "echo started"]).output().unwrap();
        assert!(output.status.success());
        assert_eq!(String::from_utf8_lossy(&output.stdout).trim(), "started");
        assert_eq!(command("/bin/sh").args(["-c", "exit 3"]).status().unwrap().code(), Some(3));
    }
}
