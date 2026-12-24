//! Account-scoped replica journal. Hermes owns materialization; SQLite owns CAS/durability.
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::Path;
use tauri::Manager;

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    Read { account_id: String },
    Commit { account_id: String, expected_revision: u64, state: Value },
    Capture,
    Apply { values: Value, removals: Value },
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Stored { revision: u64, state: Value }
fn open(dir: &Path) -> Result<Connection, String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let path = dir.join("assistant-device-state.sqlite3");
    let connection = Connection::open(&path).map_err(|e| e.to_string())?;
    #[cfg(unix)] {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).map_err(|e| e.to_string())?;
    }
    connection.busy_timeout(std::time::Duration::from_secs(5)).map_err(|e| e.to_string())?;
    connection.execute_batch("PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS replicas(account TEXT PRIMARY KEY, revision INTEGER NOT NULL, state TEXT NOT NULL);").map_err(|e| e.to_string())?;
    Ok(connection)
}
fn read(db: &Connection, account: &str) -> Result<Stored, String> {
    let row: Option<(u64, String)> = db.query_row("SELECT revision,state FROM replicas WHERE account=?1", [account], |r| Ok((r.get(0)?,r.get(1)?))).optional().map_err(|e| e.to_string())?;
    match row {
        Some((revision, json)) => Ok(Stored { revision, state: serde_json::from_str(&json).map_err(|e| e.to_string())? }),
        None => Ok(Stored { revision: 0, state: serde_json::json!({"version":1,"accountId":account,"entries":[],"authority":null}) }),
    }
}
fn commit(db: &mut Connection, account: &str, revision: u64, state: Value) -> Result<Stored, String> {
    if account.is_empty() || account.len() > 128 || state["accountId"].as_str() != Some(account) || state["version"] != 1 { return Err("Replica account mismatch.".into()); }
    let text = serde_json::to_string(&state).map_err(|e| e.to_string())?;
    if text.len() > 700*1024 { return Err("Replica budget exceeded; original retained.".into()); }
    let tx = db.transaction().map_err(|e| e.to_string())?;
    let old = read(&tx, account)?;
    if old.revision != revision { return Err("Replica revision changed; reconcile again.".into()); }
    let entries = state["entries"].as_array().ok_or("Invalid replica history.")?;
    // Even a stale frontend cannot drop an already committed immutable observation.
    for old_entry in old.state["entries"].as_array().ok_or("Invalid stored replica.")? {
        if !entries.iter().any(|entry| entry == old_entry) { return Err("Replica commit would drop or rewrite memory history.".into()); }
    }
    tx.execute("INSERT INTO replicas(account,revision,state) VALUES(?1,?2,?3) ON CONFLICT(account) DO UPDATE SET revision=excluded.revision,state=excluded.state",params![account,revision+1,text]).map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(Stored { revision: revision+1, state })
}
#[tauri::command]
pub async fn assistant_desktop_device_state(app: tauri::AppHandle, request: Request) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || match request {
        Request::Read { account_id } => serde_json::to_value(read(&open(&app.path().app_local_data_dir().map_err(|e|e.to_string())?)?, &account_id)?).map_err(|e|e.to_string()),
        Request::Commit { account_id, expected_revision, state } => serde_json::to_value(commit(&mut open(&app.path().app_local_data_dir().map_err(|e|e.to_string())?)?, &account_id, expected_revision, state)?).map_err(|e|e.to_string()),
        Request::Capture => crate::hermes_backend::device_state_control(&app, serde_json::json!({"kind":"capture"})),
        Request::Apply { values, removals } => crate::hermes_backend::device_state_control(&app, serde_json::json!({"kind":"apply","values":values,"removals":removals})),
    }).await.map_err(|e|e.to_string())?
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocalHardwareInfo {
    pub ram_bytes: Option<u64>,
    pub vram_bytes: Option<u64>,
    pub gpu: Option<String>,
    pub memory_kind: Option<String>,
    pub arch: String,
    /// Facts engine support depends on: macOS version, Windows build, or Linux release.
    pub os_version: Option<String>,
    /// NVIDIA driver and CUDA version, when `nvidia-smi` reports them.
    pub gpu_driver: Option<String>,
}

/// Reads the driver and CUDA versions from the `nvidia-smi` banner. Newer
/// drivers label them "KMD Version" and "CUDA UMD Version".
fn parse_nvidia_smi_banner(stdout: &str) -> Option<String> {
    let after = |labels: &[&str]| {
        labels.iter().find_map(|label| {
            let rest = stdout.split(label).nth(1)?;
            let value: String = rest
                .trim_start()
                .chars()
                .take_while(|c| c.is_ascii_digit() || *c == '.')
                .collect();
            (!value.is_empty()).then_some(value)
        })
    };
    match (
        after(&["Driver Version:", "KMD Version:"]),
        after(&["CUDA Version:", "CUDA UMD Version:"]),
    ) {
        (Some(driver), Some(cuda)) => Some(format!("NVIDIA driver {driver}, CUDA {cuda}")),
        (Some(driver), None) => Some(format!("NVIDIA driver {driver}")),
        _ => None,
    }
}

/// `Microsoft Windows [Version 10.0.26300.1234]` from `cmd /C ver`.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn parse_windows_ver(stdout: &str) -> Option<String> {
    let version = stdout.split("Version").nth(1)?.trim_start();
    let version: String = version
        .chars()
        .take_while(|c| c.is_ascii_digit() || *c == '.')
        .collect();
    (version.matches('.').count() >= 2).then(|| format!("Windows {version}"))
}

fn probe_os_version() -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        let out = crate::hidden_process::command("/usr/bin/sw_vers")
            .arg("-productVersion")
            .output()
            .ok()
            .filter(|o| o.status.success())?;
        let version = String::from_utf8_lossy(&out.stdout).trim().to_owned();
        return (!version.is_empty()).then(|| format!("macOS {version}"));
    }
    #[cfg(target_os = "windows")]
    {
        let out = crate::hidden_process::command("cmd")
            .args(["/C", "ver"])
            .output()
            .ok()
            .filter(|o| o.status.success())?;
        return parse_windows_ver(&String::from_utf8_lossy(&out.stdout));
    }
    #[cfg(target_os = "linux")]
    {
        let text = std::fs::read_to_string("/etc/os-release").ok()?;
        return text
            .lines()
            .find_map(|line| line.strip_prefix("PRETTY_NAME="))
            .map(|name| name.trim_matches('"').chars().take(64).collect());
    }
    #[allow(unreachable_code)]
    None
}

fn probe_nvidia_driver() -> Option<String> {
    let out = crate::hidden_process::command("nvidia-smi").output().ok()?;
    if !out.status.success() {
        return None;
    }
    parse_nvidia_smi_banner(&String::from_utf8_lossy(&out.stdout))
}

/// Host facts the replicated runtime snapshot carries beyond `probe_local_hardware`.
#[tauri::command]
pub async fn assistant_desktop_host_facts() -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let hardware = probe_local_hardware();
        serde_json::json!({
            "gpu": hardware.gpu,
            "osVersion": hardware.os_version,
            "gpuDriver": hardware.gpu_driver,
        })
    })
    .await
    .map_err(|e| e.to_string())
}

fn parse_nvidia_smi_gpus(stdout: &str) -> Option<(String, Option<u64>)> {
    let mut gpus: Vec<(String, Option<u64>)> = Vec::new();
    for line in stdout.lines() {
        let Some((name, memory)) = line.split_once(',') else {
            continue;
        };
        let name = name.trim();
        if name.is_empty() {
            continue;
        }
        let vram_bytes = memory
            .trim()
            .parse::<u64>()
            .ok()
            .filter(|mib| *mib > 0)
            .and_then(|mib| mib.checked_mul(1024 * 1024));
        gpus.push((name.chars().take(160).collect(), vram_bytes));
    }
    if gpus.is_empty() {
        return None;
    }
    let total_vram = if gpus.iter().all(|(_, vram)| vram.is_some()) {
        gpus.iter()
            .try_fold(0_u64, |acc, (_, vram)| acc.checked_add(vram.unwrap_or(0)))
    } else {
        gpus.first().and_then(|(_, vram)| *vram)
    };
    let label = if gpus.len() == 1 {
        gpus[0].0.clone()
    } else if gpus.iter().all(|(name, _)| name == &gpus[0].0) {
        format!("{}x {}", gpus.len(), gpus[0].0)
            .chars()
            .take(160)
            .collect()
    } else {
        gpus.iter()
            .map(|(name, _)| name.as_str())
            .collect::<Vec<_>>()
            .join(" + ")
            .chars()
            .take(160)
            .collect()
    };
    Some((label, total_vram))
}

/// The NVIDIA card's name and size. Neither changes while the app runs, so it is asked until it answers once.
fn nvidia_card() -> Option<(String, Option<u64>)> {
    static CARD: std::sync::Mutex<Option<(String, Option<u64>)>> = std::sync::Mutex::new(None);
    let mut card = CARD.lock().unwrap_or_else(|e| e.into_inner());
    if card.is_none() {
        *card = crate::hidden_process::command("nvidia-smi")
            .args(["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"])
            .output().ok().filter(|out| out.status.success())
            .and_then(|out| parse_nvidia_smi_gpus(&String::from_utf8_lossy(&out.stdout)));
    }
    card.clone()
}

/// Everything `probe_local_hardware` reports except the OS and driver versions.
/// Cheap enough to run on every model route.
pub(crate) fn probe_memory_hardware() -> LocalHardwareInfo {
    let ram_bytes = crate::llm_backend::system_memory_bytes();
    let arch = std::env::consts::ARCH.to_string();
    let mut gpu: Option<String> = None;
    let mut vram_bytes: Option<u64> = None;
    let mut memory_kind: Option<String> = None;

    if let Some((name, vram)) = nvidia_card() {
        gpu = Some(name);
        vram_bytes = vram;
        memory_kind = Some("dedicated".into());
    }

    #[cfg(target_os = "macos")]
    if gpu.is_none() && std::env::consts::ARCH == "aarch64" {
        let brand = crate::hidden_process::command("/usr/sbin/sysctl")
            .args(["-n", "machdep.cpu.brand_string"])
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "Apple Silicon".into());
        gpu = Some(brand.chars().take(160).collect());
        memory_kind = Some("unified".into());
    }

    #[cfg(target_os = "windows")]
    if gpu.is_none() {
        let script = "(Get-CimInstance Win32_VideoController | Select-Object -First 1).Name";
        if let Ok(out) = crate::hidden_process::command("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", script])
            .output()
        {
            if out.status.success() {
                let name = String::from_utf8_lossy(&out.stdout).trim().to_owned();
                if !name.is_empty() {
                    gpu = Some(name.chars().take(160).collect());
                }
            }
        }
    }

    if memory_kind.is_none() {
        memory_kind = Some("host".into());
    }

    LocalHardwareInfo {
        ram_bytes,
        vram_bytes,
        gpu,
        memory_kind,
        arch,
        os_version: None,
        gpu_driver: None,
    }
}

pub(crate) fn probe_local_hardware() -> LocalHardwareInfo {
    let mut hardware = probe_memory_hardware();
    hardware.os_version = probe_os_version();
    if hardware.memory_kind.as_deref() == Some("dedicated") {
        hardware.gpu_driver = probe_nvidia_driver();
    }
    hardware
}

#[tauri::command]
pub async fn assistant_desktop_device_capabilities(app: tauri::AppHandle) -> Result<Value, String> {
    let mut value = tauri::async_runtime::spawn_blocking(move || {
        let ready = crate::hermes_backend::status(&app).status == "ready";
        let mut value = serde_json::json!({"version":1,"os":if cfg!(target_os="macos") {"darwin"} else if cfg!(target_os="windows") {"win32"} else if cfg!(target_os="linux") {"linux"} else {"unknown"},"arch":std::env::consts::ARCH,"cpu":"unknown","cpuThreads":std::thread::available_parallelism().map(|n|n.get()).unwrap_or(0),"ramGiB":0,"gpu":"unknown","vramClass":"unknown","power":"unknown","alwaysOn":false,"localModelReady":false,"hermesReady":ready});
        #[cfg(target_os="macos")] {
            fn output(program: &str, args: &[&str]) -> String { crate::hidden_process::command(program).args(args).output().ok().filter(|o|o.status.success()).map(|o|String::from_utf8_lossy(&o.stdout).trim().to_owned()).unwrap_or_default() }
            value["cpu"] = output("/usr/sbin/sysctl", &["-n","machdep.cpu.brand_string"]).chars().take(128).collect::<String>().into();
            value["ramGiB"] = serde_json::json!(output("/usr/sbin/sysctl", &["-n","hw.memsize"]).parse::<u64>().unwrap_or(0) / (1024*1024*1024));
            let power = output("/usr/bin/pmset", &["-g","batt"]);
            value["power"] = if power.contains("AC Power") { "ac" } else if power.contains("Battery Power") { "battery" } else { "unknown" }.into();
            value["alwaysOn"] = (!power.contains("InternalBattery") && power.contains("AC Power")).into();
            if std::env::consts::ARCH == "aarch64" { value["gpu"] = value["cpu"].clone(); value["vramClass"] = "shared".into(); }
        }
        #[cfg(target_os="windows")] {
            let script = "$c=Get-CimInstance Win32_Processor | Select-Object -First 1; $m=Get-CimInstance Win32_ComputerSystem; $g=Get-CimInstance Win32_VideoController | Select-Object -First 1; $b=Get-CimInstance Win32_Battery; @{cpu=$c.Name;ramGiB=[math]::Floor($m.TotalPhysicalMemory/1GB);gpu=$g.Name;power=$(if(!$b){'ac'}elseif($b.BatteryStatus -eq 2){'ac'}else{'battery'});alwaysOn=(!$b)} | ConvertTo-Json -Compress";
            if let Ok(out) = crate::hidden_process::command("powershell.exe").args(["-NoProfile","-NonInteractive","-Command",script]).output() {
                if let Ok(observed) = serde_json::from_slice::<Value>(&out.stdout) { for field in ["cpu","ramGiB","gpu","power","alwaysOn"] { if !observed[field].is_null() { value[field] = observed[field].clone(); } } }
            }
        }
        // NVIDIA's driver reports actual VRAM, avoiding Win32's 32-bit AdapterRAM wrap.
        if let Ok(out) = crate::hidden_process::command("nvidia-smi").args(["--query-gpu=name,memory.total","--format=csv,noheader,nounits"]).output() {
            if out.status.success() { if let Some((gpu, memory)) = String::from_utf8_lossy(&out.stdout).lines().next().and_then(|line|line.split_once(',')) {
                value["gpu"] = gpu.trim().chars().take(128).collect::<String>().into();
                value["vramClass"] = match memory.trim().parse::<u64>().unwrap_or(0) { 24576.. => "24plus",16384.. => "16to23",8192.. => "8to15",1.. => "under8",_=>"unknown" }.into();
            } }
        }
        value
    }).await.map_err(|e|e.to_string())?;
    if let Ok(client) = reqwest::Client::builder().timeout(std::time::Duration::from_millis(500)).build() {
        if let Ok(response) = client.get("http://127.0.0.1:11434/api/tags").send().await {
            if let Ok(tags) = response.json::<Value>().await { value["localModelReady"] = tags["models"].as_array().is_some_and(|a|!a.is_empty()).into(); }
        }
    }
    Ok(value)
}

#[cfg(test)] mod tests {
    use super::*;
    #[test] fn replica_cas_retains_history_and_account() {
        let dir = tempfile::tempdir().unwrap(); let mut db = open(dir.path()).unwrap();
        let mut state = read(&db,"a").unwrap().state;
        state["entries"] = serde_json::json!([{"entryId":"one","value":"retained"}]);
        commit(&mut db,"a",0,state.clone()).unwrap();
        assert!(commit(&mut db,"a",0,state.clone()).is_err());
        assert!(commit(&mut db,"b",0,state.clone()).is_err());
        state["entries"] = serde_json::json!([]);
        assert!(commit(&mut db,"a",1,state).is_err());
        drop(db); assert_eq!(read(&open(dir.path()).unwrap(),"a").unwrap().state["entries"][0]["value"],"retained");
    }

    #[test] fn parses_driver_cuda_and_windows_build_facts() {
        let banner = "| NVIDIA-SMI 580.97                 Driver Version: 580.97         CUDA Version: 13.0     |";
        assert_eq!(parse_nvidia_smi_banner(banner).as_deref(), Some("NVIDIA driver 580.97, CUDA 13.0"));
        assert_eq!(parse_nvidia_smi_banner("Driver Version: 535.1").as_deref(), Some("NVIDIA driver 535.1"));
        let newer = "| NVIDIA-SMI 621.24                 KMD Version: 621.24        CUDA UMD Version: 13.5     |";
        assert_eq!(parse_nvidia_smi_banner(newer).as_deref(), Some("NVIDIA driver 621.24, CUDA 13.5"));
        assert_eq!(parse_nvidia_smi_banner("failed"), None);
        assert_eq!(parse_windows_ver("\r\nMicrosoft Windows [Version 10.0.26300.1234]\r\n").as_deref(), Some("Windows 10.0.26300.1234"));
        assert_eq!(parse_windows_ver("Linux"), None);
    }

    #[test] fn parses_single_and_multi_gpu_nvidia_smi_output() {
        assert_eq!(
            parse_nvidia_smi_gpus("NVIDIA GeForce RTX 4090, 24564\n"),
            Some(("NVIDIA GeForce RTX 4090".into(), Some(24564 * 1024 * 1024)))
        );
        assert_eq!(
            parse_nvidia_smi_gpus("NVIDIA GeForce RTX 4090, 24564\nNVIDIA GeForce RTX 4090, 24564\n"),
            Some(("2x NVIDIA GeForce RTX 4090".into(), Some(49128 * 1024 * 1024)))
        );
        assert_eq!(parse_nvidia_smi_gpus(""), None);
    }
}
