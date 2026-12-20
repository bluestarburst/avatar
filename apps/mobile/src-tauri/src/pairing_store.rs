use keyring::Entry;
use serde_json::Value;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

const SERVICE: &str = "app.openrtc.avatar.mobile.pairing";
const PHYSICAL_DEVICE_DEBUG_SERVICE: &str =
    "app.openrtc.avatar.mobile.pairing.physical-device-debug.v1";
const MAX_SECRET_BYTES: usize = 16 * 1024;

pub fn load(app_data_dir: &Path, slot: &str) -> Result<Option<Value>, String> {
    validate_slot(slot)?;
    if let Some(path) = credential_file(app_data_dir, slot)? {
        let secret = match std::fs::read(path) {
            Ok(secret) => secret,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(format!("read E2E mobile pairing secret: {error}")),
        };
        let value: Value = serde_json::from_slice(&secret)
            .map_err(|error| format!("decode E2E mobile pairing secret: {error}"))?;
        validate_value(&value)?;
        return Ok(Some(value));
    }
    match entry(slot)?.get_secret() {
        Ok(secret) => {
            let value: Value = serde_json::from_slice(&secret)
                .map_err(|error| format!("decode mobile pairing secret: {error}"))?;
            validate_value(&value)?;
            Ok(Some(value))
        }
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(error) => Err(format!(
            "read mobile pairing secret from the native credential store: {error}"
        )),
    }
}

pub fn store(app_data_dir: &Path, slot: &str, value: &Value) -> Result<(), String> {
    validate_slot(slot)?;
    validate_value(value)?;
    let encoded = serde_json::to_vec(value)
        .map_err(|error| format!("encode mobile pairing secret: {error}"))?;
    if encoded.len() > MAX_SECRET_BYTES {
        return Err("mobile pairing secret exceeds the credential-store size limit".into());
    }
    if let Some(path) = credential_file(app_data_dir, slot)? {
        return write_local_secret(path, &encoded);
    }
    entry(slot)?
        .set_secret(&encoded)
        .map_err(|error| format!("write mobile pairing secret to native credential store: {error}"))
}

pub fn delete(app_data_dir: &Path, slot: &str) -> Result<(), String> {
    validate_slot(slot)?;
    if let Some(path) = credential_file(app_data_dir, slot)? {
        return match std::fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
            Err(error) => Err(format!("delete E2E mobile pairing secret: {error}")),
        };
    }
    match entry(slot)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(error) => Err(format!(
            "delete mobile pairing secret from native credential store: {error}"
        )),
    }
}

/// Slots the webview may address. History marks are written only by the
/// native replica command, after its SQLite commit.
pub fn webview_slot(slot: &str) -> Result<(), String> {
    match slot {
        "identity" | "host" | "computers" => Ok(()),
        _ => Err("unknown mobile pairing credential slot".into()),
    }
}

fn entry(slot: &str) -> Result<Entry, String> {
    let account = slot_account(slot)?;
    Entry::new(&credential_service(), account)
        .map_err(|error| format!("open native credential store: {error}"))
}

fn credential_service() -> String {
    if cfg!(feature = "physical-device-debug") {
        PHYSICAL_DEVICE_DEBUG_SERVICE.into()
    } else {
        SERVICE.into()
    }
}

fn validate_slot(slot: &str) -> Result<(), String> {
    slot_account(slot).map(|_| ())
}

fn slot_account(slot: &str) -> Result<&'static str, String> {
    match slot {
        "identity" => Ok("client-signing-v1"),
        "host" => Ok("paired-host-v1"),
        "computers" => Ok("enrolled-computers-v1"),
        // Replicated-history authored high-water marks, next to the signing key. Native code only; see lib.rs.
        "history-marks" => Ok("history-authored-marks-v1"),
        _ => Err("unknown mobile pairing credential slot".into()),
    }
}

fn credential_file(app_data_dir: &Path, slot: &str) -> Result<Option<PathBuf>, String> {
    if credential_store_kind(std::env::var("ASSISTANT_CREDENTIAL_STORE").ok().as_deref())
        == CredentialStoreKind::Os
    {
        return Ok(None);
    }
    let directory = if std::env::var("VITE_ASSISTANT_E2E").ok().as_deref() == Some("1") {
        std::env::var_os("ASSISTANT_E2E_CREDENTIAL_DIR")
            .filter(|value| !value.is_empty())
            .ok_or_else(|| {
                "ASSISTANT_E2E_CREDENTIAL_DIR is required for E2E credential isolation".to_string()
            })?
    } else {
        app_data_dir.join("device-credentials").into_os_string()
    };
    let directory = PathBuf::from(directory);
    std::fs::create_dir_all(&directory)
        .map_err(|error| format!("create local credential directory: {error}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700))
            .map_err(|error| format!("protect local credential directory: {error}"))?;
    }
    Ok(Some(
        directory.join(format!("mobile-{}.json", slot_account(slot)?)),
    ))
}

fn write_local_secret(path: PathBuf, encoded: &[u8]) -> Result<(), String> {
    let temporary = path.with_extension(format!("tmp-{}", std::process::id()));
    std::fs::write(&temporary, encoded)
        .map_err(|error| format!("write temporary E2E mobile pairing secret: {error}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&temporary, std::fs::Permissions::from_mode(0o600))
            .map_err(|error| format!("protect E2E mobile pairing secret: {error}"))?;
    }
    std::fs::rename(&temporary, path)
        .map_err(|error| format!("commit E2E mobile pairing secret: {error}"))
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum CredentialStoreKind {
    Local,
    Os,
}

fn credential_store_kind(configured: Option<&str>) -> CredentialStoreKind {
    match configured
        .map(str::trim)
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("os") | Some("keychain") | Some("strict") => CredentialStoreKind::Os,
        _ => CredentialStoreKind::Local,
    }
}

fn validate_value(value: &Value) -> Result<(), String> {
    if !value.is_object() {
        return Err("mobile pairing credential must be a JSON object".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_fixed_pairing_slots_are_addressable() {
        assert!(entry("identity").is_ok());
        assert!(entry("host").is_ok());
        assert!(entry("arbitrary-secret").is_err());
        assert!(webview_slot("history-marks").is_err());
        assert!(webview_slot("identity").is_ok());
        assert!(validate_value(&serde_json::json!({"deviceId": "mobile"})).is_ok());
        assert!(validate_value(&Value::Null).is_err());
    }

    #[test]
    fn physical_device_debug_credentials_are_isolated_from_production() {
        if cfg!(feature = "physical-device-debug") {
            assert_eq!(credential_service(), PHYSICAL_DEVICE_DEBUG_SERVICE);
        } else {
            assert_eq!(credential_service(), SERVICE);
        }
    }

    #[test]
    fn local_app_storage_is_default_and_os_storage_is_explicit() {
        assert_eq!(credential_store_kind(None), CredentialStoreKind::Local);
        assert_eq!(
            credential_store_kind(Some("local")),
            CredentialStoreKind::Local
        );
        assert_eq!(credential_store_kind(Some("os")), CredentialStoreKind::Os);
        assert_eq!(
            credential_store_kind(Some("keychain")),
            CredentialStoreKind::Os
        );
    }
}
