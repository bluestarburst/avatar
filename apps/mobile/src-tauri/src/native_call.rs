//! One protected stream for the lifetime of an already authorized call.
//! No audio is sent through JavaScript, persisted, or replayed after failure.
use base64::{engine::general_purpose::STANDARD, Engine};
use openrtc::application_crypto_streams::{PeerRecvStream, PeerSendStream};
use serde_json::{json, Value};
use std::time::Duration;
use tauri::Manager;
use tauri_plugin_local_audio::LocalAudioExt;
use tokio::time::timeout;

/// 200 ms of 24 kHz mono PCM16, after the frame's kind byte.
const MAX_FRAME: usize = 1 + 9_600;
const DEADLINE: Duration = Duration::from_secs(12);

async fn read_exact(rx: &mut PeerRecvStream, mut bytes: &mut [u8]) -> Result<(), ()> {
    while !bytes.is_empty() {
        let n = rx.read(bytes).await.map_err(|_| ())?;
        if n == 0 { return Err(()); }
        bytes = &mut bytes[n..];
    }
    Ok(())
}

async fn packet(tx: &mut PeerSendStream, value: Value) -> Result<(), ()> {
    let bytes = serde_json::to_vec(&value).map_err(|_| ())?;
    if bytes.len() > 8192 { return Err(()); }
    let mut frame = (bytes.len() as u32).to_be_bytes().to_vec();
    frame.extend_from_slice(&bytes);
    timeout(DEADLINE, tx.write_all(&frame)).await.map_err(|_| ())?.map_err(|_| ())
}

/// The host's side of `CALL_FRAME` in nativeCallStream.ts.
fn reply_action(frame: &[u8]) -> Option<&'static str> {
    let (kind, pcm) = frame.split_first()?;
    match (kind, pcm.len()) {
        (1, size) if size > 0 && size % 2 == 0 => Some("pcm"),
        (2, 0) => Some("end"),
        (3, 0) => Some("play"),
        (4, 0) => Some("duck"),
        (5, 0) => Some("pause"),
        (6, 0) => Some("clear"),
        _ => None,
    }
}

/// Tauri aborts the app when a plugin answers a call nobody awaits any more. Each
/// call runs in its own task, so it is answered even after `pump` has ended.
async fn exchange(app: &tauri::AppHandle, command: &'static str, payload: Value) -> Result<Value, ()> {
    let app = app.clone();
    tauri::async_runtime::spawn(async move { app.local_audio().voice_exchange(command, payload).await })
        .await.map_err(|_| ())?.map_err(|_| ())
}

async fn pump(app: &tauri::AppHandle, id: &str, mut tx: PeerSendStream, mut rx: PeerRecvStream) -> Result<(), ()> {
    let send = async {
        loop {
            let event = exchange(app, "nextCallEvent", json!({"callId":id})).await?;
            let stop = event["action"] == "stop";
            packet(&mut tx, event).await?;
            if stop { return tx.finish().map_err(|_| ()); }
        }
    };
    let receive = async {
        loop {
            let mut header = [0; 4];
            read_exact(&mut rx, &mut header).await?;
            let size = u32::from_be_bytes(header) as usize;
            if size == 0 { continue; }
            if size > MAX_FRAME { return Err(()); }
            let mut frame = vec![0; size];
            timeout(DEADLINE, read_exact(&mut rx, &mut frame)).await.map_err(|_| ())??;
            let action = reply_action(&frame).ok_or(())?;
            exchange(app, "callReply", json!({"callId":id,"action":action,"pcm":STANDARD.encode(&frame[1..])})).await?;
        }
    };
    tokio::select! { result = send => result, result = receive => result }
}

#[tauri::command]
pub async fn assistant_mobile_voice_stream(
    app: tauri::AppHandle, call_id: String, peer_id: String, avenue_id: String, call_screen: bool,
) -> Result<(), String> {
    if !cfg!(target_os = "ios") || uuid::Uuid::parse_str(&call_id).is_err()
        || peer_id.is_empty() || avenue_id.is_empty() || avenue_id.len() > 256 {
        return Err("Invalid native call".into());
    }
    let client = app.state::<openrtc_tauri_plugin::OpenRtcTauriState>().client();
    let (_, _, mut tx, mut rx) = client.open_peer_scoped_protected_bi(&peer_id, "user-device", Some(10_000))
        .await.map_err(|_| "The enrolled voice host is unavailable.")?;
    let meta = json!({"openrtcCapability":format!("devices:{avenue_id}")});
    let prefix = openrtc::stream_metadata::encode_envelope("assistant_voice_v1", meta.as_object())
        .map_err(|_| "Invalid voice channel")?;
    let attach = async {
        tx.write_all(&prefix).await.map_err(|_| ())?;
        packet(&mut tx, json!({"action":"attach","callId":call_id})).await?;
        let mut header = [0; 4];
        read_exact(&mut rx, &mut header).await?;
        if header != [0; 4] { return Err(()); }
        Ok(())
    };
    if !matches!(timeout(DEADLINE, attach).await, Ok(Ok(()))) {
        return Err("The host did not accept native audio. Update Avatar on the host.".into());
    }
    exchange(&app, "startVoiceStream", json!({"callId":call_id,"callScreen":call_screen})).await
        .map_err(|_| "Could not start call audio.")?;
    tauri::async_runtime::spawn(async move {
        if pump(&app, &call_id, tx, rx).await.is_err() {
            let _ = exchange(&app, "failVoiceStream", json!({"callId":call_id})).await;
        }
    });
    Ok(())
}
