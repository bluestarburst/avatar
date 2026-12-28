//! Per-computer cap on the GPU (or unified) memory local models may use.
//!
//! The cap is a percentage of total GPU memory, 25–95, default 75, so the
//! OS, desktop apps, voice and other tasks always keep some of it. Fit checks
//! read it from the device runtime snapshot. Avatar-managed Ollama receives it
//! as `OLLAMA_GPU_OVERHEAD` (the bytes it must leave free) when it starts.
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU8, Ordering},
};
use tauri::Manager;

pub(crate) const SETTINGS_FILE: &str = "vram-budget.json";
pub(crate) const DEFAULT_MAX_VRAM_PERCENT: u8 = 75;
pub(crate) const MIN_MAX_VRAM_PERCENT: u8 = 25;
pub(crate) const MAX_MAX_VRAM_PERCENT: u8 = 95;
const MIB: u64 = 1 << 20;
static UPDATE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
/// The cap the managed Ollama server was last started with by this app run. 0 is unknown.
static SERVED_PERCENT: AtomicU8 = AtomicU8::new(0);

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Preference {
    max_vram_percent: u8,
}

/// What the settings page and `config read` show for this computer.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VramBudget {
    pub max_vram_percent: u8,
    /// GPU memory: dedicated VRAM, or system memory on a unified-memory computer.
    pub total_bytes: Option<u64>,
    pub memory_kind: Option<String>,
    pub vram_budget_bytes: Option<u64>,
    pub reserved_bytes: Option<u64>,
    /// `OLLAMA_GPU_OVERHEAD` for an Ollama server started outside Avatar.
    pub ollama_gpu_overhead: Option<String>,
    /// Avatar starts and owns the local Ollama server, so it applies the cap itself.
    pub managed_ollama: bool,
    /// The running managed server was started with the current cap.
    pub managed_server_applied: bool,
}

pub(crate) fn valid_percent(percent: u8) -> Result<u8, String> {
    if (MIN_MAX_VRAM_PERCENT..=MAX_MAX_VRAM_PERCENT).contains(&percent) {
        Ok(percent)
    } else {
        Err(format!(
            "Max GPU memory must be between {MIN_MAX_VRAM_PERCENT}% and {MAX_MAX_VRAM_PERCENT}%."
        ))
    }
}

/// GPU memory local models may use: `floor(total * percent / 100)`, as in `dualLocalFit.ts`.
pub(crate) fn budget_bytes(total_bytes: u64, percent: u8) -> u64 {
    total_bytes / 100 * u64::from(percent) + total_bytes % 100 * u64::from(percent) / 100
}

/// Bytes left free for other apps.
pub(crate) fn reserved_bytes(total_bytes: u64, percent: u8) -> u64 {
    total_bytes - budget_bytes(total_bytes, percent)
}

pub(crate) fn fit_target_mib(reserved: u64) -> u64 {
    reserved / MIB
}

/// Environment for `ollama serve`. Empty when GPU memory is unknown.
pub(crate) fn ollama_env(total_bytes: Option<u64>, percent: u8) -> Vec<(&'static str, String)> {
    let Some(total) = total_bytes.filter(|total| *total > 0) else {
        return Vec::new();
    };
    let reserved = reserved_bytes(total, percent);
    if reserved == 0 {
        return Vec::new();
    }
    vec![
        ("OLLAMA_GPU_OVERHEAD", reserved.to_string()),
        ("LLAMA_ARG_FIT", "on".into()),
        ("LLAMA_ARG_FIT_TARGET", fit_target_mib(reserved).to_string()),
    ]
}

pub(crate) fn settings_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let directory = match crate::hermes_backend::e2e_real_hermes_root() {
        Some(root) => root,
        None => app.path().app_data_dir().map_err(|error| error.to_string())?,
    };
    Ok(directory.join(SETTINGS_FILE))
}

/// This computer's cap.
pub(crate) fn percent(app: &tauri::AppHandle) -> u8 {
    settings_path(app).map_or(DEFAULT_MAX_VRAM_PERCENT, |path| read_percent(&path))
}

/// The saved cap, or the default when the file is missing or invalid.
pub(crate) fn read_percent(path: &Path) -> u8 {
    fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Preference>(&bytes).ok())
        .and_then(|preference| valid_percent(preference.max_vram_percent).ok())
        .unwrap_or(DEFAULT_MAX_VRAM_PERCENT)
}

fn save(path: &Path, percent: u8) -> Result<(), String> {
    let directory = path.parent().ok_or("The settings directory is unavailable.")?;
    fs::create_dir_all(directory).map_err(|error| error.to_string())?;
    let mut temporary = tempfile::NamedTempFile::new_in(directory).map_err(|error| error.to_string())?;
    temporary
        .write_all(
            &serde_json::to_vec(&Preference { max_vram_percent: percent })
                .map_err(|error| error.to_string())?,
        )
        .map_err(|error| error.to_string())?;
    temporary.persist(path).map_err(|error| error.to_string())?;
    Ok(())
}

/// GPU memory size and kind. Unified memory counts system RAM.
pub(crate) fn gpu_memory(hardware: &crate::device_state::LocalHardwareInfo) -> (Option<u64>, Option<String>) {
    match hardware.memory_kind.as_deref() {
        Some("dedicated") => (hardware.vram_bytes, hardware.memory_kind.clone()),
        Some("unified") => (hardware.ram_bytes, hardware.memory_kind.clone()),
        _ => (None, hardware.memory_kind.clone()),
    }
}

pub(crate) fn describe(
    percent: u8,
    hardware: &crate::device_state::LocalHardwareInfo,
    managed_ollama: bool,
    served_percent: Option<u8>,
) -> VramBudget {
    let (total_bytes, memory_kind) = gpu_memory(hardware);
    let reserved = total_bytes.map(|total| reserved_bytes(total, percent));
    VramBudget {
        max_vram_percent: percent,
        total_bytes,
        memory_kind,
        vram_budget_bytes: total_bytes.map(|total| budget_bytes(total, percent)),
        reserved_bytes: reserved,
        ollama_gpu_overhead: reserved.filter(|bytes| *bytes > 0).map(|bytes| bytes.to_string()),
        managed_ollama,
        managed_server_applied: managed_ollama && served_percent == Some(percent),
    }
}

/// The cap and environment Avatar passes when it starts managed `ollama serve`.
pub(crate) async fn serve_env(app: &tauri::AppHandle) -> Vec<(&'static str, String)> {
    let percent = settings_path(app).map(|path| read_percent(&path)).unwrap_or(DEFAULT_MAX_VRAM_PERCENT);
    let hardware = tauri::async_runtime::spawn_blocking(crate::device_state::probe_memory_hardware)
        .await
        .unwrap_or_default();
    SERVED_PERCENT.store(percent, Ordering::SeqCst);
    ollama_env(gpu_memory(&hardware).0, percent)
}

/// The GPU memory budget a model must carry itself, because the Ollama server
/// serving it was not started with this cap (an Ollama launched outside Avatar,
/// or a managed one still running with an older cap). `None` when the server
/// enforces the cap or the GPU memory is unknown.
pub(crate) async fn per_model_budget_bytes(app: &tauri::AppHandle) -> Option<u64> {
    let budget = setting(app, None).await.ok()?;
    if budget.managed_server_applied {
        return None;
    }
    budget.vram_budget_bytes
}

fn managed_ollama(app: &tauri::AppHandle) -> bool {
    crate::managed_ollama::local_endpoint(&crate::llm_backend::ollama_endpoint()).unwrap_or(false)
        && crate::runtime_installations::read(app, crate::runtime_installations::Runtime::Ollama)
            .ok()
            .flatten()
            == Some(crate::runtime_installations::Selection::Managed)
}

/// Reads the cap, or saves a new one. Strata and Avatar llama.cpp restart with it
/// between requests. A running managed Ollama server keeps the cap it started
/// with until it restarts; fit checks use the new cap at once.
pub(crate) async fn setting(app: &tauri::AppHandle, percent: Option<u8>) -> Result<VramBudget, String> {
    let path = settings_path(app)?;
    let percent = match percent {
        Some(percent) => {
            let percent = valid_percent(percent)?;
            let _update = UPDATE.lock().await;
            save(&path, percent)?;
            crate::strata_engine::revive(app);
            crate::fast_llama::revive(app);
            percent
        }
        None => read_percent(&path),
    };
    let hardware = tauri::async_runtime::spawn_blocking(crate::device_state::probe_memory_hardware)
        .await
        .map_err(|error| error.to_string())?;
    let served = match SERVED_PERCENT.load(Ordering::SeqCst) {
        0 => None,
        value => Some(value),
    };
    Ok(describe(percent, &hardware, managed_ollama(app), served))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::device_state::LocalHardwareInfo;

    const GIB: u64 = 1 << 30;

    #[test]
    fn default_cap_reserves_a_quarter_and_rejects_out_of_range_values() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join(SETTINGS_FILE);
        assert_eq!(read_percent(&path), 75);
        fs::write(&path, br#"{"maxVramPercent":100}"#).unwrap();
        assert_eq!(read_percent(&path), 75);
        save(&path, 60).unwrap();
        assert_eq!(read_percent(&path), 60);
        assert!(valid_percent(24).is_err());
        assert!(valid_percent(96).is_err());
        assert_eq!(valid_percent(95), Ok(95));
    }

    #[test]
    fn ollama_env_leaves_the_reserved_share_free() {
        let env = ollama_env(Some(24 * GIB), 75);
        assert_eq!(
            env,
            vec![
                ("OLLAMA_GPU_OVERHEAD", (6 * GIB).to_string()),
                ("LLAMA_ARG_FIT", "on".into()),
                ("LLAMA_ARG_FIT_TARGET", "6144".into()),
            ]
        );
        assert!(ollama_env(None, 75).is_empty());
        assert_eq!(budget_bytes(24 * GIB, 75), 18 * GIB);
    }

    #[test]
    fn describe_uses_vram_or_unified_memory_and_reports_managed_application() {
        let dedicated = LocalHardwareInfo {
            vram_bytes: Some(24 * GIB),
            ram_bytes: Some(64 * GIB),
            memory_kind: Some("dedicated".into()),
            ..Default::default()
        };
        let budget = describe(75, &dedicated, true, Some(75));
        assert_eq!(budget.total_bytes, Some(24 * GIB));
        assert_eq!(budget.vram_budget_bytes, Some(18 * GIB));
        assert_eq!(budget.ollama_gpu_overhead.as_deref(), Some("6442450944"));
        assert!(budget.managed_server_applied);
        assert!(!describe(60, &dedicated, true, Some(75)).managed_server_applied);
        assert!(!describe(75, &dedicated, false, Some(75)).managed_server_applied);

        let unified = LocalHardwareInfo {
            ram_bytes: Some(36 * GIB),
            memory_kind: Some("unified".into()),
            ..Default::default()
        };
        assert_eq!(describe(75, &unified, false, None).vram_budget_bytes, Some(27 * GIB));
        assert_eq!(describe(75, &LocalHardwareInfo::default(), false, None).total_bytes, None);
    }
}
