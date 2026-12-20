//! App-owned OpenRTC 2.0 device proof and secure records.
//! The native shell supplies the credential backend; no private bytes cross IPC.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use ed25519_dalek::{Signer, SigningKey};
use sha2::{Digest, Sha256};
use std::sync::{Arc, Mutex, OnceLock};

pub trait CredentialBackend: Send + Sync {
    fn read(&self, account: &str) -> Result<Option<Vec<u8>>, String>;
    fn write(&self, account: &str, value: &[u8]) -> Result<(), String>;
    fn delete(&self, account: &str) -> Result<(), String>;
}

pub struct DeviceCredentials {
    backend: Arc<dyn CredentialBackend>,
    key_lock: Mutex<()>,
}

impl DeviceCredentials {
    pub fn new(backend: Arc<dyn CredentialBackend>) -> Self {
        Self {
            backend,
            key_lock: Mutex::new(()),
        }
    }

    pub fn public_jwk(&self, app_tag: &str) -> Result<serde_json::Value, String> {
        let key = self.key(app_tag)?;
        Ok(serde_json::json!({
            "kty": "OKP", "crv": "Ed25519",
            "x": URL_SAFE_NO_PAD.encode(key.verifying_key().to_bytes()),
        }))
    }

    pub fn sign(&self, app_tag: &str, challenge: &[u8]) -> Result<Vec<u8>, String> {
        if challenge.is_empty() || challenge.len() > 2_048 {
            return Err("OpenRTC v2 device challenge is invalid".into());
        }
        Ok(self.key(app_tag)?.sign(challenge).to_bytes().to_vec())
    }

    pub fn delete(&self, app_tag: &str) -> Result<(), String> {
        self.backend.delete(&key_account(app_tag)?)
    }

    pub fn read_secure_record(&self, app_tag: &str, key: &str) -> Result<Option<String>, String> {
        self.backend
            .read(&record_account(app_tag, key)?)?
            .map(|value| {
                String::from_utf8(value)
                    .map_err(|_| "OpenRTC secure record is invalid UTF-8".into())
            })
            .transpose()
    }

    pub fn write_secure_record(&self, app_tag: &str, key: &str, value: &str) -> Result<(), String> {
        if value.is_empty() || value.len() > 16 * 1024 {
            return Err("OpenRTC v2 secure record value is invalid".into());
        }
        self.backend
            .write(&record_account(app_tag, key)?, value.as_bytes())
    }

    pub fn delete_secure_record(&self, app_tag: &str, key: &str) -> Result<(), String> {
        self.backend.delete(&record_account(app_tag, key)?)
    }

    fn key(&self, app_tag: &str) -> Result<SigningKey, String> {
        let account = key_account(app_tag)?;
        let _guard = self
            .key_lock
            .lock()
            .map_err(|_| "OpenRTC device key lock failed")?;
        let secret = match self.backend.read(&account)? {
            Some(value) => value,
            None => {
                let mut secret = vec![0u8; 32];
                getrandom::fill(&mut secret)
                    .map_err(|error| format!("generate OpenRTC device key: {error}"))?;
                self.backend.write(&account, &secret)?;
                secret
            }
        };
        let bytes: [u8; 32] = secret
            .try_into()
            .map_err(|_| "OpenRTC device key must be 32 bytes".to_string())?;
        Ok(SigningKey::from_bytes(&bytes))
    }
}

fn key_account(app_tag: &str) -> Result<String, String> {
    if app_tag.len() < 5
        || app_tag.len() > 80
        || !app_tag.bytes().all(|byte| {
            byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.' | b':' | b'@')
        })
    {
        return Err("OpenRTC v2 app tag is invalid".into());
    }
    Ok(format!("key-{}", digest(app_tag.as_bytes())))
}

fn record_account(app_tag: &str, key: &str) -> Result<String, String> {
    let owner = key_account(app_tag)?;
    let key = key.trim();
    if key.is_empty()
        || key.len() > 512
        || !key
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.' | b':'))
    {
        return Err("OpenRTC v2 secure record key is invalid".into());
    }
    Ok(format!(
        "record-{}",
        digest(format!("{owner}\0{key}").as_bytes())
    ))
}

fn digest(value: &[u8]) -> String {
    Sha256::digest(value)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

pub struct FileBackend {
    root: std::path::PathBuf,
}

#[derive(Default)]
pub struct DeferredBackend {
    backend: OnceLock<Arc<dyn CredentialBackend>>,
}

impl DeferredBackend {
    pub fn configure(&self, backend: Arc<dyn CredentialBackend>) -> Result<(), String> {
        self.backend
            .set(backend)
            .map_err(|_| "OpenRTC credential store was already configured".into())
    }

    fn configured(&self) -> Result<&Arc<dyn CredentialBackend>, String> {
        self.backend
            .get()
            .ok_or("OpenRTC credential store is not configured".into())
    }
}

impl CredentialBackend for DeferredBackend {
    fn read(&self, account: &str) -> Result<Option<Vec<u8>>, String> {
        self.configured()?.read(account)
    }
    fn write(&self, account: &str, value: &[u8]) -> Result<(), String> {
        self.configured()?.write(account, value)
    }
    fn delete(&self, account: &str) -> Result<(), String> {
        self.configured()?.delete(account)
    }
}

impl FileBackend {
    pub fn new(root: std::path::PathBuf) -> Self {
        Self { root }
    }

    fn path(&self, account: &str) -> Result<std::path::PathBuf, String> {
        let Some(digest) = account
            .strip_prefix("key-")
            .or_else(|| account.strip_prefix("record-"))
        else {
            return Err("OpenRTC credential account is invalid".into());
        };
        if digest.len() != 64 || !digest.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err("OpenRTC credential account is invalid".into());
        }
        std::fs::create_dir_all(&self.root)
            .map_err(|error| format!("create OpenRTC credential directory: {error}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&self.root, std::fs::Permissions::from_mode(0o700))
                .map_err(|error| format!("protect OpenRTC credential directory: {error}"))?;
        }
        Ok(self.root.join(account))
    }
}

impl CredentialBackend for FileBackend {
    fn read(&self, account: &str) -> Result<Option<Vec<u8>>, String> {
        match std::fs::read(self.path(account)?) {
            Ok(value) => Ok(Some(value)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(format!("read OpenRTC credential: {error}")),
        }
    }

    fn write(&self, account: &str, value: &[u8]) -> Result<(), String> {
        let path = self.path(account)?;
        let mut suffix = [0u8; 8];
        getrandom::fill(&mut suffix)
            .map_err(|error| format!("create OpenRTC credential temp name: {error}"))?;
        let temporary = path.with_extension(URL_SAFE_NO_PAD.encode(suffix));
        let result = (|| {
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let mut file = options
                .open(&temporary)
                .map_err(|error| format!("create OpenRTC credential: {error}"))?;
            use std::io::Write;
            file.write_all(value)
                .map_err(|error| format!("write OpenRTC credential: {error}"))?;
            file.sync_all()
                .map_err(|error| format!("sync OpenRTC credential: {error}"))?;
            std::fs::rename(&temporary, &path)
                .map_err(|error| format!("commit OpenRTC credential: {error}"))
        })();
        if result.is_err() {
            let _ = std::fs::remove_file(temporary);
        }
        result
    }

    fn delete(&self, account: &str) -> Result<(), String> {
        match std::fs::remove_file(self.path(account)?) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(format!("delete OpenRTC credential: {error}")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signature, Verifier, VerifyingKey};

    #[test]
    fn stable_key_signs_and_records_are_scoped() {
        let root =
            std::env::temp_dir().join(format!("assistant-openrtc-device-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let credentials = DeviceCredentials::new(Arc::new(FileBackend::new(root.clone())));
        let first = credentials.public_jwk("app.alpha").unwrap();
        let second = credentials.public_jwk("app.alpha").unwrap();
        assert_eq!(first, second);
        assert_ne!(first, credentials.public_jwk("app.beta").unwrap());
        let public: [u8; 32] = URL_SAFE_NO_PAD
            .decode(first["x"].as_str().unwrap())
            .unwrap()
            .try_into()
            .unwrap();
        let signature =
            Signature::from_slice(&credentials.sign("app.alpha", b"challenge").unwrap()).unwrap();
        VerifyingKey::from_bytes(&public)
            .unwrap()
            .verify(b"challenge", &signature)
            .unwrap();
        credentials
            .write_secure_record("app.alpha", "certificate:1", "record")
            .unwrap();
        assert_eq!(
            credentials
                .read_secure_record("app.alpha", "certificate:1")
                .unwrap()
                .as_deref(),
            Some("record")
        );
        assert_eq!(
            credentials
                .read_secure_record("app.beta", "certificate:1")
                .unwrap(),
            None
        );
        credentials.delete("app.alpha").unwrap();
        assert_ne!(first, credentials.public_jwk("app.alpha").unwrap());
        let _ = std::fs::remove_dir_all(root);
    }
}
