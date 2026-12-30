//! Immutable build-selected product identity. This is not an account or trust join.
use std::sync::{LazyLock, OnceLock};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NativeProductIdentity {
    pub(crate) bundle_identifier: String,
    pub(crate) pairing_service: String,
    pub(crate) openrtc_service: String,
    pub(crate) transport_service: String,
    pub(crate) fabric_signing_key_ref: String,
    pub(crate) fabric_token_service: String,
    pub(crate) fabric_http_address: String,
    pub(crate) fabric_proxy_address: String,
    existing_runtime_only: bool,
    client_workspace_only: bool,
    headless_host: bool,
}
impl Default for NativeProductIdentity {
    fn default() -> Self {
        Self {
            bundle_identifier: "app.openrtc.avatar.desktop".into(),
            pairing_service: "app.openrtc.avatar.pairing".into(),
            openrtc_service: "app.openrtc.avatar.desktop.openrtc-v2".into(),
            transport_service: "app.openrtc.avatar.desktop.transport-trust".into(),
            fabric_signing_key_ref: "app.openrtc.avatar.desktop.fabric-signing-key-v1".into(),
            fabric_token_service: "app.openrtc.avatar.desktop.fabric-owner-v1".into(),
            fabric_http_address: "127.0.0.1:7337".into(),
            fabric_proxy_address: "127.0.0.1:7338".into(),
            existing_runtime_only: false,
            client_workspace_only: false,
            headless_host: false,
        }
    }
}
impl NativeProductIdentity {
    pub(crate) const DEVELOPMENT_ID: &'static str = "app.openrtc.avatar.desktop.dev";

    #[cfg(feature = "standalone")]
    pub(crate) fn standalone(identifier: &str) -> Result<Self, String> {
        if cfg!(debug_assertions) && identifier == Self::DEVELOPMENT_ID {
            return Self::namespaced(identifier, 7367, 7368);
        }
        let baseline = Self::default();
        baseline.validate_identifier(identifier)?;
        Ok(baseline)
    }

    pub(crate) fn is_development(&self) -> bool {
        cfg!(debug_assertions) && self.bundle_identifier == Self::DEVELOPMENT_ID
    }

    /// Derive isolated services from a reviewed bundle ID and two explicit loopback ports.
    pub fn namespaced(
        bundle_identifier: &str,
        http_port: u16,
        proxy_port: u16,
    ) -> Result<Self, String> {
        if [
            "app.openrtc.avatar",
            "app.openrtc.avatar.desktop",
            "app.openrtc.assistant",
            "app.openrtc.assistant.desktop",
        ]
        .contains(&bundle_identifier)
            || bundle_identifier.len() > 200
            || bundle_identifier.split('.').count() < 3
            || bundle_identifier.split('.').any(|part| {
                part.is_empty()
                    || !part.bytes().all(|byte| {
                        byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-'
                    })
            })
        {
            return Err(
                "Derivative requires a distinct lowercase reverse-domain bundle identifier".into(),
            );
        }
        if http_port < 1024
            || proxy_port < 1024
            || http_port == proxy_port
            || [http_port, proxy_port]
                .iter()
                .any(|port| [7337, 7338].contains(port))
        {
            return Err(
                "Derivative requires distinct unprivileged Fabric ports outside baseline 7337/7338"
                    .into(),
            );
        }
        Ok(Self {
            bundle_identifier: bundle_identifier.into(),
            pairing_service: format!("{bundle_identifier}.pairing"),
            openrtc_service: format!("{bundle_identifier}.openrtc-v2"),
            transport_service: format!("{bundle_identifier}.transport-trust"),
            fabric_signing_key_ref: format!("{bundle_identifier}.fabric-signing-key-v1"),
            fabric_token_service: format!("{bundle_identifier}.fabric-owner-v1"),
            fabric_http_address: format!("127.0.0.1:{http_port}"),
            fabric_proxy_address: format!("127.0.0.1:{proxy_port}"),
            existing_runtime_only: false,
            client_workspace_only: false,
            headless_host: false,
        })
    }
    /// Build-selected QA policy: use existing resources without installing or updating Hermes.
    /// This is immutable after composition and cannot change the baseline product policy.
    /// It does not constrain inference, tool network access, or paid provider costs.
    pub fn with_existing_runtime_only(mut self) -> Result<Self, String> {
        if self.bundle_identifier == "app.openrtc.avatar.desktop" {
            return Err("The baseline product retains its existing runtime preparation policy".into());
        }
        self.existing_runtime_only = true;
        Ok(self)
    }
    /// Select the existing client repository allowlist before its first open.
    /// A derivative must also prohibit runtime installation; this is not a trust grant.
    pub fn with_client_workspace_only(mut self) -> Result<Self, String> {
        if self.bundle_identifier == "app.openrtc.avatar.desktop" || !self.existing_runtime_only {
            return Err("Client-only composition requires an isolated existing-runtime-only product".into());
        }
        self.client_workspace_only = true;
        Ok(self)
    }
    pub(crate) fn uses_client_workspace(&self) -> bool {
        self.client_workspace_only
    }
    /// Minimal headless host mode for a namespaced secondary instance: no GUI overlay,
    /// no local model server auto-resume, no file search indexing, and no host API listeners.
    pub fn with_headless_host(mut self) -> Result<Self, String> {
        if self.bundle_identifier == "app.openrtc.avatar.desktop" {
            return Err("Headless host mode requires an isolated namespaced product identity".into());
        }
        self.headless_host = true;
        Ok(self)
    }
    pub(crate) fn is_headless_host(&self) -> bool {
        self.headless_host
    }
    pub(crate) fn permits_runtime_installation(&self) -> bool {
        !self.existing_runtime_only
    }
    pub(crate) fn validate_directory_overrides(
        &self,
        present: impl Fn(&str) -> bool,
    ) -> Result<(), String> {
        if !self.is_baseline() {
            for variable in [
                "ASSISTANT_DEV_CREDENTIAL_DIR",
                "ASSISTANT_E2E_CREDENTIAL_DIR",
                "ASSISTANT_E2E_HARNESS_DIR",
                "ASSISTANT_NATIVE_APP_E2E_OPENRTC_DATA_DIR",
            ] {
                // The contributor launcher supplies a dedicated, owner-only key directory.
                if variable == "ASSISTANT_DEV_CREDENTIAL_DIR" && self.is_development() {
                    continue;
                }
                if present(variable) {
                    return Err(format!("Derivative cannot share credential or runtime directory overrides: {variable}"));
                }
            }
        }
        Ok(())
    }
    pub(crate) fn is_baseline(&self) -> bool {
        self == &Self::default()
    }
    pub(crate) fn validate_identifier(&self, identifier: &str) -> Result<(), String> {
        if self.bundle_identifier != identifier {
            return Err("Tauri context and native product identity differ".into());
        }
        Ok(())
    }
}
static BASELINE: LazyLock<NativeProductIdentity> = LazyLock::new(NativeProductIdentity::default);
static SELECTED: OnceLock<NativeProductIdentity> = OnceLock::new();
pub(crate) fn current() -> &'static NativeProductIdentity {
    SELECTED.get().unwrap_or(&BASELINE)
}
pub(crate) fn select(identity: NativeProductIdentity) -> Result<(), String> {
    select_into(&SELECTED, identity)
}
fn select_into(
    slot: &OnceLock<NativeProductIdentity>,
    identity: NativeProductIdentity,
) -> Result<(), String> {
    slot.set(identity)
        .map_err(|_| "Native product identity was already selected".into())
}
pub(crate) fn admin_url(path: &str) -> String {
    format!("http://{}{path}", current().fabric_http_address)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    #[cfg(all(feature = "standalone", debug_assertions))]
    fn contributor_build_uses_its_own_services_and_rejects_test_overrides() {
        let dev = NativeProductIdentity::standalone(NativeProductIdentity::DEVELOPMENT_ID).unwrap();
        assert!(dev.is_development());
        assert!(!dev.is_baseline());
        assert_ne!(dev.openrtc_service, NativeProductIdentity::default().openrtc_service);
        assert!(dev.validate_directory_overrides(|key| key == "ASSISTANT_DEV_CREDENTIAL_DIR").is_ok());
        assert!(dev.validate_directory_overrides(|key| key == "ASSISTANT_E2E_HARNESS_DIR").is_err());
        assert!(NativeProductIdentity::standalone("app.openrtc.avatar.other").is_err());
    }
    #[test]
    fn baseline_identity_is_unchanged() {
        let baseline = NativeProductIdentity::default();
        assert_eq!(baseline.pairing_service, "app.openrtc.avatar.pairing");
        assert_eq!(
            baseline.openrtc_service,
            "app.openrtc.avatar.desktop.openrtc-v2"
        );
        assert_eq!(
            baseline.transport_service,
            "app.openrtc.avatar.desktop.transport-trust"
        );
        assert_eq!(
            baseline.fabric_signing_key_ref,
            "app.openrtc.avatar.desktop.fabric-signing-key-v1"
        );
        assert_eq!(
            baseline.fabric_token_service,
            "app.openrtc.avatar.desktop.fabric-owner-v1"
        );
        assert_eq!(baseline.fabric_http_address, "127.0.0.1:7337");
        assert_eq!(baseline.fabric_proxy_address, "127.0.0.1:7338");
    }
    #[test]
    fn derivative_has_no_baseline_services_or_ports() {
        let a =
            NativeProductIdentity::namespaced("app.openrtc.avatar.preview", 7347, 7348).unwrap();
        let b = NativeProductIdentity::default();
        assert_ne!(a.pairing_service, b.pairing_service);
        assert_ne!(a.openrtc_service, b.openrtc_service);
        assert_ne!(a.transport_service, b.transport_service);
        assert_ne!(a.fabric_signing_key_ref, b.fabric_signing_key_ref);
        assert_ne!(a.fabric_token_service, b.fabric_token_service);
        assert!(a
            .validate_identifier("app.openrtc.avatar.desktop")
            .is_err());
        assert!(a
            .validate_identifier("app.openrtc.avatar.preview")
            .is_ok());
    }
    #[test]
    fn rejects_aliases_and_reserved_ports() {
        for id in [
            "app.openrtc.avatar",
            "app.openrtc.avatar.desktop",
            "app.openrtc.assistant",
            "app.openrtc.assistant.desktop",
            "",
            "A.b.c",
            "a..c",
            "a/b.c.d",
        ] {
            assert!(NativeProductIdentity::namespaced(id, 7347, 7348).is_err());
        }
        for ports in [(7337, 7348), (7347, 7338), (7347, 7347), (80, 7348)] {
            assert!(NativeProductIdentity::namespaced(
                "app.openrtc.avatar.preview",
                ports.0,
                ports.1
            )
            .is_err());
        }
    }
    #[test]
    fn directory_overrides_cannot_alias_derivative_credentials() {
        let a =
            NativeProductIdentity::namespaced("app.openrtc.avatar.preview", 7347, 7348).unwrap();
        assert!(a.validate_directory_overrides(|_| false).is_ok());
        assert!(a
            .validate_directory_overrides(|name| name == "ASSISTANT_DEV_CREDENTIAL_DIR")
            .is_err());
        assert!(NativeProductIdentity::default()
            .validate_directory_overrides(|_| true)
            .is_ok());
    }
    #[test]
    fn existing_runtime_policy_is_explicit_and_keeps_product_isolation() {
        let normal = NativeProductIdentity::namespaced("app.openrtc.avatar.qa-20261003", 7357, 7358).unwrap();
        assert!(normal.permits_runtime_installation());
        let pinned = normal.clone().with_existing_runtime_only().unwrap();
        assert!(!pinned.permits_runtime_installation());
        assert_eq!(pinned.bundle_identifier, normal.bundle_identifier);
        assert_eq!(pinned.pairing_service, normal.pairing_service);
        assert_eq!(pinned.fabric_http_address, normal.fabric_http_address);
        assert!(pinned.validate_directory_overrides(|name| name == "ASSISTANT_E2E_HARNESS_DIR").is_err());
        let slot = OnceLock::new();
        select_into(&slot, pinned.clone()).unwrap();
        assert!(select_into(&slot, normal).is_err());
        assert_eq!(slot.get(), Some(&pinned));
        assert!(NativeProductIdentity::default().permits_runtime_installation());
        assert!(NativeProductIdentity::default().with_existing_runtime_only().is_err());
    }
    #[test]
    fn client_repository_mode_requires_isolated_immutable_composition() {
        assert!(!NativeProductIdentity::default().uses_client_workspace());
        assert!(NativeProductIdentity::default().with_client_workspace_only().is_err());
        let normal = NativeProductIdentity::namespaced("app.openrtc.avatar.receiver.qa-20261003", 7377, 7378).unwrap();
        assert!(normal.clone().with_client_workspace_only().is_err());
        let client = normal.with_existing_runtime_only().unwrap().with_client_workspace_only().unwrap();
        assert!(client.uses_client_workspace());
        assert!(!client.permits_runtime_installation());
        let slot = OnceLock::new();
        select_into(&slot, client.clone()).unwrap();
        assert!(select_into(&slot, NativeProductIdentity::default()).is_err());
        assert_eq!(slot.get(), Some(&client));
    }
    #[test]
    fn headless_host_mode_requires_namespaced_identity() {
        assert!(NativeProductIdentity::default().with_headless_host().is_err());
        let headless = NativeProductIdentity::namespaced("app.openrtc.avatar.reviewer", 7437, 7438)
            .unwrap()
            .with_headless_host()
            .unwrap();
        assert!(headless.is_headless_host());
        assert!(!headless.is_baseline());
    }
    #[test]
    fn selection_cannot_be_replaced() {
        let slot = OnceLock::new();
        let a =
            NativeProductIdentity::namespaced("app.openrtc.avatar.preview", 7347, 7348).unwrap();
        select_into(&slot, a.clone()).unwrap();
        assert!(select_into(&slot, NativeProductIdentity::default()).is_err());
        assert_eq!(slot.get(), Some(&a));
    }
}
