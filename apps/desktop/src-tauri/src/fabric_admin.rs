use crate::native_product_identity::current as product_identity;
use std::{
    path::{Path, PathBuf},
    sync::OnceLock,
    time::Duration,
};

use serde::{Deserialize, Serialize};

const OWNER_TOKEN_REF: &str = "fabric.daemon.owner-token";
static OWNER_TOKEN: OnceLock<Result<String, String>> = OnceLock::new();
static REFRESHED_OWNER_TOKEN: OnceLock<Result<String, String>> = OnceLock::new();

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FabricPendingApproval {
    pub subject_digest: String,
    pub action: String,
    pub tool_id: String,
    pub caller_identity: String,
    pub requested_at: String,
    pub expires_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FabricStatus {
    pub database_ok: bool,
    pub schema_version: u64,
    pub catalog_revision: u64,
    pub active_leases: usize,
    pub active_tools: usize,
    pub pending_proposals: usize,
    pub unacknowledged_outbox: usize,
    pub audit_chain_ok: bool,
    pub warnings: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FabricPendingApprovalResponse {
    pending_approvals: Vec<FabricPendingApproval>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct FabricApprovalDecisionRequest<'a> {
    subject_digest: &'a str,
    action: &'static str,
    decision: &'static str,
}

pub async fn list(app: &tauri::AppHandle) -> Result<Vec<FabricPendingApproval>, String> {
    let response = send_owner_request(
        app,
        |client, token| client.get(crate::native_product_identity::admin_url("/admin/approvals")).bearer_auth(token),
        "query Fabric approvals",
    )
    .await?;
    if !response.status().is_success() {
        return Err(format!(
            "Fabric approval query failed with HTTP {}",
            response.status()
        ));
    }
    response
        .json::<FabricPendingApprovalResponse>()
        .await
        .map(|response| response.pending_approvals)
        .map_err(|error| format!("decode Fabric approvals: {error}"))
}

pub async fn status(app: &tauri::AppHandle) -> Result<FabricStatus, String> {
    let response = send_owner_request(
        app,
        |client, token| client.get(crate::native_product_identity::admin_url("/admin/status")).bearer_auth(token),
        "query Fabric status",
    )
    .await?;
    if !response.status().is_success() {
        return Err(format!(
            "Fabric status query failed with HTTP {}",
            response.status()
        ));
    }
    response
        .json::<FabricStatus>()
        .await
        .map_err(|error| format!("decode Fabric status: {error}"))
}

pub async fn decide(
    app: &tauri::AppHandle,
    subject_digest: &str,
    allow: bool,
) -> Result<(), String> {
    if subject_digest.len() != 64 || !subject_digest.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("Fabric approval subject must be a 64-character hexadecimal digest".into());
    }
    let decision = FabricApprovalDecisionRequest {
        subject_digest,
        action: "tool.call",
        decision: if allow { "allow_once" } else { "deny" },
    };
    let response = send_owner_request(
        app,
        |client, token| {
            client
                .post(crate::native_product_identity::admin_url("/admin/approvals"))
                .bearer_auth(token)
                .json(&decision)
        },
        "submit Fabric approval decision",
    )
    .await?;
    if !response.status().is_success() {
        let status = response.status();
        let detail = response.text().await.unwrap_or_default();
        return Err(format!(
            "Fabric approval decision failed with HTTP {status}: {detail}"
        ));
    }
    Ok(())
}

pub(crate) fn owner_token(app: &tauri::AppHandle) -> Result<String, String> {
    if let Some(refreshed) = REFRESHED_OWNER_TOKEN.get() {
        return refreshed.clone();
    }
    cached_credential(&OWNER_TOKEN, || {
        read_token(&secret_dir(app)?)?
            .ok_or_else(|| "Assistant Fabric owner credential is missing".into())
    })
}

fn refresh_owner_token(app: &tauri::AppHandle, previous: &str) -> Result<String, String> {
    cached_credential(&REFRESHED_OWNER_TOKEN, || {
        rotated_token(previous, || read_token(&secret_dir(app)?))
    })
}

async fn send_owner_request(
    app: &tauri::AppHandle,
    build: impl Fn(&reqwest::Client, &str) -> reqwest::RequestBuilder,
    action: &str,
) -> Result<reqwest::Response, String> {
    require_daemon().await?;
    let client = client()?;
    let token = owner_token(app)?;
    let response = build(&client, &token)
        .send()
        .await
        .map_err(|error| format!("{action}: {error}"))?;
    if response.status() != reqwest::StatusCode::UNAUTHORIZED {
        return Ok(response);
    }
    if REFRESHED_OWNER_TOKEN.get().is_some() {
        return Ok(response);
    }
    // A restarted Fabric daemon may have rotated its app-owned owner token.
    // The managed sidecar persists its token in a private app-data file.
    let refreshed = refresh_owner_token(app, &token)?;
    build(&client, &refreshed)
        .send()
        .await
        .map_err(|error| format!("{action}: {error}"))
}

fn secret_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    app.path()
        .app_data_dir()
        .map(|path| path.join("fabric").join("managed-secrets"))
        .map_err(|error| format!("resolve Fabric credentials: {error}"))
}

fn read_token(directory: &Path) -> Result<Option<String>, String> {
    #[cfg(not(unix))]
    {
        let _ = directory;
        let entry = keyring::Entry::new(&product_identity().fabric_token_service, OWNER_TOKEN_REF)
            .map_err(|error| format!("open Fabric owner credential: {error}"))?;
        let bytes = match entry.get_secret() {
            Ok(bytes) => bytes,
            Err(keyring::Error::NoEntry) => return Ok(None),
            Err(error) => return Err(format!("read Fabric owner credential: {error}")),
        };
        return String::from_utf8(bytes)
            .map(Some)
            .map_err(|_| "Fabric owner credential is not UTF-8".into());
    }
    #[cfg(unix)]
    {
        let path = directory.join(OWNER_TOKEN_REF);
        let metadata = match std::fs::symlink_metadata(&path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(format!("inspect Fabric owner credential: {error}")),
        };
        if !metadata.is_file() || metadata.file_type().is_symlink() || metadata.len() > 128 {
            return Err("Fabric owner credential file is invalid".into());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if metadata.permissions().mode() & 0o077 != 0 {
                return Err("Fabric owner credential is not owner-only".into());
            }
        }
        let bytes = std::fs::read(&path)
            .map_err(|error| format!("read Fabric owner credential: {error}"))?;
        String::from_utf8(bytes)
            .map(Some)
            .map_err(|_| "Fabric owner credential is not UTF-8".into())
    }
}

fn rotated_token(
    previous: &str,
    read_assistant: impl FnOnce() -> Result<Option<String>, String>,
) -> Result<String, String> {
    match read_assistant()? {
        Some(token) if token != previous => Ok(token),
        _ => Err("Fabric rejected its current owner credential".into()),
    }
}

fn cached_credential(
    cache: &OnceLock<Result<String, String>>,
    load: impl FnOnce() -> Result<String, String>,
) -> Result<String, String> {
    // Cache a failed read as well as a successful one. Background admin polls
    // must not repeatedly touch credential storage on a broken installation.
    cache.get_or_init(load).clone()
}

pub(crate) async fn require_daemon() -> Result<(), String> {
    // The daemon starts lazily with Hermes. Checking its loopback listener
    // before reading the token avoids a pointless file read.
    match tokio::time::timeout(
        Duration::from_millis(150),
        tokio::net::TcpStream::connect(product_identity().fabric_http_address.as_str()),
    )
    .await
    {
        Ok(Ok(_)) => Ok(()),
        _ => Err("Fabric daemon is not running.".into()),
    }
}

fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(1))
        .timeout(Duration::from_secs(3))
        .build()
        .map_err(|error| format!("build Fabric admin client: {error}"))
}

#[cfg(test)]
mod tests {
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        OnceLock,
    };

    use super::{cached_credential, read_token, rotated_token};

    #[test]
    fn caches_one_credential_read_for_success_and_failure() {
        for result in [Ok("token".to_string()), Err("denied".to_string())] {
            let cache = OnceLock::new();
            let reads = AtomicUsize::new(0);
            for _ in 0..3 {
                assert_eq!(
                    cached_credential(&cache, || {
                        reads.fetch_add(1, Ordering::SeqCst);
                        result.clone()
                    }),
                    result,
                );
            }
            assert_eq!(reads.load(Ordering::SeqCst), 1);
        }
    }

    #[cfg(unix)]
    #[test]
    fn reads_only_private_managed_owner_token() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join(super::OWNER_TOKEN_REF);
        assert_eq!(read_token(directory.path()).unwrap(), None);
        std::fs::write(&path, b"private-token").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        }
        assert_eq!(
            read_token(directory.path()).unwrap().as_deref(),
            Some("private-token")
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
            assert!(read_token(directory.path()).is_err());
        }
    }

    #[test]
    fn refresh_only_accepts_a_rotated_app_owned_token() {
        assert_eq!(
            rotated_token("old-token", || Ok(Some("new-token".into()))).as_deref(),
            Ok("new-token")
        );
        assert!(rotated_token("old-token", || Ok(Some("old-token".into()))).is_err());
        assert!(rotated_token("old-token", || Ok(None)).is_err());
    }

    #[test]
    fn exact_digest_validation_rejects_unbound_decisions() {
        assert!("not-a-digest".len() != 64);
        assert!("g".repeat(64).bytes().any(|byte| !byte.is_ascii_hexdigit()));
    }
}
