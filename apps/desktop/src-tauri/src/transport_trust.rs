use assistant_native_transport_trust::TransportTrustIdentitySnapshot;
use keyring::Entry;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

const ACCOUNT: &str = "ed25519-v1";
const FILE_NAME: &str = "desktop-transport-trust-ed25519-v1.key";

pub fn openrtc_device_root(app_data_dir: &Path) -> Result<PathBuf, String> {
    let root = if std::env::var("VITE_ASSISTANT_E2E").ok().as_deref() == Some("1") {
        PathBuf::from(
            std::env::var_os("ASSISTANT_E2E_CREDENTIAL_DIR")
                .filter(|value| !value.is_empty())
                .ok_or("ASSISTANT_E2E_CREDENTIAL_DIR is required for E2E credential isolation")?,
        )
    } else if let Some(directory) =
        std::env::var_os("ASSISTANT_DEV_CREDENTIAL_DIR").filter(|value| !value.is_empty())
    {
        #[cfg(not(debug_assertions))]
        {
            let _ = directory;
            return Err("ASSISTANT_DEV_CREDENTIAL_DIR is disabled outside debug builds".into());
        }
        #[cfg(debug_assertions)]
        {
            PathBuf::from(directory)
        }
    } else {
        app_data_dir.join("device-credentials")
    };
    Ok(root.join("openrtc-v2"))
}

pub fn identity(app_data_dir: &Path) -> Result<TransportTrustIdentitySnapshot, String> {
    assistant_native_transport_trust::get_or_create(
        backend(),
        || load_secret(app_data_dir),
        |secret| persist_secret(app_data_dir, secret),
    )
}

pub fn sign(app_data_dir: &Path, challenge: &str) -> Result<String, String> {
    assistant_native_transport_trust::sign(challenge, || load_secret(app_data_dir))
}

fn backend() -> &'static str {
    if uses_os_store() {
        "native-os"
    } else {
        "native-local"
    }
}

fn load_secret(app_data_dir: &Path) -> Result<Option<Vec<u8>>, String> {
    if let Some(path) = credential_file(app_data_dir)? {
        return match std::fs::read(path) {
            Ok(secret) => Ok(Some(secret)),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
            Err(error) => Err(format!("read local transport trust identity: {error}")),
        };
    }
    match entry()?.get_secret() {
        Ok(secret) => Ok(Some(secret)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(error) => Err(format!(
            "read transport trust identity from OS store: {error}"
        )),
    }
}

fn persist_secret(app_data_dir: &Path, secret: &[u8]) -> Result<(), String> {
    if let Some(path) = credential_file(app_data_dir)? {
        return write_owner_only(path, secret);
    }
    entry()?
        .set_secret(secret)
        .map_err(|error| format!("write transport trust identity to OS store: {error}"))
}

fn entry() -> Result<Entry, String> {
    Entry::new(&crate::native_product_identity::current().transport_service, ACCOUNT).map_err(|error| format!("open OS credential store: {error}"))
}

pub(crate) fn uses_os_store() -> bool {
    matches!(
        std::env::var("ASSISTANT_CREDENTIAL_STORE")
            .ok()
            .map(|value| value.trim().to_ascii_lowercase())
            .as_deref(),
        Some("os" | "keychain" | "strict")
    )
}

fn credential_file(app_data_dir: &Path) -> Result<Option<PathBuf>, String> {
    if uses_os_store() {
        return Ok(None);
    }
    let directory = if std::env::var("VITE_ASSISTANT_E2E").ok().as_deref() == Some("1") {
        std::env::var_os("ASSISTANT_E2E_CREDENTIAL_DIR")
            .filter(|value| !value.is_empty())
            .ok_or_else(|| {
                "ASSISTANT_E2E_CREDENTIAL_DIR is required for E2E credential isolation".to_string()
            })?
    } else if let Some(directory) =
        std::env::var_os("ASSISTANT_DEV_CREDENTIAL_DIR").filter(|value| !value.is_empty())
    {
        #[cfg(not(debug_assertions))]
        {
            let _ = directory;
            return Err("ASSISTANT_DEV_CREDENTIAL_DIR is disabled outside debug builds".into());
        }
        #[cfg(debug_assertions)]
        directory
    } else {
        app_data_dir.join("device-credentials").into_os_string()
    };
    let directory = PathBuf::from(directory);
    protect_directory(&directory)?;
    Ok(Some(directory.join(FILE_NAME)))
}

fn protect_directory(directory: &Path) -> Result<(), String> {
    std::fs::create_dir_all(directory)
        .map_err(|error| format!("create local credential directory: {error}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(directory, std::fs::Permissions::from_mode(0o700))
            .map_err(|error| format!("protect local credential directory: {error}"))?;
    }
    Ok(())
}

fn write_owner_only(path: PathBuf, secret: &[u8]) -> Result<(), String> {
    let temporary = path.with_extension(format!("tmp-{}", std::process::id()));
    std::fs::write(&temporary, secret)
        .map_err(|error| format!("write temporary transport trust identity: {error}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&temporary, std::fs::Permissions::from_mode(0o600))
            .map_err(|error| format!("protect transport trust identity: {error}"))?;
    }
    std::fs::rename(&temporary, path)
        .map_err(|error| format!("commit transport trust identity: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_backend_is_local() {
        assert_eq!(backend(), "native-local");
    }

    #[test]
    fn local_identity_round_trip_signs_from_owner_only_file() {
        let directory = tempfile::tempdir().unwrap();
        let identity = assistant_native_transport_trust::get_or_create(
            "native-local",
            || load_secret(directory.path()),
            |secret| persist_secret(directory.path(), secret),
        )
        .unwrap();
        let signature = sign(directory.path(), "dGVzdA==").unwrap();
        assert_eq!(identity.backend, "native-local");
        assert!(!signature.is_empty());
    }
}
