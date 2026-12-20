use assistant_native_transport_trust::openrtc_device::{
    CredentialBackend, DeviceCredentials, FileBackend,
};
use std::path::PathBuf;

pub struct OpenRtcKeyringBackend {
    pub service: String,
}

impl CredentialBackend for OpenRtcKeyringBackend {
    fn read(&self, account: &str) -> Result<Option<Vec<u8>>, String> {
        match self.entry(account)?.get_secret() {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(format!("read OpenRTC OS credential: {error}")),
        }
    }
    fn write(&self, account: &str, value: &[u8]) -> Result<(), String> {
        self.entry(account)?
            .set_secret(value)
            .map_err(|error| format!("write OpenRTC OS credential: {error}"))
    }
    fn delete(&self, account: &str) -> Result<(), String> {
        match self.entry(account)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(error) => Err(format!("delete OpenRTC OS credential: {error}")),
        }
    }
}

impl OpenRtcKeyringBackend {
    fn entry(&self, account: &str) -> Result<keyring::Entry, String> {
        keyring::Entry::new(&self.service, account)
            .map_err(|error| format!("open OpenRTC OS credential: {error}"))
    }
}

/// Isolate the replacement store while keeping the backend's canonical account names.
pub fn file_backend(root: PathBuf, generation: Option<&str>) -> FileBackend {
    let root = match generation {
        Some(generation) => root.join("recovery").join(generation),
        None => root,
    };
    FileBackend::new(root)
}

pub struct AssistantOpenRtcDeviceSigner(pub DeviceCredentials);

impl openrtc_tauri_plugin::DeviceKeySigner for AssistantOpenRtcDeviceSigner {
    fn public_jwk(&self, app_tag: &str) -> Result<serde_json::Value, String> {
        self.0.public_jwk(app_tag)
    }
    fn sign(&self, app_tag: &str, challenge: &[u8]) -> Result<Vec<u8>, String> {
        self.0.sign(app_tag, challenge)
    }
    fn delete(&self, app_tag: &str) -> Result<(), String> {
        self.0.delete(app_tag)
    }
    fn read_secure_record(&self, app_tag: &str, key: &str) -> Result<Option<String>, String> {
        self.0.read_secure_record(app_tag, key)
    }
    fn write_secure_record(&self, app_tag: &str, key: &str, value: &str) -> Result<(), String> {
        self.0.write_secure_record(app_tag, key, value)
    }
    fn delete_secure_record(&self, app_tag: &str, key: &str) -> Result<(), String> {
        self.0.delete_secure_record(app_tag, key)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn replacement_credentials_use_a_distinct_key_and_certificate_store() {
        let root = tempfile::tempdir().unwrap();
        let store = |generation| {
            DeviceCredentials::new(Arc::new(file_backend(root.path().into(), generation)))
        };
        let old = store(None);
        let tag = "assistant-test";
        old.write_secure_record(tag, "certificate", "old-certificate")
            .unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let new = store(Some(&id));
        let new_key = new.public_jwk(tag).unwrap();
        assert_ne!(new_key, old.public_jwk(tag).unwrap());
        assert_eq!(new.read_secure_record(tag, "certificate").unwrap(), None);
        new.write_secure_record(tag, "certificate", "new-certificate")
            .unwrap();
        let reopened = store(Some(&id));
        assert_eq!(reopened.public_jwk(tag).unwrap(), new_key);
        assert_eq!(
            reopened
                .read_secure_record(tag, "certificate")
                .unwrap()
                .as_deref(),
            Some("new-certificate")
        );
        assert_eq!(
            old.read_secure_record(tag, "certificate")
                .unwrap()
                .as_deref(),
            Some("old-certificate")
        );
    }
}
