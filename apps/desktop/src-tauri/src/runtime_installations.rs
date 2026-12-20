//! Runtime installation selection, independent of Hermes state and model/provider configuration.
use serde::{Deserialize, Serialize};
use std::{fs, io::Write, path::{Path, PathBuf}};
use tauri::Manager;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Runtime { Ollama, Hermes, OpenCode }
impl Runtime {
    fn name(self) -> &'static str {
        match self {
            Self::Ollama => "ollama",
            Self::Hermes => "hermes",
            Self::OpenCode => "opencode",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(tag = "ownership", rename_all = "lowercase")]
pub enum Selection {
    Managed,
    Existing { executable: PathBuf },
}

#[derive(Deserialize, Serialize)]
struct Record { version: u32, selection: Selection }

pub fn directory(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    // A real-Hermes native E2E host keeps its runtime choice beside its Hermes root.
    if let Some(root) = crate::hermes_backend::e2e_real_hermes_root() {
        return Ok(root.join("runtime-installations"));
    }
    app.path().app_data_dir().map(|p| p.join("runtime-installations")).map_err(|e| e.to_string())
}
pub fn read(app: &tauri::AppHandle, runtime: Runtime) -> Result<Option<Selection>, String> {
    read_at(&directory(app)?, runtime)
}
pub(crate) fn read_at(directory: &Path, runtime: Runtime) -> Result<Option<Selection>, String> {
    let path = directory.join(format!("{}.json", runtime.name()));
    match fs::read(path) {
        Ok(bytes) => {
            let record: Record = serde_json::from_slice(&bytes).map_err(|_| "The saved runtime selection is unreadable. Choose an installation in Settings to repair it.")?;
            if record.version != 1 { return Err("This runtime selection requires a newer Avatar version.".into()); }
            if let Selection::Existing { executable } = &record.selection {
                if !executable.is_absolute() { return Err("The saved runtime installation path is invalid.".into()); }
            }
            Ok(Some(record.selection))
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}
pub fn write(app: &tauri::AppHandle, runtime: Runtime, selection: &Selection) -> Result<(), String> {
    write_at(&directory(app)?, runtime, selection, false)
}
/// Initial discovery is committed only after verification. Later discoveries cannot replace it.
pub fn remember(app: &tauri::AppHandle, runtime: Runtime, selection: &Selection) -> Result<(), String> {
    write_at(&directory(app)?, runtime, selection, true)
}
fn write_at(directory: &Path, runtime: Runtime, selection: &Selection, only_if_absent: bool) -> Result<(), String> {
    fs::create_dir_all(directory).map_err(|e| e.to_string())?;
    let lock = fs::OpenOptions::new().create(true).truncate(false).read(true).write(true)
        .open(directory.join(format!("{}.lock", runtime.name()))).map_err(|e| e.to_string())?;
    fs2::FileExt::lock_exclusive(&lock).map_err(|e| e.to_string())?;
    if only_if_absent && read_at(directory, runtime)?.is_some() { return Ok(()); }
    let mut temporary = tempfile::NamedTempFile::new_in(directory).map_err(|e| e.to_string())?;
    #[cfg(unix)] {
        use std::os::unix::fs::PermissionsExt;
        temporary.as_file().set_permissions(fs::Permissions::from_mode(0o600)).map_err(|e| e.to_string())?;
    }
    temporary.write_all(&serde_json::to_vec_pretty(&Record { version: 1, selection: selection.clone() }).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    temporary.as_file().sync_all().map_err(|e| e.to_string())?;
    temporary.persist(directory.join(format!("{}.json", runtime.name()))).map_err(|e| e.to_string())?;
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Installation {
    pub runtime: Runtime,
    pub selected: Option<Selection>,
    pub candidates: Vec<Selection>,
    pub data_home: String,
}
pub fn inventory(app: &tauri::AppHandle) -> Result<Vec<Installation>, String> {
    let mut result = Vec::new();
    for runtime in [Runtime::Ollama, Runtime::Hermes, Runtime::OpenCode] {
        let selected = read(app, runtime)?;
        let (mut candidates, data_home) = match runtime {
            Runtime::Ollama => crate::managed_ollama::installations(app)?,
            Runtime::Hermes => crate::hermes_backend::installations(app)?,
            Runtime::OpenCode => crate::managed_opencode::installations(app)?,
        };
        if let Some(selection) = selected.as_ref().filter(|s| !candidates.contains(s)) { candidates.push(selection.clone()); }
        result.push(Installation {runtime, selected, candidates, data_home});
    }
    Ok(result)
}

pub async fn select(app: tauri::AppHandle, runtime: Runtime, selection: Selection) -> Result<Vec<Installation>, String> {
    if !crate::native_product_identity::current().permits_runtime_installation() {
        return Err("This client uses its host's runtimes. Change installations on the host.".into());
    }
    let _owner = crate::assistant_setup::configuration_owner()?;
    match runtime {
        Runtime::Ollama => {
            let target = app.clone();
            tauri::async_runtime::spawn_blocking(move || crate::hermes_backend::select_ollama_installation(&target, selection)).await.map_err(|e| e.to_string())??;
        },
        Runtime::Hermes => {
            let target = app.clone();
            tauri::async_runtime::spawn_blocking(move || crate::hermes_backend::select_installation(&target, selection)).await.map_err(|e| e.to_string())??;
        },
        Runtime::OpenCode => {
            let target = app.clone();
            tauri::async_runtime::spawn_blocking(move || select_opencode_installation(&target, selection)).await.map_err(|e| e.to_string())??;
        },
    }
    inventory(&app)
}

fn select_opencode_installation(app: &tauri::AppHandle, selection: Selection) -> Result<(), String> {
    match selection {
        Selection::Managed => {
            crate::runtime_installations::write(app, Runtime::OpenCode, &selection)?;
            let _ = crate::hermes_backend::sync_builder_opencode_acp(app);
        }
        Selection::Existing { ref executable } => {
            if !executable.is_file() {
                return Err("That OpenCode installation could not be verified.".into());
            }
            if crate::managed_opencode::installed_version(executable).is_err() {
                return Err("That path does not appear to be an OpenCode executable.".into());
            }
            crate::runtime_installations::write(app, Runtime::OpenCode, &selection)?;
            let _ = crate::hermes_backend::sync_builder_opencode_acp(app);
        }
    }
    Ok(())
}

pub async fn update_managed_opencode(app: tauri::AppHandle) -> Result<String, String> {
    if !crate::native_product_identity::current().permits_runtime_installation() {
        return Err("This client uses its host's runtimes. Update them on the host.".into());
    }
    let _owner = crate::assistant_setup::configuration_owner()?;
    let executable = crate::managed_opencode::stage_managed_update(&app).await?;
    tauri::async_runtime::spawn_blocking(move || crate::managed_opencode::activate_managed_update(&app, &executable))
        .await
        .map_err(|error| error.to_string())?
}

pub async fn update_managed_ollama(app: tauri::AppHandle) -> Result<String, String> {
    if !crate::native_product_identity::current().permits_runtime_installation() {
        return Err("This client uses its host's runtimes. Update them on the host.".into());
    }
    let _owner = crate::assistant_setup::configuration_owner()?;
    let executable = crate::managed_ollama::stage_managed_update(&app).await?;
    tauri::async_runtime::spawn_blocking(move || crate::hermes_backend::activate_ollama_update(&app, &executable))
        .await.map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn discovered_installations_cannot_replace_the_verified_selection_after_restart() {
        let home = tempfile::tempdir().unwrap();
        let first = Selection::Existing { executable: home.path().join("original/ollama") };
        write_at(home.path(), Runtime::Ollama, &first, true).unwrap();
        write_at(home.path(), Runtime::Ollama, &Selection::Managed, true).unwrap();
        assert_eq!(read_at(home.path(), Runtime::Ollama).unwrap(), Some(first));
        // Explicit switching changes executable ownership, never an unrelated runtime or data file.
        fs::write(home.path().join("SOUL.md"), "user identity").unwrap();
        write_at(home.path(), Runtime::Hermes, &Selection::Managed, true).unwrap();
        write_at(home.path(), Runtime::Ollama, &Selection::Managed, false).unwrap();
        assert_eq!(read_at(home.path(), Runtime::Ollama).unwrap(), Some(Selection::Managed));
        assert_eq!(read_at(home.path(), Runtime::Hermes).unwrap(), Some(Selection::Managed));
        assert_eq!(fs::read_to_string(home.path().join("SOUL.md")).unwrap(), "user identity");
        fs::write(home.path().join("ollama.json"), "interrupted record").unwrap();
        assert!(read_at(home.path(), Runtime::Ollama).is_err(), "corruption must not silently adopt another runtime");
    }
}
