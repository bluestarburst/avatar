//! Which OpenRTC installation on disk is this device.
//!
//! The installation holds the permanent device id, so nothing in Avatar may
//! create another one to repair its own data. Earlier versions did, under
//! `history-recovery/<generation>/openrtc`. A device that moved to one of those
//! keeps it, because its id and pairings are the ones other devices know.
use std::path::{Path, PathBuf};

const GENERATIONS: &str = "history-recovery";
const INSTALLATION_FILE: &str = "openrtc_device.json";

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Installation {
    /// None is the SDK's default directory.
    pub directory: Option<PathBuf>,
    /// The credential store namespace its key was saved under.
    pub credential_namespace: Option<String>,
}

pub fn select(enabled: bool, identifier: &str) -> Result<Installation, String> {
    if !enabled {
        return Ok(Installation::default());
    }
    let data = dirs::data_dir().ok_or("Assistant data directory is unavailable.")?.join(identifier);
    find(&data, crate::device_identity::stored(&data)?.as_deref())
}

fn find(data: &Path, device_id: Option<&str>) -> Result<Installation, String> {
    let Some(device_id) = device_id.filter(|id| installed_id(data).as_deref() != Some(*id)) else {
        return Ok(Installation::default());
    };
    let generations = match std::fs::read_dir(data.join(GENERATIONS)) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Installation::default()),
        // Starting with the wrong installation would register this device twice.
        Err(error) => return Err(format!("read OpenRTC installations: {error}")),
    };
    for generation in generations {
        let generation = generation.map_err(|error| format!("read OpenRTC installations: {error}"))?;
        let directory = generation.path().join("openrtc");
        if installed_id(&directory).as_deref() == Some(device_id) {
            return Ok(Installation {
                directory: Some(directory),
                credential_namespace: Some(generation.file_name().to_string_lossy().into_owned()),
            });
        }
    }
    Ok(Installation::default())
}

fn installed_id(directory: &Path) -> Option<String> {
    let bytes = std::fs::read(directory.join(INSTALLATION_FILE)).ok()?;
    let installation: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    installation["deviceId"].as_str().map(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_device_keeps_the_installation_that_holds_its_id() {
        let data = tempfile::tempdir().unwrap();
        let install = |directory: &Path, id: &str| {
            std::fs::create_dir_all(directory).unwrap();
            std::fs::write(directory.join(INSTALLATION_FILE), format!("{{\"deviceId\":\"{id}\"}}")).unwrap();
        };
        // A new device, then one that has only the default installation.
        assert_eq!(find(data.path(), None).unwrap(), Installation::default());
        install(data.path(), "first");
        assert_eq!(find(data.path(), Some("first")).unwrap(), Installation::default());
        // One that an earlier version moved, twice.
        let generation = |name: &str| data.path().join(GENERATIONS).join(name).join("openrtc");
        install(&generation("one"), "second");
        install(&generation("two"), "third");
        assert_eq!(find(data.path(), Some("third")).unwrap(), Installation {
            directory: Some(generation("two")), credential_namespace: Some("two".into()),
        });
        assert_eq!(find(data.path(), Some("first")).unwrap(), Installation::default());
        assert_eq!(find(data.path(), Some("unknown")).unwrap(), Installation::default());
    }
}
