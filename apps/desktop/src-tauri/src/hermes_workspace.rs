use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::Manager;
use tauri_plugin_dialog::DialogExt;

const WORKSPACE_FILE: &str = "hermes-default-workspace.json";

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct WorkspacePreference {
    path: String,
}

pub fn load(app: &tauri::AppHandle) -> Result<Option<String>, String> {
    load_from(&preference_path(app)?)
}

pub fn choose(app: &tauri::AppHandle) -> Result<Option<String>, String> {
    let Some(selected) = app.dialog().file().blocking_pick_folder() else {
        return Ok(None);
    };
    let selected = selected
        .into_path()
        .map_err(|error| format!("read selected Hermes workspace: {error}"))?;
    let selected = valid_directory(&selected)?;
    let path = preference_path(app)?;
    save_to(&path, &selected)?;
    Ok(Some(selected.to_string_lossy().into_owned()))
}

pub fn clear(app: &tauri::AppHandle) -> Result<(), String> {
    let path = preference_path(app)?;
    match fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("clear Hermes workspace preference: {error}")),
    }
}

fn preference_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_local_data_dir()
        .map_err(|error| format!("find Assistant app data: {error}"))?
        .join(WORKSPACE_FILE))
}

fn load_from(path: &Path) -> Result<Option<String>, String> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("read Hermes workspace preference: {error}")),
    };
    let preference: WorkspacePreference = serde_json::from_slice(&bytes)
        .map_err(|error| format!("decode Hermes workspace preference: {error}"))?;
    if !Path::new(&preference.path).is_absolute() {
        return Err("Stored Hermes workspace must be an absolute directory.".into());
    }
    Ok(Some(preference.path))
}

fn save_to(path: &Path, selected: &Path) -> Result<(), String> {
    let selected = valid_directory(selected)?;
    let directory = path
        .parent()
        .ok_or_else(|| "Hermes workspace preference has no parent directory.".to_string())?;
    fs::create_dir_all(directory).map_err(|error| format!("create Assistant app data: {error}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(directory, fs::Permissions::from_mode(0o700))
            .map_err(|error| format!("protect Assistant app data: {error}"))?;
    }
    let temporary = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    let write_result = (|| -> Result<(), String> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)
            .map_err(|error| format!("create Hermes workspace preference: {error}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(fs::Permissions::from_mode(0o600))
                .map_err(|error| format!("protect Hermes workspace preference: {error}"))?;
        }
        serde_json::to_writer(
            &mut file,
            &WorkspacePreference {
                path: selected.to_string_lossy().into_owned(),
            },
        )
        .map_err(|error| format!("encode Hermes workspace preference: {error}"))?;
        file.flush()
            .and_then(|_| file.sync_all())
            .map_err(|error| format!("write Hermes workspace preference: {error}"))?;
        #[cfg(windows)]
        if path.exists() {
            fs::remove_file(path)
                .map_err(|error| format!("replace Hermes workspace preference: {error}"))?;
        }
        fs::rename(&temporary, path)
            .map_err(|error| format!("save Hermes workspace preference: {error}"))
    })();
    if write_result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    write_result
}

fn valid_directory(path: &Path) -> Result<PathBuf, String> {
    if !path.is_absolute() || !path.is_dir() {
        return Err("Hermes workspace must be an existing absolute directory.".into());
    }
    fs::canonicalize(path).map_err(|error| format!("resolve Hermes workspace directory: {error}"))
}

#[cfg(test)]
mod tests {
    use super::{load_from, save_to};

    #[test]
    fn persists_selected_directory_without_losing_it_on_reopen() {
        let root = tempfile::tempdir().unwrap();
        let selected = root.path().join("project");
        std::fs::create_dir(&selected).unwrap();
        let preference = root.path().join("settings").join("workspace.json");
        save_to(&preference, &selected).unwrap();
        assert_eq!(
            load_from(&preference).unwrap(),
            Some(
                std::fs::canonicalize(&selected)
                    .unwrap()
                    .to_string_lossy()
                    .into_owned()
            )
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&preference).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
    }

    #[test]
    fn rejects_missing_directory_before_changing_preference() {
        let root = tempfile::tempdir().unwrap();
        let preference = root.path().join("workspace.json");
        assert!(save_to(&preference, &root.path().join("missing")).is_err());
        assert_eq!(load_from(&preference).unwrap(), None);
    }
}
