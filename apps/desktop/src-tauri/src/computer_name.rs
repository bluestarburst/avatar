//! Human-readable OS computer name used as the OpenRTC device display name.
//! Read-only, best-effort: callers fall back to a generic label on `None`.

use std::process::Command;

const MAX_NAME_CHARS: usize = 64;

pub fn sanitize(raw: &str) -> Option<String> {
    let cleaned: String = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let capped: String = collapsed.chars().take(MAX_NAME_CHARS).collect();
    let trimmed = capped.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn run(program: &str, args: &[&str]) -> Option<String> {
    let output = crate::hidden_process::command(program).args(args).output().ok()?;
    if !output.status.success() {
        return None;
    }
    sanitize(&String::from_utf8_lossy(&output.stdout))
}

#[cfg(target_os = "macos")]
fn read_raw() -> Option<String> {
    run("/usr/sbin/scutil", &["--get", "ComputerName"])
        .or_else(|| run("/usr/sbin/scutil", &["--get", "LocalHostName"]))
        .or_else(|| run("/bin/hostname", &[]))
}

#[cfg(windows)]
fn read_raw() -> Option<String> {
    std::env::var("COMPUTERNAME")
        .ok()
        .and_then(|name| sanitize(&name))
        .or_else(|| run("hostname", &[]))
}

#[cfg(not(any(target_os = "macos", windows)))]
fn read_raw() -> Option<String> {
    std::fs::read_to_string("/etc/hostname")
        .ok()
        .and_then(|name| sanitize(&name))
        .or_else(|| std::env::var("HOSTNAME").ok().and_then(|name| sanitize(&name)))
        .or_else(|| run("hostname", &[]))
}

pub fn load() -> Option<String> {
    read_raw()
}

#[cfg(test)]
mod tests {
    use super::sanitize;

    #[test]
    fn keeps_unicode_apostrophes_and_trims() {
        assert_eq!(sanitize("  Morgan’s MacBook Pro\n").as_deref(), Some("Morgan’s MacBook Pro"));
    }

    #[test]
    fn strips_control_characters_and_collapses_whitespace() {
        assert_eq!(sanitize("a\u{0}b\t\tc\u{7}").as_deref(), Some("a b c"));
    }

    #[test]
    fn rejects_empty_and_caps_length() {
        assert_eq!(sanitize(" \n\t"), None);
        assert_eq!(sanitize(&"x".repeat(500)).unwrap().chars().count(), 64);
    }
}
