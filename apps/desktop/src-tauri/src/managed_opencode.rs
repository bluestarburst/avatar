//! Optional OpenCode CLI installation. Coding delegation stays in Hermes; this
//! module owns only discovery, download and executable selection.
use serde::Serialize;
use std::{
    fs,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tauri::{Emitter, Manager};

pub const VERSION: &str = "2.6.7";
/// The oldest release Builder's ACP session works with.
const MINIMUM: &str = "2.2.7";
pub const BINARY: &str = if cfg!(windows) { "opencode.exe" } else { "opencode" };

const ACTIVE_MANAGED_VERSION: &str = "active-version";
const GIB: u64 = 1 << 30;

#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
const RELEASE_ASSET: &str = "opencode-darwin-arm64.zip";
#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
const RELEASE_SHA256: &str = "d9e33dc8611784f98bfdf290a43fa3cd08c6c3da81e241bea583fe09c728ce51";

#[cfg(all(target_os = "macos", not(target_arch = "aarch64")))]
const RELEASE_ASSET: &str = "opencode-darwin-x64.zip";
#[cfg(all(target_os = "macos", not(target_arch = "aarch64")))]
const RELEASE_SHA256: &str = "b13e35a091aa5660a878ec47f572665c954259de610bdcbbe8377f2a6ee9350c";

#[cfg(all(target_os = "windows", target_arch = "x86_64"))]
const RELEASE_ASSET: &str = "opencode-windows-x64.zip";
#[cfg(all(target_os = "windows", target_arch = "x86_64"))]
const RELEASE_SHA256: &str = "f0714eb89b2dc8390b75f1a739f7ac6bd1a873b046db6673672dd9d8d939f1c2";

#[cfg(not(any(
    all(target_os = "macos", target_arch = "aarch64"),
    all(target_os = "macos", not(target_arch = "aarch64")),
    all(target_os = "windows", target_arch = "x86_64")
)))]
const RELEASE_ASSET: &str = "";
#[cfg(not(any(
    all(target_os = "macos", target_arch = "aarch64"),
    all(target_os = "macos", not(target_arch = "aarch64")),
    all(target_os = "windows", target_arch = "x86_64")
)))]
const RELEASE_SHA256: &str = "";

const MANAGED_SUPPORTED: bool = !RELEASE_ASSET.is_empty();

fn release_binary(root: &Path, version: &str) -> PathBuf {
    root.join("releases").join(version).join(BINARY)
}

fn managed_binary(root: &Path) -> PathBuf {
    if let Ok(version) = fs::read_to_string(root.join(ACTIVE_MANAGED_VERSION)) {
        if crate::hermes_backend::parse_semver(&version)
            >= crate::hermes_backend::parse_semver(VERSION)
        {
            let active = release_binary(root, &version);
            if active.is_file() {
                return active;
            }
        }
    }
    release_binary(root, VERSION)
}

pub fn root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|p| p.join("opencode"))
        .map_err(|e| e.to_string())
}

pub fn find_executable(app: &tauri::AppHandle) -> Option<PathBuf> {
    use crate::runtime_installations::{Runtime, Selection};
    match crate::runtime_installations::read(app, Runtime::OpenCode) {
        Ok(Some(Selection::Existing { executable })) => {
            if let Some(path) = usable_executable(&executable) {
                return Some(path);
            }
            // Stale cross-platform paths (for example a Windows .exe remembered on
            // macOS) must not block rediscovery of a local OpenCode binary.
        }
        Ok(Some(Selection::Managed)) => {
            return root(app)
                .ok()
                .map(|p| managed_binary(&p))
                .and_then(|p| usable_executable(&p));
        }
        Err(_) => return None,
        Ok(None) => {}
    }
    let managed = root(app)
        .ok()
        .map(|p| managed_binary(&p))
        .and_then(|p| usable_executable(&p));
    if managed.is_some() {
        return managed;
    }
    external_executables().into_iter().next()
}

fn platform_compatible(path: &Path) -> bool {
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or_default();
    if cfg!(windows) {
        name.eq_ignore_ascii_case("opencode.exe") || name.eq_ignore_ascii_case("opencode")
    } else {
        name == "opencode"
    }
}

fn usable_executable(path: &Path) -> Option<PathBuf> {
    if !path.is_file() || !platform_compatible(path) {
        return None;
    }
    let path = fs::canonicalize(path).ok()?;
    installed_version(&path).ok()?;
    // Some published builds exit under SIGKILL as soon as `acp` starts. T3
    // needs a process that stays up for the ACP handshake.
    if !acp_stays_up(&path) {
        return None;
    }
    Some(path)
}

fn acp_stays_up(executable: &Path) -> bool {
    let mut child = match crate::hidden_process::command(executable)
        .arg("acp")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    {
        Ok(child) => child,
        Err(_) => return false,
    };
    std::thread::sleep(Duration::from_millis(400));
    match child.try_wait() {
        Ok(None) => {
            let _ = child.kill();
            let _ = child.wait();
            true
        }
        _ => false,
    }
}

fn external_executables() -> Vec<PathBuf> {
    let mut paths = Vec::new();
    if let Some(path) = std::env::var_os("OPENCODE_BIN") {
        paths.push(PathBuf::from(path));
    }
    if let Some(path) = std::env::var_os("OPENCODE_EXECUTABLE") {
        paths.push(PathBuf::from(path));
    }
    paths.extend(
        ["/opt/homebrew/bin/opencode", "/usr/local/bin/opencode"].map(PathBuf::from),
    );
    if let Some(path) = std::env::var_os("PATH") {
        paths.extend(std::env::split_paths(&path).map(|p| p.join(BINARY)));
    }
    let mut found = Vec::new();
    for path in paths.into_iter().filter_map(|p| usable_executable(&p)) {
        if !found.contains(&path) {
            found.push(path);
        }
    }
    found
}

pub(crate) fn installations(
    app: &tauri::AppHandle,
) -> Result<(Vec<crate::runtime_installations::Selection>, String), String> {
    use crate::runtime_installations::Selection;
    let managed_root = root(app)?;
    let managed_root = fs::canonicalize(&managed_root).unwrap_or(managed_root);
    let mut result: Vec<_> = external_executables()
        .into_iter()
        .map(|executable| Selection::Existing { executable })
        .collect();
    if managed_binary(&managed_root).is_file() {
        result.insert(0, Selection::Managed);
    }
    Ok((result, managed_root.display().to_string()))
}

pub fn installed_version(executable: &Path) -> Result<String, String> {
    let output = crate::hidden_process::command(executable)
        .arg("--version")
        .output()
        .map_err(|_| "OpenCode could not be started for a version check.")?;
    if !output.status.success() {
        return Err("OpenCode returned a non-zero version check.".into());
    }
    parse_version_output(&String::from_utf8_lossy(&output.stdout))
}

/// Releases print either `2.6.7` (macOS) or `opencode v2.6.7` (Windows).
fn parse_version_output(output: &str) -> Result<String, String> {
    output
        .split_whitespace()
        .map(|token| token.trim_start_matches('v'))
        .find(|token| token.chars().next().is_some_and(|c| c.is_ascii_digit()))
        .map(str::to_owned)
        .ok_or_else(|| "OpenCode did not report a version.".to_string())
}

/// Another major version may change the ACP session.
pub(crate) fn works_with_builder(version: &str) -> bool {
    let parse = crate::hermes_backend::parse_semver;
    match (parse(version), parse(MINIMUM), parse(VERSION)) {
        (Some(found), Some(minimum), Some(pinned)) => found >= minimum && found[0] == pinned[0],
        _ => false,
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub installed: bool,
    pub managed: bool,
    pub version: Option<String>,
    pub acp_ready: bool,
}

pub fn status(app: &tauri::AppHandle) -> Status {
    let Some(executable) = find_executable(app) else {
        return Status {
            installed: false,
            managed: false,
            version: None,
            acp_ready: false,
        };
    };
    let managed = root(app).ok().is_some_and(|managed_root| {
        let canonical = fs::canonicalize(&managed_root).unwrap_or(managed_root);
        executable.starts_with(&canonical)
    });
    let version = installed_version(&executable).ok();
    let acp_ready = version.as_deref().is_some_and(works_with_builder);
    Status {
        installed: true,
        managed,
        version,
        acp_ready,
    }
}

static INSTALL_OWNER: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();

pub async fn install(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let _owner = INSTALL_OWNER
        .get_or_init(|| tokio::sync::Mutex::new(()))
        .lock()
        .await;
    use crate::runtime_installations::{Runtime, Selection};
    if let Some(path) = find_executable(app) {
        remember(app, &path)?;
        return Ok(path);
    }
    if matches!(
        crate::runtime_installations::read(app, Runtime::OpenCode)?,
        Some(Selection::Existing { .. })
    ) {
        return Err(
            "Your selected OpenCode installation is unavailable. Restore it or choose another installation in Settings.".into(),
        );
    }
    if !MANAGED_SUPPORTED {
        return Err(
            "Automatic OpenCode setup is available on macOS and 64-bit Windows. Install OpenCode yourself or choose an existing installation.".into(),
        );
    }
    let executable = install_pinned_release(
        &root(app)?,
        VERSION,
        RELEASE_SHA256,
        &|completed, total| {
            let _ = app.emit(
                "assistant://component-download",
                serde_json::json!({"component":"OpenCode","total":total,"completed":completed}),
            );
        },
    )
    .await?;
    remember(app, &executable)?;
    Ok(executable)
}

async fn install_pinned_release(
    root: &Path,
    version: &str,
    checksum: &str,
    progress: &(dyn Fn(u64, Option<u64>) + Send + Sync),
) -> Result<PathBuf, String> {
    let installed = release_binary(root, version);
    if installed.is_file() {
        return Ok(installed);
    }
    fs::create_dir_all(root).map_err(|e| e.to_string())?;
    if fs2::available_space(root).map_err(|e| e.to_string())? < 512 * 1024 * 1024 {
        return Err("Free at least 512 MB of storage to install OpenCode, then retry.".into());
    }
    let archive = root.join(format!("{version}-{RELEASE_ASSET}.part"));
    let url = format!("https://github.com/anomalyco/opencode/releases/download/v{version}/{RELEASE_ASSET}");
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(1800))
        .build()
        .map_err(|e| e.to_string())?;
    crate::runtime_download::fetch(
        &client,
        &archive,
        &url,
        Some(checksum),
        512 * 1024 * 1024,
        progress,
    )
    .await?;
    let stage = tempfile::Builder::new()
        .prefix("opencode-stage-")
        .tempdir_in(root)
        .map_err(|e| e.to_string())?;
    let stage_path = stage.path().to_owned();
    let archive_copy = archive.clone();
    tauri::async_runtime::spawn_blocking(move || unpack_zip(&archive_copy, &stage_path))
        .await
        .map_err(|e| e.to_string())??;
    let binary = stage.path().join(BINARY);
    if !binary.is_file() {
        return Err("The OpenCode archive did not contain the expected binary.".into());
    }
    if installed_version(&binary)? != version {
        return Err("The downloaded OpenCode runtime failed its version check. Retry setup.".into());
    }
    let destination = root.join("releases").join(version);
    fs::create_dir_all(destination.parent().unwrap()).map_err(|e| e.to_string())?;
    fs::rename(stage.path(), &destination).map_err(|e| e.to_string())?;
    let _ = fs::remove_file(&archive);
    fs::write(root.join(ACTIVE_MANAGED_VERSION), version).map_err(|e| e.to_string())?;
    Ok(destination.join(BINARY))
}

fn unpack_zip(archive: &Path, stage: &Path) -> Result<(), String> {
    if cfg!(windows) {
        let tar = PathBuf::from(std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into()))
            .join("System32")
            .join("tar.exe");
        let status = crate::hidden_process::command(tar)
            .arg("-xf")
            .arg(archive)
            .arg("-C")
            .arg(stage)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map_err(|_| "The OpenCode archive could not be unpacked.")?;
        if !status.success() {
            return Err("The OpenCode archive could not be unpacked. Retry setup.".into());
        }
        return Ok(());
    }
    let status = crate::hidden_process::command("unzip")
        .arg("-q")
        .arg(archive)
        .arg("-d")
        .arg(stage)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map_err(|_| "The OpenCode archive could not be unpacked.")?;
    if !status.success() {
        return Err("The OpenCode archive could not be unpacked. Retry setup.".into());
    }
    Ok(())
}

fn remember(app: &tauri::AppHandle, executable: &Path) -> Result<(), String> {
    use crate::runtime_installations::{Runtime, Selection};
    let executable = fs::canonicalize(executable).map_err(|e| e.to_string())?;
    let managed_root = root(app)?;
    let managed_root = fs::canonicalize(&managed_root).unwrap_or(managed_root);
    let managed = managed_binary(&managed_root);
    let selection = if fs::canonicalize(&managed).ok().as_ref() == Some(&executable) {
        Selection::Managed
    } else if executable.starts_with(&managed_root) {
        Selection::Managed
    } else {
        Selection::Existing {
            executable,
        }
    };
    crate::runtime_installations::remember(app, Runtime::OpenCode, &selection)
}

pub(crate) async fn stage_managed_update(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use crate::runtime_installations::{Runtime, Selection};
    if !MANAGED_SUPPORTED {
        return Err("Managed OpenCode updates are unavailable on this platform.".into());
    }
    let _owner = INSTALL_OWNER
        .get_or_init(|| tokio::sync::Mutex::new(()))
        .lock()
        .await;
    if crate::runtime_installations::read(app, Runtime::OpenCode)? != Some(Selection::Managed) {
        return Err("OpenCode uses an existing installation. Update it outside Avatar.".into());
    }
    install_pinned_release(
        &root(app)?,
        VERSION,
        RELEASE_SHA256,
        &|completed, total| {
            let _ = app.emit(
                "assistant://component-download",
                serde_json::json!({"component":"OpenCode","total":total,"completed":completed}),
            );
        },
    )
    .await
}

pub(crate) fn activate_managed_update(app: &tauri::AppHandle, executable: &Path) -> Result<String, String> {
    use crate::runtime_installations::{Runtime, Selection};
    if crate::runtime_installations::read(app, Runtime::OpenCode)? != Some(Selection::Managed) {
        return Err("The selected OpenCode installation changed.".into());
    }
    if !executable.is_file() {
        return Err("The staged OpenCode binary is missing.".into());
    }
    if installed_version(executable)? != VERSION {
        return Err("The staged OpenCode binary does not match the pinned release.".into());
    }
    remember(app, executable)?;
    Ok(format!("OpenCode {VERSION} is ready."))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pinned_release_constants_match_known_zip_names() {
        if MANAGED_SUPPORTED {
            assert!(RELEASE_ASSET.starts_with("opencode-"));
            assert_eq!(RELEASE_SHA256.len(), 64);
        }
    }

    #[test]
    fn platform_compatible_rejects_cross_os_binary_names() {
        if cfg!(windows) {
            assert!(platform_compatible(Path::new(r"C:\tools\opencode.exe")));
            assert!(platform_compatible(Path::new(r"C:\tools\opencode")));
        } else {
            assert!(platform_compatible(Path::new("/opt/homebrew/bin/opencode")));
            assert!(!platform_compatible(Path::new(
                "/opt/homebrew/bin/opencode.exe"
            )));
            assert!(!platform_compatible(Path::new(
                "/Users/me/.local/share/t3-remote-ollama/opencode/node_modules/@opencode/cli/bin/opencode.exe"
            )));
        }
    }

    #[test]
    fn version_output_accepts_bare_and_prefixed_forms() {
        for out in ["2.6.7\n", "opencode v2.6.7\r\n", "v2.6.7"] {
            assert_eq!(parse_version_output(out).unwrap(), "2.6.7");
        }
        assert!(parse_version_output("  \n").is_err());
        assert!(parse_version_output("opencode").is_err());
    }

    #[test]
    fn builder_uses_the_pin_and_earlier_releases_that_still_work() {
        for version in [VERSION, MINIMUM, "2.4.0"] { assert!(works_with_builder(version), "{version}"); }
        for version in ["2.2.6", "1.19.6", "3.0.0", "", "nightly"] { assert!(!works_with_builder(version), "{version}"); }
    }
}