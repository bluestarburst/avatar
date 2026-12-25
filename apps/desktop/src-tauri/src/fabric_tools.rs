//! Calls one tool through this computer's Fabric daemon, which routes it, applies
//! policy and records it. The connection and its token are the ones Hermes' MCP
//! proxy uses; nothing here lists, chooses or retries tools.
use serde_json::{json, Value};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

/// Fabric refuses larger frames from a provider.
const LINE_LIMIT: usize = 4 * 1024 * 1024;
const STARTING: &str = "Avatar's tools are still starting. Try again in a moment.";

struct Session<S> { stream: BufReader<S>, next: u64 }

impl<S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin> Session<S> {
    async fn send(&mut self, message: Value) -> Result<(), String> {
        let mut line = serde_json::to_vec(&message).map_err(|e| e.to_string())?;
        line.push(b'\n');
        self.stream.get_mut().write_all(&line).await.map_err(|e| format!("Fabric connection: {e}"))
    }

    async fn request(&mut self, method: &str, params: Value) -> Result<Value, String> {
        use tokio::io::AsyncReadExt;
        self.next += 1;
        let id = self.next;
        self.send(json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params })).await?;
        loop {
            let mut line = Vec::new();
            let read = (&mut self.stream).take(LINE_LIMIT as u64 + 1).read_until(b'\n', &mut line).await.map_err(|e| format!("Fabric connection: {e}"))?;
            if read == 0 { return Err("Fabric closed the connection.".into()); }
            if line.len() > LINE_LIMIT { return Err("Fabric returned too much.".into()); }
            let message: Value = serde_json::from_slice(&line).map_err(|_| "Fabric returned an unreadable reply.".to_string())?;
            // Progress and other notifications carry no id of ours.
            if message["id"] != json!(id) { continue; }
            if let Some(error) = message.get("error") { return Err(error["message"].as_str().unwrap_or("Fabric refused the request.").into()); }
            return Ok(message["result"].clone());
        }
    }

    async fn tool(&mut self, name: &str, arguments: Value) -> Result<Value, (String, String)> {
        let result = self.request("tools/call", json!({ "name": name, "arguments": arguments })).await.map_err(|error| ("transport".to_string(), error))?;
        let value = result["structuredContent"].clone();
        if result["isError"] == true {
            return Err((value["error"]["code"].as_str().unwrap_or("error").into(), value["error"]["message"].as_str().unwrap_or("Fabric refused the request.").into()));
        }
        Ok(value)
    }
}

/// The structured result of `tool`, run by whichever provider Fabric routes it to.
pub(crate) async fn call(app: &tauri::AppHandle, tool: &str, input: Value, limit: Duration) -> Result<Value, String> {
    // Fabric starts with Hermes, a little after the app.
    crate::fabric_admin::require_daemon().await.map_err(|_| STARTING.to_string())?;
    let token = crate::fabric_admin::owner_token(app)?;
    let address = crate::native_product_identity::current().fabric_proxy_address.as_str();
    tokio::time::timeout(limit, async {
        let mut stream = tokio::net::TcpStream::connect(address).await.map_err(|e| format!("Fabric connection: {e}"))?;
        stream.write_all(format!("FABRIC-AUTH {token}\n").as_bytes()).await.map_err(|e| format!("Fabric connection: {e}"))?;
        run(stream, tool, input, limit).await
    }).await.map_err(|_| "This took too long.".to_string())?
}

async fn run<S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin>(stream: S, tool: &str, input: Value, limit: Duration) -> Result<Value, String> {
    let mut session = Session { stream: BufReader::new(stream), next: 0 };
    session.request("initialize", json!({ "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "avatar", "version": env!("CARGO_PKG_VERSION") } })).await?;
    session.send(json!({ "jsonrpc": "2.0", "method": "notifications/initialized" })).await?;
    let listed = session.tool("fabric_search_tools", json!({ "query": tool, "limit": 100 })).await.map_err(|(_, error)| error)?;
    let mut digests: Vec<&str> = listed["items"].as_array().into_iter().flatten()
        .filter(|item| item["stableId"] == tool).filter_map(|item| item["descriptorDigest"].as_str()).collect();
    digests.dedup();
    if digests.is_empty() { return Err("Fabric does not offer this tool. Restart Avatar and try again.".into()); }
    // Fabric keeps a provider's earlier description for up to 12 hours. It refuses that
    // one with "no route" before anything runs, so the next one is tried.
    for digest in digests {
        let call = json!({ "toolId": tool, "descriptorDigest": digest, "input": input, "deadlineMs": limit.as_millis() as u64, "idempotencyKey": uuid::Uuid::new_v4().to_string() });
        match session.tool("fabric_call_tool", call).await {
            Ok(result) if result["error"].is_null() => return Ok(result["structuredContent"].clone()),
            Ok(result) => return Err(result["content"][0]["text"].as_str().unwrap_or("The tool failed.").into()),
            Err((code, _)) if code == "no_route" => continue,
            Err((_, error)) => return Err(error),
        }
    }
    Err("Fabric has no route to this tool. Restart Avatar and try again.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Answers like Fabric does, with an old and a current description of one tool.
    async fn fabric(stream: tokio::io::DuplexStream) -> Vec<Value> {
        let (read, mut write) = tokio::io::split(stream);
        let mut lines = BufReader::new(read).lines();
        let mut calls = Vec::new();
        while let Ok(Some(line)) = lines.next_line().await {
            let message: Value = serde_json::from_str(&line).unwrap();
            let Some(id) = message.get("id") else { continue; };
            let result = match (message["method"].as_str().unwrap(), message["params"]["name"].as_str()) {
                ("initialize", _) => json!({ "protocolVersion": "2025-06-18" }),
                (_, Some("fabric_search_tools")) => json!({ "isError": false, "structuredContent": { "items": [
                    { "stableId": "files.other", "descriptorDigest": "x" }, { "stableId": "files.find", "descriptorDigest": "old" }, { "stableId": "files.find", "descriptorDigest": "new" }] } }),
                (_, Some("fabric_call_tool")) => {
                    let arguments = message["params"]["arguments"].clone();
                    calls.push(arguments.clone());
                    write.write_all(b"{\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\",\"params\":{}}\n").await.unwrap();
                    if arguments["descriptorDigest"] == "old" { json!({ "isError": true, "structuredContent": { "error": { "code": "no_route", "message": "no route" } } }) }
                    else if arguments["input"]["fail"] == true { json!({ "isError": false, "structuredContent": { "error": { "code": "upstream_tool_error" }, "content": [{ "type": "text", "text": "File search is off on this computer." }] } }) }
                    else { json!({ "isError": false, "structuredContent": { "error": null, "structuredContent": { "files": [] } } }) }
                }
                other => panic!("{other:?}"),
            };
            write.write_all(format!("{}\n", json!({ "jsonrpc": "2.0", "id": id, "result": result })).as_bytes()).await.unwrap();
        }
        calls
    }

    #[tokio::test]
    async fn an_outdated_description_is_passed_over_and_a_failure_is_reported() {
        let limit = Duration::from_secs(5);
        let (ours, theirs) = tokio::io::duplex(64 * 1024);
        let server = tokio::spawn(fabric(theirs));
        assert_eq!(run(ours, "files.find", json!({ "request": "a" }), limit).await.unwrap(), json!({ "files": [] }));
        let calls = server.await.unwrap();
        assert_eq!(calls.iter().map(|call| call["descriptorDigest"].as_str().unwrap()).collect::<Vec<_>>(), ["old", "new"]);

        let (ours, theirs) = tokio::io::duplex(64 * 1024);
        let server = tokio::spawn(fabric(theirs));
        assert_eq!(run(ours, "files.find", json!({ "fail": true }), limit).await.unwrap_err(), "File search is off on this computer.");
        assert_eq!(server.await.unwrap().len(), 2);

        let (ours, theirs) = tokio::io::duplex(64 * 1024);
        let server = tokio::spawn(fabric(theirs));
        assert!(run(ours, "files.missing", json!({}), limit).await.unwrap_err().contains("does not offer"));
        assert!(server.await.unwrap().is_empty());
    }
}
