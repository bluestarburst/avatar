use crate::Result;
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    io::Write,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};
use subtle::ConstantTimeEq;
use uuid::Uuid;

pub(crate) fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
pub(crate) fn identifier(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
}
fn models_valid(values: &[String]) -> bool {
    values.len() <= 128
        && values
            .iter()
            .all(|s| !s.is_empty() && s.len() <= 256 && !s.chars().any(char::is_whitespace))
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Settings {
    pub enabled: bool,
    pub port: u16,
    pub models: Vec<String>,
    pub agents: Vec<String>,
    pub max_concurrent: usize,
    pub max_body_bytes: usize,
    pub max_request_seconds: u64,
    pub allowed_origins: Vec<String>,
    pub public_url: Option<String>,
}
impl Default for Settings {
    fn default() -> Self {
        Self {
            enabled: false,
            port: 0,
            models: vec![],
            agents: vec![],
            max_concurrent: 2,
            max_body_bytes: 256 * 1024,
            max_request_seconds: 300,
            allowed_origins: vec![],
            public_url: None,
        }
    }
}
impl Settings {
    pub fn validate(&self) -> Result<()> {
        if !models_valid(&self.models)
            || self.agents.len() > 32
            || self.agents.iter().any(|a| !identifier(a))
            || !(1..=16).contains(&self.max_concurrent)
            || !(1024..=1024 * 1024).contains(&self.max_body_bytes)
            || !(5..=900).contains(&self.max_request_seconds)
            || self.allowed_origins.len() > 16
        {
            return Err("Invalid Developer API settings.".into());
        }
        for origin in &self.allowed_origins {
            let u = url::Url::parse(origin).map_err(|_| "Invalid browser origin.")?;
            if !matches!(u.scheme(), "http" | "https")
                || u.origin().ascii_serialization() != *origin
            {
                return Err("Use exact HTTP(S) browser origins.".into());
            }
        }
        if let Some(value) = &self.public_url {
            let u = url::Url::parse(value).map_err(|_| "Invalid external URL.")?;
            if value.len() > 512
                || u.scheme() != "https"
                || u.host_str().is_none()
                || !u.username().is_empty()
                || u.password().is_some()
                || u.query().is_some()
                || u.fragment().is_some()
            {
                return Err(
                    "External URLs must use HTTPS without credentials or query parameters.".into(),
                );
            }
        }
        Ok(())
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IssueKey {
    pub name: String,
    pub models: Vec<String>,
    pub agents: Vec<String>,
    pub requests_per_minute: u32,
    pub max_concurrent: usize,
    pub expires_at: u64,
    #[serde(default)]
    pub allow_approvals: bool,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientKey {
    pub id: String,
    pub name: String,
    pub models: Vec<String>,
    pub agents: Vec<String>,
    pub requests_per_minute: u32,
    pub max_concurrent: usize,
    pub expires_at: u64,
    pub revoked: bool,
    pub created_at: u64,
    #[serde(default)]
    pub allow_approvals: bool,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IssuedKey {
    pub key: ClientKey,
    pub secret: String,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub settings: Settings,
    pub keys: Vec<ClientKey>,
    pub listening_url: Option<String>,
    pub active_requests: usize,
    pub accepted_requests: u64,
    pub rejected_requests: u64,
    pub last_used: BTreeMap<String, u64>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct StoredKey {
    key: ClientKey,
    verifier: [u8; 32],
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Document {
    version: u32,
    settings: Settings,
    keys: Vec<StoredKey>,
    #[serde(default)]
    bindings: BTreeMap<String, String>,
}

pub(crate) struct Store {
    _lock: fs::File,
    path: PathBuf,
    pub settings: Settings,
    keys: Vec<StoredKey>,
    bindings: BTreeMap<String, String>,
}
impl Store {
    pub fn open(directory: &Path) -> Result<Self> {
        fs::create_dir_all(directory).map_err(|_| "Cannot create Developer API storage.")?;
        let mut options = fs::OpenOptions::new();
        options.read(true).write(true).create(true).truncate(false);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let lock = options
            .open(directory.join("developer-api.lock"))
            .map_err(|_| "Cannot open Developer API owner lock.")?;
        lock.try_lock_exclusive()
            .map_err(|_| "Developer API storage already has an owner.")?;
        let path = directory.join("developer-api.json");
        let doc = match fs::symlink_metadata(&path) {
            Ok(info) => {
                if !info.is_file() || info.len() > 1024 * 1024 {
                    return Err("Invalid Developer API storage.".into());
                }
                #[cfg(unix)]
                {
                    use std::os::unix::fs::MetadataExt;
                    if info.mode() & 0o077 != 0 {
                        return Err("Developer API storage must be private (0600).".into());
                    }
                }
                let doc: Document = serde_json::from_slice(
                    &fs::read(&path).map_err(|_| "Cannot read Developer API storage.")?,
                )
                .map_err(|_| "Invalid Developer API storage.")?;
                if doc.version != 1 || doc.keys.len() > 128 {
                    return Err("Unsupported Developer API storage.".into());
                }
                doc.settings.validate()?;
                doc
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Document {
                version: 1,
                settings: Settings::default(),
                keys: vec![],
                bindings: BTreeMap::new(),
            },
            Err(_) => return Err("Cannot inspect Developer API storage.".into()),
        };
        Ok(Self {
            _lock: lock,
            path,
            settings: doc.settings,
            keys: doc.keys,
            bindings: doc.bindings,
        })
    }
    fn persist(&self, settings: &Settings, keys: &[StoredKey]) -> Result<()> {
        let mut file =
            tempfile::NamedTempFile::new_in(self.path.parent().ok_or("Invalid storage path.")?)
                .map_err(|_| "Cannot prepare Developer API storage.")?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.as_file()
                .set_permissions(fs::Permissions::from_mode(0o600))
                .map_err(|_| "Cannot protect API storage.")?;
        }
        let encoded = serde_json::to_vec(&Document {
            version: 1,
            settings: settings.clone(),
            keys: keys.to_vec(),
            bindings: self.bindings.clone(),
        })
        .map_err(|_| "Cannot encode Developer API settings.")?;
        if encoded.len() > 1024 * 1024 {
            return Err("Developer API storage limit reached.".into());
        }
        file.write_all(&encoded)
            .map_err(|_| "Cannot write Developer API settings.")?;
        file.flush()
            .and_then(|_| file.as_file().sync_all())
            .map_err(|_| "Cannot save Developer API settings.")?;
        file.persist(&self.path)
            .map_err(|_| "Cannot commit Developer API settings.")?;
        // Unix needs a directory fsync to make the rename durable. Windows cannot
        // open a directory as a file, and its replace-on-rename is already
        // flushed with the file above.
        #[cfg(unix)]
        fs::File::open(self.path.parent().unwrap())
            .and_then(|d| d.sync_all())
            .map_err(|_| "Cannot sync Developer API settings.")?;
        Ok(())
    }
    pub fn configure(&mut self, settings: Settings) -> Result<()> {
        settings.validate()?;
        self.persist(&settings, &self.keys)?;
        self.settings = settings;
        Ok(())
    }
    pub fn issue(&mut self, args: IssueKey) -> Result<IssuedKey> {
        let at = now();
        if self.keys.len() >= 128
            || args.name.trim().is_empty()
            || args.name.len() > 80
            || !models_valid(&args.models)
            || args.agents.len() > 32
            || args.agents.iter().any(|a| !identifier(a))
            || args.models.is_empty() && args.agents.is_empty()
            || args
                .models
                .iter()
                .any(|m| !self.settings.models.contains(m))
            || args
                .agents
                .iter()
                .any(|a| !self.settings.agents.contains(a))
            || !(1..=600).contains(&args.requests_per_minute)
            || !(1..=16).contains(&args.max_concurrent)
            || args.expires_at <= at
            || args.expires_at > at + 366 * 86400
        {
            return Err(
                "Select shared resources and valid key limits (expiry up to one year).".into(),
            );
        }
        let key = ClientKey {
            id: Uuid::new_v4().simple().to_string(),
            name: args.name.trim().into(),
            models: args.models,
            agents: args.agents,
            requests_per_minute: args.requests_per_minute,
            max_concurrent: args.max_concurrent,
            expires_at: args.expires_at,
            revoked: false,
            created_at: at,
            allow_approvals: args.allow_approvals,
        };
        let secret = format!(
            "sk-assistant-{}{}",
            Uuid::new_v4().simple(),
            Uuid::new_v4().simple()
        );
        let stored = StoredKey {
            key: key.clone(),
            verifier: Sha256::digest(secret.as_bytes()).into(),
        };
        let mut keys = self.keys.clone();
        keys.push(stored);
        self.persist(&self.settings, &keys)?;
        self.keys = keys;
        Ok(IssuedKey { key, secret })
    }
    pub fn revoke(&mut self, id: &str) -> Result<()> {
        let mut keys = self.keys.clone();
        let key = keys
            .iter_mut()
            .find(|k| k.key.id == id)
            .ok_or("Unknown API key.")?;
        key.key.revoked = true;
        self.persist(&self.settings, &keys)?;
        self.keys = keys;
        Ok(())
    }
    pub fn remember(&mut self, key: &str, alias: &str, kind: &str, id: &str) -> Result<()> {
        if id.is_empty()
            || id.len() > 256
            || !id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"-_:.".contains(&c))
        {
            return Err("Invalid upstream resource identity.".into());
        }
        let binding = format!("{alias}/{kind}/{id}");
        if let Some(owner) = self.bindings.get(&binding) {
            return if owner == key {
                Ok(())
            } else {
                Err("Resource belongs to another API client.".into())
            };
        }
        if self.bindings.len() >= 4096 {
            return Err("API resource ownership limit reached.".into());
        }
        self.bindings.insert(binding.clone(), key.into());
        if let Err(e) = self.persist(&self.settings, &self.keys) {
            self.bindings.remove(&binding);
            return Err(e);
        }
        Ok(())
    }
    pub fn owns(&self, key: &str, alias: &str, kind: &str, id: &str) -> bool {
        self.bindings
            .get(&format!("{alias}/{kind}/{id}"))
            .is_some_and(|owner| owner == key)
    }
    pub fn keys(&self) -> Vec<ClientKey> {
        self.keys.iter().map(|s| s.key.clone()).collect()
    }
    pub fn authenticate(&self, secret: &str) -> Option<ClientKey> {
        let hash: [u8; 32] = Sha256::digest(secret.as_bytes()).into();
        // Compare every verifier so the store doesn't expose a prefix lookup oracle.
        let mut found = None;
        for s in &self.keys {
            if bool::from(s.verifier.ct_eq(&hash)) && !s.key.revoked && s.key.expires_at > now() {
                found = Some(s.key.clone());
            }
        }
        found
    }
    pub fn live(&self, id: &str) -> bool {
        self.settings.enabled
            && self
                .keys
                .iter()
                .any(|s| s.key.id == id && !s.key.revoked && s.key.expires_at > now())
    }
}
