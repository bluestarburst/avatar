//! Launch at login: the app starts with the user's session so Hermes and its
//! scheduled jobs keep running. Windows uses the per-user Run key, macOS a
//! per-user LaunchAgent, Linux an XDG autostart entry. A login launch passes
//! `--launched-at-login`, which keeps the main window hidden (the avatar shows).
use serde::Serialize;
use std::path::PathBuf;

pub const LOGIN_ARG: &str = "--launched-at-login";

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LaunchAtLogin {
    pub supported: bool,
    pub enabled: bool,
}

pub fn launched_at_login() -> bool {
    is_login_launch(std::env::args().skip(1))
}

fn is_login_launch(mut args: impl Iterator<Item = String>) -> bool {
    args.any(|arg| arg == LOGIN_ARG)
}

fn entry_name(identifier: &str) -> String {
    identifier.chars().map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '-' { c } else { '-' }).collect()
}

fn executable() -> Result<PathBuf, String> {
    std::env::current_exe().map_err(|e| format!("Cannot find the Avatar executable: {e}"))
}

pub fn status(identifier: &str) -> LaunchAtLogin {
    LaunchAtLogin { supported: cfg!(any(windows, target_os = "macos", target_os = "linux")), enabled: platform::read(&entry_name(identifier)) }
}

pub fn set(identifier: &str, enabled: bool) -> Result<LaunchAtLogin, String> {
    let name = entry_name(identifier);
    if enabled { platform::write(&name, &executable()?)? } else { platform::remove(&name)? }
    Ok(status(identifier))
}

#[cfg(windows)]
mod platform {
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use windows_sys::Win32::System::Registry::{RegDeleteKeyValueW, RegGetValueW, RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ, RRF_RT_REG_SZ};

    // Unit tests must never register the test executable for actual startup.
    #[cfg(test)]
    const RUN: &str = r"Software\AvatarTests\LaunchAtLogin";
    #[cfg(not(test))]
    const RUN: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
    fn wide(value: &str) -> Vec<u16> {
        std::ffi::OsStr::new(value).encode_wide().chain(Some(0)).collect()
    }

    pub fn read(name: &str) -> bool {
        let (key, value) = (wide(RUN), wide(name));
        let mut size = 0u32;
        // SAFETY: valid NUL-terminated strings; a null buffer asks only for the size.
        unsafe { RegGetValueW(HKEY_CURRENT_USER, key.as_ptr(), value.as_ptr(), RRF_RT_REG_SZ, std::ptr::null_mut(), std::ptr::null_mut(), &mut size) == 0 }
    }

    pub fn write(name: &str, exe: &Path) -> Result<(), String> {
        let command = format!("\"{}\" {}", exe.display(), super::LOGIN_ARG);
        let (key, value, data) = (wide(RUN), wide(name), wide(&command));
        // SAFETY: valid NUL-terminated strings; the size covers the terminator.
        let status = unsafe { RegSetKeyValueW(HKEY_CURRENT_USER, key.as_ptr(), value.as_ptr(), REG_SZ, data.as_ptr().cast(), (data.len() * 2) as u32) };
        if status == 0 { Ok(()) } else { Err(format!("Windows refused the login entry (error {status}).")) }
    }

    #[test]
    fn login_entry_round_trips_with_quoted_path_and_quiet_flag() {
        let name = format!("avatar-test-{}", std::process::id());
        let exe = Path::new(r"C:\Program Files\Avatár\assistant-desktop.exe");
        remove(&name).unwrap();
        assert!(!super::status(&name).enabled);
        write(&name, exe).unwrap();
        write(&name, exe).unwrap();
        let enabled = super::status(&name);
        let mut data = [0u16; 256];
        let mut size = std::mem::size_of_val(&data) as u32;
        // SAFETY: both strings are terminated and size is the buffer capacity in bytes.
        let result = unsafe {
            RegGetValueW(HKEY_CURRENT_USER, wide(RUN).as_ptr(), wide(&name).as_ptr(),
                RRF_RT_REG_SZ, std::ptr::null_mut(), data.as_mut_ptr().cast(), &mut size)
        };
        super::set(&name, false).unwrap();
        assert!(!super::set(&name, false).unwrap().enabled);
        assert!(enabled.supported && enabled.enabled);
        assert_eq!(result, 0);
        assert_eq!(&data[..size as usize / 2], wide(r#""C:\Program Files\Avatár\assistant-desktop.exe" --launched-at-login"#));
        assert!(super::set(&name, true).unwrap().enabled);
        assert!(!super::set(&name, false).unwrap().enabled);
    }

    pub fn remove(name: &str) -> Result<(), String> {
        let (key, value) = (wide(RUN), wide(name));
        // SAFETY: valid NUL-terminated strings.
        let status = unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, key.as_ptr(), value.as_ptr()) };
        if status == 0 || status == 2 { Ok(()) } else { Err(format!("Windows refused to remove the login entry (error {status}).")) }
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use std::path::{Path, PathBuf};

    fn plist(name: &str) -> Option<PathBuf> {
        std::env::var_os("HOME").map(|home| PathBuf::from(home).join("Library/LaunchAgents").join(format!("{name}.launch-at-login.plist")))
    }
    fn escape(value: &str) -> String {
        value.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
    }

    pub fn read(name: &str) -> bool {
        plist(name).is_some_and(|path| path.is_file())
    }

    pub fn write(name: &str, exe: &Path) -> Result<(), String> {
        let path = plist(name).ok_or("HOME is not set.")?;
        std::fs::create_dir_all(path.parent().expect("LaunchAgents")).map_err(|e| e.to_string())?;
        let body = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\"><dict>\n<key>Label</key><string>{label}.launch-at-login</string>\n<key>ProgramArguments</key><array><string>{exe}</string><string>{arg}</string></array>\n<key>RunAtLoad</key><true/>\n<key>ProcessType</key><string>Interactive</string>\n</dict></plist>\n",
            label = escape(name),
            exe = escape(&exe.display().to_string()),
            arg = super::LOGIN_ARG
        );
        std::fs::write(&path, body).map_err(|e| e.to_string())
    }

    pub fn remove(name: &str) -> Result<(), String> {
        match plist(name).map(std::fs::remove_file) {
            Some(Err(e)) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
            _ => Ok(()),
        }
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use std::path::{Path, PathBuf};

    fn entry(name: &str) -> Option<PathBuf> {
        let base = std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from).or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))?;
        Some(base.join("autostart").join(format!("{name}.desktop")))
    }

    pub fn read(name: &str) -> bool {
        entry(name).is_some_and(|path| path.is_file())
    }

    pub fn write(name: &str, exe: &Path) -> Result<(), String> {
        let path = entry(name).ok_or("HOME is not set.")?;
        std::fs::create_dir_all(path.parent().expect("autostart")).map_err(|e| e.to_string())?;
        let body = format!("[Desktop Entry]\nType=Application\nName=Avatar\nExec=\"{}\" {}\nX-GNOME-Autostart-enabled=true\n", exe.display(), super::LOGIN_ARG);
        std::fs::write(&path, body).map_err(|e| e.to_string())
    }

    pub fn remove(name: &str) -> Result<(), String> {
        match entry(name).map(std::fs::remove_file) {
            Some(Err(e)) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
            _ => Ok(()),
        }
    }
}

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
mod platform {
    pub fn read(_: &str) -> bool { false }
    pub fn write(_: &str, _: &std::path::Path) -> Result<(), String> { Err("Launch at login is not supported here.".into()) }
    pub fn remove(_: &str) -> Result<(), String> { Ok(()) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_an_exact_login_flag_requests_hidden_startup() {
        assert!(!is_login_launch(std::iter::empty()));
        assert!(!is_login_launch(["--launched-at-login=false", "avatar://--launched-at-login"].map(String::from).into_iter()));
        assert!(is_login_launch(["--other", "--launched-at-login"].map(String::from).into_iter()));
    }

    #[test]
    fn entry_names_are_safe_for_the_registry_and_file_names() {
        assert_eq!(entry_name("app.openrtc.avatar.desktop"), "app.openrtc.avatar.desktop");
        assert_eq!(entry_name("a b/c"), "a-b-c");
    }
}
