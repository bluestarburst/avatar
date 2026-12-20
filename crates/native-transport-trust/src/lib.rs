//! Native Ed25519 transport identity used by OpenRTC's Tauri trust provider.
//!
//! Storage is injected by each native shell so policy stays app-owned. Only
//! public metadata and detached signatures are returned to the WebView.

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use ed25519_dalek::{Signer, SigningKey};
use sha2::{Digest, Sha256};

pub mod openrtc_device;

pub const SECRET_BYTES: usize = 32;

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransportTrustIdentitySnapshot {
    pub public_key_base64: String,
    pub fingerprint: String,
    pub backend: &'static str,
    pub durable: bool,
}

pub fn get_or_create(
    backend: &'static str,
    load: impl FnOnce() -> Result<Option<Vec<u8>>, String>,
    persist: impl FnOnce(&[u8]) -> Result<(), String>,
) -> Result<TransportTrustIdentitySnapshot, String> {
    let secret = match load()? {
        Some(secret) => validate_secret(secret)?,
        None => {
            let mut secret = vec![0_u8; SECRET_BYTES];
            getrandom::fill(&mut secret)
                .map_err(|error| format!("generate transport trust identity: {error}"))?;
            persist(&secret)?;
            secret
        }
    };
    snapshot(&secret, backend)
}

pub fn sign(
    challenge: &str,
    load: impl FnOnce() -> Result<Option<Vec<u8>>, String>,
) -> Result<String, String> {
    let secret = load()?.ok_or_else(|| "transport trust identity is missing".to_string())?;
    let secret = validate_secret(secret)?;
    let challenge = BASE64
        .decode(challenge.trim())
        .map_err(|error| format!("decode transport trust challenge: {error}"))?;
    let signing_key = signing_key(&secret)?;
    Ok(BASE64.encode(signing_key.sign(&challenge).to_bytes()))
}

fn snapshot(
    secret: &[u8],
    backend: &'static str,
) -> Result<TransportTrustIdentitySnapshot, String> {
    let signing_key = signing_key(secret)?;
    let public_key = signing_key.verifying_key().to_bytes();
    let fingerprint = Sha256::digest(public_key)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    Ok(TransportTrustIdentitySnapshot {
        public_key_base64: BASE64.encode(public_key),
        fingerprint,
        backend,
        durable: true,
    })
}

fn signing_key(secret: &[u8]) -> Result<SigningKey, String> {
    let bytes: [u8; SECRET_BYTES] = secret
        .try_into()
        .map_err(|_| "transport trust identity must be 32 bytes".to_string())?;
    Ok(SigningKey::from_bytes(&bytes))
}

fn validate_secret(secret: Vec<u8>) -> Result<Vec<u8>, String> {
    if secret.len() != SECRET_BYTES {
        return Err("transport trust identity must be 32 bytes".into());
    }
    Ok(secret)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signature, Verifier, VerifyingKey};
    use std::cell::RefCell;

    #[test]
    fn creates_reloads_and_signs_without_exposing_private_key() {
        let stored = RefCell::new(None::<Vec<u8>>);
        let first = get_or_create(
            "native-local",
            || Ok(stored.borrow().clone()),
            |secret| {
                *stored.borrow_mut() = Some(secret.to_vec());
                Ok(())
            },
        )
        .unwrap();
        let second = get_or_create(
            "native-local",
            || Ok(stored.borrow().clone()),
            |_| panic!("an existing identity must not be replaced"),
        )
        .unwrap();
        assert_eq!(first.fingerprint, second.fingerprint);
        assert_eq!(first.backend, "native-local");

        let challenge = BASE64.encode(b"challenge");
        let signature = sign(&challenge, || Ok(stored.borrow().clone())).unwrap();
        let public: [u8; 32] = BASE64
            .decode(first.public_key_base64)
            .unwrap()
            .try_into()
            .unwrap();
        let signature = Signature::from_slice(&BASE64.decode(signature).unwrap()).unwrap();
        VerifyingKey::from_bytes(&public)
            .unwrap()
            .verify(b"challenge", &signature)
            .unwrap();
    }

    #[test]
    fn rejects_missing_or_malformed_identity_material() {
        assert!(sign("YQ==", || Ok(None)).is_err());
        assert!(get_or_create("native-local", || Ok(Some(vec![1; 31])), |_| Ok(())).is_err());
    }
}
