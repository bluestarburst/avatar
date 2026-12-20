//! Bounded runtime-package downloads. Agent/provider behavior remains in Hermes.
use reqwest::{header, Client, StatusCode};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{Read, Write},
    path::Path,
    time::{Duration, Instant},
};

#[derive(Serialize, Deserialize)]
struct Receipt {
    version: u32,
    url: String,
    expected_sha256: Option<String>,
    validator: Option<String>,
    total: Option<u64>,
    completed_sha256: Option<String>,
}

fn sha256(path: &Path) -> Result<String, String> {
    let mut file = fs::File::open(path).map_err(|e| e.to_string())?;
    let mut hash = Sha256::new();
    let mut buffer = [0; 64 * 1024];
    loop {
        let count = file.read(&mut buffer).map_err(|e| e.to_string())?;
        if count == 0 {
            break;
        }
        hash.update(&buffer[..count]);
    }
    Ok(format!("{:x}", hash.finalize()))
}

fn save(path: &Path, receipt: &Receipt) -> Result<(), String> {
    let mut temporary =
        tempfile::NamedTempFile::new_in(path.parent().ok_or("Download folder is unavailable.")?)
            .map_err(|e| e.to_string())?;
    temporary
        .write_all(&serde_json::to_vec(receipt).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    temporary.as_file().sync_all().map_err(|e| e.to_string())?;
    temporary.persist(path).map_err(|e| e.to_string())?;
    Ok(())
}

/// A completed receipt is an integrity check on an HTTPS download, not a
/// publisher signature. Callers still qualify the extracted runtime/version.
pub(crate) async fn fetch(
    client: &Client,
    destination: &Path,
    url: &str,
    expected_sha256: Option<&str>,
    max_bytes: u64,
    progress: &(dyn Fn(u64, Option<u64>) + Sync),
) -> Result<(), String> {
    let parent = destination
        .parent()
        .ok_or("Download folder is unavailable.")?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let lock_path = destination.with_extension("download.lock");
    // Filesystem ownership also covers two WebViews/processes. Blocking lock
    // acquisition stays off the async runtime; no service or agent is started.
    let _owner = tauri::async_runtime::spawn_blocking(move || {
        let file = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(lock_path)
            .map_err(|e| e.to_string())?;
        fs2::FileExt::lock_exclusive(&file).map_err(|e| e.to_string())?;
        Ok::<_, String>(file)
    })
    .await
    .map_err(|_| "Download ownership stopped unexpectedly. Retry setup.".to_string())??;
    let receipt_path = destination.with_extension("download.json");
    let prior: Option<Receipt> = fs::read(&receipt_path)
        .ok()
        .filter(|bytes| bytes.len() <= 16_384)
        .and_then(|bytes| serde_json::from_slice::<Receipt>(&bytes).ok())
        .filter(|r| {
            r.version == 1 && r.url == url && r.expected_sha256.as_deref() == expected_sha256
        });
    let existing = fs::metadata(destination).map(|m| m.len()).unwrap_or(0);
    if existing > 0 && existing <= max_bytes {
        let completed = expected_sha256.or_else(|| {
            prior
                .as_ref()
                .filter(|r| r.total == Some(existing))
                .and_then(|r| r.completed_sha256.as_deref())
        });
        if let Some(digest) = completed {
            if sha256(destination)? == digest {
                progress(existing, Some(existing));
                return Ok(());
            }
        }
    }
    let validator = prior
        .as_ref()
        .and_then(|r| r.validator.as_deref())
        .filter(|v| v.len() <= 2048 && v.starts_with('"') && v.ends_with('"'));
    // A fixed published checksum can verify resumed bytes without a validator.
    // Otherwise require a strong ETag; never combine unknown representations.
    let offset = if existing <= max_bytes && (expected_sha256.is_some() || validator.is_some()) {
        existing
    } else {
        0
    };
    let mut request = client.get(url).header(header::ACCEPT_ENCODING, "identity");
    if offset > 0 {
        request = request.header(header::RANGE, format!("bytes={offset}-"));
        if let Some(value) = validator {
            request = request.header(header::IF_RANGE, value);
        }
    }
    let mut response = request.send().await.map_err(|_| {
        "The runtime download could not connect. Check your internet connection and retry."
            .to_string()
    })?;
    if response.status() == StatusCode::RANGE_NOT_SATISFIABLE {
        let _ = fs::remove_file(destination);
        let _ = fs::remove_file(&receipt_path);
        return Err(
            "The saved download can no longer resume. Retry to download a fresh copy.".into(),
        );
    }
    if !response.status().is_success() {
        return Err(format!(
            "The runtime download returned {}. Retry setup.",
            response.status()
        ));
    }
    let current_validator = response
        .headers()
        .get(header::ETAG)
        .and_then(|v| v.to_str().ok())
        .filter(|v| v.len() <= 2048 && v.starts_with('"') && v.ends_with('"'))
        .map(str::to_owned);
    let append = response.status() == StatusCode::PARTIAL_CONTENT;
    let total = if append {
        let range = response
            .headers()
            .get(header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("bytes "))
            .and_then(|v| v.split_once('/'))
            .and_then(|(range, total)| {
                range.split_once('-').and_then(|(start, end)| {
                    Some((
                        start.parse::<u64>().ok()?,
                        end.parse::<u64>().ok()?,
                        total.parse::<u64>().ok()?,
                    ))
                })
            });
        let Some((start, end, total)) = range else {
            return Err("The server returned an invalid download range. Retry setup.".into());
        };
        if offset == 0
            || start != offset
            || end < start
            || end >= total
            || response
                .content_length()
                .is_some_and(|length| length != end - start + 1)
            || prior
                .as_ref()
                .and_then(|r| r.total)
                .is_some_and(|old| old != total)
            || validator.is_some_and(|old| current_validator.as_deref() != Some(old))
        {
            return Err("The server returned a mismatched download range. The saved download was kept; retry setup.".into());
        }
        Some(total)
    } else if response.status() == StatusCode::OK {
        response.content_length()
    } else {
        return Err("The server did not return a runtime package. Retry setup.".into());
    };
    if total.is_some_and(|size| size > max_bytes) {
        return Err("The runtime download exceeds its size limit.".into());
    }
    let offset = if append { offset } else { 0 };
    let mut receipt = Receipt {
        version: 1,
        url: url.into(),
        expected_sha256: expected_sha256.map(str::to_owned),
        validator: current_validator,
        total,
        completed_sha256: None,
    };
    let mut file = fs::OpenOptions::new()
        .create(true)
        .write(true)
        .append(append)
        .truncate(!append)
        .open(destination)
        .map_err(|e| e.to_string())?;
    save(&receipt_path, &receipt)?;
    progress(offset, total);
    let mut completed = offset;
    let mut last = Instant::now();
    loop {
        let chunk = match response.chunk().await {
            Ok(chunk) => chunk,
            Err(_) => {
                file.sync_all().map_err(|e| e.to_string())?;
                progress(completed, total);
                return Err("Download interrupted. Retry to resume.".into());
            }
        };
        let Some(chunk) = chunk else {
            break;
        };
        if chunk.len() as u64 > max_bytes.saturating_sub(completed) {
            return Err("The runtime download exceeds its size limit.".into());
        }
        file.write_all(&chunk).map_err(|_| {
            "The runtime download could not be saved. Free storage and retry.".to_string()
        })?;
        completed += chunk.len() as u64;
        if last.elapsed() >= Duration::from_millis(250) {
            progress(completed, total);
            last = Instant::now();
        }
    }
    file.sync_all().map_err(|e| e.to_string())?;
    drop(file);
    if total.is_some_and(|size| size != completed) {
        return Err("Download interrupted. Retry to resume.".into());
    }
    let digest = sha256(destination)?;
    if expected_sha256.is_some_and(|expected| expected != digest) {
        fs::remove_file(destination).map_err(|e| e.to_string())?;
        let _ = fs::remove_file(&receipt_path);
        return Err(
            "The runtime download failed its integrity check. Retry to download a verified copy."
                .into(),
        );
    }
    receipt.total = Some(completed);
    receipt.completed_sha256 = Some(digest);
    save(&receipt_path, &receipt)?;
    progress(completed, Some(completed));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    async fn server(
        responses: Vec<&'static str>,
    ) -> (String, tokio::task::JoinHandle<Vec<String>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/runtime", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            let mut requests = Vec::new();
            for response in responses {
                let (mut socket, _) =
                    tokio::time::timeout(Duration::from_secs(5), listener.accept())
                        .await
                        .unwrap()
                        .unwrap();
                let mut bytes = Vec::new();
                let mut buffer = [0; 1024];
                while !bytes.windows(4).any(|value| value == b"\r\n\r\n") {
                    let count = socket.read(&mut buffer).await.unwrap();
                    assert!(count > 0);
                    bytes.extend_from_slice(&buffer[..count]);
                    assert!(bytes.len() < 16_384);
                }
                requests.push(String::from_utf8(bytes).unwrap().to_ascii_lowercase());
                socket.write_all(response.as_bytes()).await.unwrap();
            }
            requests
        });
        (url, task)
    }

    #[tokio::test]
    async fn interrupted_package_resumes_and_concurrent_offline_retry_reuses_verified_bytes() {
        let (url, task) = server(vec![
            "HTTP/1.1 200 OK\r\nETag: \"release-a\"\r\nContent-Length: 8\r\nConnection: close\r\n\r\nabcd",
            "HTTP/1.1 206 Partial Content\r\nETag: \"release-a\"\r\nContent-Range: bytes 4-7/8\r\nContent-Length: 4\r\nConnection: close\r\n\r\nefgh",
        ]).await;
        let directory = tempfile::tempdir().unwrap();
        let archive = directory.path().join("runtime.part");
        let events = std::sync::Mutex::new(Vec::new());
        let progress = |bytes, total| events.lock().unwrap().push((bytes, total));
        assert!(fetch(&Client::new(), &archive, &url, None, 8, &progress)
            .await
            .is_err());
        assert_eq!(fs::read(&archive).unwrap(), b"abcd");
        let client = Client::new();
        let (left, right) = tokio::join!(
            fetch(&client, &archive, &url, None, 8, &progress),
            fetch(&client, &archive, &url, None, 8, &progress)
        );
        left.unwrap();
        right.unwrap();
        let requests = task.await.unwrap(); // Stop the server: retry must work offline.
        assert_eq!(requests.len(), 2);
        assert!(
            requests[1].contains("range: bytes=4-")
                && requests[1].contains("if-range: \"release-a\"")
        );
        fetch(&Client::new(), &archive, &url, None, 8, &progress)
            .await
            .unwrap();
        assert_eq!(fs::read(&archive).unwrap(), b"abcdefgh");
        let events = events.into_inner().unwrap();
        assert!(
            events.contains(&(0, Some(8)))
                && events.contains(&(4, Some(8)))
                && events.ends_with(&[(8, Some(8)), (8, Some(8))])
        );
        let receipt: Receipt =
            serde_json::from_slice(&fs::read(archive.with_extension("download.json")).unwrap())
                .unwrap();
        assert_eq!(
            receipt.completed_sha256,
            Some(format!("{:x}", Sha256::digest(b"abcdefgh")))
        );
    }

    #[tokio::test]
    async fn changed_representation_restarts_but_inconsistent_etag_preserves_the_prefix() {
        for (response, accepted) in [
            ("HTTP/1.1 200 OK\r\nETag: \"release-b\"\r\nContent-Length: 8\r\nConnection: close\r\n\r\nijklmnop", true),
            ("HTTP/1.1 206 Partial Content\r\nETag: \"release-b\"\r\nContent-Range: bytes 4-7/8\r\nContent-Length: 4\r\nConnection: close\r\n\r\nefgh", false),
            ("HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 4-7/8\r\nContent-Length: 4\r\nConnection: close\r\n\r\nefgh", false),
        ] {
            let (url, task) = server(vec!["HTTP/1.1 200 OK\r\nETag: \"release-a\"\r\nContent-Length: 8\r\nConnection: close\r\n\r\nabcd", response]).await;
            let directory = tempfile::tempdir().unwrap(); let archive = directory.path().join("runtime.part");
            assert!(fetch(&Client::new(), &archive, &url, None, 8, &|_, _| {}).await.is_err());
            assert_eq!(fetch(&Client::new(), &archive, &url, None, 8, &|_, _| {}).await.is_ok(), accepted);
            assert_eq!(fs::read(&archive).unwrap().as_slice(), if accepted { b"ijklmnop".as_slice() } else { b"abcd".as_slice() });
            assert!(task.await.unwrap()[1].contains("if-range: \"release-a\""));
        }
    }

    #[tokio::test]
    async fn oversized_packages_and_checksum_failures_cannot_be_reused() {
        let published_digest = format!("{:x}", Sha256::digest(b"abcdefgh"));
        for (response, digest) in [
            (
                "HTTP/1.1 200 OK\r\nContent-Length: 9\r\nConnection: close\r\n\r\nabcdefghi",
                None,
            ),
            (
                "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nabcdefghi",
                None,
            ),
            (
                "HTTP/1.1 200 OK\r\nContent-Length: 8\r\nConnection: close\r\n\r\nabcXefgh",
                Some(published_digest.as_str()),
            ),
        ] {
            let (url, task) = server(vec![response]).await;
            let directory = tempfile::tempdir().unwrap();
            let archive = directory.path().join("runtime.part");
            assert!(fetch(&Client::new(), &archive, &url, digest, 8, &|_, _| {})
                .await
                .is_err());
            task.await.unwrap();
            assert!(fs::read(archive.with_extension("download.json"))
                .ok()
                .and_then(|bytes| serde_json::from_slice::<Receipt>(&bytes).ok())
                .is_none_or(|r| r.completed_sha256.is_none()));
            if digest.is_some() {
                assert!(!archive.exists());
            }
        }
    }
    #[tokio::test]
    async fn interrupted_download_refuses_a_mismatched_resume_range() {
        let (url, task) = server(vec![
            "HTTP/1.1 200 OK\r\nETag: \"release-a\"\r\nContent-Length: 8\r\nConnection: close\r\n\r\nabcd",
            "HTTP/1.1 206 Partial Content\r\nETag: \"release-a\"\r\nContent-Range: bytes 0-3/8\r\nContent-Length: 4\r\nConnection: close\r\n\r\nefgh",
        ]).await;
        let client = Client::new();
        let directory = tempfile::tempdir().unwrap();
        let archive = directory.path().join("runtime.part");
        let digest = format!("{:x}", Sha256::digest(b"abcdefgh"));
        assert!(
            fetch(&client, &archive, &url, Some(&digest), 1024, &|_, _| {})
                .await
                .is_err()
        );
        assert_eq!(fs::read(&archive).unwrap(), b"abcd");
        let resumed = fetch(&client, &archive, &url, Some(&digest), 1024, &|_, _| {}).await;
        let requests = task.await.unwrap();
        assert!(requests[1].contains("range: bytes=4-"));
        assert!(
            resumed.is_err(),
            "A matching final digest cannot excuse a mismatched HTTP range"
        );
        assert_eq!(
            fs::read(archive).unwrap(),
            b"abcd",
            "Invalid resume headers must not overwrite the retained prefix"
        );
    }
}
