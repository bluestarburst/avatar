//! Report presentation from native artifact evidence; no generated name authorizes a path.
use assistant_result_media_store::reports;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::Path;

/// Attach preserved native reports to the exact terminal product event. This
/// downloads evidence only; it cannot submit work or change a Hermes outcome.
pub(super) async fn attach_native_reports(event: &mut Value, result: &Value,
    request: reqwest::RequestBuilder, directory: &Path) -> Result<(), String> {
    let turn = &event["payload"]["turn"];
    if turn["phase"] != "finished" || turn["status"] != "settled" || result["status"] != "completed"
        || ["deliveryId", "nativeTaskId", "nativeRunId", "profileId", "nativeGoal"].iter().any(|field| turn[*field] != result[*field]) {
        return Err("The report does not belong to this completed task.".into());
    }
    let attachments = result["attachments"].as_array().filter(|items| items.len() <= 8)
        .ok_or("The native report list is invalid.")?;
    let mut verified = Vec::new();
    if result.get("nativeGoal").is_some() {
        if !attachments.is_empty() { return Err("A stock goal cannot claim Kanban attachments.".into()); }
        let rows = result["nativeReports"].as_array().filter(|rows| rows.len() <= 8)
            .ok_or("The native report receipts are unavailable.")?;
        let workspace = result["workspace"].as_str().filter(|path| path.len() <= 4096 && Path::new(path).is_absolute())
            .ok_or("The original report workspace is unavailable.")?;
        let mut ids = std::collections::HashSet::new();
        for row in rows {
            if row["messageId"].as_u64().is_none_or(|id| id == 0 || !ids.insert(id)) {
                return Err("The native report write identity is invalid.".into());
            }
            let path = row["path"].as_str().filter(|path| path.len() <= 4096).ok_or("The native report path is invalid.")?;
            let digest = row["sha256"].as_str().ok_or("The native report digest is invalid.")?;
            let length = row["byteLength"].as_u64().and_then(|n| usize::try_from(n).ok()).ok_or("The native report size is invalid.")?;
            verified.push(reports::import_from_workspace(Path::new(workspace), directory, Path::new(path), digest, length)?);
        }
    } else {
        let mut ids = std::collections::HashSet::new();
        for item in attachments {
            if item["attachmentId"].as_u64().is_none_or(|id| id == 0 || !ids.insert(id))
                || item["byteLength"].as_u64().is_none_or(|n| n == 0 || n > reports::MAX_REPORT_BYTES as u64)
                || item["filename"].as_str().is_none_or(|s| s.len() < 4 || s.len() > 128 || !s.ends_with(".md")
                    || !s.bytes().all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))) {
                return Err("The native report identity is invalid.".into());
            }
        }
        if attachments.is_empty() { return Ok(()); }
        for item in attachments {
            let download = request.try_clone().ok_or("The native report request cannot be copied.")?
                .json(&json!({"version":1,"operation":"artifact","deliveryId":turn["deliveryId"],
                    "nativeAttachmentId":item["attachmentId"]}));
            let report = receive_native_attachment(download, directory).await?;
            if report.title != item["filename"] || report.byte_length as u64 != item["byteLength"] {
                return Err("The preserved report changed its declared identity.".into());
            }
            verified.push(report);
        }
    }
    if verified.is_empty() { return Ok(()); }
    event["payload"]["kind"] = json!("tool_call_update");
    event["payload"]["event"] = json!({"sessionUpdate":"tool_call_update",
        "toolCallId":format!("native-report:{}", result["deliveryId"].as_str().unwrap_or("")),
        "title":"Saved reports","status":"completed","resultReports":verified});
    Ok(())
}

/// Receive an already admitted native attachment. Hermes serves its preserved
/// bytes; Assistant retains a verified private copy for presentation/OS opening.
/// The request is built by the management owner, never from a browser URL/path.
pub(super) async fn receive_native_attachment(request: reqwest::RequestBuilder, directory: &Path) -> Result<reports::MarkdownReport, String> {
    let mut response = request.send().await.map_err(|_| "The native report could not be received.")?;
    if !response.status().is_success() { return Err("Hermes did not authorize this native report download.".into()); }
    let title = response.headers().get(reqwest::header::CONTENT_DISPOSITION).and_then(|h| h.to_str().ok())
        .and_then(|h| h.strip_prefix("attachment; filename=\"")).and_then(|h| h.strip_suffix('"'))
        .filter(|s| s.len() >= 4 && s.len() <= 128 && s.ends_with(".md")
            && s.bytes().all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c)))
        .ok_or("The native report filename is invalid.")?.to_string();
    let length = response.content_length().and_then(|n| usize::try_from(n).ok())
        .filter(|n| *n > 0 && *n <= reports::MAX_REPORT_BYTES).ok_or("The native report size is invalid.")?;
    let mut bytes = Vec::with_capacity(length);
    while let Some(chunk) = response.chunk().await.map_err(|_| "The native report download was interrupted.")? {
        if chunk.len() > length.saturating_sub(bytes.len()) { return Err("The native report exceeded its declared size.".into()); }
        bytes.extend_from_slice(&chunk);
    }
    let report = reports::MarkdownReport { asset_id: format!("{:x}", Sha256::digest(&bytes)), byte_length: length, title };
    reports::import_verified_bytes(directory, &report, &bytes)?;
    Ok(report)
}

/// Convert owned Bot Mode write receipts to the report store's public references.
pub(super) fn attach_bot_reports(result: &mut Value, documents: Option<&Path>, directory: Option<&Path>) {
    let Some(continuations) = result.get_mut("botHistory").and_then(|history| history.get_mut("continuations")).and_then(Value::as_array_mut) else { return; };
    for continuation in continuations {
        let Some(object) = continuation.as_object_mut() else { continue; };
        let writes = object.remove("reportWrites");
        object.remove("resultReports");
        let (Some(documents), Some(directory), Some(writes)) = (documents, directory, writes) else { continue; };
        let Some(writes) = writes.as_array().filter(|writes| writes.len() <= 8) else { continue; };
        let verified: Vec<_> = writes.iter().filter_map(|write| {
            let path = write["path"].as_str().filter(|path| path.len() <= 4096)?;
            let digest = write["sha256"].as_str()?;
            let length = usize::try_from(write["byteLength"].as_u64()?).ok()?;
            reports::import_from_documents(documents, directory, Path::new(path), digest, length).ok()
        }).collect();
        if !verified.is_empty() {
            object.insert("resultReports".into(), json!(verified));
        }
    }
}

pub(super) fn normalize(update: &mut Value, workspace: &Path, media_root: Option<&Path>) {
    let Some(object) = update.as_object_mut() else { return; };
    object.remove("resultReports");
    if object.get("sessionUpdate").and_then(Value::as_str) != Some("tool_call_update") { return; }
    let raw = object.get("rawOutput").and_then(Value::as_str).filter(|s| s.len() <= 16 * 1024)
        .and_then(|s| serde_json::from_str::<Value>(s).ok());
    let Some(receipt) = raw.as_ref().and_then(|v| v.get("assistantMarkdownReport")) else { return; };
    // Do not publish the receipt's raw path as report metadata.
    object.remove("rawOutput");
    if object.get("status").and_then(Value::as_str) != Some("completed") { return; }
    let result = (|| {
        let root = media_root.and_then(Path::parent).ok_or("Report storage is unavailable.")?.join("tool-result-reports");
        let path = receipt.get("path").and_then(Value::as_str).filter(|s| s.len() <= 4096).ok_or("Invalid report path.")?;
        let digest = receipt.get("sha256").and_then(Value::as_str).ok_or("Invalid report digest.")?;
        let length = receipt.get("byteLength").and_then(Value::as_u64).and_then(|n| usize::try_from(n).ok()).ok_or("Invalid report size.")?;
        reports::import_from_workspace(workspace, &root, Path::new(path), digest, length)
    })();
    match result {
        Ok(report) => { object.insert("resultReports".into(), json!([report])); }
        Err(_) => {
            let content = object.entry("content").or_insert_with(|| json!([]));
            if !content.is_array() { *content = json!([]); }
            content.as_array_mut().unwrap().push(json!({"type":"content","content":{"type":"text","text":"The report could not be verified for delivery."}}));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn native_completion_delivers_only_its_verified_preserved_reports() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut received = Vec::new();
            let body = loop {
                let mut buffer = [0; 4096];
                let size = socket.read(&mut buffer).await.unwrap();
                assert!(size > 0); received.extend_from_slice(&buffer[..size]);
                if let Some(end) = received.windows(4).position(|window| window == b"\r\n\r\n") {
                    let header = std::str::from_utf8(&received[..end]).unwrap().to_lowercase();
                    let length: usize = header.lines().find_map(|line| line.strip_prefix("content-length: "))
                        .unwrap().parse().unwrap();
                    if received.len() >= end + 4 + length {
                        assert!(header.contains("authorization: bearer native-fixture"));
                        break serde_json::from_slice::<Value>(&received[end + 4..]).unwrap();
                    }
                }
            };
            assert_eq!(body, json!({"version":1,"operation":"artifact","deliveryId":"a".repeat(64),"nativeAttachmentId":7}));
            let bytes = b"# Verified native findings\n";
            socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nContent-Disposition: attachment; filename=\"findings.md\"\r\nConnection: close\r\n\r\n",bytes.len()).as_bytes()).await.unwrap();
            socket.write_all(bytes).await.unwrap();
        });
        let turn = json!({"phase":"finished","status":"settled","deliveryId":"a".repeat(64),
            "nativeTaskId":"t_01234567","nativeRunId":1,"profileId":"default"});
        let result = json!({"status":"completed","deliveryId":"a".repeat(64),"nativeTaskId":"t_01234567",
            "nativeRunId":1,"profileId":"default","attachments":[{"attachmentId":7,"filename":"findings.md","byteLength":27}],
            "resultReports":[{"assetId":"forged"}],"private":"excluded"});
        let original = json!({"payload":{"turn":turn}});
        let client = reqwest::Client::new();
        let request = || client.post(format!("http://{address}/work")).bearer_auth("native-fixture");
        let directory = tempfile::tempdir().unwrap();
        let mut event = original.clone();
        attach_native_reports(&mut event, &result, request(), directory.path()).await.unwrap();
        server.await.unwrap();
        let report: reports::MarkdownReport = serde_json::from_value(event["payload"]["event"]["resultReports"][0].clone()).unwrap();
        let bytes = b"# Verified native findings\n";
        assert_eq!(report.asset_id, format!("{:x}",Sha256::digest(bytes)));
        assert_eq!(reports::load(directory.path(), &report).unwrap(), bytes);
        assert_eq!(event["payload"]["turn"], original["payload"]["turn"]);
        assert_eq!(event["payload"]["event"]["status"], "completed");
        assert!(!event.to_string().contains("forged"));
        assert!(!event.to_string().contains("private"));
        for (field, value) in [("status", json!("unknown")), ("nativeRunId", json!(2)),
            ("deliveryId",json!("b".repeat(64))),
            ("attachments",json!([{"attachmentId":7,"filename":"../private.md","byteLength":27}])),
            ("attachments",json!([{"attachmentId":7,"filename":"findings.md","byteLength":27},
                {"attachmentId":7,"filename":"findings.md","byteLength":27}]))] {
            let mut invalid = result.clone(); invalid[field] = value;
            let mut rejected = original.clone();
            assert!(attach_native_reports(&mut rejected, &invalid, request(), directory.path()).await.is_err());
            assert_eq!(rejected, original);
        }
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(),1);
        // Stock goals expose a verified native write row, rather than a Kanban
        // attachment ID. The same presentation owner must import that report.
        let workspace = tempfile::tempdir().unwrap();
        let folder = workspace.path().join(".assistant-reports");
        std::fs::create_dir(&folder).unwrap();
        let source = folder.join("findings.md");
        std::fs::write(&source, bytes).unwrap();
        let goal = json!({"version":1,"sessionId":"native-goal-session","createdAt":1791550000.125});
        let goal_turn = json!({"phase":"finished","status":"settled","deliveryId":"a".repeat(64),
            "profileId":"default","nativeGoal":goal});
        let goal_result = json!({"status":"completed","deliveryId":"a".repeat(64),"profileId":"default",
            "nativeGoal":goal,"workspace":workspace.path(),"attachments":[],"nativeReports":[{
                "messageId":12,"path":source,"sha256":format!("{:x}",Sha256::digest(bytes)),"byteLength":bytes.len()}]});
        let goal_event = json!({"payload":{"turn":goal_turn}});
        let mut delivered = goal_event.clone();
        attach_native_reports(&mut delivered, &goal_result, request(), directory.path()).await.unwrap();
        assert_eq!(delivered["payload"]["event"]["resultReports"][0], serde_json::to_value(&report).unwrap());
        for (field, value) in [("nativeGoal",json!({"version":1,"sessionId":"foreign","createdAt":1791550000.125})),
            ("workspace",json!(directory.path())),
            ("nativeReports",json!([{"messageId":12,"path":source,"sha256":"0".repeat(64),"byteLength":bytes.len()}]))] {
            let mut invalid = goal_result.clone(); invalid[field] = value;
            let mut rejected = goal_event.clone();
            assert!(attach_native_reports(&mut rejected, &invalid, request(), directory.path()).await.is_err());
            assert_eq!(rejected, goal_event);
        }
    }
    #[test]
    #[ignore = "requires a live disposable native task fixture in ASSISTANT_NATIVE_REPORT_FIXTURE"]
    fn native_task_download_reaches_private_report_store() {
        let file = std::env::var_os("ASSISTANT_NATIVE_REPORT_FIXTURE").expect("Live native report fixture");
        let fixture: Value = serde_json::from_slice(&std::fs::read(file).unwrap()).unwrap();
        let directory = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Runtime::new().unwrap();
        let client = reqwest::Client::builder().timeout(std::time::Duration::from_secs(10)).build().unwrap();
        let request = || client.post(fixture["url"].as_str().unwrap()).bearer_auth(fixture["token"].as_str().unwrap());
        let read = json!({"version":1,"operation":"read","deliveryId":fixture["body"]["deliveryId"]});
        let result: Value = runtime.block_on(async {
            request().json(&read).send().await.unwrap().error_for_status().unwrap().json().await.unwrap()
        });
        assert_eq!(result["status"], "completed");
        assert_eq!(result["nativeGoalStatus"], "done");
        assert_eq!(result["attachments"].as_array().unwrap().len(),1);
        let mut event = json!({"payload":{"turn":{"phase":"finished","status":"settled"}}});
        for field in ["deliveryId","nativeTaskId","nativeRunId","profileId"] {
            event["payload"]["turn"][field] = result[field].clone();
        }
        runtime.block_on(attach_native_reports(&mut event, &result, request(), directory.path())).unwrap();
        let report: reports::MarkdownReport = serde_json::from_value(event["payload"]["event"]["resultReports"][0].clone()).unwrap();
        let bytes = b"# Native findings: The authorized disposable fixture was removed.";
        assert_eq!(report.title, "findings.md");
        assert_eq!(report.byte_length, bytes.len());
        assert_eq!(report.asset_id, format!("{:x}", Sha256::digest(bytes)));
        let path = reports::verified_open_path(directory.path(), &report).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        #[cfg(unix)] {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        let mut wrong = fixture["body"].clone();
        wrong["nativeAttachmentId"] = json!(1000000);
        let request = client.post(fixture["url"].as_str().unwrap()).bearer_auth(fixture["token"].as_str().unwrap()).json(&wrong);
        assert!(runtime.block_on(receive_native_attachment(request, directory.path())).is_err());
        let request = client.post(fixture["url"].as_str().unwrap()).bearer_auth("invalid-fixture-credential").json(&fixture["body"]);
        assert!(runtime.block_on(receive_native_attachment(request, directory.path())).is_err());
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 1);
    }

    #[test]
    #[ignore = "requires the qualified installed Hermes Python in ASSISTANT_REPORT_TEST_PYTHON"]
    fn installed_hermes_write_and_acp_formatter_deliver_a_verified_private_report() {
        use std::{io::Write, process::{Command, Stdio}, time::Duration};
        use wait_timeout::ChildExt;
        let python = std::env::var_os("ASSISTANT_REPORT_TEST_PYTHON").expect("Qualified Hermes Python");
        let fixture = tempfile::tempdir().unwrap();
        let workspace = fixture.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let home = fixture.path().join("hermes");
        std::fs::create_dir_all(&home).unwrap();
        let source = serde_json::to_string(include_str!("report_receipts.py")).unwrap();
        let script = format!("media = {{'__name__': 'assistant_report_formatter'}}\nexec({source}, media)\n{}", r#"
import json
from tools.file_tools import write_file_tool
path = '.assistant-reports/findings.md'
text = '# Verified findings\n\nThe report passed the actual Hermes file tool.\n'
result = write_file_tool(path, text, task_id='assistant-report-qualification')
assert json.loads(result)['verified'] is True
assert media['install']()
from acp_adapter import tools
update = tools.build_tool_complete('write-report', 'write_file', result=result,
    function_args={'path': path, 'content': text})
print(json.dumps(update.model_dump(mode='json', by_alias=True, exclude_none=True)))
"#);
        let mut child = crate::hidden_process::command(python).args(["-I", "-"]).current_dir(&workspace)
            .env("HERMES_HOME", &home).env_remove("PYTHONPATH").env_remove("PYTHONHOME")
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
        child.stdin.take().unwrap().write_all(script.as_bytes()).unwrap();
        if child.wait_timeout(Duration::from_secs(30)).unwrap().is_none() {
            let _ = child.kill(); let _ = child.wait(); panic!("Hermes report contract timed out");
        }
        let output = child.wait_with_output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        let mut update: Value = serde_json::from_slice(&output.stdout).unwrap();
        let media = fixture.path().join("media/tool-result-images");
        normalize(&mut update, &workspace, Some(&media));
        let report: reports::MarkdownReport = serde_json::from_value(update["resultReports"][0].clone()).unwrap();
        let storage = media.parent().unwrap().join("tool-result-reports");
        let path = reports::verified_open_path(&storage, &report).unwrap();
        assert_eq!(std::fs::read_to_string(path).unwrap(), "# Verified findings\n\nThe report passed the actual Hermes file tool.\n");
        assert!(update.get("rawOutput").is_none());
    }
    #[test]
    fn acp_report_receipt_requires_completed_owned_write_and_keeps_only_verified_reference() {
        let fixture = tempfile::tempdir().unwrap();
        let workspace = fixture.path().join("workspace");
        let source = workspace.join(".assistant-reports/findings.md");
        std::fs::create_dir_all(source.parent().unwrap()).unwrap();
        let bytes = b"# Findings\n\nVerified evidence.\n";
        std::fs::write(&source, bytes).unwrap();
        let root = fixture.path().join("media/tool-result-images");
        let receipt = json!({"assistantMarkdownReport":{"path":source,"sha256":format!("{:x}",Sha256::digest(bytes)),"byteLength":bytes.len()}}).to_string();
        let base = json!({"sessionUpdate":"tool_call_update","status":"completed","rawOutput":receipt,"resultReports":[{"assetId":"forged"}]});
        let mut update = base.clone();
        normalize(&mut update, &workspace, Some(&root));
        assert!(update.get("rawOutput").is_none());
        let report = serde_json::from_value::<reports::MarkdownReport>(update["resultReports"][0].clone()).unwrap();
        assert_eq!(reports::load(&root.parent().unwrap().join("tool-result-reports"), &report).unwrap(), bytes);
        std::fs::remove_file(&source).unwrap();
        for status in ["failed", "running", "cancelled"] {
            let mut update = base.clone(); update["status"] = json!(status);
            normalize(&mut update, &workspace, Some(&root));
            assert!(update.get("resultReports").is_none());
        }
        let mut update = base;
        normalize(&mut update, &workspace, Some(&root));
        assert!(update.get("resultReports").is_none());
        assert!(update.to_string().contains("could not be verified"));
    }
}
