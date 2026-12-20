//! Normalize ACP media at the harness boundary. Never fetch a tool URL or evaluate a repr.
use assistant_result_media_store::{save_with_mime, ResultImage, MAX_IMAGE_BYTES};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::path::Path;

const MAX_RESULT_BYTES: usize = 24 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES: usize = 16 * 1024 * 1024;
const MAX_TEXT_BYTES: usize = 64 * 1024;
const UNAVAILABLE: &str = "An image result could not be saved on this device.";

/// Only terminal tool updates may publish receipts; upstream reference fields are untrusted.
pub(super) fn normalize(update: &mut Value, root: Option<&Path>) {
    if update.get("sessionUpdate").and_then(Value::as_str) != Some("tool_call_update")
        || !matches!(
            update.get("status").and_then(Value::as_str),
            Some("completed" | "failed")
        )
    {
        return;
    }
    let Some(object) = update.as_object_mut() else {
        return;
    };
    object.remove("resultImages");
    let mut collector = Collector {
        root,
        images: Vec::new(),
        total_bytes: 0,
        unavailable: false,
    };
    let mut normalized_raw = false;
    // Hermes 0.21.5 may stringify a multimodal dictionary as a Python repr.
    // Remove the binary source before publishing the event into the WebView.
    let parsed_raw = object.get("rawOutput").and_then(|raw| match raw {
        Value::String(text) => parse_result(text).filter(envelope),
        value if envelope(value) => Some(value.clone()),
        _ => None,
    });
    let binary_raw = parsed_raw.is_some()
        || object
            .get("rawOutput")
            .and_then(Value::as_str)
            .is_some_and(binary_text);
    if binary_raw {
        if object.remove("rawOutput").is_some() {
            if let Some(value) = parsed_raw {
                let text = collector.envelope(&value);
                object.insert(
                    "content".into(),
                    json!([{ "type":"content", "content":{"type":"text","text":text} }]),
                );
                normalized_raw = true;
            } else {
                collector.unavailable = true;
            }
        }
    }
    // Prefer complete raw media over Hermes' truncated display mirror.
    if !normalized_raw {
        if let Some(blocks) = object.get_mut("content").and_then(Value::as_array_mut) {
            for block in blocks.iter_mut().take(256) {
                collector.block(block);
            }
            if blocks.len() > 256 {
                blocks.truncate(256);
                collector.unavailable = true;
            }
        }
    }
    if collector.unavailable {
        let content = object.entry("content").or_insert_with(|| json!([]));
        if !content.is_array() {
            *content = json!([]);
        }
        content
            .as_array_mut()
            .unwrap()
            .push(json!({"type":"content","content":{"type":"text","text":UNAVAILABLE}}));
    }
    if !collector.images.is_empty() {
        eprintln!(
            "[assistant-media] ACP images saved: {}",
            collector.images.len()
        );
        object.insert("resultImages".into(), json!(collector.images));
    }
}

struct Collector<'a> {
    root: Option<&'a Path>,
    images: Vec<ResultImage>,
    total_bytes: usize,
    unavailable: bool,
}

impl Collector<'_> {
    fn block(&mut self, block: &mut Value) -> bool {
        let leaf = if block.get("type").and_then(Value::as_str) == Some("content") {
            match block.get_mut("content") {
                Some(content) => content,
                None => return false,
            }
        } else {
            block
        };
        match leaf.get("type").and_then(Value::as_str) {
            Some("image" | "image_url" | "resource") if image_block(leaf) => {
                self.image(leaf);
                *leaf = json!({"type":"text","text":"Image result"});
                true
            }
            Some("text") => {
                let Some(text) = leaf.get("text").and_then(Value::as_str) else {
                    return false;
                };
                if let Some(value) = parse_result(text).filter(envelope) {
                    let text = self.envelope(&value);
                    *leaf = json!({"type":"text","text":text});
                    true
                } else if binary_text(text) {
                    self.unavailable = true;
                    *leaf = json!({"type":"text","text":"Image result"});
                    true
                } else {
                    false
                }
            }
            _ => false,
        }
    }

    fn envelope(&mut self, value: &Value) -> String {
        let mut texts = Vec::new();
        if let Some(text) = value.get("text_summary").and_then(Value::as_str) {
            if !binary_text(text) {
                texts.push(bounded_text(text));
            }
        }
        if let Some(blocks) = value.get("content").and_then(Value::as_array) {
            for block in blocks.iter().take(256) {
                if image_block(block) {
                    self.image(block);
                } else if block.get("type").and_then(Value::as_str) == Some("text") {
                    if let Some(text) = block.get("text").and_then(Value::as_str) {
                        if binary_text(text) {
                            self.unavailable = true;
                        } else {
                            texts.push(bounded_text(text));
                        }
                    }
                }
            }
            if blocks.len() > 256 {
                self.unavailable = true;
            }
        } else if image_block(value) {
            self.image(value);
        }
        let text = bounded_text(&texts.join("\n\n"));
        if text.trim().is_empty() {
            "Image result".into()
        } else {
            text
        }
    }

    fn image(&mut self, block: &Value) {
        let Some(root) = self.root else {
            self.unavailable = true;
            return;
        };
        if self.images.len() >= 16 {
            self.unavailable = true;
            return;
        }
        let declared = block
            .get("mimeType")
            .or_else(|| block.pointer("/resource/mimeType"))
            .and_then(Value::as_str);
        let (mime, encoded) = if let Some(url) = block
            .pointer("/image_url/url")
            .or_else(|| block.get("image_url"))
            .and_then(Value::as_str)
        {
            let Some((mime, data)) = url
                .strip_prefix("data:")
                .and_then(|v| v.split_once(";base64,"))
            else {
                self.unavailable = true;
                return;
            };
            (mime, data)
        } else {
            let Some(encoded) = block
                .get("data")
                .or_else(|| block.pointer("/resource/blob"))
                .and_then(Value::as_str)
            else {
                self.unavailable = true;
                return;
            };
            (declared.unwrap_or(""), encoded)
        };
        if !matches!(mime, "image/png" | "image/jpeg" | "image/webp")
            || declared.is_some_and(|value| value != mime)
            || encoded.len() > MAX_IMAGE_BYTES.div_ceil(3) * 4
        {
            self.unavailable = true;
            return;
        }
        let Ok(bytes) = STANDARD.decode(encoded) else {
            self.unavailable = true;
            return;
        };
        if self.total_bytes.saturating_add(bytes.len()) > MAX_TOTAL_IMAGE_BYTES {
            self.unavailable = true;
            return;
        }
        match save_with_mime(root, &bytes, mime) {
            Ok(image) => {
                if !self
                    .images
                    .iter()
                    .any(|previous| previous.asset_id == image.asset_id)
                {
                    self.total_bytes += bytes.len();
                    self.images.push(image);
                }
            }
            Err(_) => self.unavailable = true,
        }
    }
}

fn image_block(value: &Value) -> bool {
    matches!(
        value.get("type").and_then(Value::as_str),
        Some("image" | "image_url")
    ) || (value.get("type").and_then(Value::as_str) == Some("resource")
        && value
            .pointer("/resource/mimeType")
            .and_then(Value::as_str)
            .is_some_and(|v| v.starts_with("image/")))
}
fn envelope(value: &Value) -> bool {
    image_block(value)
        || value.get("_multimodal").and_then(Value::as_bool) == Some(true)
        || value
            .get("content")
            .and_then(Value::as_array)
            .is_some_and(|blocks| blocks.iter().any(image_block))
}
fn binary_text(text: &str) -> bool {
    text.contains("data:image/")
        || text.contains("'_multimodal'")
        || text.contains("\"_multimodal\"")
}
fn bounded_text(text: &str) -> String {
    let mut end = text.len().min(MAX_TEXT_BYTES);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    text[..end].into()
}

fn parse_result(raw: &str) -> Option<Value> {
    let raw = raw.trim();
    if raw.len() > MAX_RESULT_BYTES || !matches!(raw.as_bytes().first(), Some(b'{' | b'[')) {
        return None;
    }
    serde_json::from_str(raw)
        .ok()
        .or_else(|| serde_json::from_str(&literal_json(raw)?).ok())
}

/// A literal-only lexical conversion; identifiers/calls/operators are rejected.
/// JSON performs structural/number/depth validation. No eval, imports, or Python process.
fn literal_json(raw: &str) -> Option<String> {
    let mut chars = raw.chars().peekable();
    let mut output = String::new();
    while let Some(ch) = chars.next() {
        match ch {
            '\'' | '"' => {
                let quote = ch;
                let mut text = String::new();
                let mut closed = false;
                while let Some(ch) = chars.next() {
                    if ch == quote {
                        closed = true;
                        break;
                    }
                    if ch != '\\' {
                        text.push(ch);
                        continue;
                    }
                    match chars.next()? {
                        '\\' => text.push('\\'),
                        '\'' => text.push('\''),
                        '"' => text.push('"'),
                        'n' => text.push('\n'),
                        'r' => text.push('\r'),
                        't' => text.push('\t'),
                        'b' => text.push('\u{8}'),
                        'f' => text.push('\u{c}'),
                        'v' => text.push('\u{b}'),
                        'a' => text.push('\u{7}'),
                        digit @ ('x' | 'u' | 'U') => {
                            let count = match digit {
                                'x' => 2,
                                'u' => 4,
                                _ => 8,
                            };
                            let mut code = 0u32;
                            for _ in 0..count {
                                code = code
                                    .checked_mul(16)?
                                    .checked_add(chars.next()?.to_digit(16)?)?;
                            }
                            text.push(char::from_u32(code)?);
                        }
                        _ => return None,
                    }
                }
                if !closed {
                    return None;
                }
                output.push_str(&serde_json::to_string(&text).ok()?);
            }
            'T' | 'F' | 'N' => {
                let (tail, token) = match ch {
                    'T' => ("rue", "true"),
                    'F' => ("alse", "false"),
                    _ => ("one", "null"),
                };
                for expected in tail.chars() {
                    if chars.next()? != expected {
                        return None;
                    }
                }
                output.push_str(token);
            }
            '{' | '}' | '[' | ']' | ':' | ',' | '-' | '+' | '.' | '0'..='9' | 'e' | 'E' => {
                output.push(ch)
            }
            ch if ch.is_ascii_whitespace() => output.push(ch),
            _ => return None,
        }
        if output.len() > MAX_RESULT_BYTES * 2 {
            return None;
        }
    }
    Some(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn update(content: Value) -> Value {
        json!({"sessionUpdate":"tool_call_update","toolCallId":"fixture-call","status":"completed","content":content})
    }
    #[test]
    fn hermes_result_media_saves_acp_images_resources_and_json_without_binary_projection() {
        let root = tempfile::tempdir().unwrap();
        let png = STANDARD.encode(b"\x89PNG\r\n\x1a\nfixture");
        let webp = STANDARD.encode(b"RIFFxxxxWEBPfixture");
        let mut value = update(json!([
            {"type":"content","content":{"type":"text","text":"Created plot"}},
            {"type":"content","content":{"type":"image","mimeType":"image/png","data":png}},
            {"type":"content","content":{"type":"resource","resource":{"uri":"file:///ignored","mimeType":"image/webp","blob":webp}}},
            {"type":"content","content":{"type":"text","text":json!({"_multimodal":true,"content":[{"type":"image_url","image_url":{"url":format!("data:image/png;base64,{png}")}}]}).to_string()}}
        ]));
        normalize(&mut value, Some(root.path()));
        let images: Vec<ResultImage> =
            serde_json::from_value(value["resultImages"].clone()).unwrap();
        assert_eq!(images.len(), 2);
        for image in &images {
            assert!(assistant_result_media_store::load(root.path(), image).is_ok());
        }
        let projected = value.to_string();
        assert!(projected.contains("Created plot"));
        assert!(!projected.contains(&png));
        assert!(!projected.contains(&webp));
        assert!(!projected.contains("file:///ignored"));
        drop(root);
    }
    #[test]
    fn hermes_result_media_handles_python_repr_and_rejects_executable_or_malformed_results() {
        let root = tempfile::tempdir().unwrap();
        let png = STANDARD.encode(b"\x89PNG\r\n\x1a\nrepr");
        let raw = format!("{{'_multimodal': True, 'content': [{{'type': 'text', 'text': 'Hello\\nworld \\u263a'}}, {{'type': 'image_url', 'image_url': {{'url': 'data:image/png;base64,{png}'}}}}], 'note': None}}");
        let mut value = update(json!([{ "type":"content","content":{"type":"text","text":raw} }]));
        value["rawOutput"] = json!(raw);
        normalize(&mut value, Some(root.path()));
        assert_eq!(value["resultImages"].as_array().unwrap().len(), 1);
        assert_eq!(
            value
                .pointer("/content/0/content/text")
                .and_then(Value::as_str),
            Some("Hello\nworld ☺")
        );
        assert!(value.get("rawOutput").is_none());
        assert!(parse_result("{'x': __import__('os').system('bad')}").is_none());
        assert!(parse_result("{'x': 'broken}").is_none());
    }
    #[test]
    fn hermes_result_media_fails_visibly_without_fetching_urls_or_accepting_mime_forgery() {
        let root = tempfile::tempdir().unwrap();
        let mut value = update(json!([
            {"type":"content","content":{"type":"image_url","image_url":{"url":"https://private.invalid/image.png"}}},
            {"type":"content","content":{"type":"image","mimeType":"image/jpeg","data":STANDARD.encode(b"\x89PNG\r\n\x1a\nwrong")}},
            {"type":"content","content":{"type":"text","text":"Readable text stays"}}
        ]));
        value["resultImages"] =
            json!([{ "assetId":"a".repeat(64), "mimeType":"image/png", "byteLength":8 }]);
        normalize(&mut value, Some(root.path()));
        assert!(value.get("resultImages").is_none());
        assert!(value.to_string().contains(UNAVAILABLE));
        assert!(value.to_string().contains("Readable text stays"));
        assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 0);
    }

    #[test]
    fn hermes_result_media_uses_complete_raw_result_instead_of_a_truncated_display_mirror() {
        let root = tempfile::tempdir().unwrap();
        let png = STANDARD.encode(b"\x89PNG\r\n\x1a\nraw-result");
        let raw = format!("{{'_multimodal': True, 'content': [{{'type': 'text', 'text': 'Full result'}}, {{'type': 'image_url', 'image_url': {{'url': 'data:image/png;base64,{png}'}}}}]}}");
        let mut value = update(
            json!([{ "type":"content", "content":{"type":"text","text":"{'_multimodal': True, 'content': [truncated"} }]),
        );
        value["rawOutput"] = json!(raw);
        normalize(&mut value, Some(root.path()));
        assert_eq!(value["resultImages"].as_array().unwrap().len(), 1);
        assert!(!value.to_string().contains(UNAVAILABLE));
        assert_eq!(
            value
                .pointer("/content/0/content/text")
                .and_then(Value::as_str),
            Some("Full result")
        );
    }

    #[test]
    fn hermes_result_media_consumes_authoritative_formatter_fixtures() {
        let root = tempfile::tempdir().unwrap();
        for fixture in [
            include_str!("../../tests/fixtures/hermes-0.21.5-python-repr-image-update.json"),
            include_str!("../../tests/fixtures/hermes-0.21.5-preserved-json-image-update.json"),
        ] {
            let mut value: Value = serde_json::from_str(fixture).unwrap();
            normalize(&mut value, Some(root.path()));
            assert_eq!(value["resultImages"].as_array().unwrap().len(), 1);
            assert!(value.get("rawOutput").is_none());
            assert!(!value.to_string().contains("base64"));
            assert!(value.to_string().contains("Generated fixture image"));
        }
        let mut direct = update(json!([]));
        direct["rawOutput"] = json!(json!({"type":"image","mimeType":"image/png",
            "data":STANDARD.encode(b"\x89PNG\r\n\x1a\nraw-direct")})
        .to_string());
        normalize(&mut direct, Some(root.path()));
        assert_eq!(direct["resultImages"].as_array().unwrap().len(), 1);
        assert!(direct.get("rawOutput").is_none());
    }

    #[test]
    fn hermes_result_media_preserves_complete_fabric_catalog_text() {
        let mut value: Value = serde_json::from_str(include_str!(
            "../../tests/fixtures/hermes-0.21.5-preserved-fabric-catalog-update.json"
        ))
        .unwrap();
        let before = value.clone();
        normalize(&mut value, None);
        assert_eq!(value, before);
        let text = value.pointer("/content/0/content/text").unwrap().as_str().unwrap();
        assert!(text.contains("080df53e2ae342b6906abc16d55c7a97b9869db29e8f4792b805c019ca4b80df"));
        assert!(text.contains("nextCursor"));
        assert!(!text.contains("truncated"));
    }

    #[test]
    fn hermes_result_media_bounds_images_and_handles_unavailable_storage_without_losing_text() {
        let root = tempfile::tempdir().unwrap();
        let mut value = update(json!([
            {"type":"content","content":{"type":"image","mimeType":"image/png","data":"A".repeat(MAX_IMAGE_BYTES.div_ceil(3) * 4 + 4)}},
            {"type":"content","content":{"type":"text","text":"Preserved text"}}
        ]));
        normalize(&mut value, Some(root.path()));
        assert!(value.get("resultImages").is_none());
        assert!(value.to_string().contains(UNAVAILABLE));
        assert!(value.to_string().contains("Preserved text"));
        assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 0);
        value["content"][0] = json!({"type":"content","content":{"type":"image","mimeType":"image/png","data":STANDARD.encode(b"\x89PNG\r\n\x1a\nfixture")}});
        normalize(&mut value, None);
        assert!(value.get("resultImages").is_none());
        assert!(value.to_string().contains("Preserved text"));
    }
}
