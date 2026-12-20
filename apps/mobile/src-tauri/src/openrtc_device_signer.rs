use assistant_native_transport_trust::openrtc_device::{CredentialBackend, DeviceCredentials};

pub struct OpenRtcKeyringBackend;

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
        let service = if cfg!(feature = "physical-device-debug") {
            "app.openrtc.avatar.mobile.openrtc-v2.physical-device-debug"
        } else {
            "app.openrtc.avatar.mobile.openrtc-v2"
        };
        keyring::Entry::new(service, account)
            .map_err(|error| format!("open OpenRTC OS credential: {error}"))
    }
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
