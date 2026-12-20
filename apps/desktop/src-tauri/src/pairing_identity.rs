use keyring::Entry;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

const MAX_IDENTITY_BYTES: usize = 16 * 1024;

pub fn load(app_data_dir: &Path, device_id: &str) -> Result<Option<Value>, String> {
    validate_device_id(device_id)?;
    if let Some(path) = credential_file(app_data_dir, device_id)? {
        let secret = match std::fs::read(path) {
            Ok(secret) => secret,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(format!("read debug pairing identity: {error}")),
        };
        let value: Value = serde_json::from_slice(&secret)
            .map_err(|error| format!("decode debug pairing identity: {error}"))?;
        validate_identity(device_id, &value)?;
        return Ok(Some(value));
    }
    let entry = entry(device_id)?;
    match entry.get_secret() {
        Ok(secret) => {
            let value: Value = serde_json::from_slice(&secret)
                .map_err(|error| format!("decode pairing identity: {error}"))?;
            validate_identity(device_id, &value)?;
            Ok(Some(value))
        }
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(error) => Err(format!(
            "read pairing identity from the OS credential store: {error}"
        )),
    }
}

pub fn store(app_data_dir: &Path, device_id: &str, identity: &Value) -> Result<(), String> {
    validate_device_id(device_id)?;
    validate_identity(device_id, identity)?;
    let encoded = serde_json::to_vec(identity)
        .map_err(|error| format!("encode pairing identity: {error}"))?;
    if encoded.len() > MAX_IDENTITY_BYTES {
        return Err("pairing identity exceeds the credential-store size limit".into());
    }
    if let Some(path) = credential_file(app_data_dir, device_id)? {
        return write_local_secret(path, &encoded);
    }
    entry(device_id)?
        .set_secret(&encoded)
        .map_err(|error| format!("write pairing identity to the OS credential store: {error}"))
}

pub fn delete(app_data_dir: &Path, device_id: &str) -> Result<(), String> {
    validate_device_id(device_id)?;
    if let Some(path) = credential_file(app_data_dir, device_id)? {
        return match std::fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
            Err(error) => Err(format!("delete debug pairing identity: {error}")),
        };
    }
    match entry(device_id)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(error) => Err(format!(
            "delete pairing identity from the OS credential store: {error}"
        )),
    }
}

/// Replicated-history authored high-water marks,
/// kept in the same credential store as the signing key so a restored
/// database cannot also roll them back.
pub fn load_history_marks(app_data_dir: &Path, device_id: &str) -> Result<Option<Value>, String> {
    validate_device_id(device_id)?;
    if let Some(path) = credential_file(app_data_dir, device_id)? {
        let path = path.with_file_name(format!("desktop-history-marks-{}.json", hex_digest(device_id.as_bytes())));
        return match std::fs::read(path) {
            Ok(bytes) => serde_json::from_slice(&bytes).map(Some).map_err(|error| format!("decode history marks: {error}")),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
            Err(error) => Err(format!("read history marks: {error}")),
        };
    }
    match marks_entry(device_id)?.get_secret() {
        Ok(secret) => serde_json::from_slice(&secret).map(Some).map_err(|error| format!("decode history marks: {error}")),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(error) => Err(format!("read history marks from the OS credential store: {error}")),
    }
}

pub fn store_history_marks(app_data_dir: &Path, device_id: &str, marks: &Value) -> Result<(), String> {
    validate_device_id(device_id)?;
    let encoded = serde_json::to_vec(marks).map_err(|error| format!("encode history marks: {error}"))?;
    if encoded.len() > MAX_IDENTITY_BYTES * 16 {
        return Err("history marks exceed the credential-store size limit".into());
    }
    if let Some(path) = credential_file(app_data_dir, device_id)? {
        let path = path.with_file_name(format!("desktop-history-marks-{}.json", hex_digest(device_id.as_bytes())));
        return write_local_secret(path, &encoded);
    }
    marks_entry(device_id)?
        .set_secret(&encoded)
        .map_err(|error| format!("write history marks to the OS credential store: {error}"))
}

fn marks_entry(device_id: &str) -> Result<Entry, String> {
    let account = format!("history-marks-v1-{}", hex_digest(device_id.as_bytes()));
    Entry::new(&credential_service(), &account)
        .map_err(|error| format!("open OS credential store: {error}"))
}

fn entry(device_id: &str) -> Result<Entry, String> {
    let account = format!("host-signing-v1-{}", hex_digest(device_id.as_bytes()));
    Entry::new(&credential_service(), &account)
        .map_err(|error| format!("open OS credential store: {error}"))
}

fn credential_service() -> String {
    crate::native_product_identity::current().pairing_service.clone()
}

fn credential_file(app_data_dir: &Path, device_id: &str) -> Result<Option<PathBuf>, String> {
    if credential_store_kind(std::env::var("ASSISTANT_CREDENTIAL_STORE").ok().as_deref())
        == CredentialStoreKind::Os
    {
        return Ok(None);
    }
    let e2e = std::env::var("VITE_ASSISTANT_E2E").ok().as_deref() == Some("1");
    let directory = if e2e {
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
            return Err(
                "ASSISTANT_DEV_CREDENTIAL_DIR is disabled outside debug desktop builds".into(),
            );
        }
        #[cfg(debug_assertions)]
        directory
    } else {
        app_data_dir.join("device-credentials").into_os_string()
    };
    let directory = PathBuf::from(directory);
    std::fs::create_dir_all(&directory)
        .map_err(|error| format!("create debug credential directory: {error}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700))
            .map_err(|error| format!("protect debug credential directory: {error}"))?;
    }
    Ok(Some(directory.join(format!(
        "desktop-host-signing-{}.json",
        hex_digest(device_id.as_bytes())
    ))))
}

fn write_local_secret(path: PathBuf, encoded: &[u8]) -> Result<(), String> {
    let temporary = path.with_extension(format!("tmp-{}", std::process::id()));
    std::fs::write(&temporary, encoded)
        .map_err(|error| format!("write temporary debug pairing identity: {error}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&temporary, std::fs::Permissions::from_mode(0o600))
            .map_err(|error| format!("protect debug pairing identity: {error}"))?;
    }
    std::fs::rename(&temporary, path)
        .map_err(|error| format!("commit debug pairing identity: {error}"))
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

fn validate_device_id(device_id: &str) -> Result<(), String> {
    if device_id.trim().is_empty() || device_id.len() > 128 {
        return Err("pairing identity device id is invalid".into());
    }
    Ok(())
}

fn validate_identity(expected_device_id: &str, identity: &Value) -> Result<(), String> {
    if identity.get("deviceId").and_then(Value::as_str) != Some(expected_device_id) {
        return Err("pairing identity does not match the local durable device".into());
    }
    let public = identity
        .get("publicKey")
        .and_then(Value::as_object)
        .ok_or_else(|| "pairing identity public key is missing".to_string())?;
    let private = identity
        .get("privateKey")
        .and_then(Value::as_object)
        .ok_or_else(|| "pairing identity private key is missing".to_string())?;
    for key in [public, private] {
        if key.get("kty").and_then(Value::as_str) != Some("EC")
            || key.get("crv").and_then(Value::as_str) != Some("P-256")
            || key
                .get("x")
                .and_then(Value::as_str)
                .is_none_or(str::is_empty)
            || key
                .get("y")
                .and_then(Value::as_str)
                .is_none_or(str::is_empty)
        {
            return Err("pairing identity must use a complete P-256 JWK".into());
        }
    }
    if private
        .get("d")
        .and_then(Value::as_str)
        .is_none_or(str::is_empty)
    {
        return Err("pairing identity private key material is missing".into());
    }
    if public.get("x") != private.get("x") || public.get("y") != private.get("y") {
        return Err("pairing identity public and private keys do not match".into());
    }
    Ok(())
}

fn hex_digest(value: &[u8]) -> String {
    Sha256::digest(value)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn rejects_mismatched_or_incomplete_identities() {
        let valid = json!({
            "deviceId": "desktop-1",
            "publicKey": { "kty": "EC", "crv": "P-256", "x": "x", "y": "y" },
            "privateKey": { "kty": "EC", "crv": "P-256", "x": "x", "y": "y", "d": "d" }
        });
        assert!(validate_identity("desktop-1", &valid).is_ok());
        assert!(validate_identity("desktop-2", &valid).is_err());
        assert!(validate_identity(
            "desktop-1",
            &json!({
                "deviceId": "desktop-1",
                "publicKey": { "kty": "EC", "crv": "P-256", "x": "x", "y": "y" },
                "privateKey": { "kty": "EC", "crv": "P-256", "x": "x", "y": "y" }
            })
        )
        .is_err());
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
