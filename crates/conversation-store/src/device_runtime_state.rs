//! Validates the durable subset of the harness runtime snapshot at signed-log ingress.

use serde_json::Value;

const MAX_BYTES: usize = 192 * 1024;

pub(crate) fn valid_snapshot(value: &Value) -> bool {
    value.to_string().len() <= MAX_BYTES
        && top_level(
            value,
            &[
                "deviceId",
                "updatedAt",
                "engines",
                "installedModels",
                "hardware",
                "voiceModel",
                "ollama",
                "keepModelReady",
                "installations",
                "backgroundService",
                "setup",
                "canManageRuntimes",
            ],
            &["envelopes", "maxVramPercent", "inferenceHostingEnabled", "character"],
        )
        && value["deviceId"].as_str().is_some_and(|id| {
            !id.is_empty()
                && id.len() <= 128
                && id.as_bytes()[0].is_ascii_alphanumeric()
                && id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
        })
        && value["updatedAt"]
            .as_str()
            .is_some_and(|date| chrono::DateTime::parse_from_rfc3339(date).is_ok())
        && list(&value["engines"], 8, engine)
        && list(&value["installedModels"], 64, |item| text(item, 160))
        && hardware(&value["hardware"])
        && optional(value, "envelopes", |items| list(items, 64, model_envelope))
        && optional(value, "maxVramPercent", |percent| {
            percent.as_u64().is_some_and(|percent| (25..=95).contains(&percent))
        })
        && matches!(value["voiceModel"].as_str(), Some("pocket" | "omnivoice"))
        && nullable(&value["ollama"], ollama)
        && value["keepModelReady"].is_boolean()
        && optional(value, "inferenceHostingEnabled", Value::is_boolean)
        && optional(value, "character", |item| {
            fields(item, &["shown", "activeAt", "working"], &[])
                && item["shown"].is_boolean()
                && item["working"].is_boolean()
                && item["activeAt"].as_u64().is_some()
        })
        && list(&value["installations"], 3, installation)
        && nullable(&value["backgroundService"], |service| {
            let keys = ["supported", "enabled", "running", "ready"];
            fields(service, &keys, &[]) && keys.iter().all(|key| service[*key].is_boolean())
        })
        && nullable(&value["setup"], setup)
        && value["canManageRuntimes"].is_boolean()
}

fn fields(value: &Value, required: &[&str], optional: &[&str]) -> bool {
    value.as_object().is_some_and(|object| {
        required.iter().all(|key| object.contains_key(*key))
            && object
                .keys()
                .all(|key| required.contains(&key.as_str()) || optional.contains(&key.as_str()))
    })
}

/// The top level also takes fields a newer build added, so one new field never
/// stalls an origin's settings stream on an older build. Such a field is stored
/// and relayed but not read, and it must not look like a credential.
fn top_level(value: &Value, required: &[&str], optional: &[&str]) -> bool {
    value.as_object().is_some_and(|object| {
        required.iter().all(|key| object.contains_key(*key))
            && object.iter().all(|(key, item)| {
                required.contains(&key.as_str())
                    || optional.contains(&key.as_str())
                    || newer_field(key, item, 0)
            })
    })
}

fn newer_field(key: &str, value: &Value, depth: usize) -> bool {
    let lower = key.to_ascii_lowercase();
    text(&Value::from(key), 64)
        && !["key", "token", "secret", "password", "credential", "auth"]
            .iter()
            .any(|word| lower.contains(word))
        && newer_value(value, depth)
}

fn newer_value(value: &Value, depth: usize) -> bool {
    depth <= 4
        && match value {
            Value::String(_) => text(value, 512),
            Value::Array(items) => {
                items.len() <= 64 && items.iter().all(|item| newer_value(item, depth + 1))
            }
            Value::Object(object) => {
                object.len() <= 64
                    && object
                        .iter()
                        .all(|(key, item)| newer_field(key, item, depth + 1))
            }
            _ => true,
        }
}

fn optional(value: &Value, key: &str, valid: impl FnOnce(&Value) -> bool) -> bool {
    value.get(key).is_none_or(valid)
}

fn nullable(value: &Value, valid: impl FnOnce(&Value) -> bool) -> bool {
    value.is_null() || valid(value)
}

fn list(value: &Value, max: usize, valid: impl FnMut(&Value) -> bool) -> bool {
    value
        .as_array()
        .is_some_and(|items| items.len() <= max && items.iter().all(valid))
}

fn text(value: &Value, max: usize) -> bool {
    value.as_str().is_some_and(|text| {
        if text.encode_utf16().count() > max {
            return false;
        }
        let lower = text.to_ascii_lowercase();
        // Prevent common credential formats in otherwise display-only fields.
        ![
            "bearer ",
            "api_key=",
            "apikey=",
            "api-key=",
            "token=",
            "password=",
            "secret=",
            "private key-----",
        ]
        .iter()
        .any(|marker| lower.contains(marker))
            && !["sk-", "ghp_", "github_pat_", "xoxb_", "AIza"]
                .iter()
                .any(|prefix| {
                    text.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '-'))
                        .any(|word| {
                            word.strip_prefix(prefix)
                                .is_some_and(|suffix| suffix.len() >= 16)
                        })
                })
    })
}

fn count(value: &Value) -> bool {
    value
        .as_u64()
        .is_some_and(|number| number <= 9_007_199_254_740_991)
}

fn engine(value: &Value) -> bool {
    fields(value, &["kind", "name", "endpoint", "models"], &[])
        && text(&value["kind"], 32)
        && text(&value["name"], 64)
        && text(&value["endpoint"], 200)
        && value["endpoint"].as_str().is_some_and(|endpoint| {
            endpoint.is_empty()
                || tauri::Url::parse(endpoint).is_ok_and(|url| {
                    matches!(url.scheme(), "http" | "https")
                        && url.username().is_empty()
                        && url.password().is_none()
                        && url.query().is_none()
                        && url.fragment().is_none()
                        && url.path() == "/"
                })
        })
        && list(&value["models"], 64, |item| text(item, 160))
}

fn hardware(value: &Value) -> bool {
    fields(
        value,
        &["ramBytes", "vramBytes", "gpu"],
        &["memoryKind", "arch", "osVersion", "gpuDriver"],
    ) && nullable(&value["ramBytes"], count)
        && nullable(&value["vramBytes"], count)
        && nullable(&value["gpu"], |gpu| text(gpu, 160))
        && optional(value, "memoryKind", |kind| {
            matches!(kind.as_str(), Some("host" | "dedicated" | "unified"))
        })
        && optional(value, "arch", |arch| text(arch, 32))
        && optional(value, "osVersion", |version| text(version, 64))
        && optional(value, "gpuDriver", |driver| text(driver, 96))
}

fn model_envelope(value: &Value) -> bool {
    let counts = ["parameterCount", "peakVramBytes", "peakRamBytes"];
    fields(
        value,
        &["modelId"],
        &[
            "label",
            "runtimeRevision",
            "parameterCount",
            "servedContextTokens",
            "peakVramBytes",
            "peakRamBytes",
            "staged",
            "policy",
        ],
    ) && text(&value["modelId"], 160)
        && value["modelId"]
            .as_str()
            .is_some_and(|id| !id.trim().is_empty())
        && optional(value, "label", |label| {
            text(label, 160) && label.as_str().is_some_and(|label| !label.trim().is_empty())
        })
        && optional(value, "runtimeRevision", |revision| {
            text(revision, 64)
                && revision
                    .as_str()
                    .is_some_and(|revision| !revision.trim().is_empty())
        })
        && counts.iter().all(|key| optional(value, key, count))
        && optional(value, "servedContextTokens", |tokens| {
            count(tokens) && tokens.as_u64() != Some(0)
        })
        && optional(value, "staged", Value::is_boolean)
        && optional(value, "policy", |policy| {
            matches!(policy.as_str(), Some("auto" | "manual"))
        })
}

fn ollama(value: &Value) -> bool {
    fields(
        value,
        &[
            "provider",
            "installed",
            "serverReachable",
            "models",
            "status",
        ],
        &[
            "version",
            "recommendedModel",
            "selectedModel",
            "systemMemoryGb",
            "availableStorageBytes",
        ],
    ) && text(&value["provider"], 512)
        && text(&value["status"], 512)
        && value["installed"].is_boolean()
        && value["serverReachable"].is_boolean()
        && list(&value["models"], 64, |model| text(model, 512))
        && optional(value, "version", |version| {
            nullable(version, |version| text(version, 512))
        })
        && ["recommendedModel", "selectedModel"]
            .iter()
            .all(|key| optional(value, key, |model| text(model, 512)))
        && optional(value, "systemMemoryGb", |gb| {
            nullable(gb, |gb| gb.as_f64().is_some_and(|gb| gb >= 0.0))
        })
        && optional(value, "availableStorageBytes", |bytes| {
            nullable(bytes, count)
        })
}

fn installation(value: &Value) -> bool {
    fields(
        value,
        &["runtime", "dataHome", "selected", "candidates"],
        &[],
    ) && matches!(value["runtime"].as_str(), Some("hermes" | "ollama" | "opencode"))
        && text(&value["dataHome"], 4096)
        && nullable(&value["selected"], selection)
        && list(&value["candidates"], 16, selection)
}

fn selection(value: &Value) -> bool {
    match value["ownership"].as_str() {
        Some("managed") => fields(value, &["ownership"], &[]),
        Some("existing") => {
            fields(value, &["ownership", "executable"], &[])
                && text(&value["executable"], 4096)
                && value["executable"]
                    .as_str()
                    .is_some_and(|path| !path.is_empty())
        }
        _ => false,
    }
}

fn setup(value: &Value) -> bool {
    fields(
        value,
        &[
            "state",
            "stage",
            "message",
            "model",
            "automaticModel",
            "completedStages",
            "findings",
        ],
        &["doctor"],
    ) && matches!(
        value["state"].as_str(),
        Some("idle" | "running" | "error" | "ready")
    ) && text(&value["stage"], 512)
        && text(&value["message"], 512)
        && nullable(&value["model"], |model| text(model, 512))
        && value["automaticModel"].is_boolean()
        && list(&value["completedStages"], 32, |stage| text(stage, 512))
        && list(&value["findings"], 32, |finding| text(finding, 512))
        && optional(value, "doctor", |doctor| {
            nullable(doctor, |doctor| {
                fields(
                    doctor,
                    &["version", "profiles"],
                    &["checkedAt", "configurationMigrationIncomplete"],
                ) && count(&doctor["version"])
                    && optional(doctor, "checkedAt", |checked_at| nullable(checked_at, count))
                    && optional(doctor, "configurationMigrationIncomplete", Value::is_boolean)
                    && list(&doctor["profiles"], 16, doctor_profile)
            })
        })
}

fn doctor_profile(value: &Value) -> bool {
    fields(
        value,
        &["profile", "status", "checks"],
        &["hermesVersion", "nativeExitCode"],
    ) && text(&value["profile"], 512)
        && matches!(
            value["status"].as_str(),
            Some("healthy" | "advisory" | "error" | "unavailable")
        )
        && optional(value, "hermesVersion", |version| {
            nullable(version, |version| text(version, 512))
        })
        && optional(value, "nativeExitCode", |code| {
            nullable(code, |code| {
                code.as_i64()
                    .is_some_and(|code| code.unsigned_abs() <= 9_007_199_254_740_991)
            })
        })
        && list(&value["checks"], 128, |check| {
            let counts = ["index", "issues", "manualIssues", "warnings", "failures"];
            fields(
                check,
                &[
                    "index",
                    "status",
                    "issues",
                    "manualIssues",
                    "warnings",
                    "failures",
                ],
                &["checkId", "label"],
            ) && counts.iter().all(|key| count(&check[*key]))
                && text(&check["status"], 512)
                && ["checkId", "label"]
                    .iter()
                    .all(|key| optional(check, key, |value| text(value, 512)))
        })
}

#[cfg(test)]
mod tests {
    use super::valid_snapshot;
    use serde_json::{json, Value};

    fn snapshot_with_doctor(doctor: Value) -> Value {
        let mut snapshot: Value = serde_json::from_str(include_str!(
            "../../../packages/core/tests/fixtures/device-runtime-snapshot.json"
        ))
        .unwrap();
        snapshot["setup"] = json!({
            "state": "ready",
            "stage": "ready",
            "message": "Ready",
            "model": "qwen",
            "automaticModel": true,
            "completedStages": ["preparing", "components", "model", "checking", "ready"],
            "findings": [],
            "doctor": doctor,
        });
        snapshot
    }

    fn doctor_checks(count: usize) -> Vec<Value> {
        (0..count)
            .map(|index| {
                json!({
                    "index": index,
                    "checkId": "config_file",
                    "label": "Config file",
                    "status": "completed",
                    "issues": 0,
                    "manualIssues": 0,
                    "warnings": 0,
                    "failures": 0,
                })
            })
            .collect()
    }

    #[test]
    fn setup_doctor_accepts_migration_flag_optional_checked_at_and_128_checks() {
        let normal = snapshot_with_doctor(json!({
            "version": 1,
            "checkedAt": 1_791_342_400,
            "configurationMigrationIncomplete": false,
            "profiles": [{
                "profile": "default",
                "status": "healthy",
                "hermesVersion": "0.23.5",
                "nativeExitCode": 0,
                "checks": doctor_checks(128),
            }],
        }));
        assert!(valid_snapshot(&normal));

        let migration_incomplete = snapshot_with_doctor(json!({
            "version": 1,
            "profiles": [],
            "configurationMigrationIncomplete": true,
        }));
        assert!(valid_snapshot(&migration_incomplete));

        let null_checked_at = snapshot_with_doctor(json!({
            "version": 1,
            "checkedAt": null,
            "configurationMigrationIncomplete": false,
            "profiles": [],
        }));
        assert!(valid_snapshot(&null_checked_at));
    }

    #[test]
    fn setup_doctor_rejects_unknown_fields_bad_flag_type_and_over_128_checks() {
        let unknown_field = snapshot_with_doctor(json!({
            "version": 1,
            "checkedAt": 1_791_342_400,
            "configurationMigrationIncomplete": false,
            "unexpected": true,
            "profiles": [],
        }));
        assert!(!valid_snapshot(&unknown_field));

        let bad_flag = snapshot_with_doctor(json!({
            "version": 1,
            "profiles": [],
            "configurationMigrationIncomplete": "true",
        }));
        assert!(!valid_snapshot(&bad_flag));

        let too_many_checks = snapshot_with_doctor(json!({
            "version": 1,
            "checkedAt": 1_791_342_400,
            "profiles": [{
                "profile": "default",
                "status": "healthy",
                "checks": doctor_checks(129),
            }],
        }));
        assert!(!valid_snapshot(&too_many_checks));
    }

    #[test]
    fn hardware_arch_accepts_cpu_arch_and_rejects_oversized_or_credential_values() {
        let base: Value = serde_json::from_str(include_str!(
            "../../../packages/core/tests/fixtures/device-runtime-snapshot.json"
        ))
        .unwrap();
        assert!(valid_snapshot(&base));

        for valid_arch in ["x86_64", "aarch64"] {
            let mut snapshot = base.clone();
            snapshot["hardware"]["arch"] = json!(valid_arch);
            assert!(valid_snapshot(&snapshot), "expected {valid_arch} to pass");
        }

        let mut oversized = base.clone();
        oversized["hardware"]["arch"] = json!("a".repeat(33));
        assert!(!valid_snapshot(&oversized));

        let mut secret_token = base.clone();
        secret_token["hardware"]["arch"] = json!("sk-1234567890abcdef1234");
        assert!(!valid_snapshot(&secret_token));

        let mut secret_marker = base.clone();
        secret_marker["hardware"]["arch"] = json!("secret=topsecret");
        assert!(!valid_snapshot(&secret_marker));

        let mut non_string = base.clone();
        non_string["hardware"]["arch"] = json!(64);
        assert!(!valid_snapshot(&non_string));
    }

    #[test]
    fn hardware_os_version_and_gpu_driver_are_optional_and_bounded() {
        let base: Value = serde_json::from_str(include_str!(
            "../../../packages/core/tests/fixtures/device-runtime-snapshot.json"
        ))
        .unwrap();
        let mut snapshot = base.clone();
        snapshot["hardware"]["osVersion"] = json!("macOS 26.1");
        snapshot["hardware"]["gpuDriver"] = json!("NVIDIA driver 580.97, CUDA 13.0");
        assert!(valid_snapshot(&snapshot));

        let mut oversized = base.clone();
        oversized["hardware"]["osVersion"] = json!("a".repeat(65));
        assert!(!valid_snapshot(&oversized));
        let mut oversized = base.clone();
        oversized["hardware"]["gpuDriver"] = json!("a".repeat(97));
        assert!(!valid_snapshot(&oversized));
        let mut credential = base;
        credential["hardware"]["gpuDriver"] = json!("token=abc");
        assert!(!valid_snapshot(&credential));
    }

    #[test]
    fn max_vram_percent_is_optional_and_bounded() {
        let base: Value = serde_json::from_str(include_str!(
            "../../../packages/core/tests/fixtures/device-runtime-snapshot.json"
        ))
        .unwrap();
        assert!(base.get("maxVramPercent").is_none());
        assert!(valid_snapshot(&base));
        for percent in [25, 75, 95] {
            let mut snapshot = base.clone();
            snapshot["maxVramPercent"] = json!(percent);
            assert!(valid_snapshot(&snapshot), "expected {percent} to pass");
        }
        for invalid in [json!(24), json!(96), json!(100), json!(75.5), json!("75"), json!(null)] {
            let mut snapshot = base.clone();
            snapshot["maxVramPercent"] = invalid.clone();
            assert!(!valid_snapshot(&snapshot), "expected {invalid} to fail");
        }
    }

    fn fixture() -> Value {
        serde_json::from_str(include_str!(
            "../../../packages/core/tests/fixtures/device-runtime-snapshot.json"
        ))
        .unwrap()
    }

    #[test]
    fn accepts_the_snapshot_this_build_writes() {
        let mut snapshot = fixture();
        assert_eq!(snapshot["inferenceHostingEnabled"], json!(false));
        let installation = snapshot["installations"][0].clone();
        snapshot["installations"] = json!(["hermes", "ollama", "opencode"]
            .map(|runtime| {
                let mut item = installation.clone();
                item["runtime"] = json!(runtime);
                item
            }));
        assert!(valid_snapshot(&snapshot));
        snapshot["inferenceHostingEnabled"] = json!("yes");
        assert!(!valid_snapshot(&snapshot));
    }

    #[test]
    fn keeps_a_field_a_newer_build_adds_unless_it_looks_like_a_credential() {
        let mut newer = fixture();
        newer["laterSetting"] = json!({"mode": "eco", "limits": [1, 2], "enabled": true});
        assert!(valid_snapshot(&newer));

        for (key, value) in [
            ("relayToken", json!("abc")),
            ("laterSetting", json!({"apiKey": "abc"})),
            ("laterSetting", json!("Bearer abcdef")),
            ("laterSetting", json!(["sk-1234567890abcdef1234"])),
        ] {
            let mut snapshot = fixture();
            snapshot[key] = value.clone();
            assert!(!valid_snapshot(&snapshot), "expected {key}: {value} to fail");
        }
    }
}
