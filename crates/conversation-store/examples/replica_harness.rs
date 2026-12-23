//! JSON-lines bridge for the multi-device replication test
//! (`packages/core/tests/history-replication-native.test.ts`). Each line is
//! one request to one in-process device; the device's native credentials are
//! held here, playing the part of the app's keychain. Replica requests run
//! through `replica_store::execute`, the function the Tauri commands call.

use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap};
use std::io::{BufRead, Write};
use std::rc::Rc;

use assistant_conversation_store::replica_harness;
use assistant_conversation_store::replica_store::{
    self, signing_identity, AuthoringMarks, ClientEnrollment, RequestContext, RosterSeed, WriterMarks,
};
use p256::ecdsa::SigningKey;
use rusqlite::Connection;
use serde_json::{json, Value};

struct Marks(Rc<RefCell<BTreeMap<(String, String), WriterMarks>>>);

impl AuthoringMarks for Marks {
    fn load(&self, ws: &str, device: &str) -> Result<Option<WriterMarks>, String> {
        Ok(self.0.borrow().get(&(ws.into(), device.into())).cloned())
    }
    fn store(&self, ws: &str, device: &str, marks: &WriterMarks) -> Result<(), String> {
        self.0.borrow_mut().insert((ws.into(), device.into()), marks.clone());
        Ok(())
    }
}

struct Device {
    conn: Connection,
    path: std::path::PathBuf,
    key: SigningKey,
    host: bool,
    enrollment: Option<ClientEnrollment>,
    marks: Marks,
}

fn handle(devices: &mut HashMap<String, Device>, line: &str) -> Result<Value, String> {
    let message: Value = serde_json::from_str(line).map_err(|error| error.to_string())?;
    let device_id = message["device"].as_str().ok_or("device is required")?.to_owned();
    match message["op"].as_str().unwrap_or_default() {
        "open" => {
            let path = std::path::PathBuf::from(message["path"].as_str().ok_or("path is required")?);
            let host = message["host"].as_bool().unwrap_or(false);
            let (device, key, public) = signing_identity(&message["identity"], Some(&device_id)).map_err(|error| error.to_string())?;
            let conn = replica_harness::open(&path, !host)?;
            let enrollment = message.get("enrolledHost").filter(|value| !value.is_null()).map(|enrolled| ClientEnrollment {
                local: RosterSeed { device_id: device.clone(), signing_public_key: public.clone(), display_name: device.clone() },
                computers: vec![RosterSeed {
                    device_id: enrolled["hostDeviceId"].as_str().unwrap_or_default().into(),
                    signing_public_key: enrolled["hostSigningPublicKey"].clone(),
                    display_name: "Host".into(),
                }],
            });
            let marks = Marks(Rc::new(RefCell::new(BTreeMap::new())));
            devices.insert(device_id, Device { conn, path, key, host, enrollment, marks });
            Ok(Value::Null)
        }
        "seed_host" => {
            let device = devices.get(&device_id).ok_or("unknown device")?;
            let peers: Vec<(String, Value)> = message["peers"].as_array().into_iter().flatten()
                .map(|peer| (peer["deviceId"].as_str().unwrap_or_default().to_owned(), peer["publicKey"].clone()))
                .collect();
            replica_harness::seed_host(&device.conn, &device_id, &peers)?;
            Ok(Value::Null)
        }
        // A client that signed in with another computer: the row the phone's keychain keeps for it.
        "enroll_computer" => {
            let device = devices.get_mut(&device_id).ok_or("unknown device")?;
            let enrollment = device.enrollment.as_mut().ok_or("only an enrolled client keeps computers")?;
            let computer = &message["computer"];
            let computer_id = computer["deviceId"].as_str().ok_or("computer.deviceId is required")?.to_owned();
            enrollment.computers.retain(|known| known.device_id != computer_id);
            enrollment.computers.push(RosterSeed {
                device_id: computer_id,
                signing_public_key: computer["publicKey"].clone(),
                display_name: "Computer".into(),
            });
            Ok(Value::Null)
        }
        "pair_device" => {
            let device = devices.get(&device_id).ok_or("unknown device")?;
            let peer = message["peer"]["deviceId"].as_str().unwrap_or_default();
            replica_harness::pair_device(&device.conn, &device_id, peer, &message["peer"]["publicKey"])?;
            Ok(Value::Null)
        }
        // The pairing rows through the code the desktop app stores and reads them with.
        "enroll" => {
            let device = devices.get_mut(&device_id).ok_or("unknown device")?;
            replica_harness::enroll(&mut device.conn, &message["record"])?;
            Ok(Value::Null)
        }
        "paired_devices" => replica_harness::paired_devices(&devices.get(&device_id).ok_or("unknown device")?.conn),
        "revoke_pairing" => {
            let device = devices.get(&device_id).ok_or("unknown device")?;
            replica_harness::revoke_pairing(&device.conn, message["peer"].as_str().unwrap_or_default(), message["at"].as_str().unwrap_or_default())?;
            Ok(Value::Null)
        }
        "execute" => {
            let device = devices.get_mut(&device_id).ok_or("unknown device")?;
            let request = serde_json::from_value(message["request"].clone()).map_err(|error| error.to_string())?;
            let now_ms = message["nowMs"].as_u64().unwrap_or(1_764_000_000_000);
            let context = RequestContext {
                database_path: Some(&device.path),
                signing_key: Some(&device.key),
                marks: &device.marks,
                client_enrollment: device.enrollment.as_ref(),
                pairing_authority: device.host,
                now_ms,
            };
            replica_store::execute(&mut device.conn, request, &context).map_err(|error| error.to_string())
        }
        other => Err(format!("unknown op {other}")),
    }
}

fn main() {
    let mut devices = HashMap::new();
    let stdout = std::io::stdout();
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        let id = serde_json::from_str::<Value>(&line).ok().and_then(|value| value.get("id").cloned()).unwrap_or(Value::Null);
        let response = match handle(&mut devices, &line) {
            Ok(value) => json!({"id": id, "ok": true, "value": value}),
            Err(error) => json!({"id": id, "ok": false, "error": error}),
        };
        let mut out = stdout.lock();
        let _ = writeln!(out, "{response}");
        let _ = out.flush();
    }
}
