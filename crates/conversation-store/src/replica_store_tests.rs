use super::*;
use crate::replica_log::{PROFILE_STREAM, PROVIDER_STREAM};
use std::collections::BTreeMap;

const NOW: u64 = 1_764_000_000_000;

struct Device {
    id: String,
    key: SigningKey,
    conn: Connection,
    path: std::path::PathBuf,
    marks: BTreeMap<String, i64>,
    _dir: tempfile::TempDir,
}

fn key(seed: u8) -> SigningKey {
    SigningKey::from_slice(&[seed; 32]).unwrap()
}

const ACCOUNT: &str = "account-under-test";

fn seed(id: &str, key: &SigningKey, name: &str) -> RosterSeed {
    RosterSeed {
        device_id: id.into(),
        signing_public_key: public_jwk(key),
        display_name: name.into(),
    }
}

fn open(client: bool) -> (tempfile::TempDir, std::path::PathBuf, Connection) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("assistant-conversations.sqlite3");
    let repository = if client {
        crate::Repository::open_client(&path)
    } else {
        crate::Repository::open(&path)
    }
    .unwrap();
    (dir, path, repository.connection)
}

/// A host database with its paired devices. `import` then signs its roster.
fn legacy_host(id: &str, key: SigningKey, peers: &[(&str, &SigningKey, bool)]) -> Device {
    let (dir, path, conn) = open(false);
    crate::initialize_workspace_metadata(&conn).unwrap();
    conn.execute("UPDATE workspace_metadata SET host_device_id = ?1", params![id]).unwrap();
    for (peer, peer_key, revoked) in peers {
        let record = json!({"deviceId": peer, "displayName": format!("Device {peer}"), "platform": "ios"});
        conn.execute(
            "INSERT INTO paired_devices(device_id, host_device_id, signing_public_key, paired_at, revoked_at, pairing_epoch, record_json)
             VALUES (?1, ?2, ?3, '2026-11-01T00:00:00.000Z', ?4, 'epoch', ?5)",
            params![peer, id, public_jwk(peer_key).to_string(), revoked.then_some("2026-11-02T00:00:00.000Z"), record.to_string()],
        )
        .unwrap();
    }
    Device { id: id.into(), key, conn, path, marks: BTreeMap::new(), _dir: dir }
}

/// `exchanges` completed prompt and reply pairs, written by the executor into
/// its own log: the same entries a real run leaves behind.
fn legacy_conversation(host: &mut Device, conversation: &str, exchanges: usize) {
    for index in 0..exchanges {
        let (node, run) = (format!("{conversation}-u{index}"), format!("{conversation}-r{index}"));
        let at = NOW + index as u64 * 10;
        let parents = spine_heads(&host.conn, conversation).unwrap();
        let stream = format!("thread:{conversation}");
        author_event(host, &stream, json!({
            "kind": "turn", "conversationId": conversation, "nodeId": node, "parents": parents,
            "authorDeviceId": host.id, "role": "user",
            "authoredHlc": {"wallMs": at, "counter": 0, "deviceId": host.id},
            "executorDeviceId": host.id, "runId": run, "expectedExecutorEpoch": null,
            "text": format!("Question {index}"), "admission": "offline",
        }), at);
        reply(host, conversation, &node, &run, &format!("Answer {index}"), at + 1);
    }
}

/// The executor's reply and run state for `node`, as `recordSettled` writes them.
fn reply(host: &mut Device, conversation: &str, node: &str, run: &str, text: &str, at: u64) {
    let stream = format!("thread:{conversation}");
    author_event(host, &stream, json!({
        "kind": "reply_revision", "conversationId": conversation, "runId": run, "replyTo": node,
        "messageId": format!("{node}:reply"), "executorDeviceId": host.id, "executorEpoch": "epoch",
        "revision": "2", "status": "final", "text": text,
        "parts": [{"kind": "text", "partId": "p0", "status": "final", "text": text}], "finishReason": "stop",
    }), at);
    author_event(host, &stream, json!({
        "kind": "run_state", "conversationId": conversation, "runId": run, "turnNodeId": node,
        "executorDeviceId": host.id, "executorEpoch": "epoch", "revision": "2", "state": "complete", "errorCode": null,
    }), at + 1);
}

fn client(id: &str, key: SigningKey, host: &Device) -> Device {
    let (dir, path, mut conn) = open(true);
    initialize(&mut conn, &key, id, ACCOUNT, &format!("Device {id}"), &[seed(&host.id, &host.key, "Host")], NOW).unwrap();
    let marks = authored_heads(&conn).unwrap();
    Device { id: id.into(), key, conn, path, marks, _dir: dir }
}

fn import(host: &mut Device) -> RosterReport {
    initialize(&mut host.conn, &host.key.clone(), &host.id.clone(), ACCOUNT, "Host", &[], NOW).unwrap();
    let report = sync_roster(&mut host.conn, &host.key.clone(), &BTreeMap::new(), "Host", NOW).unwrap();
    host.marks = authored_heads(&host.conn).unwrap();
    report
}

/// One direction of the TS anti-entropy loop: `to` pulls every head `from`
/// advertises to it, page by page, from its own local head.
fn pull(from: &Device, to: &mut Device) -> Vec<&'static str> {
    let mut rejections = Vec::new();
    let Ok(heads) = frontier(&from.conn, &to.id) else {
        return vec!["unauthorized"];
    };
    for head in heads {
        let local = frontier(&to.conn, &to.id)
            .unwrap()
            .into_iter()
            .find(|local| local.stream_id == head.stream_id && local.origin_device_id == head.origin_device_id);
        if local.as_ref().is_some_and(|local| local.head_digest == head.head_digest) {
            continue;
        }
        let mut next = local.map_or(1, |local| local.head_seq.parse::<i64>().unwrap() + 1);
        loop {
            let page = export(&from.conn, &to.id, &head.stream_id, &head.origin_device_id, next, 250, 262_144).unwrap();
            if page.entries.is_empty() {
                break;
            }
            let outcome = ingest(&mut to.conn, &from.id, &page.entries).unwrap();
            if let Some(code) = outcome.rejection {
                rejections.push(code);
                break;
            }
            next = outcome.head.unwrap().head_seq.parse::<i64>().unwrap() + 1;
            if page.complete {
                break;
            }
        }
    }
    rejections
}

fn sync_all(devices: &mut [&mut Device]) {
    // Two rounds are enough for any relay chain of three devices.
    for _ in 0..2 {
        for left in 0..devices.len() {
            for right in 0..devices.len() {
                if left != right {
                    let (from, to) = if left < right {
                        let (head, tail) = devices.split_at_mut(right);
                        (&*head[left], &mut *tail[0])
                    } else {
                        let (head, tail) = devices.split_at_mut(left);
                        (&*tail[0], &mut *head[right])
                    };
                    assert_eq!(pull(from, to), Vec::<&str>::new());
                }
            }
        }
    }
}

fn offline_turn(device: &mut Device, conversation: &str, node: &str, executor: &str, wall: u64) {
    let parents = spine_heads(&device.conn, conversation).unwrap();
    let event = json!({
        "kind": "turn", "conversationId": conversation, "nodeId": node, "parents": parents,
        "authorDeviceId": device.id, "role": "user",
        "authoredHlc": {"wallMs": wall, "counter": 0, "deviceId": device.id},
        "executorDeviceId": executor, "runId": format!("run-{node}"), "expectedExecutorEpoch": null,
        "text": format!("Offline prompt {node}"), "admission": "offline",
    });
    let (_, outcome) = author(&mut device.conn, &device.key.clone(), &device.marks.clone(), &format!("thread:{conversation}"), event, wall).unwrap();
    device.marks.insert(format!("thread:{conversation}"), outcome.head.unwrap().head_seq.parse().unwrap());
}

fn digest(device: &Device, conversation: &str) -> String {
    transcript(&device.conn, &device.id, conversation).unwrap().unwrap()["projectionDigest"]
        .as_str()
        .unwrap()
        .to_owned()
}

fn divergence_states(transcript: &Value) -> Vec<String> {
    transcript["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|item| item["kind"] == "divergence")
        .map(|item| item["divergence"]["state"].as_str().unwrap().to_owned())
        .collect()
}

fn origin_entries(device: &Device, origin: &str) -> i64 {
    device
        .conn
        .query_row("SELECT COUNT(*) FROM replica_entries WHERE origin_id = ?1", params![origin], |row| row.get(0))
        .unwrap()
}

/* Three in-process devices over the real store ---------------------------------- */

#[test]
fn three_devices_partition_write_on_both_sides_reconnect_and_converge() {
    let (phone_key, laptop_key) = (key(2), key(3));
    let mut host = legacy_host("host", key(1), &[("phone", &phone_key, false), ("laptop", &laptop_key, false)]);
    import(&mut host);
    legacy_conversation(&mut host, "trip", 2);
    let mut phone = client("phone", phone_key, &host);
    let mut laptop = client("laptop", laptop_key, &host);
    assert_eq!(pull(&phone, &mut host), Vec::<&str>::new());
    assert_eq!(pull(&laptop, &mut host), Vec::<&str>::new());
    assert_eq!(pull(&host, &mut phone), Vec::<&str>::new());
    assert_eq!(pull(&host, &mut laptop), Vec::<&str>::new());
    sync_all(&mut [&mut host, &mut phone, &mut laptop]);
    let imported = digest(&host, "trip");
    assert_eq!(digest(&phone, "trip"), imported);
    assert_eq!(digest(&laptop, "trip"), imported);

    // Partition: {host} | {phone, laptop}. Both sides write.
    offline_turn(&mut host, "trip", "turn-host", "host", NOW + 10);
    offline_turn(&mut phone, "trip", "turn-phone", "host", NOW + 20);
    assert_eq!(pull(&phone, &mut laptop), Vec::<&str>::new());
    assert_eq!(digest(&phone, "trip"), digest(&laptop, "trip"));
    assert_ne!(digest(&host, "trip"), digest(&phone, "trip"));

    // Reconnect. The host receives the phone's turn relayed by the laptop.
    assert_eq!(pull(&laptop, &mut host), Vec::<&str>::new());
    sync_all(&mut [&mut host, &mut phone, &mut laptop]);
    let converged = digest(&host, "trip");
    assert_eq!(digest(&phone, "trip"), converged);
    assert_eq!(digest(&laptop, "trip"), converged);
    let open_view = transcript(&laptop.conn, "laptop", "trip").unwrap().unwrap();
    assert_eq!(divergence_states(&open_view), ["open"]);

    // W1: the next turn lists every head and closes the divergence everywhere.
    offline_turn(&mut laptop, "trip", "turn-after", "host", NOW + 30);
    assert_eq!(
        spine_heads(&laptop.conn, "trip").unwrap(),
        ["turn-after".to_owned()]
    );
    sync_all(&mut [&mut host, &mut phone, &mut laptop]);
    let rejoined = digest(&host, "trip");
    assert_eq!(digest(&phone, "trip"), rejoined);
    assert_eq!(digest(&laptop, "trip"), rejoined);
    let view = transcript(&host.conn, "host", "trip").unwrap().unwrap();
    assert_eq!(divergence_states(&view), ["rejoined"]);
    assert_eq!(view["completeness"], "complete");
}

#[test]
fn delivery_order_does_not_change_the_converged_digest() {
    let (phone_key, laptop_key) = (key(2), key(3));
    let mut host = legacy_host("host", key(1), &[("phone", &phone_key, false), ("laptop", &laptop_key, false)]);
    import(&mut host);
    legacy_conversation(&mut host, "trip", 1);
    let mut phone = client("phone", phone_key, &host);
    let mut laptop = client("laptop", laptop_key, &host);
    // Each device's own entry reaches the others through a device that trusts it.
    assert_eq!(pull(&phone, &mut host), Vec::<&str>::new());
    assert_eq!(pull(&laptop, &mut host), Vec::<&str>::new());
    assert_eq!(pull(&host, &mut phone), Vec::<&str>::new());
    assert_eq!(pull(&host, &mut laptop), Vec::<&str>::new());
    offline_turn(&mut phone, "trip", "p1", "host", NOW + 1);
    offline_turn(&mut laptop, "trip", "l1", "host", NOW + 2);
    offline_turn(&mut host, "trip", "h1", "host", NOW + 3);
    // The host hears the laptop first; the phone hears the host first.
    assert_eq!(pull(&laptop, &mut host), Vec::<&str>::new());
    assert_eq!(pull(&host, &mut phone), Vec::<&str>::new());
    assert_eq!(pull(&phone, &mut laptop), Vec::<&str>::new());
    assert_eq!(pull(&phone, &mut host), Vec::<&str>::new());
    assert_eq!(pull(&host, &mut laptop), Vec::<&str>::new());
    let expected = digest(&host, "trip");
    assert_eq!(digest(&phone, "trip"), expected);
    assert_eq!(digest(&laptop, "trip"), expected);
}

/* Authorization ----------------------------------------------------------------- */

struct Fixture {
    host: Device,
    phone: Device,
    laptop: Device,
}

/// A host and two enrolled devices that share one conversation, `trip`.
fn fixture() -> Fixture {
    let (phone_key, laptop_key) = (key(2), key(3));
    let mut host = legacy_host("host", key(1), &[("phone", &phone_key, false), ("laptop", &laptop_key, false)]);
    import(&mut host);
    legacy_conversation(&mut host, "trip", 1);
    let mut phone = client("phone", phone_key, &host);
    let mut laptop = client("laptop", laptop_key, &host);
    // Each device's own entry reaches the others through a device that trusts it.
    assert_eq!(pull(&phone, &mut host), Vec::<&str>::new());
    assert_eq!(pull(&laptop, &mut host), Vec::<&str>::new());
    assert_eq!(pull(&host, &mut phone), Vec::<&str>::new());
    assert_eq!(pull(&host, &mut laptop), Vec::<&str>::new());
    Fixture { host, phone, laptop }
}

fn stream_page(device: &Device, peer: &str, stream: &str, origin: &str) -> Vec<Value> {
    export(&device.conn, peer, stream, origin, 1, 250, 262_144).unwrap().entries
}

#[test]
fn rejects_a_page_delivered_by_a_device_outside_the_roster() {
    let mut f = fixture();
    let mut fresh = client("tablet", key(9), &f.host);
    let page = stream_page(&f.host, "phone", "thread:trip", "host");
    let outcome = ingest(&mut fresh.conn, "stranger", &page).unwrap();
    assert_eq!(outcome.rejection, Some("not_member"));
    assert_eq!(origin_entries(&fresh, "host"), 0);
    // Frontier and export refuse a non-roster peer outright.
    assert_eq!(frontier(&f.host.conn, "stranger"), Err(StoreError::Unauthorized));
    assert_eq!(
        export(&f.host.conn, "stranger", "account", "host", 1, 250, 262_144),
        Err(StoreError::Unauthorized)
    );
    // A revoked roster device is rejected the same way.
    offline_revoke(&mut f.host, "laptop");
    assert_eq!(pull(&f.host, &mut f.phone), Vec::<&str>::new());
    let page = stream_page(&f.host, "phone", "thread:trip", "host");
    assert_eq!(ingest(&mut f.phone.conn, "laptop", &page).unwrap().rejection, Some("not_member"));
}

fn offline_revoke(host: &mut Device, device: &str) {
    let event = json!({"kind": "roster_revoke", "deviceId": device, "cuts": [], "reason": "user_revoked"});
    author(&mut host.conn, &host.key.clone(), &host.marks.clone(), ACCOUNT_STREAM, event, NOW + 5).unwrap();
    host.marks = authored_heads(&host.conn).unwrap();
}

#[test]
fn resolves_origin_keys_from_the_roster_never_from_the_payload() {
    let mut f = fixture();
    let attacker = key(66);
    let ws = account_workspace_id(ACCOUNT);
    // An entry that claims the host as origin but is signed by another key.
    let forged = sign_entry(&attacker, &ws, "thread:trip", "host", 1, None, (NOW, 0), json!({
        "kind": "conversation_meta", "conversationId": "trip", "field": "title", "value": "Owned",
    }))
    .unwrap();
    let outcome = ingest(&mut f.phone.conn, "host", &[serde_json::to_value(forged).unwrap()]).unwrap();
    assert_eq!(outcome.rejection, Some("bad_signature"));
    // A device is introduced only by its own entry, delivered by a trusted device.
    let stranger = key(77);
    let add = |origin: &str, signer: &SigningKey, device: &str| serde_json::to_value(sign_entry(
        signer, &ws, ACCOUNT_STREAM, origin, 1, None, (NOW, 0), json!({
            "kind": "roster_add", "deviceId": device, "signingPublicKey": public_jwk(&stranger),
            "openrtcDeviceId": device, "platform": "ios", "displayName": "Stranger",
            "enrollmentRequestDigest": "0".repeat(64),
        })).unwrap()).unwrap();
    // An entry that names another device cannot introduce its own origin.
    let outcome = ingest(&mut f.phone.conn, "host", &[add("stranger", &stranger, "someone-else")]).unwrap();
    assert_eq!(outcome.rejection, Some("unknown_origin"));
    // A peer outside the roster cannot introduce itself.
    let outcome = ingest(&mut f.phone.conn, "stranger", &[add("stranger", &stranger, "stranger")]).unwrap();
    assert_eq!(outcome.rejection, Some("not_member"));
    assert!(roster_row(&f.phone.conn, &ws, "stranger").unwrap().is_none());
    // Relayed by a trusted device, its own entry is how it becomes known.
    let outcome = ingest(&mut f.phone.conn, "host", &[add("stranger", &stranger, "stranger")]).unwrap();
    assert_eq!(outcome.outcome, "applied");
    assert!(roster_row(&f.phone.conn, &ws, "stranger").unwrap().is_some());
    // A device the host never enrolled gets no heads at all.
    let mut tablet = client("tablet", key(9), &f.host);
    assert_eq!(pull(&f.host, &mut tablet), ["unauthorized"]);
}

#[test]
fn quarantines_entries_past_a_revocation_cut_and_stops_relaying_them() {
    let mut f = fixture();
    offline_turn(&mut f.laptop, "trip", "before-revoke", "host", NOW + 1);
    assert_eq!(pull(&f.laptop, &mut f.host), Vec::<&str>::new());
    let event = json!({"kind": "roster_revoke", "deviceId": "laptop",
        "cuts": [{"streamId": "thread:trip", "lastAcceptedSeq": "1"}], "reason": "lost_device"});
    author(&mut f.host.conn, &f.host.key.clone(), &f.host.marks.clone(), ACCOUNT_STREAM, event, NOW + 2).unwrap();
    offline_turn(&mut f.laptop, "trip", "after-revoke", "host", NOW + 3);
    // Delivered by the laptop itself: it is no longer a roster device.
    // (its own roster stream and the thread)
    assert_eq!(pull(&f.laptop, &mut f.host), ["not_member", "not_member"]);
    assert_eq!(origin_entries(&f.host, "laptop"), 2);
    // Relayed through the phone, which learned the revocation from the host.
    assert_eq!(pull(&f.host, &mut f.phone), Vec::<&str>::new());
    let laptop_log = export(&f.laptop.conn, "laptop", "thread:trip", "laptop", 1, 250, 262_144).unwrap();
    let outcome = ingest(&mut f.phone.conn, "host", &laptop_log.entries).unwrap();
    assert_eq!(outcome.head.unwrap().head_seq, "1");
    let past_cut = ingest(&mut f.phone.conn, "host", &laptop_log.entries[1..]).unwrap();
    assert_eq!(past_cut.rejection, Some("revoked_cut"));
    let view = transcript(&f.phone.conn, "phone", "trip").unwrap().unwrap().to_string();
    assert!(view.contains("before-revoke") && !view.contains("after-revoke"));
    // Export from the host never offers entries past the cut.
    let heads = frontier(&f.host.conn, "phone").unwrap();
    assert!(heads.iter().any(|head| head.origin_device_id == "laptop" && head.head_seq == "1"));
}

#[test]
fn rejects_a_sequenced_turn_whose_author_signature_does_not_verify() {
    let mut f = fixture();
    let ws = account_workspace_id(ACCOUNT);
    let heads = spine_heads(&f.host.conn, "trip").unwrap();
    let mut body = json!({
        "kind": "turn", "conversationId": "trip", "nodeId": "forged", "parents": heads,
        "authorDeviceId": "phone", "role": "user",
        "authoredHlc": {"wallMs": NOW, "counter": 0, "deviceId": "phone"},
        "executorDeviceId": "host", "runId": "run-forged", "expectedExecutorEpoch": "epoch",
        "text": "The phone never said this", "admission": "sequenced",
    });
    // Signed by the laptop's key, not the phone's.
    let mut canonical = String::new();
    crate::replica_log::write_canonical(&body, &mut canonical).unwrap();
    let signature: Signature = f.laptop.key.sign(canonical.as_bytes());
    body["authorSignature"] = json!(URL_SAFE_NO_PAD.encode(signature.to_bytes()));
    let frontier = Log { workspace_id: &ws, stream_id: "thread:trip", origin_id: "host" }.frontier(&f.host.conn).unwrap();
    let carried = sign_entry(&f.host.key, &ws, "thread:trip", "host", frontier.head_seq + 1, frontier.head_digest.clone(), (NOW, 9), body.clone()).unwrap();
    let outcome = ingest(&mut f.phone.conn, "host", &[serde_json::to_value(&carried).unwrap()]).unwrap();
    assert_eq!(outcome.rejection, Some("bad_signature"));
    // The same turn with the phone's own signature is accepted.
    body.as_object_mut().unwrap().remove("authorSignature");
    let signature: Signature = f.phone.key.sign(canonical.as_bytes());
    body["authorSignature"] = json!(URL_SAFE_NO_PAD.encode(signature.to_bytes()));
    let carried = sign_entry(&f.host.key, &ws, "thread:trip", "host", frontier.head_seq + 1, frontier.head_digest, (NOW, 9), body).unwrap();
    let outcome = ingest(&mut f.phone.conn, "host", &[serde_json::to_value(&carried).unwrap()]).unwrap();
    assert_eq!(outcome.outcome, "applied");
}

#[test]
fn commits_before_returning_so_an_acknowledgement_is_durable() {
    let mut f = fixture();
    offline_turn(&mut f.phone, "trip", "durable", "host", NOW + 1);
    let page = stream_page(&f.phone, "laptop", "thread:trip", "phone");
    let outcome = ingest(&mut f.laptop.conn, "phone", &page).unwrap();
    assert_eq!(outcome.outcome, "applied");
    // A second connection sees exactly what was acknowledged.
    let reopened = Connection::open(&f.laptop.path).unwrap();
    let seq: i64 = reopened
        .query_row("SELECT head_seq FROM replica_streams WHERE origin_id = 'phone' AND stream_id = 'thread:trip'", [], |row| row.get(0))
        .unwrap();
    assert_eq!(seq.to_string(), outcome.head.unwrap().head_seq);
    let stored: String = reopened
        .query_row("SELECT projection_digest FROM replica_projections WHERE conversation_id = 'trip'", [], |row| row.get(0))
        .unwrap();
    assert_eq!(stored, digest(&f.laptop, "trip"));
}

#[test]
fn refuses_to_author_after_a_restore_from_backup() {
    let mut f = fixture();
    let backup = f.phone.path.with_extension("restore-test");
    {
        let mut destination = Connection::open(&backup).unwrap();
        rusqlite::backup::Backup::new(&f.phone.conn, &mut destination)
            .unwrap()
            .run_to_completion(64, std::time::Duration::ZERO, None)
            .unwrap();
    }
    offline_turn(&mut f.phone, "trip", "after-backup", "host", NOW + 1);
    let marks = f.phone.marks.clone();
    let mut restored = Connection::open(&backup).unwrap();
    assert_eq!(check_restore(&restored, &marks), Err(StoreError::RestoredDatabase));
    let event = json!({"kind": "conversation_meta", "conversationId": "trip", "field": "title", "value": "x"});
    assert_eq!(
        author(&mut restored, &f.phone.key, &BTreeMap::new(), "thread:trip", event, NOW + 2).map(|_| ()),
        Err(StoreError::AuthoringBlocked)
    );
    // The live database is not behind its marks.
    assert_eq!(check_restore(&f.phone.conn, &marks), Ok(()));
}

#[test]
fn a_peer_holding_entries_this_database_lost_blocks_authoring_without_keychain_marks() {
    let mut f = fixture();
    let backup = f.phone.path.with_extension("peer-restore-test");
    {
        let mut destination = Connection::open(&backup).unwrap();
        rusqlite::backup::Backup::new(&f.phone.conn, &mut destination)
            .unwrap()
            .run_to_completion(64, std::time::Duration::ZERO, None)
            .unwrap();
    }
    offline_turn(&mut f.phone, "trip", "after-backup", "host", NOW + 1);
    // The host receives the phone's later entry, so it holds what the backup lacks.
    assert_eq!(pull(&f.phone, &mut f.host), Vec::<&str>::new());
    // A live, unrestored phone is not blocked by what its peers send it.
    assert_eq!(pull(&f.host, &mut f.phone), Vec::<&str>::new());
    assert!(!status(&f.phone.conn).unwrap().unwrap().authoring_blocked);

    // Restore the old database, with no keychain marks to compare against.
    let mut restored = Device {
        id: "phone".into(),
        key: key(2),
        conn: Connection::open(&backup).unwrap(),
        path: backup.clone(),
        marks: BTreeMap::new(),
        _dir: tempfile::tempdir().unwrap(),
    };
    assert_eq!(check_restore(&restored.conn, &BTreeMap::new()), Ok(()));
    assert_eq!(pull(&f.host, &mut restored), Vec::<&str>::new());

    assert!(status(&restored.conn).unwrap().unwrap().authoring_blocked);
    let event = json!({"kind": "conversation_meta", "conversationId": "trip", "field": "title", "value": "x"});
    assert_eq!(
        author(&mut restored.conn, &restored.key, &BTreeMap::new(), "thread:trip", event, NOW + 2).map(|_| ()),
        Err(StoreError::AuthoringBlocked)
    );
}

/* Restored and forked logs: the device stays, its log is replaced ----------------- */

/// Opens history through the app's request surface, as an app start does.
/// A desktop passes no `computers`; a phone passes the ones that enrolled it.
fn open_history(device: &mut Device, marks: &MemoryMarks, computers: &[RosterSeed], now_ms: u64) -> String {
    let device_key = device.key.clone();
    let name = format!("Device {}", device.id);
    let enrollment = ClientEnrollment { local: seed(&device.id, &device_key, &name), computers: computers.to_vec() };
    let opened = execute(&mut device.conn, ReplicaRequest::Initialize { account_id: ACCOUNT.into(), display_name: name }, &RequestContext {
        database_path: None, signing_key: Some(&device_key), marks,
        client_enrollment: (!computers.is_empty()).then_some(&enrollment),
        pairing_authority: computers.is_empty(), now_ms,
    }).unwrap();
    assert_eq!(opened["localDeviceId"], json!(device.id));
    assert_eq!(opened["authoringBlocked"], false);
    let stored = marks.0.borrow().clone().unwrap();
    assert_eq!(opened["writerId"], json!(stored.writer_id));
    device.marks = stored.heads;
    stored.writer_id
}

/// `device` after its database file is put back to `backup`.
fn restored_from(device: &Device, backup: &std::path::Path, dir: tempfile::TempDir) -> Device {
    Device {
        id: device.id.clone(), key: device.key.clone(), conn: Connection::open(backup).unwrap(),
        path: backup.to_owned(), marks: BTreeMap::new(), _dir: dir,
    }
}

fn back_up(device: &Device) -> (tempfile::TempDir, std::path::PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("backup.sqlite3");
    crate::backup_snapshot(&device.conn, &path).unwrap();
    (dir, path)
}

fn signed_entries(conn: &Connection, origin: &str) -> Vec<String> {
    let mut query = conn.prepare("SELECT entry_json FROM replica_entries WHERE origin_id = ?1 ORDER BY stream_id, origin_seq, digest").unwrap();
    query.query_map(params![origin], |row| row.get(0)).unwrap().collect::<rusqlite::Result<_>>().unwrap()
}

fn roster_ids(device: &Device) -> Vec<(String, bool)> {
    roster(&device.conn).unwrap().as_array().unwrap().iter()
        .map(|row| (row["deviceId"].as_str().unwrap().to_owned(), row["revoked"] == true)).collect()
}

#[test]
fn a_restored_desktop_stays_the_same_device_with_its_settings_and_signed_history() {
    let mut f = fixture();
    author_event(&mut f.host, PROFILE_STREAM, json!({"kind": "model_config_put", "configId": "default", "name": "Default",
        "entries": [{"kind": "local", "deviceId": "host", "engine": "ollama", "model": "test-model"}]}), NOW + 5);
    assert_eq!(pull(&f.host, &mut f.phone), Vec::<&str>::new());
    let backup = back_up(&f.host);
    // The last turn before the restore reached the phone, and the keychain recorded it.
    offline_turn(&mut f.host, "trip", "after-backup", "host", NOW + 6);
    assert_eq!(pull(&f.host, &mut f.phone), Vec::<&str>::new());
    let marks = MemoryMarks::of("host", authored_heads(&f.host.conn).unwrap());
    let full = digest(&f.phone, "trip");
    let devices = roster_ids(&f.phone);

    let mut host = restored_from(&f.host, &backup.1, backup.0);
    let history = signed_entries(&host.conn, "host");
    let writer = open_history(&mut host, &marks, &[], NOW + 10);
    assert_ne!(writer, "host");
    assert_eq!(device_of(&writer), "host");
    assert_eq!(signed_entries(&host.conn, "host"), history);
    // A second start continues the new log instead of replacing it again.
    assert_eq!(open_history(&mut host, &marks, &[], NOW + 11), writer);

    // Peers give back the lost turn, and still see one computer under one id.
    assert_eq!(pull(&host, &mut f.phone), Vec::<&str>::new());
    assert_eq!(pull(&f.phone, &mut host), Vec::<&str>::new());
    assert!(!status(&host.conn).unwrap().unwrap().authoring_blocked);
    assert_eq!((digest(&host, "trip"), digest(&f.phone, "trip")), (full.clone(), full));
    assert_eq!(roster_ids(&f.phone), devices);
    assert_eq!(roster_ids(&host), devices);
    let config: String = host.conn.query_row(
        "SELECT event_json FROM replica_model_configs WHERE config_id = 'default'", [], |row| row.get(0)).unwrap();
    assert_eq!(serde_json::from_str::<Value>(&config).unwrap()["entries"][0]["deviceId"], "host");

    offline_turn(&mut host, "trip", "after-recovery", "host", NOW + 12);
    assert_eq!(pull(&host, &mut f.phone), Vec::<&str>::new());
    assert_eq!(digest(&host, "trip"), digest(&f.phone, "trip"));
}

#[test]
fn an_older_copy_from_before_a_renewal_never_writes_to_the_retired_log() {
    let mut f = fixture();
    let computers = [seed("host", &f.host.key, "Host")];
    let (first, second) = (back_up(&f.phone), back_up(&f.phone));
    offline_turn(&mut f.phone, "trip", "after-backup", "host", NOW + 1);
    let marks = MemoryMarks::of("phone", authored_heads(&f.phone.conn).unwrap());
    let mut phone = restored_from(&f.phone, &first.1, first.0);
    let renewed = open_history(&mut phone, &marks, &computers, NOW + 10);
    assert_eq!(pull(&phone, &mut f.host), Vec::<&str>::new());

    // The same old backup is restored again. Its own heads look complete, but
    // the marks name a writer it does not know.
    let mut again = restored_from(&f.phone, &second.1, second.0);
    let writer = open_history(&mut again, &marks, &computers, NOW + 20);
    assert!(writer != renewed && writer != "phone");
    offline_turn(&mut again, "trip", "second-restore", "host", NOW + 21);
    assert_eq!(pull(&f.host, &mut again), Vec::<&str>::new());
    assert_eq!(pull(&again, &mut f.host), Vec::<&str>::new());
    assert_eq!(digest(&again, "trip"), digest(&f.host, "trip"));
}

#[test]
fn a_device_that_lost_its_database_but_kept_its_key_returns_as_itself() {
    let mut f = fixture();
    offline_turn(&mut f.phone, "trip", "before-loss", "host", NOW + 1);
    assert_eq!(pull(&f.phone, &mut f.host), Vec::<&str>::new());
    let marks = MemoryMarks::of("phone", authored_heads(&f.phone.conn).unwrap());
    let devices = roster_ids(&f.host);
    let (dir, path, conn) = open(true);
    let mut phone = Device { id: "phone".into(), key: key(2), conn, path, marks: BTreeMap::new(), _dir: dir };
    open_history(&mut phone, &marks, &[seed("host", &f.host.key, "Host")], NOW + 10);
    assert_eq!(pull(&phone, &mut f.host), Vec::<&str>::new());
    assert_eq!(pull(&f.host, &mut phone), Vec::<&str>::new());
    assert!(!status(&phone.conn).unwrap().unwrap().authoring_blocked);
    assert_eq!(digest(&phone, "trip"), digest(&f.host, "trip"));
    assert_eq!(roster_ids(&f.host), devices);
}

#[test]
fn a_fork_is_proven_to_its_device_cut_everywhere_and_loses_no_typed_turn() {
    let mut f = fixture();
    let computers = [seed("host", &f.host.key, "Host")];
    for conversation in ["trip", "plans"] {
        offline_turn(&mut f.phone, conversation, &format!("{conversation}-agreed"), "host", NOW + 1);
    }
    assert_eq!(pull(&f.phone, &mut f.host), Vec::<&str>::new());
    let backup = back_up(&f.phone);
    let mut phone = restored_from(&f.phone, &backup.1, backup.0);
    // The original and the restored copy each write the next entry of both
    // threads. With its keychain marks lost, nothing local shows the conflict.
    for conversation in ["trip", "plans"] {
        offline_turn(&mut f.phone, conversation, &format!("{conversation}-original"), "host", NOW + 2);
        offline_turn(&mut phone, conversation, &format!("{conversation}-restored"), "host", NOW + 3);
    }
    assert_eq!(pull(&f.phone, &mut f.host), Vec::<&str>::new());
    for conversation in ["trip", "plans"] {
        let page = stream_page(&phone, "host", &format!("thread:{conversation}"), "phone");
        assert_eq!(ingest(&mut f.host.conn, "phone", &page).unwrap().rejection, Some("equivocation"));
    }
    let forks = forked_origin_streams(&f.host.conn, "phone").unwrap();
    assert_eq!(forks.iter().map(|fork| (fork.stream_id.as_str(), fork.head_seq.as_str())).collect::<Vec<_>>(),
        [("thread:plans", "2"), ("thread:trip", "2")]);

    // Each proof stops the phone until it renews, also the one that arrives
    // after the forked log was already retired.
    let marks = MemoryMarks::of("phone", authored_heads(&phone.conn).unwrap());
    let mut writers = vec!["phone".to_owned()];
    for (round, fork) in forks.iter().enumerate() {
        let proof = export(&f.host.conn, "phone", &fork.stream_id, &fork.origin_device_id, 2, 10, 64 * 1024).unwrap();
        assert_eq!(proof.entries.len(), 2);
        let outcome = ingest(&mut phone.conn, "host", &proof.entries).unwrap();
        assert_eq!((outcome.rejection, outcome.authoring_blocked), (Some("equivocation"), true));
        writers.push(open_history(&mut phone, &marks, &computers, NOW + 10 + round as u64));
    }
    writers.dedup();
    assert_eq!(writers.len(), 3);

    assert_eq!(pull(&phone, &mut f.host), Vec::<&str>::new());
    assert_eq!(pull(&f.host, &mut phone), Vec::<&str>::new());
    assert!(forked_origin_streams(&f.host.conn, "phone").unwrap().is_empty());
    assert!(!status(&phone.conn).unwrap().unwrap().authoring_blocked);
    for conversation in ["trip", "plans"] {
        assert_eq!(digest(&f.host, conversation), digest(&phone, conversation));
        let shown = transcript(&f.host.conn, "host", conversation).unwrap().unwrap().to_string();
        for node in ["agreed", "original", "restored"] {
            assert!(shown.contains(&format!("Offline prompt {conversation}-{node}")), "{conversation}-{node}");
        }
    }
}

#[test]
fn both_ends_restored_at_once_converge_without_a_loop() {
    let mut f = fixture();
    let computers = [seed("host", &f.host.key, "Host")];
    let ahead = |device: &Device| {
        let mut heads = authored_heads(&device.conn).unwrap();
        *heads.entry("thread:trip".into()).or_insert(0) += 1;
        MemoryMarks::of(&device.id, heads)
    };
    let (host_marks, phone_marks) = (ahead(&f.host), ahead(&f.phone));
    open_history(&mut f.host, &host_marks, &[], NOW + 10);
    open_history(&mut f.phone, &phone_marks, &computers, NOW + 11);
    offline_turn(&mut f.host, "trip", "host-after", "host", NOW + 12);
    offline_turn(&mut f.phone, "trip", "phone-after", "host", NOW + 13);
    sync_all(&mut [&mut f.host, &mut f.phone, &mut f.laptop]);
    for device in [&f.host, &f.phone, &f.laptop] {
        assert!(!status(&device.conn).unwrap().unwrap().authoring_blocked);
        assert_eq!(digest(device, "trip"), digest(&f.host, "trip"));
        assert_eq!(roster_ids(device).len(), 3);
    }
}

#[test]
fn only_a_device_itself_can_retire_its_log() {
    let mut f = fixture();
    for writer in ["phone", "phone~0123456789ab", ""] {
        let forged = json!({"kind": "writer_retired", "writerId": writer, "cuts": [{"streamId": "thread:trip", "lastAcceptedSeq": "0"}]});
        assert!(author(&mut f.laptop.conn, &f.laptop.key, &f.laptop.marks, ACCOUNT_STREAM, forged, NOW + 1).is_err(), "{writer}");
    }
    // A cut inside the laptop's own retirement cannot name the phone's log either.
    let smuggled = json!({"kind": "writer_retired", "writerId": "laptop~0123456789ab",
        "cuts": [{"originDeviceId": "phone", "streamId": "thread:trip", "lastAcceptedSeq": "0"}]});
    assert!(author(&mut f.laptop.conn, &f.laptop.key, &f.laptop.marks, ACCOUNT_STREAM, smuggled, NOW + 2).is_err());
}

#[test]
fn unpairing_a_device_ends_every_log_it_wrote() {
    let mut f = fixture();
    let mut heads = authored_heads(&f.phone.conn).unwrap();
    heads.insert("thread:trip".into(), 1);
    let writer = open_history(&mut f.phone, &MemoryMarks::of("phone", heads), &[seed("host", &f.host.key, "Host")], NOW + 10);
    assert_ne!(writer, "phone");
    offline_turn(&mut f.phone, "trip", "kept", "host", NOW + 11);
    assert_eq!(pull(&f.phone, &mut f.host), Vec::<&str>::new());
    f.host.conn.execute("UPDATE paired_devices SET revoked_at = '2026-11-04T00:00:00.000Z' WHERE device_id = 'phone'", []).unwrap();
    sync_roster(&mut f.host.conn, &f.host.key.clone(), &f.host.marks.clone(), "Host", NOW + 20).unwrap();
    assert_eq!(pull(&f.host, &mut f.laptop), Vec::<&str>::new());
    assert!(transcript(&f.laptop.conn, "laptop", "trip").unwrap().unwrap().to_string().contains("Offline prompt kept"));
    // Neither the known log nor another one under the device's id is accepted any more.
    offline_turn(&mut f.phone, "trip", "after-unpair", "host", NOW + 21);
    let late = export(&f.phone.conn, "phone", "thread:trip", &writer, 2, 250, 262_144).unwrap().entries;
    let ws = account_workspace_id(ACCOUNT);
    let fresh = sign_entry(&f.phone.key, &ws, "thread:trip", "phone~ffffffffffff", 1, None, (NOW + 22, 0),
        json!({"kind": "conversation_meta", "conversationId": "trip", "field": "title", "value": "x"})).unwrap();
    for page in [late, vec![serde_json::to_value(fresh).unwrap()]] {
        assert_eq!(page.len(), 1);
        assert_eq!(ingest(&mut f.laptop.conn, "host", &page).unwrap().rejection, Some("revoked_cut"));
    }
}

/* Sequenced turns, the roster and the request surface ----------------------------- */

fn signed_proposal(author: &Device, conversation: &str, node: &str, parents: Vec<String>, signer: &SigningKey) -> Value {
    let body = json!({
        "kind": "turn", "conversationId": conversation, "nodeId": node, "parents": parents,
        "authorDeviceId": author.id, "role": "user",
        "authoredHlc": {"wallMs": NOW + 40, "counter": 0, "deviceId": author.id},
        "executorDeviceId": "host", "runId": format!("run-{node}"), "expectedExecutorEpoch": "epoch",
        "text": format!("Sequenced prompt {node}"), "admission": "sequenced",
    });
    let mut canonical = String::new();
    crate::replica_log::write_canonical(&body, &mut canonical).unwrap();
    let signature: Signature = signer.sign(canonical.as_bytes());
    let mut turn = body;
    turn["authorSignature"] = json!(URL_SAFE_NO_PAD.encode(signature.to_bytes()));
    json!({"kind": "turn_propose", "turnId": node, "conversationId": conversation, "expectedHeads": parents, "turn": turn})
}

fn accept(host: &mut Device, peer: &str, proposal: &Value) -> Value {
    let (result, outcome) = accept_turn(&mut host.conn, &host.key.clone(), &host.marks.clone(), peer, proposal, NOW + 50).unwrap();
    if outcome.is_some() {
        host.marks = authored_heads(&host.conn).unwrap();
    }
    result
}

#[test]
fn executor_accepts_only_current_member_turns_against_its_own_heads() {
    let mut f = fixture();
    let heads = spine_heads(&f.host.conn, "trip").unwrap();
    // Stale heads: the host answers with its own and appends nothing.
    let stale = signed_proposal(&f.phone, "trip", "stale", vec!["genesis:trip".into()], &f.phone.key);
    let result = accept(&mut f.host, "phone", &stale);
    assert_eq!(result["kind"], "turn_stale_heads");
    assert_eq!(result["currentHeads"], json!(heads));
    // A signature from another roster key is invalid.
    let forged = signed_proposal(&f.phone, "trip", "forged", heads.clone(), &f.laptop.key);
    assert_eq!(accept(&mut f.host, "phone", &forged)["code"], "invalid");
    // The delivering peer must be the author.
    let proposal = signed_proposal(&f.phone, "trip", "fresh", heads.clone(), &f.phone.key);
    assert_eq!(accept(&mut f.host, "laptop", &proposal)["code"], "invalid");
    // A device that is not on the roster is refused.
    let stranger = Device { id: "stranger".into(), ..client("stranger", key(77), &f.host) };
    let outsider = signed_proposal(&stranger, "trip", "outsider", heads.clone(), &stranger.key);
    assert_eq!(accept(&mut f.host, "stranger", &outsider)["code"], "not_member");
    // The genuine proposal is appended, committed and acknowledged once.
    let accepted = accept(&mut f.host, "phone", &proposal);
    assert_eq!(accepted["kind"], "turn_accepted");
    assert_eq!(accepted["entry"]["originDeviceId"], "host");
    assert_eq!(accept(&mut f.host, "phone", &proposal), accepted);
    assert_eq!(spine_heads(&f.host.conn, "trip").unwrap(), ["fresh".to_owned()]);
    // Revoked authors are refused even with a valid signature.
    offline_revoke(&mut f.host, "phone");
    let later = signed_proposal(&f.phone, "trip", "later", vec!["fresh".into()], &f.phone.key);
    assert_eq!(accept(&mut f.host, "phone", &later)["code"], "not_member");
}

#[test]
fn an_executor_reply_attaches_to_the_accepted_turn_under_its_preassigned_run() {
    let mut f = fixture();
    let heads = spine_heads(&f.host.conn, "trip").unwrap();
    let proposal = signed_proposal(&f.phone, "trip", "online", heads, &f.phone.key);
    assert_eq!(accept(&mut f.host, "phone", &proposal)["kind"], "turn_accepted");
    // The executor settles the run into its own log; the reply names the turn's run.
    reply(&mut f.host, "trip", "online", "run-online", "Answer online", NOW + 60);
    let view = transcript(&f.host.conn, "host", "trip").unwrap().unwrap();
    let answered = view["items"].as_array().unwrap().iter()
        .find(|item| item["message"]["messageId"] == "online:reply").unwrap();
    assert_eq!(answered["message"]["runId"], "run-online");
    assert_eq!(answered["message"]["text"], "Answer online");
    assert_eq!(pull(&f.host, &mut f.phone), Vec::<&str>::new());
    assert_eq!(digest(&f.phone, "trip"), digest(&f.host, "trip"));
}

#[test]
fn syncs_paired_device_enrollment_and_revocation_into_the_roster() {
    let mut f = fixture();
    let tablet_key = key(12);
    f.host.conn.execute(
        "INSERT INTO paired_devices(device_id, host_device_id, signing_public_key, paired_at, pairing_epoch, record_json)
         VALUES ('tablet', 'host', ?1, '2026-11-03T00:00:00.000Z', 'epoch', '{\"displayName\":\"Tablet\"}')",
        params![public_jwk(&tablet_key).to_string()],
    )
    .unwrap();
    let marks = f.host.marks.clone();
    sync_roster(&mut f.host.conn, &f.host.key.clone(), &marks, "Host", NOW + 10).unwrap();
    f.host.marks = authored_heads(&f.host.conn).unwrap();
    let mut tablet = client("tablet", tablet_key, &f.host);
    assert_eq!(pull(&f.host, &mut tablet), Vec::<&str>::new());
    assert_eq!(digest(&tablet, "trip"), digest(&f.host, "trip"));
    // The laptop wrote once, then the user unpaired it on the host.
    offline_turn(&mut f.laptop, "trip", "laptop-turn", "host", NOW + 20);
    assert_eq!(pull(&f.laptop, &mut f.host), Vec::<&str>::new());
    f.host.conn.execute("UPDATE paired_devices SET revoked_at = '2026-11-04T00:00:00.000Z' WHERE device_id = 'laptop'", []).unwrap();
    sync_roster(&mut f.host.conn, &f.host.key.clone(), &f.host.marks.clone(), "Host", NOW + 30).unwrap();
    assert_eq!(frontier(&f.host.conn, "laptop"), Err(StoreError::Unauthorized));
    // The cut keeps the laptop's accepted turn for everyone else.
    assert_eq!(pull(&f.host, &mut f.phone), Vec::<&str>::new());
    assert!(transcript(&f.phone.conn, "phone", "trip").unwrap().unwrap().to_string().contains("laptop-turn"));
    offline_turn(&mut f.laptop, "trip", "after-unpair", "host", NOW + 40);
    let laptop_log = export(&f.laptop.conn, "laptop", "thread:trip", "laptop", 2, 250, 262_144).unwrap();
    assert_eq!(ingest(&mut f.phone.conn, "host", &laptop_log.entries).unwrap().rejection, Some("revoked_cut"));
}

#[test]
fn revokes_a_roster_device_this_host_never_paired_and_keeps_its_history() {
    let mut f = fixture();
    // The laptop wrote once under an identity the host has no pairing row for.
    offline_turn(&mut f.laptop, "trip", "laptop-turn", "host", NOW + 20);
    assert_eq!(pull(&f.laptop, &mut f.host), Vec::<&str>::new());
    f.host.conn.execute("DELETE FROM paired_devices WHERE device_id = 'laptop'", []).unwrap();
    let marks = f.host.marks.clone();
    assert_eq!(revoke_roster_device(&mut f.host.conn, &f.host.key.clone(), &marks, "laptop", NOW + 30), Ok(true));
    f.host.marks = authored_heads(&f.host.conn).unwrap();
    assert_eq!(revoke_roster_device(&mut f.host.conn, &f.host.key.clone(), &f.host.marks.clone(), "laptop", NOW + 31), Ok(false));
    assert!(revoke_roster_device(&mut f.host.conn, &f.host.key.clone(), &f.host.marks.clone(), "host", NOW + 32).is_err());
    assert!(revoke_roster_device(&mut f.host.conn, &f.host.key.clone(), &f.host.marks.clone(), "unknown", NOW + 33).is_err());
    assert_eq!(frontier(&f.host.conn, "laptop"), Err(StoreError::Unauthorized));
    // Other devices apply the signed revocation and keep what was accepted before it.
    assert_eq!(pull(&f.host, &mut f.phone), Vec::<&str>::new());
    assert!(roster_ids(&f.phone).contains(&("laptop".to_owned(), true)));
    assert!(transcript(&f.phone.conn, "phone", "trip").unwrap().unwrap().to_string().contains("laptop-turn"));
    offline_turn(&mut f.laptop, "trip", "after-revoke", "host", NOW + 40);
    let laptop_log = export(&f.laptop.conn, "laptop", "thread:trip", "laptop", 2, 250, 262_144).unwrap();
    assert_eq!(ingest(&mut f.phone.conn, "host", &laptop_log.entries).unwrap().rejection, Some("revoked_cut"));
}

#[test]
fn allowing_a_revoked_device_again_restores_it_for_the_whole_account() {
    let mut f = fixture();
    offline_turn(&mut f.laptop, "trip", "before", "host", NOW + 20);
    assert_eq!(pull(&f.laptop, &mut f.host), Vec::<&str>::new());
    let revoked_at = "2026-11-04T00:00:00.000Z";
    f.host.conn.execute("UPDATE paired_devices SET revoked_at = ?1 WHERE device_id = 'laptop'", params![revoked_at]).unwrap();
    sync_roster(&mut f.host.conn, &f.host.key.clone(), &f.host.marks.clone(), "Host", NOW + 30).unwrap();
    f.host.marks = authored_heads(&f.host.conn).unwrap();
    assert_eq!(pull(&f.host, &mut f.phone), Vec::<&str>::new());
    offline_turn(&mut f.laptop, "trip", "while-revoked", "host", NOW + 40);
    assert_eq!(pull(&f.host, &mut f.laptop), ["unauthorized"]);

    // Only the revocation the user confirmed is undone, and the clock may have gone back.
    let mut restore = |device: &str, expected: &str| {
        let result = restore_device(&mut f.host.conn, &f.host.key.clone(), &f.host.marks.clone(), device, expected, NOW).unwrap();
        f.host.marks = authored_heads(&f.host.conn).unwrap();
        result
    };
    assert!(!restore("laptop", "2026-11-03T00:00:00.000Z"));
    assert!(!restore("unknown", revoked_at));
    assert!(restore("laptop", revoked_at));
    assert!(restore("laptop", revoked_at), "a repeated request changes nothing");
    assert_eq!(pairing_revoked_at(&f.host, "laptop"), None);

    // Every device takes it back, with what it wrote in the meantime.
    assert_eq!(pull(&f.host, &mut f.phone), Vec::<&str>::new());
    assert!(roster_ids(&f.phone).contains(&("laptop".to_owned(), false)));
    assert_eq!(pull(&f.host, &mut f.laptop), Vec::<&str>::new());
    assert_eq!(pull(&f.laptop, &mut f.host), Vec::<&str>::new());
    assert_eq!(pull(&f.laptop, &mut f.phone), Vec::<&str>::new());
    assert!(transcript(&f.phone.conn, "phone", "trip").unwrap().unwrap().to_string().contains("Offline prompt while-revoked"));
    assert_eq!(digest(&f.phone, "trip"), digest(&f.host, "trip"));
    assert_eq!(digest(&f.laptop, "trip"), digest(&f.host, "trip"));
}

#[test]
fn the_newest_access_decision_wins_in_any_delivery_order() {
    let mut f = fixture();
    let decide = |device: &mut Device, kind: &str, at: u64| {
        author_event(device, ACCOUNT_STREAM, match kind {
            "revoke" => json!({"kind": "roster_revoke", "deviceId": "laptop", "cuts": [], "reason": "user_revoked"}),
            _ => json!({"kind": "roster_restore", "deviceId": "laptop"}),
        }, at);
    };
    let access = |device: &Device| roster_ids(device).contains(&("laptop".to_owned(), false));
    decide(&mut f.host, "revoke", NOW + 30);
    decide(&mut f.phone, "revoke", NOW + 35);
    decide(&mut f.host, "restore", NOW + 40);
    // The host learns of the older revocation last, the phone learns the restore last.
    assert_eq!(pull(&f.phone, &mut f.host), Vec::<&str>::new());
    assert_eq!(pull(&f.host, &mut f.phone), Vec::<&str>::new());
    assert!(access(&f.host) && access(&f.phone));
    // A newer revocation ends the access again, on the pairing of the other computer too.
    decide(&mut f.phone, "revoke", NOW + 50);
    assert_eq!(pull(&f.phone, &mut f.host), Vec::<&str>::new());
    assert!(!access(&f.host) && !access(&f.phone));
    assert!(pairing_revoked_at(&f.host, "laptop").is_some());
    // A build that stored the restore without knowing it applies it when it opens.
    decide(&mut f.host, "restore", NOW + 60);
    f.host.conn.execute("UPDATE replica_roster SET revoked = 1 WHERE device_id = 'laptop'", []).unwrap();
    enroll_self(&mut f.host.conn, &f.host.key.clone(), "Host", NOW + 70).unwrap();
    assert!(access(&f.host));
}

#[test]
fn a_revoked_device_cannot_let_itself_back_in() {
    let mut f = fixture();
    // Signed in advance with a late clock, while it still had access.
    author_event(&mut f.laptop, ACCOUNT_STREAM, json!({"kind": "roster_restore", "deviceId": "laptop"}), NOW + 9_000);
    assert_eq!(pull(&f.laptop, &mut f.host), Vec::<&str>::new());
    assert_eq!(revoke_roster_device(&mut f.host.conn, &f.host.key.clone(), &f.host.marks.clone(), "laptop", NOW + 30), Ok(true));
    f.host.marks = authored_heads(&f.host.conn).unwrap();
    assert!(roster_ids(&f.host).contains(&("laptop".to_owned(), true)));
    // Signing in again stores it as revoked, so Devices can offer to allow it.
    f.host.conn.execute("DELETE FROM paired_devices WHERE device_id = 'laptop'", []).unwrap();
    let record = json!({"deviceId": "laptop", "hostDeviceId": "host", "signingPublicKey": public_jwk(&f.laptop.key).to_string(),
        "pairingEpoch": "epoch", "pairedAt": "2026-11-05T00:00:00.000Z", "revokedAt": null});
    crate::pair_device(&mut f.host.conn, &record).unwrap();
    assert!(pairing_revoked_at(&f.host, "laptop").is_some());
    // An older build stored it as paired: opening history corrects the pairing, not the roster.
    f.host.conn.execute("UPDATE paired_devices SET revoked_at = NULL WHERE device_id = 'laptop'", []).unwrap();
    sync_roster(&mut f.host.conn, &f.host.key.clone(), &f.host.marks.clone(), "Host", NOW + 50).unwrap();
    assert!(pairing_revoked_at(&f.host, "laptop").is_some());
    assert!(roster_ids(&f.host).contains(&("laptop".to_owned(), true)));
}

fn pairing_revoked_at(device: &Device, peer: &str) -> Option<String> {
    device.conn.query_row("SELECT revoked_at FROM paired_devices WHERE device_id = ?1", params![peer], |row| row.get(0)).unwrap()
}

#[test]
fn turn_outbox_is_fenced_on_the_exact_stored_intent() {
    let mut f = fixture();
    let heads = spine_heads(&f.phone.conn, "trip").unwrap();
    let first = json!({"proposal": signed_proposal(&f.phone, "trip", "queued", heads.clone(), &f.phone.key), "rebases": 0});
    assert!(outbox_replace(&mut f.phone.conn, None, &first).unwrap());
    assert!(!outbox_replace(&mut f.phone.conn, None, &first).unwrap(), "a second create loses");
    let rebased = json!({"proposal": signed_proposal(&f.phone, "trip", "queued", vec!["genesis:trip".into()], &f.phone.key), "rebases": 1});
    assert!(outbox_replace(&mut f.phone.conn, Some(&first), &rebased).unwrap());
    assert!(!outbox_replace(&mut f.phone.conn, Some(&first), &first).unwrap(), "a stale writer loses");
    assert_eq!(outbox_pending(&f.phone.conn, "host").unwrap(), ["queued".to_owned()]);
    assert_eq!(outbox_read(&f.phone.conn, "queued").unwrap(), Some(rebased.clone()));
    // Only an ACK from the executor for the proposal's stream removes it.
    let wrong = json!({"streamId": "thread:trip", "originDeviceId": "laptop", "originSeq": "1", "digest": "0"});
    assert!(outbox_accept(&mut f.phone.conn, &rebased, &wrong).is_err());
    let entry = json!({"streamId": "thread:trip", "originDeviceId": "host", "originSeq": "9", "digest": "0"});
    assert!(!outbox_accept(&mut f.phone.conn, &first, &entry).unwrap());
    assert!(outbox_accept(&mut f.phone.conn, &rebased, &entry).unwrap());
    assert!(outbox_pending(&f.phone.conn, "host").unwrap().is_empty());
    // A device cannot queue a proposal it did not author.
    let foreign = json!({"proposal": signed_proposal(&f.laptop, "trip", "foreign", heads, &f.laptop.key), "rebases": 0});
    assert!(outbox_replace(&mut f.phone.conn, None, &foreign).is_err());
}

struct MemoryMarks(std::cell::RefCell<Option<WriterMarks>>);

impl MemoryMarks {
    fn of(writer: &str, heads: BTreeMap<String, i64>) -> Self {
        Self(std::cell::RefCell::new(Some(WriterMarks { writer_id: writer.into(), heads })))
    }
}

impl AuthoringMarks for MemoryMarks {
    fn load(&self, _: &str, _: &str) -> std::result::Result<Option<WriterMarks>, String> {
        Ok(self.0.borrow().clone())
    }
    fn store(&self, _: &str, _: &str, marks: &WriterMarks) -> std::result::Result<(), String> {
        *self.0.borrow_mut() = Some(marks.clone());
        Ok(())
    }
}

#[test]
fn request_surface_never_accepts_keys_from_the_webview_and_raises_marks_after_commit() {
    let mut f = fixture();
    // No request variant carries keys, anchors or roster seeds.
    for forged in [
        json!({"type": "initialize", "accountId": "a", "displayName": "x", "anchors": [{"deviceId": "evil"}]}),
        json!({"type": "author", "streamId": "account", "event": {}, "signingKey": {"d": "x"}}),
        json!({"type": "ingest", "peerDeviceId": "host", "entries": [], "originKey": {}}),
    ] {
        assert!(serde_json::from_value::<ReplicaRequest>(forged).is_err());
    }
    let marks = MemoryMarks::of("phone", f.phone.marks.clone());
    let context = RequestContext {
        database_path: None, signing_key: Some(&f.phone.key), marks: &marks,
        client_enrollment: None, pairing_authority: false, now_ms: NOW + 90,
    };
    // A peer page cannot be ingested as if it were local.
    let request = serde_json::from_value(json!({"type": "ingest", "peerDeviceId": "phone", "entries": []})).unwrap();
    assert_eq!(execute(&mut f.phone.conn, request, &context), Err(StoreError::Unauthorized));
    // A client may not sign the host's roster.
    let request = serde_json::from_value(json!({"type": "sync_roster", "hostDisplayName": "x"})).unwrap();
    assert!(execute(&mut f.phone.conn, request, &context).is_err());
    // Authoring commits, then raises the keychain mark to the durable head.
    let request = serde_json::from_value(json!({"type": "author", "streamId": "thread:trip", "event": {
        "kind": "conversation_meta", "conversationId": "trip", "field": "title", "value": "Renamed",
    }})).unwrap();
    let response = execute(&mut f.phone.conn, request, &context).unwrap();
    let head: i64 = response["outcome"]["head"]["headSeq"].as_str().unwrap().parse().unwrap();
    assert_eq!(marks.0.borrow().as_ref().unwrap().heads.get("thread:trip"), Some(&head));
    // A client whose stored identity does not match its key cannot initialize.
    let mut fresh = open(true).2;
    let enrollment = ClientEnrollment { local: seed("tablet", &key(30), "Tablet"), computers: vec![seed("host", &f.host.key, "Host")] };
    let context = RequestContext { client_enrollment: Some(&enrollment), signing_key: Some(&f.phone.key), ..context };
    let request = serde_json::from_value(json!({"type": "initialize", "accountId": ACCOUNT, "displayName": "Tablet"})).unwrap();
    assert!(execute(&mut fresh, request, &context).is_err());
}

/* Run rules ------------------------------------------------------- */

fn set_epoch(host: &Device) {
    host.conn.execute("UPDATE workspace_metadata SET host_epoch = 'epoch' WHERE singleton = 1", []).unwrap();
}

/// The execution rows the host writes when it admits a prompt, and the turn
/// itself when it was typed on the host.
fn admit(host: &mut Device, node: &str, text: &str, ordinal: i64, state: &str, session: Option<&str>) {
    if spine_heads(&host.conn, "trip").is_ok() && !has_spine_nodes(&host.conn, "trip", &[node.to_owned()]).unwrap() {
        let parents = spine_heads(&host.conn, "trip").unwrap();
        author_event(host, "thread:trip", json!({
            "kind": "turn", "conversationId": "trip", "nodeId": node, "parents": parents,
            "authorDeviceId": "host", "role": "user",
            "authoredHlc": {"wallMs": NOW + 5_000 + ordinal as u64, "counter": 0, "deviceId": "host"},
            "executorDeviceId": "host", "runId": format!("run-{node}"), "expectedExecutorEpoch": null,
            "text": text, "admission": "offline",
        }), NOW + 5_000 + ordinal as u64);
    }
    let reply = format!("{node}:reply");
    host.conn.execute(
        "INSERT INTO executor_runs(run_id, conversation_id, user_message_id, assistant_message_id, requested_by_device_id,
           harness_kind, harness_session_id, state, queued_at_ms, started_at_ms)
         VALUES (?1, 'trip', ?2, ?3, 'host', 'hermes', ?4, ?5, 5000, ?6)",
        params![format!("run-{node}"), node, reply, session, state, session.map(|_| 5_001)],
    ).unwrap();
}

/// The executor writes the answer to a run it completed, as `recordSettled` does.
fn settle(host: &mut Device, node: &str, text: &str) {
    reply(host, "trip", node, &format!("run-{node}"), text, NOW + 50);
}

fn author_event(device: &mut Device, stream: &str, event: Value, wall: u64) {
    let (_, outcome) = author(&mut device.conn, &device.key.clone(), &device.marks.clone(), stream, event, wall).unwrap();
    assert_eq!(outcome.rejection, None);
    device.marks.insert(stream.to_owned(), outcome.head.unwrap().head_seq.parse().unwrap());
}

fn overtake(host: &mut Device, node: &str) {
    let event = json!({"kind": "run_state", "conversationId": "trip", "runId": format!("run-{node}"), "turnNodeId": node,
        "executorDeviceId": "host", "executorEpoch": "epoch", "revision": "1", "state": "not_run_diverged", "errorCode": null});
    author_event(host, "thread:trip", event, NOW + 60);
}

fn pending(host: &Device) -> Vec<String> {
    pending_executor_turns(&host.conn, "epoch").unwrap().iter().map(|turn| turn["nodeId"].as_str().unwrap().to_owned()).collect()
}

fn decision(host: &Device, node: &str) -> String {
    run_admission(&host.conn, "trip", node).unwrap()["decision"].as_str().unwrap().to_owned()
}

fn reserve(host: &mut Device, node: &str, session: &str) -> Value {
    host.conn.execute(
        "INSERT INTO conversation_harness_sessions(conversation_id, adapter_id, harness_kind, harness_session_id, state, updated_at_ms)
         VALUES ('trip', 'adapter', 'hermes', ?1, 'active', 1)
         ON CONFLICT DO UPDATE SET harness_session_id = excluded.harness_session_id",
        params![session],
    ).unwrap();
    reserve_run_admission(&mut host.conn, "trip", node, "epoch", "adapter", session).unwrap()
}

#[test]
fn offline_turns_that_follow_the_lineage_run_first_in_order() {
    let mut f = fixture();
    set_epoch(&f.host);
    offline_turn(&mut f.phone, "trip", "first", "host", NOW + 1);
    offline_turn(&mut f.phone, "trip", "second", "host", NOW + 2);
    assert_eq!(pull(&f.phone, &mut f.host), Vec::<&str>::new());
    assert_eq!(pending(&f.host), ["first", "second"]);
    assert_eq!(decision(&f.host, "first"), "ready");
    // Once admitted, a turn is no longer pending and its descendant waits for it.
    admit(&mut f.host, "first", "Offline prompt first", 3, "queued", None);
    assert_eq!(pending(&f.host), ["second"]);
    assert_eq!(decision(&f.host, "second"), "waiting_ancestor");
    f.host.conn.execute("UPDATE executor_runs SET state = 'complete', harness_session_id = 'session', started_at_ms = 6000 WHERE run_id = 'run-first'", []).unwrap();
    assert_eq!(decision(&f.host, "second"), "ready");
    assert_eq!(reserve(&mut f.host, "second", "session"), json!({"decision": "ready"}));
    // Reserving again before the run starts changes nothing.
    assert_eq!(reserve(&mut f.host, "second", "session"), json!({"decision": "ready"}));
    assert_eq!(decision(&f.host, "unknown"), "incomplete");
}

#[test]
fn a_turn_concurrent_with_work_already_run_is_not_run_and_can_be_asked_again() {
    let mut f = fixture();
    set_epoch(&f.host);
    offline_turn(&mut f.phone, "trip", "away", "host", NOW + 2);
    admit(&mut f.host, "home", "Asked at home", 3, "complete", Some("session"));
    settle(&mut f.host, "home", "Done");
    assert_eq!(pull(&f.phone, &mut f.host), Vec::<&str>::new());
    assert_eq!(pending(&f.host), ["away"]);
    assert_eq!(decision(&f.host, "away"), "not_run_diverged");
    overtake(&mut f.host, "away");
    assert_eq!(pending(&f.host), Vec::<String>::new());

    // A turn another executor answered, also while apart.
    offline_turn(&mut f.laptop, "trip", "elsewhere", "laptop", NOW + 3);
    author_event(&mut f.laptop, "thread:trip", json!({"kind": "reply_revision", "conversationId": "trip",
        "runId": "run-elsewhere", "replyTo": "elsewhere", "messageId": "elsewhere-reply", "executorDeviceId": "laptop",
        "executorEpoch": "laptop-epoch", "revision": "1", "status": "final", "text": "Answered on the laptop",
        "parts": [], "finishReason": "stop"}), NOW + 4);
    assert_eq!(pull(&f.laptop, &mut f.host), Vec::<&str>::new());

    // The phone learns the outcome and asks again after the whole history.
    assert_eq!(pull(&f.host, &mut f.phone), Vec::<&str>::new());
    let view = transcript(&f.phone.conn, "phone", "trip").unwrap().unwrap().to_string();
    assert!(view.contains("\"runState\":\"not_run_diverged\""));
    offline_turn(&mut f.phone, "trip", "again", "host", NOW + 70);
    assert_eq!(pull(&f.phone, &mut f.host), Vec::<&str>::new());
    assert_eq!(decision(&f.host, "again"), "ready");
    let reservation = reserve(&mut f.host, "again", "session");
    assert_eq!(reservation["decision"], "ready");
    let context = reservation["branchContext"].as_str().unwrap();
    assert!(context.contains("(not answered): Offline prompt away"), "{context}");
    assert!(context.contains("Offline prompt elsewhere") && context.contains("Agent on Device laptop: Answered on the laptop"), "{context}");
    // What the session already ran is not repeated to it.
    assert!(!context.contains("Asked at home") && !context.contains("Question 0"), "{context}");
    admit(&mut f.host, "again", "Offline prompt again", 5, "complete", Some("session"));
    offline_turn(&mut f.phone, "trip", "next", "host", NOW + 80);
    assert_eq!(pull(&f.host, &mut f.phone), Vec::<&str>::new());
    assert_eq!(pull(&f.phone, &mut f.host), Vec::<&str>::new());
    let followup = reserve(&mut f.host, "next", "session");
    assert_eq!(followup["decision"], "ready");
    // A continuation session has seen nothing, so it gets the whole ancestry.
    let continuation = reserve(&mut f.host, "next", "replacement");
    let context = continuation["branchContext"].as_str().unwrap();
    assert!(context.find("Question 0").unwrap() < context.find("Asked at home").unwrap(), "{context}");
}

#[test]
fn branch_context_is_bounded_and_says_what_it_left_out() {
    let mut f = fixture();
    set_epoch(&f.host);
    for (index, node) in ["older", "newer"].into_iter().enumerate() {
        let parents = spine_heads(&f.laptop.conn, "trip").unwrap();
        author_event(&mut f.laptop, "thread:trip", json!({"kind": "turn", "conversationId": "trip", "nodeId": node,
            "parents": parents, "authorDeviceId": "laptop", "role": "user",
            "authoredHlc": {"wallMs": NOW + index as u64, "counter": 0, "deviceId": "laptop"}, "executorDeviceId": "laptop",
            "runId": format!("run-{node}"), "expectedExecutorEpoch": null,
            "text": format!("{node} {}", "é".repeat(10_000 + index * 8_000)), "admission": "offline"}), NOW + index as u64);
    }
    offline_turn(&mut f.laptop, "trip", "ask", "host", NOW + 9);
    assert_eq!(pull(&f.laptop, &mut f.host), Vec::<&str>::new());
    let reservation = reserve(&mut f.host, "ask", "fresh");
    let context = reservation["branchContext"].as_str().unwrap();
    assert!(context.len() <= 32 * 1024, "{}", context.len());
    assert!(context.contains("[Earlier messages were left out to fit.]"));
    assert!(context.contains("newer") && !context.contains("older "));
    assert!(context.ends_with("[cut to fit]"));
}

#[test]
fn stale_epoch_and_revoked_authors_never_become_pending_work() {
    let mut f = fixture();
    set_epoch(&f.host);
    let parents = spine_heads(&f.phone.conn, "trip").unwrap();
    author_event(&mut f.phone, "thread:trip", json!({"kind": "turn", "conversationId": "trip", "nodeId": "stale",
        "parents": parents, "authorDeviceId": "phone", "role": "user",
        "authoredHlc": {"wallMs": NOW, "counter": 0, "deviceId": "phone"}, "executorDeviceId": "host",
        "runId": "run-stale", "expectedExecutorEpoch": "previous-epoch", "text": "Old", "admission": "offline"}), NOW);
    offline_turn(&mut f.laptop, "trip", "revoked", "host", NOW + 1);
    assert_eq!(pull(&f.phone, &mut f.host), Vec::<&str>::new());
    assert_eq!(pull(&f.laptop, &mut f.host), Vec::<&str>::new());
    assert_eq!(pending(&f.host), ["revoked"]);
    offline_revoke(&mut f.host, "laptop");
    assert_eq!(pending(&f.host), Vec::<String>::new());
}

fn approval_event(executor: &str, id: &str, revision: &str, status: &str) -> Value {
    json!({"kind": "approval_state", "conversationId": "trip", "runId": "run-a", "permissionRequestId": id,
        "executorDeviceId": executor, "executorEpoch": "epoch", "revision": revision, "status": status,
        "approvalSubjectDigest": "a".repeat(64), "decidedByDeviceId": null})
}

#[test]
fn an_approval_register_is_the_executors_highest_revision_and_nobody_elses() {
    let mut f = fixture();
    author_event(&mut f.host, "thread:trip", approval_event("host", "perm-1", "1", "pending"), NOW + 1);
    author_event(&mut f.host, "thread:trip", approval_event("host", "perm-2", "1", "pending"), NOW + 2);
    author_event(&mut f.host, "thread:trip", approval_event("host", "perm-1", "2", "allowed_once"), NOW + 3);
    // A device that is not the register's executor cannot write it.
    author_event(&mut f.laptop, "thread:trip", approval_event("host", "perm-2", "9", "allowed_once"), NOW + 4);
    sync_all(&mut [&mut f.host, &mut f.phone, &mut f.laptop]);
    for device in [&f.host, &f.phone, &f.laptop] {
        let registers = approval_registers(&device.conn, Some("trip")).unwrap();
        let status = |id: &str| registers.iter().find(|r| r["permissionRequestId"] == id).map(|r| r["status"].clone());
        assert_eq!(status("perm-1"), Some(json!("allowed_once")), "{}", device.id);
        assert_eq!(status("perm-2"), Some(json!("pending")), "{}", device.id);
        assert_eq!(approval_registers(&device.conn, None).unwrap().len(), 2);
    }
}

/* Threads ------------------------------------------------------------- */

fn sign_kind(device: &Device, stream: &str, seq: i64, prev: Option<String>, event: Value) -> Value {
    serde_json::to_value(
        sign_entry(&device.key, &account_workspace_id(ACCOUNT), stream, &device.id, seq, prev, (NOW + seq as u64, 0), event).unwrap(),
    )
    .unwrap()
}

fn own_head(device: &Device, stream: &str) -> (i64, Option<String>) {
    let frontier = Log { workspace_id: &account_workspace_id(ACCOUNT), stream_id: stream, origin_id: &device.id }
        .frontier(&device.conn)
        .unwrap();
    (frontier.head_seq, frontier.head_digest)
}

fn turn_event(device: &Device, thread: &str, node: &str, parents: Vec<String>, extra: Value) -> Value {
    let mut event = json!({
        "kind": "turn", "conversationId": thread, "nodeId": node, "parents": parents,
        "authorDeviceId": device.id, "role": "system",
        "authoredHlc": {"wallMs": NOW + 100, "counter": 0, "deviceId": device.id},
        "executorDeviceId": null, "runId": null, "expectedExecutorEpoch": null,
        "text": format!("Turn {node}"), "admission": "offline",
    });
    event.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
    event
}

#[test]
fn an_agents_main_thread_needs_no_creation_and_every_device_may_write_it_while_apart() {
    let mut f = fixture();
    // `agent` was never created: the first turn is its first entry.
    assert_eq!(spine_heads(&f.phone.conn, "agent").unwrap(), ["genesis:agent"]);
    offline_turn(&mut f.phone, "agent", "from-phone", "host", NOW + 1);
    offline_turn(&mut f.laptop, "agent", "from-laptop", "host", NOW + 2);
    sync_all(&mut [&mut f.host, &mut f.phone, &mut f.laptop]);
    let view = transcript(&f.host.conn, "host", "agent").unwrap().unwrap();
    assert_eq!(divergence_states(&view), ["open"]);
    assert_eq!(digest(&f.phone, "agent"), digest(&f.host, "agent"));
    assert_eq!(digest(&f.laptop, "agent"), digest(&f.host, "agent"));
    // The next turn from a device that has seen both heads joins them.
    offline_turn(&mut f.host, "agent", "joined", "host", NOW + 3);
    sync_all(&mut [&mut f.host, &mut f.phone, &mut f.laptop]);
    assert_eq!(divergence_states(&transcript(&f.laptop.conn, "laptop", "agent").unwrap().unwrap()), ["rejoined"]);
}

#[test]
fn every_enrolled_device_reads_every_thread_and_nobody_else_reads_any() {
    let mut f = fixture();
    offline_turn(&mut f.host, "agent", "hello", "host", NOW + 1);
    offline_turn(&mut f.host, "private-looking", "also-open", "host", NOW + 2);
    for peer in ["phone", "laptop"] {
        let heads = frontier(&f.host.conn, peer).unwrap();
        for stream in ["thread:agent", "thread:private-looking"] {
            assert!(heads.iter().any(|head| head.stream_id == stream), "{peer} sees {stream}");
        }
    }
    assert_eq!(pull(&f.host, &mut f.phone), Vec::<&str>::new());
    assert_eq!(pull(&f.host, &mut f.laptop), Vec::<&str>::new());
    assert!(transcript(&f.laptop.conn, "laptop", "private-looking").unwrap().is_some());
    assert_eq!(frontier(&f.host.conn, "stranger"), Err(StoreError::Unauthorized));
    assert_eq!(
        export(&f.host.conn, "stranger", "thread:agent", "host", 1, 250, 262_144),
        Err(StoreError::Unauthorized)
    );
}

#[test]
fn a_revoked_device_receives_no_further_entries() {
    let mut f = fixture();
    assert_eq!(pull(&f.host, &mut f.laptop), Vec::<&str>::new());
    offline_revoke(&mut f.host, "laptop");
    offline_turn(&mut f.host, "agent", "after-revoke", "host", NOW + 9);
    // The host stops offering anything to the revoked device.
    assert_eq!(frontier(&f.host.conn, "laptop"), Err(StoreError::Unauthorized));
    assert_eq!(pull(&f.host, &mut f.laptop), ["unauthorized"]);
    assert!(!transcript(&f.laptop.conn, "laptop", "agent").unwrap().is_some_and(|view| view.to_string().contains("after-revoke")));
    // Everyone still enrolled receives it.
    assert_eq!(pull(&f.host, &mut f.phone), Vec::<&str>::new());
    assert!(transcript(&f.phone.conn, "phone", "agent").unwrap().unwrap().to_string().contains("after-revoke"));
}

#[test]
fn well_formed_entries_of_unknown_kinds_are_stored_skipped_and_do_not_stall_the_origin() {
    let mut f = fixture();
    for stream in [ACCOUNT_STREAM, "thread:agent"] {
        let (head, digest) = own_head(&f.laptop, stream);
        let unknown = sign_kind(&f.laptop, stream, head + 1, digest, json!({"kind": "kind_from_a_future_build", "payload": {"a": 1}}));
        let outcome = ingest(&mut f.host.conn, "laptop", std::slice::from_ref(&unknown)).unwrap();
        assert_eq!(outcome.rejection, None, "{stream}");
        assert_eq!(outcome.head.unwrap().head_seq, (head + 1).to_string());
        let entry: ReplicaEntry = serde_json::from_value(unknown).unwrap();
        let unknown_digest = format!("{:x}", Sha256::digest(signing_bytes(&entry).unwrap().as_bytes()));
        // The next entry from the same origin still applies.
        let next = if stream == ACCOUNT_STREAM {
            json!({"kind": "roster_rename", "deviceId": "laptop", "displayName": "Renamed laptop"})
        } else {
            turn_event(&f.laptop, "agent", "after-unknown", vec!["genesis:agent".into()], json!({}))
        };
        let next = sign_kind(&f.laptop, stream, head + 2, Some(unknown_digest), next);
        assert_eq!(ingest(&mut f.host.conn, "laptop", &[next]).unwrap().rejection, None, "{stream}");
    }
    assert!(transcript(&f.host.conn, "host", "agent").unwrap().unwrap().to_string().contains("after-unknown"));
    let renamed: String = f.host.conn
        .query_row("SELECT display_name FROM replica_roster WHERE device_id = 'laptop'", [], |row| row.get(0))
        .unwrap();
    assert_eq!(renamed, "Renamed laptop");
    // This build never writes an unknown kind, and the account stream
    // carries only roster events.
    for (stream, kind) in [(ACCOUNT_STREAM, "conversation_meta"), (ACCOUNT_STREAM, "profile_template_put"), ("thread:agent", "roster_add")] {
        let result = author(&mut f.phone.conn, &f.phone.key.clone(), &f.phone.marks.clone(), stream, json!({"kind": kind}), NOW + 5);
        assert!(result.is_err(), "{stream} {kind}");
    }
}

#[test]
fn a_roster_event_inside_a_thread_stream_is_stored_and_has_no_effect() {
    let mut f = fixture();
    let (head, digest) = own_head(&f.laptop, "thread:agent");
    let smuggled = sign_kind(&f.laptop, "thread:agent", head + 1, digest, json!({
        "kind": "roster_revoke", "deviceId": "phone", "cuts": [], "reason": "user_revoked",
    }));
    assert_eq!(ingest(&mut f.host.conn, "laptop", &[smuggled]).unwrap().rejection, None);
    assert!(!roster_row(&f.host.conn, &account_workspace_id(ACCOUNT), "phone").unwrap().unwrap().revoked);
}

fn start_task(device: &mut Device, thread: &str, task: &str, claimed_by: &str) {
    let id = format!("{thread}:task:{task}");
    author_event(device, &format!("thread:{id}"), json!({
        "kind": "task_started", "conversationId": id, "taskId": task, "title": format!("Task {task}"),
        "parentThreadId": thread, "parentTurnId": "genesis:agent", "startedByDeviceId": claimed_by,
    }), NOW + 20);
}

#[test]
fn a_task_is_a_thread_that_only_the_device_it_names_may_start_and_report_on() {
    let mut f = fixture();
    start_task(&mut f.laptop, "agent", "t1", "laptop");
    // The phone claims a task the laptop started; the claim names another
    // device, so it is stored and ignored, never rejected.
    start_task(&mut f.phone, "agent", "t1", "host");
    sync_all(&mut [&mut f.host, &mut f.phone, &mut f.laptop]);
    let view = transcript(&f.host.conn, "host", "agent:task:t1").unwrap().unwrap();
    assert_eq!(view["metadata"]["title"], "Task t1");
    assert_eq!(view["metadata"]["task"]["startedByDeviceId"], "laptop");
    // The desktop that started it reports back to the parent thread.
    let parents = spine_heads(&f.laptop.conn, "agent").unwrap();
    let report = |device: &mut Device, node: &str, parents: Vec<String>| {
        let event = turn_event(device, "agent", node, parents, json!({
            "text": "Task t1 finished: done", "taskReport": {"taskId": "t1", "state": "complete", "summary": "done"},
        }));
        author_event(device, "thread:agent", event, NOW + 30);
    };
    report(&mut f.laptop, "report", parents.clone());
    report(&mut f.phone, "forged-report", parents);
    sync_all(&mut [&mut f.host, &mut f.phone, &mut f.laptop]);
    for device in [&f.host, &f.phone, &f.laptop] {
        let shown = transcript(&device.conn, &device.id, "agent").unwrap().unwrap().to_string();
        assert!(shown.contains("Task t1 finished: done"), "{}", device.id);
        assert!(!shown.contains("forged-report"), "{}", device.id);
        assert!(shown.contains("\"taskReport\""));
    }
    assert_eq!(digest(&f.host, "agent"), digest(&f.phone, "agent"));
}

#[test]
fn a_task_start_carries_its_worker_profile_and_source_turn_to_every_device() {
    let mut f = fixture();
    let id = "agent:task:t2";
    author_event(&mut f.laptop, &format!("thread:{id}"), json!({
        "kind": "task_started", "conversationId": id, "taskId": "t2", "title": "Task t2",
        "parentThreadId": "agent", "parentTurnId": "genesis:agent", "startedByDeviceId": "laptop",
        "profileId": "assistant-coder",
    }), NOW + 20);
    // A start written before attribution was recorded has no profile.
    start_task(&mut f.laptop, "agent", "t3", "laptop");
    sync_all(&mut [&mut f.host, &mut f.phone, &mut f.laptop]);
    for device in [&f.host, &f.phone] {
        let task = &transcript(&device.conn, &device.id, id).unwrap().unwrap()["metadata"]["task"];
        assert_eq!(task, &json!({"taskId": "t2", "parentThreadId": "agent", "parentTurnId": "genesis:agent",
            "startedByDeviceId": "laptop", "profileId": "assistant-coder"}), "{}", device.id);
        let older = &transcript(&device.conn, &device.id, "agent:task:t3").unwrap().unwrap()["metadata"]["task"];
        assert!(older.get("profileId").is_none(), "{}", device.id);
    }
    for (field, value) in [("profileId", json!(7)), ("profileId", json!("")), ("parentTurnId", json!("a".repeat(129)))] {
        let mut event = json!({
            "kind": "task_started", "conversationId": "agent:task:t4", "taskId": "t4", "title": "Task t4",
            "parentThreadId": "agent", "parentTurnId": null, "startedByDeviceId": "laptop",
        });
        event[field] = value;
        let result = author(&mut f.laptop.conn, &f.laptop.key.clone(), &f.laptop.marks.clone(), "thread:agent:task:t4", event, NOW + 30);
        assert!(!matches!(result, Ok((_, ref outcome)) if outcome.rejection.is_none()), "{field}");
    }
}

#[test]
fn a_task_report_waits_for_its_task_started() {
    let mut f = fixture();
    let parents = spine_heads(&f.laptop.conn, "agent").unwrap();
    let event = turn_event(&f.laptop, "agent", "early", parents, json!({
        "text": "Early report", "taskReport": {"taskId": "t9", "state": "complete", "summary": "x"},
    }));
    author_event(&mut f.laptop, "thread:agent", event, NOW + 30);
    assert_eq!(pull(&f.laptop, &mut f.host), Vec::<&str>::new());
    assert!(!transcript(&f.host.conn, "host", "agent").unwrap().unwrap().to_string().contains("Early report"));
    start_task(&mut f.laptop, "agent", "t9", "laptop");
    assert_eq!(pull(&f.laptop, &mut f.host), Vec::<&str>::new());
    assert!(transcript(&f.host.conn, "host", "agent").unwrap().unwrap().to_string().contains("Early report"));
}

#[test]
fn profile_requests_accept_the_shape_the_typescript_client_sends() {
    for request in [
        json!({"type":"profile_templates"}),
        json!({"type":"profile_materialized"}),
        json!({"type":"mark_profile_materialized", "templateId":"worker"}),
        json!({"type":"forget_profile_materialized", "templateId":"worker"}),
        json!({"type":"profile_migration_status"}),
        json!({"type":"complete_profile_migration"}),
    ] {
        serde_json::from_value::<ReplicaRequest>(request.clone()).unwrap_or_else(|error| panic!("{request}: {error}"));
    }
}

#[test]
fn profile_template_ids_match_canonical_hermes_names() {
    for id in ["Upper", "bad.name", "-bad", "test", "hermes", "root", "tmp", "sudo", &"a".repeat(65)] {
        let mut host = legacy_host("host", key(1), &[]);
        import(&mut host);
        let event = json!({"kind":"profile_template_removed", "templateId": id});
        assert!(author(&mut host.conn, &host.key, &host.marks, PROFILE_STREAM, event, NOW + 10).is_err(), "{id}");
    }
    for id in ["default", "assistant-companion", "worker_2"] {
        let mut host = legacy_host("host", key(1), &[]);
        import(&mut host);
        let event = json!({"kind":"profile_template_removed", "templateId": id});
        assert!(author(&mut host.conn, &host.key, &host.marks, PROFILE_STREAM, event, NOW + 10).is_ok(), "{id}");
    }
}

#[test]
fn profile_template_concurrent_edits_and_deletion_converge() {
    let phone_key = key(2);
    let mut host = legacy_host("host", key(1), &[("phone", &phone_key, false)]);
    import(&mut host);
    let mut phone = client("phone", phone_key, &host);
    sync_all(&mut [&mut host, &mut phone]);
    let put = |name: &str| json!({"kind":"profile_template_put", "template": {
        "templateId":"worker", "displayName":name, "description":"", "instructions":"",
        "protected":false, "spawnDeviceIds":[], "modelConfigId": "default", "startingTemplate":null
    }});
    for (device, event, wall) in [(&mut host, put("Host"), NOW + 10), (&mut phone, put("Phone"), NOW + 20)] {
        let (_, result) = author(&mut device.conn, &device.key, &device.marks, PROFILE_STREAM, event, wall).unwrap();
        device.marks.insert(PROFILE_STREAM.into(), result.head.unwrap().head_seq.parse().unwrap());
    }
    sync_all(&mut [&mut host, &mut phone]);
    let read = |device: &Device| -> Value {
        let value: String = device.conn.query_row("SELECT event_json FROM replica_profile_templates WHERE template_id = 'worker'", [], |row| row.get(0)).unwrap();
        serde_json::from_str(&value).unwrap()
    };
    assert_eq!(read(&host), read(&phone));
    assert_eq!(read(&host)["template"]["displayName"], "Phone");
    let (_, result) = author(&mut host.conn, &host.key, &host.marks, PROFILE_STREAM, json!({"kind":"profile_template_removed", "templateId":"worker"}), NOW + 30).unwrap();
    host.marks.insert(PROFILE_STREAM.into(), result.head.unwrap().head_seq.parse().unwrap());
    sync_all(&mut [&mut host, &mut phone]);
    assert_eq!(read(&host), read(&phone));
    assert_eq!(read(&phone)["kind"], "profile_template_removed");
}

#[test]
fn device_runtime_states_reject_foreign_writers_and_credential_payloads() {
    let mut f = fixture();
    for event in [
        runtime_event("phone", true),
        {
            let mut event = runtime_event("host", true);
            event["snapshot"]["ollama"]["apiKey"] = json!("credential");
            event
        },
        {
            let mut event = runtime_event("host", true);
            event["snapshot"]["engines"][0]["endpoint"] = json!("http://user:password@localhost");
            event
        },
    ] {
        let (seq, previous) = own_head(&f.host, PROFILE_STREAM);
        let entry = sign_kind(&f.host, PROFILE_STREAM, seq + 1, previous, event);
        let outcome = ingest(&mut f.phone.conn, &f.host.id, &[entry]).unwrap();
        assert_eq!(outcome.rejection, Some("schema"));
        assert_eq!(device_runtime_states(&mut f.phone), json!([]));
    }
}

#[test]
fn a_newer_builds_runtime_state_keeps_the_settings_stream_flowing() {
    let mut f = fixture();
    let mut newer = runtime_event("host", true);
    newer["snapshot"]["laterSetting"] = json!({"mode": "eco"});
    let (seq, previous) = own_head(&f.host, PROFILE_STREAM);
    let entry = sign_kind(&f.host, PROFILE_STREAM, seq + 1, previous, newer.clone());
    let outcome = ingest(&mut f.phone.conn, &f.host.id, &[entry]).unwrap();
    assert_eq!((outcome.outcome, outcome.rejection), ("applied", None));
    assert_eq!(device_runtime_states(&mut f.phone), json!([newer]));
}

#[test]
fn where_the_character_may_be_is_checked_like_every_other_setting() {
    for (character, outcome) in [
        (json!({"shown": true, "activeAt": 1_798_000_000_000u64, "working": false}), "applied"),
        (json!({"shown": true, "activeAt": -1, "working": false}), "rejected"),
        (json!({"shown": true, "activeAt": 1, "working": false, "app": "notepad"}), "rejected"),
    ] {
        let mut f = fixture();
        let mut event = runtime_event("host", true);
        event["snapshot"]["character"] = character.clone();
        let (seq, previous) = own_head(&f.host, PROFILE_STREAM);
        let entry = sign_kind(&f.host, PROFILE_STREAM, seq + 1, previous, event);
        assert_eq!(ingest(&mut f.phone.conn, &f.host.id, &[entry]).unwrap().outcome, outcome, "{character}");
    }
}

#[test]
fn device_runtime_states_converge_by_hlc_and_backfill_the_offline_query() {
    let mut f = fixture();
    let latest = runtime_event("host", true);
    let other = runtime_event("phone", false);
    author_event(&mut f.host, PROFILE_STREAM, latest.clone(), NOW + 50);
    author_event(&mut f.phone, PROFILE_STREAM, other.clone(), NOW + 100);

    // A later sequence with a lower HLC must not overwrite the register.
    let (seq, previous) = own_head(&f.host, PROFILE_STREAM);
    let stale = sign_kind(&f.host, PROFILE_STREAM, seq + 1, previous, runtime_event("host", false));
    assert_eq!(ingest(&mut f.host.conn, "host", &[stale]).unwrap().outcome, "applied");
    sync_all(&mut [&mut f.host, &mut f.phone]);
    let expected = json!([latest, other]);
    assert_eq!(device_runtime_states(&mut f.host), expected);
    assert_eq!(device_runtime_states(&mut f.phone), expected);

    // A previous build stored and relayed the signed entries without a projection.
    f.phone.conn.execute("DROP TABLE replica_device_runtime_states", []).unwrap();
    f.phone.conn = crate::Repository::open_client(&f.phone.path).unwrap().connection;
    assert_eq!(device_runtime_states(&mut f.phone), expected);
}

fn runtime_event(device_id: &str, keep_model_ready: bool) -> Value {
    let mut snapshot: Value = serde_json::from_str(include_str!(
        "../../../packages/core/tests/fixtures/device-runtime-snapshot.json"
    )).unwrap();
    snapshot["deviceId"] = json!(device_id);
    snapshot["keepModelReady"] = json!(keep_model_ready);
    json!({"kind": "device_runtime_state", "deviceId": device_id, "snapshot": snapshot})
}

fn device_runtime_states(device: &mut Device) -> Value {
    execute(&mut device.conn, ReplicaRequest::DeviceRuntimeStates {}, &RequestContext {
        database_path: None, signing_key: None,
        marks: &MemoryMarks::of(&device.id, device.marks.clone()),
        client_enrollment: None, pairing_authority: false, now_ms: NOW,
    }).unwrap()
}

#[test]
fn profile_templates_never_extend_the_account_roster_chain() {
    let mut host = legacy_host("host", key(1), &[]);
    import(&mut host);
    let account = |device: &Device| frontier(&device.conn, &device.id).unwrap().into_iter()
        .find(|head| head.stream_id == ACCOUNT_STREAM).unwrap().head_digest;
    let before = account(&host);
    let removed = json!({"kind":"profile_template_removed", "templateId":"worker"});
    assert!(author(&mut host.conn, &host.key, &host.marks, ACCOUNT_STREAM, removed.clone(), NOW + 10).is_err());
    author(&mut host.conn, &host.key, &host.marks, PROFILE_STREAM, removed, NOW + 11).unwrap();
    assert_eq!(account(&host), before);
    assert!(projections(&host.conn).unwrap().is_empty());
}

#[test]
fn a_template_edit_wins_over_the_version_it_replaces_even_from_a_faster_clock() {
    let phone_key = key(2);
    let mut host = legacy_host("host", key(1), &[("phone", &phone_key, false)]);
    import(&mut host);
    let mut phone = client("phone", phone_key, &host);
    sync_all(&mut [&mut host, &mut phone]);
    let put = |name: &str| json!({"kind":"profile_template_put", "template": {
        "templateId":"worker", "displayName":name, "description":"", "instructions":"",
        "protected":false, "spawnDeviceIds":[], "modelConfigId": "default", "startingTemplate":"research"
    }});
    // The host's clock runs 30 s ahead of the phone's.
    author(&mut host.conn, &host.key, &host.marks, PROFILE_STREAM, put("Host"), NOW + 30_000).unwrap();
    assert!(pull(&host, &mut phone).is_empty());
    author(&mut phone.conn, &phone.key, &phone.marks, PROFILE_STREAM, put("Edited on phone"), NOW + 10).unwrap();
    let name: String = phone.conn.query_row(
        "SELECT json_extract(event_json, '$.template.displayName') FROM replica_profile_templates", [], |row| row.get(0),
    ).unwrap();
    assert_eq!(name, "Edited on phone");
    let mut unsupported = put("Bad");
    unsupported["template"]["startingTemplate"] = json!("poetry");
    assert!(author(&mut phone.conn, &phone.key, &phone.marks, PROFILE_STREAM, unsupported, NOW + 11).is_err());

    let mut preferences = put("Avatar");
    preferences["template"]["showThinking"] = json!(true);
    preferences["template"]["avatarReplyLength"] = json!("paragraph");
    assert!(author(&mut phone.conn, &phone.key, &phone.marks, PROFILE_STREAM, preferences.clone(), NOW + 12).is_err());
    preferences["template"]["templateId"] = json!("assistant-companion");
    author(&mut phone.conn, &phone.key, &phone.marks, PROFILE_STREAM, preferences, NOW + 13).unwrap();
    assert!(pull(&phone, &mut host).is_empty());
    let applied: (bool, String) = host.conn.query_row(
        "SELECT json_extract(event_json, '$.template.showThinking'), json_extract(event_json, '$.template.avatarReplyLength')
         FROM replica_profile_templates WHERE json_extract(event_json, '$.template.templateId') = 'assistant-companion'",
        [], |row| Ok((row.get(0)?, row.get(1)?)),
    ).unwrap();
    assert_eq!(applied, (true, "paragraph".into()));

    for invalid in [json!(0.5), json!(513), json!("8"), json!(true)] {
        let mut capped = put("Capped");
        capped["template"]["maxVramGb"] = invalid;
        assert!(author(&mut phone.conn, &phone.key, &phone.marks, PROFILE_STREAM, capped, NOW + 14).is_err());
    }
    for (offset, valid) in [json!(null), json!(12), json!(7.5)].into_iter().enumerate() {
        let mut capped = put("Capped");
        capped["template"]["maxVramGb"] = valid.clone();
        author(&mut phone.conn, &phone.key, &phone.marks, PROFILE_STREAM, capped, NOW + 15 + offset as u64).unwrap();
        let stored: Option<f64> = phone.conn.query_row(
            "SELECT json_extract(event_json, '$.template.maxVramGb') FROM replica_profile_templates WHERE template_id = 'worker'",
            [], |row| row.get(0),
        ).unwrap();
        assert_eq!(stored, valid.as_f64());
    }

    // A background profile is its purpose, owned by its only computer.
    let background = |id: &str, spawn: Value, policy: Value| json!({"kind": "profile_template_put", "template": {
        "templateId": id, "displayName": "Curiosity", "description": "", "instructions": "", "protected": false,
        "spawnDeviceIds": spawn, "modelConfigId": "default", "startingTemplate": null, "background": policy,
    }});
    let policy = json!({"purpose": "curiosity", "enabled": true, "ownerDeviceId": "host", "idleSeconds": 300, "intervalMinutes": 180});
    let mut extra = policy.clone();
    extra["input"] = json!("turns");
    let mut short = policy.clone();
    short["idleSeconds"] = json!(30);
    for (id, spawn, value) in [
        ("builder", json!(["host"]), policy.clone()),
        ("curiosity", json!([]), policy.clone()),
        ("curiosity", json!(["host", "phone"]), policy.clone()),
        ("curiosity", json!(["host"]), extra),
        ("curiosity", json!(["host"]), short),
    ] {
        assert!(author(&mut phone.conn, &phone.key, &phone.marks, PROFILE_STREAM, background(id, spawn, value), NOW + 20).is_err());
    }
    author(&mut phone.conn, &phone.key, &phone.marks, PROFILE_STREAM, background("curiosity", json!(["host"]), policy.clone()), NOW + 21).unwrap();
    assert!(pull(&phone, &mut host).is_empty());
    let stored: String = host.conn.query_row(
        "SELECT json_extract(event_json, '$.template.background') FROM replica_profile_templates WHERE template_id = 'curiosity'",
        [], |row| row.get(0),
    ).unwrap();
    assert_eq!(serde_json::from_str::<Value>(&stored).unwrap(), policy);
}

#[test]
fn a_migration_import_never_beats_a_tombstone_or_a_put_whatever_the_delivery_order() {
    for host_first in [true, false] {
        let phone_key = key(2);
        let mut host = legacy_host("host", key(1), &[("phone", &phone_key, false)]);
        import(&mut host);
        let mut phone = client("phone", phone_key, &host);
        sync_all(&mut [&mut host, &mut phone]);
        let template = |name: &str| json!({"templateId": "worker", "displayName": name, "description": "",
            "instructions": "", "protected": false, "spawnDeviceIds": [], "modelConfigId": "default", "startingTemplate": null});
        // The phone deletes the template. The host, unaware of the deletion, imports the same
        // Hermes profile later, and its import carries a LATER clock than the deletion.
        let (_, removed) = author(&mut phone.conn, &phone.key, &phone.marks, PROFILE_STREAM,
            json!({"kind": "profile_template_removed", "templateId": "worker"}), NOW + 20).unwrap();
        phone.marks.insert(PROFILE_STREAM.into(), removed.head.unwrap().head_seq.parse().unwrap());
        let (_, imported) = author(&mut host.conn, &host.key, &host.marks, PROFILE_STREAM,
            json!({"kind": "profile_template_imported", "template": template("Imported")}), NOW + 50).unwrap();
        host.marks.insert(PROFILE_STREAM.into(), imported.head.unwrap().head_seq.parse().unwrap());
        let read = |device: &Device| -> Value {
            let value: String = device.conn.query_row("SELECT event_json FROM replica_profile_templates WHERE template_id = 'worker'", [], |row| row.get(0)).unwrap();
            serde_json::from_str(&value).unwrap()
        };
        // Exchange in both orders: the import reaches the deleting device, or the deletion reaches the importer.
        if host_first {
            assert!(pull(&host, &mut phone).is_empty());
            assert!(pull(&phone, &mut host).is_empty());
        } else {
            assert!(pull(&phone, &mut host).is_empty());
            assert!(pull(&host, &mut phone).is_empty());
        }
        sync_all(&mut [&mut host, &mut phone]);
        assert_eq!(read(&host), read(&phone));
        assert_eq!(read(&host)["kind"], "profile_template_removed");
        // A later ordinary put restores the template on both replicas.
        let (_, restored) = author(&mut phone.conn, &phone.key, &phone.marks, PROFILE_STREAM,
            json!({"kind": "profile_template_put", "template": template("Restored")}), NOW + 60).unwrap();
        phone.marks.insert(PROFILE_STREAM.into(), restored.head.unwrap().head_seq.parse().unwrap());
        sync_all(&mut [&mut host, &mut phone]);
        assert_eq!(read(&host)["template"]["displayName"], "Restored");
        assert_eq!(read(&phone)["template"]["displayName"], "Restored");
    }
}

fn sealed_provider(device: &str) -> Value {
    json!({
        "algorithm": "p256-aes-256-gcm",
        "iv": "aabbccdd",
        "ciphertext": "Y2lwaGVydGV4dA",
        "envelopes": [{
            "deviceId": device,
            "ephemeralPublicKey": {"kty": "EC", "crv": "P-256", "x": "eA", "y": "eB"},
            "iv": "aabbccdd",
            "wrappedKey": "d3JhcHBlZA"
        }]
    })
}

#[test]
fn cloud_provider_secret_replicates_without_the_plaintext_and_a_removal_wins() {
    let phone_key = key(2);
    let mut host = legacy_host("host", key(1), &[("phone", &phone_key, false)]);
    import(&mut host);
    let mut phone = client("phone", phone_key, &host);
    sync_all(&mut [&mut host, &mut phone]);
    let secret = "sk-live-do-not-store";
    let put = json!({"kind":"cloud_provider_put","providerId":"anthropic","label":"Claude","sealed": sealed_provider("host")});
    assert!(!put.to_string().contains(secret));
    author_event(&mut host, PROVIDER_STREAM, put, NOW + 10);
    sync_all(&mut [&mut host, &mut phone]);
    let read = |device: &Device| -> String {
        device.conn.query_row(
            "SELECT event_json FROM replica_cloud_providers WHERE provider_id = 'anthropic'",
            [], |row| row.get(0),
        ).unwrap()
    };
    assert_eq!(read(&host), read(&phone));
    assert!(!read(&host).contains(secret));
    assert!(read(&host).contains("cloud_provider_put"));
    author_event(&mut phone, PROVIDER_STREAM, json!({"kind":"cloud_provider_removed","providerId":"anthropic"}), NOW + 20);
    sync_all(&mut [&mut host, &mut phone]);
    assert!(read(&host).contains("cloud_provider_removed"));
    assert_eq!(read(&host), read(&phone));
    let leaked = json!({
        "kind":"cloud_provider_put","providerId":"openai-api","label":"OpenAI","apiKey": secret,
        "sealed": sealed_provider("host")
    });
    assert!(author(&mut host.conn, &host.key, &host.marks, PROVIDER_STREAM, leaked, NOW + 30).is_err());
}

#[test]
fn a_model_config_replicates_and_the_default_cannot_be_removed() {
    let phone_key = key(2);
    let mut host = legacy_host("host", key(1), &[("phone", &phone_key, false)]);
    import(&mut host);
    let mut phone = client("phone", phone_key, &host);
    sync_all(&mut [&mut host, &mut phone]);
    let put = json!({"kind":"model_config_put","configId":"default","name":"Default","entries":[
        {"kind":"local","deviceId":"host","engine":"ollama","model":"qwen"},
        {"kind":"cloud","provider":"anthropic","model":"claude"}
    ]});
    author_event(&mut host, PROFILE_STREAM, put, NOW + 10);
    sync_all(&mut [&mut host, &mut phone]);
    let read = |device: &Device| -> String {
        device.conn.query_row(
            "SELECT event_json FROM replica_model_configs WHERE config_id = 'default'",
            [], |row| row.get(0),
        ).unwrap()
    };
    assert_eq!(read(&host), read(&phone));
    assert!(read(&host).contains("qwen"));
    assert!(author(&mut phone.conn, &phone.key, &phone.marks, PROFILE_STREAM,
        json!({"kind":"model_config_removed","configId":"default"}), NOW + 20).is_err());
}

#[test]
fn a_model_config_accepts_dynamic_floors_and_local_when_short() {
    let mut host = legacy_host("host", key(1), &[]);
    import(&mut host);
    author_event(&mut host, PROFILE_STREAM, json!({
        "kind": "model_config_put",
        "configId": "default",
        "name": "Default",
        "entries": [
            {"kind":"local","deviceId":"host","engine":"llamacpp","model":"Qwen4","whenShort":"slow"},
            {"kind":"cloud","provider":"anthropic","model":"claude"}
        ],
        "dynamic": {"firstTokenMs": 2000, "minContextTokens": 131072, "minTokensPerSecond": 30}
    }), NOW + 10);
    let stored: String = host.conn.query_row(
        "SELECT event_json FROM replica_model_configs WHERE config_id = 'default'",
        [], |row| row.get(0),
    ).unwrap();
    assert!(stored.contains("\"dynamic\""));
    assert!(stored.contains("whenShort"));
    assert!(author(&mut host.conn, &host.key, &host.marks, PROFILE_STREAM, json!({
        "kind": "model_config_put",
        "configId": "default",
        "name": "Default",
        "entries": [],
        "dynamic": {"firstTokenMs": 50, "minContextTokens": 131072, "minTokensPerSecond": 30}
    }), NOW + 20).is_err());
    assert!(author(&mut host.conn, &host.key, &host.marks, PROFILE_STREAM, json!({
        "kind": "model_config_put",
        "configId": "default",
        "name": "Default",
        "entries": [{"kind":"local","deviceId":"host","engine":"ollama","model":"qwen","whenShort":"fast"}]
    }), NOW + 30).is_err());
}

#[test]
fn a_new_remote_prompt_runs_while_an_older_turn_waits_for_its_parent() {
    let mut f = fixture();
    set_epoch(&f.host);
    let orphan = json!({
        "kind": "turn", "conversationId": "trip", "nodeId": "orphan",
        "parents": ["missing-parent"], "authorDeviceId": "phone", "role": "user",
        "authoredHlc": {"wallMs": NOW + 10, "counter": 0, "deviceId": "phone"},
        "executorDeviceId": "host", "runId": "run-orphan", "expectedExecutorEpoch": null,
        "text": "Waiting for earlier history", "admission": "offline"
    });
    author_event(&mut f.phone, "thread:trip", orphan, NOW + 10);
    offline_turn(&mut f.phone, "trip", "fresh", "host", NOW + 20);
    assert_eq!(pull(&f.phone, &mut f.host), Vec::<&str>::new());
    assert_eq!(pending(&f.host), ["fresh"]);

    settle(&mut f.host, "fresh", "Reply from host");
    assert_eq!(pull(&f.host, &mut f.phone), Vec::<&str>::new());
    let client_transcript = transcript(&f.phone.conn, &f.phone.id, "trip").unwrap().unwrap();
    assert_eq!(client_transcript["pendingParentCount"], 1);
    // It is shown as history, not as work waiting to run, on either device.
    for device in [&f.host, &f.phone] {
        let shown = transcript(&device.conn, &device.id, "trip").unwrap().unwrap();
        assert!(shown["items"].as_array().unwrap().iter().any(|item| {
            item["message"]["messageId"] == "orphan"
                && item["message"]["text"] == "Waiting for earlier history"
                && item["message"]["runState"].is_null()
        }));
    }
    assert!(client_transcript["items"].as_array().unwrap().iter().any(|item| {
        item["message"]["messageId"] == "fresh:reply"
            && item["message"]["text"] == "Reply from host"
    }));
    // The newer prompt and its reply land below the older unrooted turn.
    let position = |id: &str| {
        client_transcript["items"].as_array().unwrap().iter().position(|item| item["message"]["messageId"] == id).unwrap()
    };
    assert!(position("orphan") < position("fresh"));
    assert!(position("fresh") < position("fresh:reply"));
    assert_eq!(digest(&f.phone, "trip"), digest(&f.host, "trip"));
}

#[test]
fn a_queued_turn_stops_waiting_once_its_executor_is_unknown_or_revoked() {
    let mut f = fixture();
    offline_turn(&mut f.phone, "trip", "for-nobody", "ghost", NOW + 10);
    offline_turn(&mut f.phone, "trip", "for-laptop", "laptop", NOW + 20);
    assert_eq!(pull(&f.phone, &mut f.host), Vec::<&str>::new());
    let state = |host: &Device, node: &str| {
        let shown = transcript(&host.conn, &host.id, "trip").unwrap().unwrap();
        let items = shown["items"].as_array().unwrap();
        items.iter().find(|item| item["message"]["messageId"] == node).unwrap()["message"]["runState"].clone()
    };
    assert_eq!(state(&f.host, "for-nobody"), Value::Null);
    assert_eq!(state(&f.host, "for-laptop"), "queued");

    // Unpairing changes the roster without touching the thread's stored projection.
    offline_revoke(&mut f.host, "laptop");
    assert_eq!(state(&f.host, "for-laptop"), Value::Null);
}

#[test]
fn local_fallback_open_preserves_signed_in_workspace_while_switching_accounts_resets() {
    let mut f = fixture();
    let signed_in_ws = status(&f.host.conn).unwrap().unwrap().account_workspace_id;
    author_event(&mut f.host, PROFILE_STREAM, json!({
        "kind": "model_config_put", "configId": "default", "name": "Default",
        "entries": [{"kind": "cloud", "provider": "anthropic", "model": "claude-sonnet-4-6"}]
    }), NOW + 10);
    let count_configs = |conn: &rusqlite::Connection| -> i64 {
        conn.query_row("SELECT COUNT(*) FROM replica_model_configs", [], |r| r.get(0)).unwrap()
    };
    assert_eq!(count_configs(&f.host.conn), 1);

    // Opening with `local:<device>` fallback on the same device/key must keep the
    // signed-in workspace and its replicated model configs/history intact.
    let report = initialize(&mut f.host.conn, &f.host.key, &f.host.id, "local:host", "Host", &[], NOW + 20).unwrap();
    assert_eq!(report.account_workspace_id, signed_in_ws);
    assert_eq!(count_configs(&f.host.conn), 1);

    // Switching to a different real account must still clear the previous account's tables.
    let other = initialize(&mut f.host.conn, &f.host.key, &f.host.id, "acct-other-user", "Host", &[], NOW + 30).unwrap();
    assert_ne!(other.account_workspace_id, signed_in_ws);
    assert_eq!(count_configs(&f.host.conn), 0);
}

#[test]
fn a_fork_drops_settings_projected_from_entries_past_it() {
    let mut f = fixture();
    let config = |name: &str| json!({"kind":"model_config_put","configId":"research","name":name,"entries":[
        {"kind":"local","deviceId":"phone","engine":"ollama","model":"qwen"}]});
    let research = |device: &Device| -> String {
        device.conn.query_row("SELECT event_json FROM replica_model_configs WHERE config_id = 'research'", [], |row| row.get(0)).unwrap()
    };
    author_event(&mut f.phone, PROFILE_STREAM, config("Agreed"), NOW + 1);
    assert_eq!(pull(&f.phone, &mut f.host), Vec::<&str>::new());
    let backup_dir = tempfile::tempdir().unwrap();
    let backup = backup_dir.path().join("phone-settings-backup.sqlite3");
    crate::backup_snapshot(&f.phone.conn, &backup).unwrap();
    // The original phone's next edit reaches the host, then its database is rolled back.
    author_event(&mut f.phone, PROFILE_STREAM, config("Lost branch"), NOW + 2);
    assert_eq!(pull(&f.phone, &mut f.host), Vec::<&str>::new());
    assert!(research(&f.host).contains("Lost branch"));
    let mut restored = Device {
        id: "phone".into(), key: key(2), conn: Connection::open(&backup).unwrap(),
        path: backup.clone(), marks: BTreeMap::new(), _dir: backup_dir,
    };
    author_event(&mut restored, PROFILE_STREAM, config("Other branch"), NOW + 3);
    let page = stream_page(&restored, "host", PROFILE_STREAM, "phone");
    assert_eq!(ingest(&mut f.host.conn, "phone", &page).unwrap().rejection, Some("equivocation"));
    // Neither branch past the fork counts: the host falls back to the agreed config.
    assert!(research(&f.host).contains("Agreed"));
}

/// The last revision of a settled reply, logged with its text part still `streaming`.
fn leave_text_part_streaming(host: &mut Device, conversation: &str, exchange: usize) {
    let (node, run) = (format!("{conversation}-u{exchange}"), format!("{conversation}-r{exchange}"));
    author_event(host, &format!("thread:{conversation}"), json!({
        "kind": "reply_revision", "conversationId": conversation, "runId": run, "replyTo": node,
        "messageId": format!("{node}:reply"), "executorDeviceId": "host", "executorEpoch": "epoch",
        "revision": "3", "status": "final", "text": "Done",
        "parts": [
            {"kind": "reasoning", "partId": "p1", "status": "final", "text": "Thought"},
            {"kind": "text", "partId": "p0", "status": "streaming", "text": "Done"},
        ],
        "finishReason": "stop",
    }), NOW + 500);
}

fn part_statuses(transcript: &Value) -> Vec<String> {
    transcript["items"].as_array().unwrap().iter()
        .flat_map(|item| item["message"]["parts"].as_array().cloned().unwrap_or_default())
        .filter_map(|part| part["status"].as_str().map(str::to_owned))
        .collect()
}

#[test]
fn a_final_reply_has_no_part_still_streaming_in_a_main_or_task_thread() {
    let mut f = fixture();
    start_task(&mut f.host, "agent", "t1", "host");
    legacy_conversation(&mut f.host, "agent", 1);
    legacy_conversation(&mut f.host, "agent:task:t1", 1);
    for conversation in ["agent", "agent:task:t1"] {
        leave_text_part_streaming(&mut f.host, conversation, 0);
        let view = transcript(&f.host.conn, "host", conversation).unwrap().unwrap();
        assert_eq!(part_statuses(&view), ["final", "final"], "{conversation}");
        assert!(!view.to_string().contains("\"status\":\"streaming\""), "{conversation}");
    }
}

#[test]
fn a_reply_still_being_written_keeps_its_streaming_part() {
    let mut f = fixture();
    legacy_conversation(&mut f.host, "agent", 1);
    author_event(&mut f.host, "thread:agent", json!({
        "kind": "run_state", "conversationId": "agent", "runId": "agent-r0", "turnNodeId": "agent-u0",
        "executorDeviceId": "host", "executorEpoch": "epoch", "revision": "3", "state": "running", "errorCode": null,
    }), NOW + 500);
    author_event(&mut f.host, "thread:agent", json!({
        "kind": "reply_revision", "conversationId": "agent", "runId": "agent-r0", "replyTo": "agent-u0",
        "messageId": "agent-u0:reply", "executorDeviceId": "host", "executorEpoch": "epoch",
        "revision": "3", "status": "streaming", "text": "Wor",
        "parts": [{"kind": "text", "partId": "p0", "status": "streaming", "text": "Wor"}], "finishReason": null,
    }), NOW + 501);
    let view = transcript(&f.host.conn, "host", "agent").unwrap().unwrap();
    assert_eq!(part_statuses(&view), ["streaming"]);
}

#[test]
fn a_projection_stored_with_a_streaming_part_on_a_final_reply_heals_when_opened() {
    let mut f = fixture();
    legacy_conversation(&mut f.host, "agent", 1);
    let stored: String = f.host.conn
        .query_row("SELECT transcript_json FROM replica_projections WHERE conversation_id = 'agent'", [], |row| row.get(0))
        .unwrap();
    let stale = stored.replace("\"partId\":\"p0\",\"status\":\"final\"", "\"partId\":\"p0\",\"status\":\"streaming\"");
    assert_ne!(stale, stored);
    f.host.conn.execute("UPDATE replica_projections SET transcript_json = ?1 WHERE conversation_id = 'agent'", params![stale]).unwrap();
    assert!(part_statuses(&transcript(&f.host.conn, "host", "agent").unwrap().unwrap()).contains(&"streaming".to_owned()));
    import(&mut f.host);
    assert!(!part_statuses(&transcript(&f.host.conn, "host", "agent").unwrap().unwrap()).contains(&"streaming".to_owned()));
}

#[test]
fn reply_revision_projects_bounded_metrics_and_drops_invalid_fields() {
    let mut f = fixture();
    legacy_conversation(&mut f.host, "agent", 1);
    author_event(&mut f.host, "thread:agent", json!({
        "kind": "reply_revision", "conversationId": "agent", "runId": "agent-r0", "replyTo": "agent-u0",
        "messageId": "agent-u0:reply", "executorDeviceId": "host", "executorEpoch": "epoch",
        "revision": "10", "status": "final", "text": "Hello",
        "parts": [{"kind": "text", "partId": "p0", "status": "final", "text": "Hello"}],
        "finishReason": "stop",
        "route": "WINDOWS-HOST · ollama · qwen3.5:4b",
        "metrics": {
            "tokensPerSecond": 42.7,
            "outputTokens": 128,
            "inputTokens": 512,
            "durationMs": 3100,
            "unknownField": "dropped",
        },
    }), NOW + 500);
    let view = transcript(&f.host.conn, "host", "agent").unwrap().unwrap();
    let reply = view["items"].as_array().unwrap().iter()
        .find(|item| item["message"]["role"] == "assistant")
        .unwrap();
    assert_eq!(reply["message"]["metrics"], json!({
        "tokensPerSecond": 42.7,
        "outputTokens": 128,
        "inputTokens": 512,
        "durationMs": 3100,
    }));

    author_event(&mut f.host, "thread:agent", json!({
        "kind": "reply_revision", "conversationId": "agent", "runId": "agent-r0", "replyTo": "agent-u0",
        "messageId": "agent-u0:reply", "executorDeviceId": "host", "executorEpoch": "epoch",
        "revision": "11", "status": "final", "text": "Bounded",
        "parts": [{"kind": "text", "partId": "p0", "status": "final", "text": "Bounded"}],
        "finishReason": "stop",
        "metrics": {
            "tokensPerSecond": 2_000_000.0,
            "outputTokens": 9_007_199_254_740_992u64,
            "inputTokens": -5,
            "durationMs": 450,
            "extra": 99,
        },
    }), NOW + 501);
    let bounded = transcript(&f.host.conn, "host", "agent").unwrap().unwrap();
    let reply = bounded["items"].as_array().unwrap().iter()
        .find(|item| item["message"]["role"] == "assistant")
        .unwrap();
    assert_eq!(reply["message"]["metrics"], json!({ "durationMs": 450 }));

    author_event(&mut f.host, "thread:agent", json!({
        "kind": "reply_revision", "conversationId": "agent", "runId": "agent-r0", "replyTo": "agent-u0",
        "messageId": "agent-u0:reply", "executorDeviceId": "host", "executorEpoch": "epoch",
        "revision": "12", "status": "final", "text": "Invalid",
        "parts": [{"kind": "text", "partId": "p0", "status": "final", "text": "Invalid"}],
        "finishReason": "stop",
        "metrics": { "tokensPerSecond": -1.0, "outputTokens": "bad" },
    }), NOW + 502);
    let dropped = transcript(&f.host.conn, "host", "agent").unwrap().unwrap();
    let reply = dropped["items"].as_array().unwrap().iter()
        .find(|item| item["message"]["role"] == "assistant")
        .unwrap();
    assert!(reply["message"].get("metrics").is_none());
}

/// What a build from before the retirement left: signed entries in a retired
/// profile's thread, stored as that build stored them.
fn pre_retirement_entries(device: &mut Device, stream: &str, count: i64) -> Vec<Value> {
    let ws = account_workspace_id(ACCOUNT);
    let log = Log { workspace_id: &ws, stream_id: stream, origin_id: &device.id };
    let mut entries = Vec::new();
    for seq in 1..=count {
        let prev = log.frontier(&device.conn).unwrap().head_digest;
        let entry = sign_entry(&device.key, &ws, stream, &device.id, seq, prev, (NOW + seq as u64, 0), json!({
            "kind": "conversation_meta", "conversationId": stream.trim_start_matches("thread:"),
            "field": "title", "value": format!("old {seq}")})).unwrap();
        let mut tx = device.conn.transaction().unwrap();
        log.ingest_batch(&mut tx, &device.key.verifying_key(), std::slice::from_ref(&entry)).unwrap();
        tx.commit().unwrap();
        entries.push(serde_json::to_value(entry).unwrap());
    }
    device.marks.insert(stream.to_owned(), count);
    entries
}

#[test]
fn a_retired_profile_is_purged_never_synced_and_never_written_again() {
    let mut f = fixture();
    let host_old = pre_retirement_entries(&mut f.host, "thread:assistant-teto", 2);
    let phone_old = pre_retirement_entries(&mut f.phone, "thread:assistant-teto:task:abc", 1);
    // Sync neither advertises nor serves it, even before the next open purges it.
    assert!(frontier(&f.host.conn, "phone").unwrap().iter().all(|head| !head.stream_id.contains("assistant-teto")));
    assert_eq!(export(&f.host.conn, "phone", "thread:assistant-teto", "host", 1, 250, 262_144),
        Err(StoreError::Unauthorized));
    // An old peer still delivering it stores nothing, including this device's own
    // entries, which would otherwise read as a restored backup.
    let reopened = crate::Repository::open(&f.host.path).unwrap().connection;
    f.host.conn = reopened;
    for (peer, page) in [("phone", &phone_old), ("phone", &host_old)] {
        let outcome = ingest(&mut f.host.conn, peer, page).unwrap();
        assert_eq!((outcome.outcome, outcome.rejection, outcome.authoring_blocked), ("applied", None, false));
    }
    let left: i64 = f.host.conn.query_row(
        "SELECT COUNT(*) FROM replica_entries WHERE stream_id LIKE 'thread:assistant-teto%'", [], |row| row.get(0)).unwrap();
    assert_eq!(left, 0);
    // Its purged marks are not a restore, and nothing writes into it again.
    assert!(f.host.marks.contains_key("thread:assistant-teto"));
    assert_eq!(check_restore(&f.host.conn, &f.host.marks), Ok(()));
    let title = |conversation: &str| json!({"kind": "conversation_meta", "conversationId": conversation, "field": "title", "value": "x"});
    assert!(author(&mut f.host.conn, &f.host.key, &f.host.marks, "thread:assistant-teto", title("assistant-teto"), NOW + 50).is_err());
    author_event(&mut f.host, "thread:trip", title("trip"), NOW + 51);
    // A template a peer still writes for the id is never projected.
    let put = json!({"kind":"profile_template_put", "template": {
        "templateId":"assistant-teto", "displayName":"Teto", "description":"", "instructions":"",
        "protected":true, "spawnDeviceIds":[], "modelConfigId": "default", "startingTemplate":null}});
    author_event(&mut f.phone, PROFILE_STREAM, put, NOW + 60);
    assert_eq!(pull(&f.phone, &mut f.host), Vec::<&str>::new());
    let templates: i64 = f.host.conn.query_row(
        "SELECT COUNT(*) FROM replica_profile_templates WHERE template_id = 'assistant-teto'", [], |row| row.get(0)).unwrap();
    assert_eq!(templates, 0);
}

#[test]
fn a_removed_message_leaves_every_devices_transcript_and_its_turn_keeps_the_spine() {
    let mut f = fixture();
    legacy_conversation(&mut f.host, "plans", 2);
    sync_all(&mut [&mut f.host, &mut f.phone, &mut f.laptop]);
    let messages = |device: &Device| -> Vec<String> {
        let transcript = transcript(&device.conn, &device.id, "plans").unwrap().unwrap();
        fn ids(items: &[Value], found: &mut Vec<String>) {
            for item in items {
                if let Some(id) = item["message"]["messageId"].as_str() { found.push(id.to_owned()); }
                for branch in item["divergence"]["branches"].as_array().into_iter().flatten() {
                    ids(branch["items"].as_array().unwrap(), found);
                }
            }
        }
        let mut found = Vec::new();
        ids(transcript["items"].as_array().unwrap(), &mut found);
        found
    };
    let before = messages(&f.host);
    assert!(before.contains(&"plans-u0:reply".to_owned()));
    // Any member removes it; nobody authors a removal with nothing in it.
    let remove = |ids: Value| json!({"kind": "message_removed", "conversationId": "plans", "messageIds": ids});
    assert!(author(&mut f.phone.conn, &f.phone.key, &f.phone.marks, "thread:plans", remove(json!([])), NOW + 90).is_err());
    author_event(&mut f.phone, "thread:plans", remove(json!(["plans-u0:reply", "plans-u0"])), NOW + 100);
    sync_all(&mut [&mut f.host, &mut f.phone, &mut f.laptop]);
    for device in [&f.host, &f.phone, &f.laptop] {
        let shown = messages(device);
        assert!(!shown.iter().any(|id| id == "plans-u0" || id == "plans-u0:reply"));
        assert!(shown.contains(&"plans-u1:reply".to_owned()));
        let transcript = transcript(&device.conn, &device.id, "plans").unwrap().unwrap();
        assert_eq!(transcript["removedMessageIds"], json!(["plans-u0", "plans-u0:reply"]));
    }
    assert_eq!(digest(&f.host, "plans"), digest(&f.laptop, "plans"));
    // The removed turn stays a parent, so a later turn still lands after it.
    assert_eq!(spine_heads(&f.host.conn, "plans").unwrap().len(), 1);
}
