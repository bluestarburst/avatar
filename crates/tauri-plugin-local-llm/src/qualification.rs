use serde::Deserialize;

#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Qualification {
    Unqualified,
    Qualified,
    #[cfg(debug_assertions)]
    WiringTestOnly,
}

/// A reviewed, physical-device qualification receipt for one device class.
#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Receipt<'a> {
    evidence_kind: &'a str,
    placement: &'a str,
    hardware_class: &'a str,
    minimum_ram_bytes: u64,
    runtime_revision: &'a str,
    weights_sha256: &'a str,
    context_tokens: u32,
}

pub fn wiring_requested() -> bool {
    #[cfg(all(debug_assertions, target_os = "ios", target_abi = "sim"))]
    {
        std::env::args().any(|arg| arg == "assistant-tiny-model-wiring")
    }
    #[cfg(not(all(debug_assertions, target_os = "ios", target_abi = "sim")))]
    {
        false
    }
}

pub(crate) fn evaluate(
    hardware: &super::Hardware,
    pin: &super::ModelPin,
    receipts: &[Receipt<'_>],
    wiring: bool,
) -> Qualification {
    #[cfg(debug_assertions)]
    if hardware.simulator && wiring {
        return Qualification::WiringTestOnly;
    }
    #[cfg(not(debug_assertions))]
    let _ = wiring;

    if hardware.simulator || !hardware.runtime_supported {
        return Qualification::Unqualified;
    }
    if receipts.iter().any(|receipt| {
        receipt.evidence_kind == "physical"
            && receipt.placement == "ios-arm64"
            && receipt.hardware_class == hardware.hardware_class
            && hardware.total_ram_bytes >= receipt.minimum_ram_bytes
            && receipt.runtime_revision == pin.runtime_revision
            && receipt.weights_sha256 == pin.sha256
            && receipt.context_tokens == pin.context_tokens
    }) {
        return Qualification::Qualified;
    }
    Qualification::Unqualified
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{model_pin, Hardware, ModelPin};

    fn iphone() -> Hardware {
        Hardware {
            simulator: false,
            runtime_supported: true,
            hardware_class: "iPhone99,1".into(),
            total_ram_bytes: 8 << 30,
            available_ram_bytes: 4 << 30,
            ..Default::default()
        }
    }

    fn receipt(pin: &ModelPin, evidence_kind: &'static str) -> Receipt<'static> {
        Receipt {
            evidence_kind,
            placement: "ios-arm64",
            hardware_class: "iPhone99,1",
            minimum_ram_bytes: 8 << 30,
            runtime_revision: pin.runtime_revision,
            weights_sha256: pin.sha256,
            context_tokens: pin.context_tokens,
        }
    }

    #[test]
    fn no_receipt_means_unqualified() {
        assert_eq!(evaluate(&iphone(), &model_pin(), &[], false), Qualification::Unqualified);
    }

    #[test]
    fn shipped_receipts_are_reviewed_and_currently_empty() {
        let receipts: Vec<Receipt<'_>> = serde_json::from_str(include_str!("../qualification.json")).unwrap();
        assert!(receipts.iter().all(|receipt| receipt.evidence_kind == "physical"));
        assert_eq!(evaluate(&iphone(), &model_pin(), &receipts, false), Qualification::Unqualified);
    }

    #[test]
    fn simulator_evidence_never_qualifies() {
        let pin = model_pin();
        assert_eq!(evaluate(&iphone(), &pin, &[receipt(&pin, "simulator")], false), Qualification::Unqualified);
        let mut simulator = iphone();
        simulator.simulator = true;
        assert_eq!(evaluate(&simulator, &pin, &[receipt(&pin, "physical")], false), Qualification::Unqualified);
    }

    #[test]
    fn physical_receipt_must_match_device_class_ram_and_pins() {
        let pin = model_pin();
        let physical = receipt(&pin, "physical");
        assert_eq!(evaluate(&iphone(), &pin, &[physical], false), Qualification::Qualified);
        let mut smaller = iphone();
        smaller.total_ram_bytes = 6 << 30;
        assert_eq!(evaluate(&smaller, &pin, &[physical], false), Qualification::Unqualified);
        let mut other = iphone();
        other.hardware_class = "iPhone98,1".into();
        assert_eq!(evaluate(&other, &pin, &[physical], false), Qualification::Unqualified);
        let stale = Receipt { weights_sha256: "0".repeat(64).leak(), ..physical };
        assert_eq!(evaluate(&iphone(), &pin, &[stale], false), Qualification::Unqualified);
    }

    #[test]
    fn wiring_override_is_debug_and_simulator_only() {
        let pin = model_pin();
        assert_eq!(evaluate(&iphone(), &pin, &[], true), Qualification::Unqualified);
        let mut simulator = iphone();
        simulator.simulator = true;
        #[cfg(debug_assertions)]
        assert_eq!(evaluate(&simulator, &pin, &[], true), Qualification::WiringTestOnly);
        #[cfg(not(debug_assertions))]
        assert_eq!(evaluate(&simulator, &pin, &[], true), Qualification::Unqualified);
        // Host builds never read a launch argument.
        assert!(!wiring_requested());
    }
}
