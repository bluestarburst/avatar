//! Native execution observations for optional presentation extensions.
//! No WebView command, task executor, scheduler, or additional input owner.
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use ed25519_dalek::{Signer, SigningKey};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use tauri::Manager;
use zeroize::Zeroizing;

/// Ephemeral native authority for one managed Fabric daemon generation. Only
/// the public key crosses into Hermes; neither the key nor proof enters UI state.
pub(crate) struct NativeFabricCaller {
    key: Mutex<Option<SigningKey>>,
}
impl NativeFabricCaller {
    pub fn new() -> Self {
        Self {
            key: Mutex::new(None),
        }
    }
    pub fn rotate(&self) -> Result<String, String> {
        let mut secret = Zeroizing::new([0u8; 32]);
        getrandom::fill(secret.as_mut()).map_err(|_| "Native caller entropy is unavailable.")?;
        let key = SigningKey::from_bytes(&secret);
        let public = URL_SAFE_NO_PAD.encode(key.verifying_key().as_bytes());
        *self
            .key
            .lock()
            .map_err(|_| "Native caller authority is unavailable.")? = Some(key);
        Ok(public)
    }
    pub fn public_key(&self) -> Option<String> {
        self.key
            .lock()
            .ok()?
            .as_ref()
            .map(|key| URL_SAFE_NO_PAD.encode(key.verifying_key().as_bytes()))
    }
    pub fn retire(&self) {
        if let Ok(mut key) = self.key.lock() {
            *key = None;
        }
    }
    fn attest(
        &self,
        request: &NativeCallerRequest,
        device: &str,
        profile: &str,
    ) -> Result<Value, String> {
        let invalid =
            || "Fabric caller request does not belong to the native execution owner.".to_string();
        if profile == "assistant-companion"
            || device.is_empty()
            || profile.is_empty()
            || request.session_id.is_empty()
            || request.request_id.is_empty()
            || request.tool_name.is_empty()
            || request.tool_name.len() > 256
            || !request.arguments.is_object()
            || serde_json::to_vec(&request.arguments)
                .map_err(|_| invalid())?
                .len()
                > 24 * 1024
        {
            return Err(invalid());
        }
        let caller = format!("assistant.native-hermes.v1:{}", URL_SAFE_NO_PAD.encode(serde_json::to_vec(&json!({
            "deviceId":device, "profileId":profile, "sessionId":request.session_id, "runId":request.request_id
        })).map_err(|_| invalid())?));
        if caller.len() > 1024 {
            return Err(invalid());
        }
        let key = self.key.lock().map_err(|_| invalid())?;
        let key = key.as_ref().ok_or_else(invalid)?;
        if URL_SAFE_NO_PAD.encode(key.verifying_key().as_bytes()) != request.public_key {
            return Err(invalid());
        }
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|_| invalid())?
            .as_millis();
        let now = i64::try_from(now).map_err(|_| invalid())?;
        let payload = serde_json::to_vec(&json!({"version":1, "audience":"fabric.mcp.caller.v1", "callerIdentity":caller,
            "toolName":request.tool_name, "arguments":request.arguments, "issuedAtMs":now,
            "expiresAtMs":now.checked_add(30000).ok_or_else(invalid)?, "nonce":uuid::Uuid::new_v4().to_string()})).map_err(|_| invalid())?;
        Ok(
            json!({"payload":URL_SAFE_NO_PAD.encode(&payload), "signature":URL_SAFE_NO_PAD.encode(key.sign(&payload).to_bytes())}),
        )
    }
}
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct NativeCallerRequest {
    pub session_id: String,
    pub request_id: String,
    pub tool_name: String,
    pub arguments: Value,
    pub public_key: String,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum NativeHermesExecutionPhase {
    Started,
    Ended,
}

#[derive(Clone)]
pub struct NativeHermesExecution {
    pub phase: NativeHermesExecutionPhase,
    pub run_id: String,
    pub session_id: String,
    pub device_id: String,
    pub profile_id: String,
}

/// Installed only by native product composition. Frontend events are never
/// admission evidence. The hook must be quick and must not inject input.
#[derive(Clone)]
pub struct NativeHermesPresentationHost {
    pub execution: Arc<dyn Fn(&tauri::AppHandle, NativeHermesExecution) + Send + Sync>,
    pub request: Option<
        Arc<
            dyn Fn(tauri::AppHandle) -> crate::avatar_presentation::NativePresentationHandler
                + Send
                + Sync,
        >,
    >,
}

/// Native product control, deliberately absent from the general WebView IPC.
/// The Avatar owner supplies its current execution; Hermes owns cancellation.
pub fn stop_native_guidance(app: &tauri::AppHandle, event: NativeHermesExecution) -> Result<(), String> {
    if std::env::var("ASSISTANT_AVATAR_GUIDANCE_VERSION").as_deref() != Ok("1")
        || event.phase != NativeHermesExecutionPhase::Started
        || !matches!(event.profile_id.as_str(), "default" | "builder" | "researcher" | "orchestrator")
        || crate::device_identity::load_or_create(app)? != event.device_id {
        return Err("Native guidance control is unavailable for this execution.".into());
    }
    let desktop = app.try_state::<Arc<Mutex<crate::hermes_desktop_admission::DesktopAdmission>>>()
        .ok_or("Native desktop execution is unavailable.")?;
    desktop.lock().map_err(|_| "Native desktop execution is unavailable.")?.observe(
        &crate::hermes_desktop_admission::Execution { profile: event.profile_id, session: event.session_id, run: event.run_id.clone() }
    )?;
    // Cancellation does not release an in-flight CUA permit. Its real matching
    // return still owns completion, including an uncertain/lost result.
    crate::hermes_backend::cancel_prompt(app, &event.run_id)
}

/// Bind the current presented execution while its native task is still live.
/// The Avatar may retain this goal identity for Pause/Resume after run retirement.
pub fn bind_native_guidance_goal(app: &tauri::AppHandle, event: NativeHermesExecution) -> Result<(String, String), String> {
    if std::env::var("ASSISTANT_AVATAR_GUIDANCE_VERSION").as_deref() != Ok("1")
        || event.phase != NativeHermesExecutionPhase::Started
        || crate::device_identity::load_or_create(app)? != event.device_id {
        return Err("Native guidance goal is unavailable.".into());
    }
    crate::hermes_backend::bind_guidance_goal(&event)
}

#[derive(Clone)]
pub(crate) struct PresentationContext {
    emit: Arc<dyn Fn(NativeHermesExecution) + Send + Sync>,
    device_id: String,
    pub profile_id: String,
    pub caller: Option<Arc<NativeFabricCaller>>,
    pub provider: Option<crate::avatar_presentation::NativePresentationHandler>,
    desktop: Arc<Mutex<crate::hermes_desktop_admission::DesktopAdmission>>,
}
impl PresentationContext {
    pub fn for_app(app: &tauri::AppHandle) -> Option<Self> {
        let host = app
            .try_state::<NativeHermesPresentationHost>()?
            .inner()
            .clone();
        let device_id = crate::device_identity::load_or_create(app).ok()?;
        if app
            .try_state::<Arc<Mutex<crate::hermes_desktop_admission::DesktopAdmission>>>()
            .is_none()
        {
            let desktop = if std::env::var("ASSISTANT_AVATAR_GUIDANCE_VERSION").as_deref() == Ok("1") {
                crate::hermes_desktop_admission::DesktopAdmission::persistent(
                    &app.path().app_data_dir().ok()?.join("desktop-delivery").join("pending-input.sqlite"),
                ).ok()?
            } else {
                crate::hermes_desktop_admission::DesktopAdmission::default()
            };
            app.manage(Arc::new(Mutex::new(desktop)));
        }
        let desktop = app
            .state::<Arc<Mutex<crate::hermes_desktop_admission::DesktopAdmission>>>()
            .inner()
            .clone();
        let caller = if std::env::var("ASSISTANT_AVATAR_GUIDANCE_VERSION").as_deref() == Ok("1") {
            if app.try_state::<Arc<NativeFabricCaller>>().is_none() {
                app.manage(Arc::new(NativeFabricCaller::new()));
            }
            app.try_state::<Arc<NativeFabricCaller>>()
                .map(|state| state.inner().clone())
        } else {
            None
        };
        let app = app.clone();
        let provider = host.request.as_ref().map(|request| request(app.clone()));
        Some(Self {
            emit: Arc::new(move |event| (host.execution)(&app, event)),
            device_id,
            profile_id: "default".into(),
            caller,
            provider,
            desktop,
        })
    }
    pub fn observe(&self, phase: NativeHermesExecutionPhase, run: &str, session: &str) {
        if self.caller.is_some() {
            if let Ok(mut desktop) = self.desktop.lock() {
                let execution = self.desktop_execution(run, session);
                match phase {
                    NativeHermesExecutionPhase::Started => desktop.started(execution),
                    NativeHermesExecutionPhase::Ended => desktop.ended(&execution),
                }
            }
        }
        (self.emit)(NativeHermesExecution {
            phase,
            run_id: run.into(),
            session_id: session.into(),
            device_id: self.device_id.clone(),
            profile_id: self.profile_id.clone(),
        });
    }
    pub fn begin(&self, run: &str, session: &str) -> PresentationLease {
        self.observe(NativeHermesExecutionPhase::Started, run, session);
        PresentationLease {
            context: self.clone(),
            run: run.into(),
            session: session.into(),
        }
    }
    pub fn attest(&self, request: &NativeCallerRequest) -> Result<Value, String> {
        self.caller
            .as_ref()
            .ok_or("Native Fabric caller is unavailable.")?
            .attest(request, &self.device_id, &self.profile_id)
    }
    fn desktop_execution(
        &self,
        run: &str,
        session: &str,
    ) -> crate::hermes_desktop_admission::Execution {
        crate::hermes_desktop_admission::Execution {
            profile: self.profile_id.clone(),
            session: session.into(),
            run: run.into(),
        }
    }
    pub fn desktop_request(
        &self,
        request: &crate::hermes_desktop_admission::DesktopAdmissionRequest,
    ) -> Result<Value, String> {
        if self.caller.is_none() || self.profile_id == "assistant-companion" {
            return Err("Native desktop admission is unsupported for this profile.".into());
        }
        let execution = self.desktop_execution(&request.request_id, &request.session_id);
        let mut desktop = self
            .desktop
            .lock()
            .map_err(|_| "Native desktop admission is unavailable.")?;
        match (request.operation.as_str(), request.permit.as_deref()) {
            ("observe", None) => {
                desktop.observe(&execution)?;
                Ok(json!({"version":1,"observed":true,"unresolved":desktop.unresolved()}))
            }
            ("begin", None) => Ok(json!({"version":1,"permit":desktop.admit(&execution)?})),
            ("finish", Some(permit)) => {
                desktop.finish(&execution, permit)?;
                Ok(json!({"version":1,"released":true}))
            }
            _ => Err("Invalid desktop admission request.".into()),
        }
    }
}
pub(crate) struct PresentationLease {
    context: PresentationContext,
    run: String,
    session: String,
}
impl Drop for PresentationLease {
    fn drop(&mut self) {
        self.context
            .observe(NativeHermesExecutionPhase::Ended, &self.run, &self.session);
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::sync::Mutex;
    // Native ACP live checks substitute only the app composition's identity and
    // event sink. Admission, leases, RPC handling, permissions and CUA remain
    // shipping code; no permit, tool outcome or receipt is supplied by the fixture.
    pub(crate) fn live_context(
        emit: Arc<dyn Fn(NativeHermesExecution) + Send + Sync>,
        desktop: Arc<Mutex<crate::hermes_desktop_admission::DesktopAdmission>>,
    ) -> PresentationContext {
        PresentationContext {
            emit,
            device_id: "disposable-native-host".into(),
            profile_id: "default".into(),
            caller: Some(Arc::new(NativeFabricCaller::new())),
            provider: None,
            desktop,
        }
    }
    #[test]
    fn native_caller_proofs_bind_the_native_identity_and_retire_with_the_generation() {
        use ed25519_dalek::{Signature, VerifyingKey};
        let caller = NativeFabricCaller::new();
        assert!(caller.public_key().is_none());
        let public = caller.rotate().unwrap();
        let mut request = NativeCallerRequest {
            session_id: "actual-session".into(),
            request_id: "actual-run".into(),
            tool_name: "fabric_call_tool".into(),
            arguments: json!({"toolId":"avatar.observe", "input":{}, "idempotencyKey":"native-operation"}),
            public_key: public.clone(),
        };
        let proof = caller
            .attest(&request, "actual-device", "researcher")
            .unwrap();
        let bytes = URL_SAFE_NO_PAD
            .decode(proof["payload"].as_str().unwrap())
            .unwrap();
        let signature = Signature::from_slice(
            &URL_SAFE_NO_PAD
                .decode(proof["signature"].as_str().unwrap())
                .unwrap(),
        )
        .unwrap();
        let public_bytes: [u8; 32] = URL_SAFE_NO_PAD.decode(&public).unwrap().try_into().unwrap();
        VerifyingKey::from_bytes(&public_bytes)
            .unwrap()
            .verify_strict(&bytes, &signature)
            .unwrap();
        let claims: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(claims["arguments"], request.arguments);
        assert_eq!(claims["toolName"], "fabric_call_tool");
        assert_eq!(claims["audience"], "fabric.mcp.caller.v1");
        assert_eq!(
            claims["expiresAtMs"].as_i64().unwrap() - claims["issuedAtMs"].as_i64().unwrap(),
            30000
        );
        let identity = claims["callerIdentity"]
            .as_str()
            .unwrap()
            .strip_prefix("assistant.native-hermes.v1:")
            .unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&URL_SAFE_NO_PAD.decode(identity).unwrap()).unwrap(),
            json!({"deviceId":"actual-device", "profileId":"researcher", "sessionId":"actual-session", "runId":"actual-run"})
        );
        assert!(caller
            .attest(&request, "actual-device", "assistant-companion")
            .is_err());
        assert!(serde_json::from_value::<NativeCallerRequest>(json!({"sessionId":"actual-session", "requestId":"actual-run", "toolName":"fabric_call_tool", "arguments":{}, "publicKey":public, "profileId":"default"})).is_err(),
            "The request cannot choose its own profile or device authority");
        let next = caller.rotate().unwrap();
        assert_ne!(public, next);
        assert!(
            caller
                .attest(&request, "actual-device", "researcher")
                .is_err(),
            "An old daemon key cannot authorize a new native generation"
        );
        request.public_key = next;
        assert!(caller
            .attest(&request, "actual-device", "researcher")
            .is_ok());
        caller.retire();
        assert!(caller.public_key().is_none());
        assert!(caller
            .attest(&request, "actual-device", "researcher")
            .is_err());
    }
    #[test]
    fn execution_scope_retires_the_same_native_identity_on_return_and_early_cancellation() {
        let events = Arc::new(Mutex::new(Vec::<NativeHermesExecution>::new()));
        let output = events.clone();
        let context = PresentationContext {
            emit: Arc::new(move |event| output.lock().unwrap().push(event)),
            device_id: "actual-desktop".into(),
            profile_id: "researcher".into(),
            caller: None,
            provider: None,
            desktop: Arc::new(Mutex::new(
                crate::hermes_desktop_admission::DesktopAdmission::default(),
            )),
        };
        {
            let _lease = context.begin("run-1", "native-session");
        }
        let mut cancelled = Some(context.begin("run-2", "other-native-session"));
        drop(cancelled.take());
        drop(cancelled);
        let events = events.lock().unwrap();
        assert_eq!(
            events.len(),
            4,
            "Early cancellation must retire exactly once"
        );
        for (pair, run, session) in [
            (0, "run-1", "native-session"),
            (2, "run-2", "other-native-session"),
        ] {
            assert!(events[pair].phase == NativeHermesExecutionPhase::Started);
            assert!(events[pair + 1].phase == NativeHermesExecutionPhase::Ended);
            for event in &events[pair..pair + 2] {
                assert_eq!(event.run_id, run);
                assert_eq!(event.session_id, session);
                assert_eq!(event.device_id, "actual-desktop");
                assert_eq!(event.profile_id, "researcher");
            }
        }
    }
}
