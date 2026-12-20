//! Assistant-owned durable result media, separate from Hermes' disposable cache.
mod retention;
pub mod reports;
pub use retention::{collect_unreferenced, CleanupStats, RETENTION_GRACE};
use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::Path;

pub const MAX_IMAGE_BYTES: usize = 8 * 1024 * 1024;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResultImage {
    pub asset_id: String,
    pub mime_type: String,
    pub byte_length: usize,
}

fn mime(bytes: &[u8]) -> Result<&'static str, String> {
    if bytes.is_empty() || bytes.len() > MAX_IMAGE_BYTES {
        return Err("Tool result image exceeds the allowed size.".into());
    }
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Ok("image/png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Ok("image/jpeg")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Ok("image/webp")
    } else {
        Err("Tool result image has an unsupported format.".into())
    }
}

fn reference(bytes: &[u8]) -> Result<ResultImage, String> {
    Ok(ResultImage {
        asset_id: format!("{:x}", Sha256::digest(bytes)),
        mime_type: mime(bytes)?.into(),
        byte_length: bytes.len(),
    })
}

pub fn save(directory: &Path, bytes: &[u8]) -> Result<ResultImage, String> {
    let image = reference(bytes)?;
    save_asset(directory, bytes, image)
}

fn asset_filename(asset: &ResultImage) -> String {
    if asset.mime_type == "text/markdown" { format!("{}.md", asset.asset_id) }
    else { asset.asset_id.clone() }
}

/// Shared immutable publication mechanism; callers validate their own format.
fn save_asset(directory: &Path, bytes: &[u8], image: ResultImage) -> Result<ResultImage, String> {
    let _state = retention::mutation_state()?;
    fs::create_dir_all(directory).map_err(|_| "Could not save the tool result image.")?;
    if fs::symlink_metadata(directory)
        .map_err(|_| "Tool result image directory is unavailable.")?
        .file_type()
        .is_symlink()
    {
        return Err("Tool result image directory is unavailable.".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(directory, fs::Permissions::from_mode(0o700))
            .map_err(|_| "Could not secure the tool result image directory.")?;
    }
    let target = directory.join(asset_filename(&image));
    if target
        .try_exists()
        .map_err(|_| "Tool result image is unavailable.")?
    {
        load_asset(directory, &image, bytes.len())?;
        return Ok(image);
    }
    let temporary = directory.join(format!(".{}", uuid::Uuid::new_v4()));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let result = (|| {
        let mut file = options
            .open(&temporary)
            .map_err(|_| "Could not save the tool result image.")?;
        file.write_all(bytes)
            .map_err(|_| "Could not save the tool result image.")?;
        file.sync_all()
            .map_err(|_| "Could not save the tool result image.")?;
        // Atomically publish without overwriting another writer's immutable asset.
        if let Err(error) = fs::hard_link(&temporary, &target) {
            if error.kind() != std::io::ErrorKind::AlreadyExists {
                return Err("Could not save the tool result image.".into());
            }
        }
        #[cfg(unix)]
        fs::File::open(directory)
            .and_then(|directory| directory.sync_all())
            .map_err(|_| "Could not commit the tool result image.")?;
        load_asset(directory, &image, bytes.len())?;
        Ok(image)
    })();
    let _ = fs::remove_file(temporary);
    result
}

/// A declared MIME must match the verified raster before any bytes are published.
pub fn save_with_mime(directory: &Path, bytes: &[u8], expected: &str) -> Result<ResultImage, String> {
    if mime(bytes)? != expected {
        return Err("Tool result image MIME does not match its bytes.".into());
    }
    save(directory, bytes)
}

pub fn validate_reference(expected: &ResultImage) -> Result<(), String> {
    if !retention::valid_asset_id(&expected.asset_id)
        || !matches!(
            expected.mime_type.as_str(),
            "image/png" | "image/jpeg" | "image/webp"
        )
        || expected.byte_length == 0
        || expected.byte_length > MAX_IMAGE_BYTES
    {
        return Err("Invalid tool result image reference.".into());
    }
    Ok(())
}

pub fn load(directory: &Path, expected: &ResultImage) -> Result<Vec<u8>, String> {
    let _state = retention::mutation_state()?;
    load_inner(directory, expected)
}

fn load_inner(directory: &Path, expected: &ResultImage) -> Result<Vec<u8>, String> {
    validate_reference(expected)?;
    let bytes = load_asset(directory, expected, MAX_IMAGE_BYTES)?;
    if mime(&bytes)? != expected.mime_type { return Err("Tool result image integrity check failed.".into()); }
    Ok(bytes)
}

fn load_asset(directory: &Path, expected: &ResultImage, maximum: usize) -> Result<Vec<u8>, String> {
    if !retention::valid_asset_id(&expected.asset_id) || expected.byte_length == 0 || expected.byte_length > maximum {
        return Err("Invalid result asset reference.".into());
    }
    if fs::symlink_metadata(directory)
        .map_err(|_| "Tool result image directory is unavailable.")?
        .file_type()
        .is_symlink()
    {
        return Err("Tool result image directory is unavailable.".into());
    }
    let file = directory.join(asset_filename(expected));
    let metadata = fs::symlink_metadata(&file).map_err(|_| "Tool result image is unavailable.")?;
    if !metadata.file_type().is_file() || metadata.len() != expected.byte_length as u64 {
        return Err("Tool result image is unavailable.".into());
    }
    let mut bytes = Vec::new();
    // The owner-created asset handle also needs timestamp-write access on Windows.
    let mut file = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(file)
        .map_err(|_| "Tool result image is unavailable.")?;
    (&mut file)
        .take((maximum + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|_| "Tool result image is unavailable.")?;
    if bytes.len() != expected.byte_length || format!("{:x}", Sha256::digest(&bytes)) != expected.asset_id {
        return Err("Tool result image integrity check failed.".into());
    }
    // Renew the write/commit grace when a deduplicated asset is reused.
    file.set_modified(std::time::SystemTime::now())
        .map_err(|_| "Tool result image storage is unavailable.")?;
    Ok(bytes)
}

pub fn data_url(directory: &Path, expected: &ResultImage) -> Result<String, String> {
    let bytes = load(directory, expected)?;
    Ok(format!(
        "data:{};base64,{}",
        expected.mime_type,
        base64::engine::general_purpose::STANDARD.encode(bytes)
    ))
}

/// Bounded native receive sink. Unverified bytes never become readable assets.
pub struct Upload {
    directory: std::path::PathBuf,
    temporary: std::path::PathBuf,
    file: fs::File,
    expected: ResultImage,
    received: usize,
    digest: Sha256,
    prefix: Vec<u8>,
}

impl Upload {
    pub fn begin(directory: &Path, expected: ResultImage) -> Result<Self, String> {
        let mut state = retention::mutation_state()?;
        validate_reference(&expected)?;
        fs::create_dir_all(directory).map_err(|_| "Result image storage is unavailable.")?;
        if fs::symlink_metadata(directory)
            .map_err(|_| "Result image storage is unavailable.")?
            .file_type()
            .is_symlink()
        {
            return Err("Result image storage is unavailable.".into());
        }
        let temporary = directory.join(format!(".{}", uuid::Uuid::new_v4()));
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
            fs::set_permissions(directory, fs::Permissions::from_mode(0o700))
                .map_err(|_| "Could not secure result image storage.")?;
            options.mode(0o600);
        }
        let file = options
            .open(&temporary)
            .map_err(|_| "Could not receive result image.")?;
        state.active_uploads.insert(temporary.clone());
        Ok(Self {
            directory: directory.into(),
            temporary,
            file,
            expected,
            received: 0,
            digest: Sha256::new(),
            prefix: Vec::new(),
        })
    }

    pub fn write(&mut self, bytes: &[u8]) -> Result<(), String> {
        if bytes.len() > 64 * 1024 || self.received + bytes.len() > self.expected.byte_length {
            return Err("Result image exceeds its declared bounds.".into());
        }
        self.file
            .write_all(bytes)
            .map_err(|_| "Could not receive result image.")?;
        self.digest.update(bytes);
        self.prefix.extend(
            bytes
                .iter()
                .take(12_usize.saturating_sub(self.prefix.len())),
        );
        self.received += bytes.len();
        Ok(())
    }

    pub fn finish(self) -> Result<ResultImage, String> {
        let result = {
            let _state = retention::mutation_state()?;
            self.finish_inner()
        };
        result
    }

    fn finish_inner(&self) -> Result<ResultImage, String> {
        if self.received != self.expected.byte_length
            || format!("{:x}", self.digest.clone().finalize()) != self.expected.asset_id
            || mime(&self.prefix)? != self.expected.mime_type
        {
            return Err("Result image integrity check failed.".into());
        }
        self.file
            .sync_all()
            .map_err(|_| "Could not commit result image.")?;
        let target = self.directory.join(&self.expected.asset_id);
        if let Err(error) = fs::hard_link(&self.temporary, &target) {
            if error.kind() != std::io::ErrorKind::AlreadyExists {
                return Err("Could not commit result image.".into());
            }
            if load_inner(&self.directory, &self.expected).is_err() {
                // Repair only a regular damaged cache copy using fully verified bytes.
                let metadata =
                    fs::symlink_metadata(&target).map_err(|_| "Result image is unavailable.")?;
                if !metadata.file_type().is_file() {
                    return Err("Result image is unavailable.".into());
                }
                fs::rename(&self.temporary, &target)
                    .map_err(|_| "Could not repair result image.")?;
            }
        }
        #[cfg(unix)]
        fs::File::open(&self.directory)
            .and_then(|directory| directory.sync_all())
            .map_err(|_| "Could not commit result image.")?;
        load_inner(&self.directory, &self.expected)?;
        Ok(self.expected.clone())
    }
}

impl Drop for Upload {
    fn drop(&mut self) {
        if let Ok(mut state) = retention::mutation_state() {
            state.active_uploads.remove(&self.temporary);
        }
        let _ = fs::remove_file(&self.temporary);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verified_receive_repairs_corrupt_cache_but_rejects_symlink_target() {
        let directory = tempfile::tempdir().unwrap();
        let bytes = b"\x89PNG\r\n\x1a\nfixture-image";
        let image = save(directory.path(), bytes).unwrap();
        fs::write(directory.path().join(&image.asset_id), b"damaged").unwrap();
        let mut upload = Upload::begin(directory.path(), image.clone()).unwrap();
        upload.write(bytes).unwrap();
        upload.finish().unwrap();
        assert_eq!(load(directory.path(), &image).unwrap(), bytes);
        #[cfg(unix)]
        {
            let target = directory.path().join(&image.asset_id);
            fs::remove_file(&target).unwrap();
            let other = directory.path().join("other");
            fs::write(&other, b"leave me").unwrap();
            std::os::unix::fs::symlink(&other, &target).unwrap();
            let mut upload = Upload::begin(directory.path(), image).unwrap();
            upload.write(bytes).unwrap();
            assert!(upload.finish().is_err());
            assert_eq!(fs::read(&other).unwrap(), b"leave me");
        }
    }

    #[test]
    fn streaming_receive_commits_only_verified_complete_images() {
        let directory = tempfile::tempdir().unwrap();
        let bytes = b"\x89PNG\r\n\x1a\nfixture-image";
        let image = reference(bytes).unwrap();
        let mut upload = Upload::begin(directory.path(), image.clone()).unwrap();
        upload.write(&bytes[..9]).unwrap();
        assert!(load(directory.path(), &image).is_err());
        upload.write(&bytes[9..]).unwrap();
        assert_eq!(upload.finish().unwrap(), image);
        assert_eq!(load(directory.path(), &image).unwrap(), bytes);
        let changed = ResultImage {
            asset_id: "b".repeat(64),
            ..image.clone()
        };
        let mut upload = Upload::begin(directory.path(), changed.clone()).unwrap();
        upload.write(bytes).unwrap();
        assert!(upload.finish().is_err());
        assert!(load(directory.path(), &changed).is_err());
        let mut upload = Upload::begin(directory.path(), image.clone()).unwrap();
        upload.write(&bytes[..9]).unwrap();
        assert!(upload.finish().is_err());
        let mut upload = Upload::begin(directory.path(), image).unwrap();
        assert!(upload.write(&vec![0; 64 * 1024 + 1]).is_err());
        drop(upload);
        assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 1);
    }

    #[test]
    fn durable_image_survives_cache_removal_and_reopen() {
        let directory = tempfile::tempdir().unwrap();
        let cache = directory.path().join("hermes-cache.png");
        let bytes = b"\x89PNG\r\n\x1a\nfixture-image";
        fs::write(&cache, bytes).unwrap();
        let saved = save(
            &directory.path().join("results"),
            &fs::read(&cache).unwrap(),
        )
        .unwrap();
        fs::remove_file(cache).unwrap();
        let restored: ResultImage =
            serde_json::from_str(&serde_json::to_string(&saved).unwrap()).unwrap();
        assert_eq!(
            load(&directory.path().join("results"), &restored).unwrap(),
            bytes
        );
        assert_eq!(
            save(&directory.path().join("results"), bytes).unwrap(),
            saved
        );
        assert_eq!(
            fs::read_dir(directory.path().join("results"))
                .unwrap()
                .count(),
            1
        );
    }

    #[test]
    fn rejects_unsafe_references_corruption_and_mime_mismatch() {
        let directory = tempfile::tempdir().unwrap();
        let bytes = b"\x89PNG\r\n\x1a\nfixture-image";
        let saved = save(directory.path(), bytes).unwrap();
        for changed in [
            ResultImage {
                asset_id: "../private".into(),
                ..saved.clone()
            },
            ResultImage {
                byte_length: MAX_IMAGE_BYTES + 1,
                ..saved.clone()
            },
            ResultImage {
                mime_type: "image/jpeg".into(),
                ..saved.clone()
            },
        ] {
            assert!(load(directory.path(), &changed).is_err());
        }
        fs::write(
            directory.path().join(&saved.asset_id),
            b"\x89PNG\r\n\x1a\nchanged-image",
        )
        .unwrap();
        assert!(load(directory.path(), &saved).is_err());
        assert!(save(directory.path(), bytes).is_err());
        assert!(save(directory.path(), b"<svg>active content</svg>").is_err());
        assert!(save(directory.path(), &vec![0; MAX_IMAGE_BYTES + 1]).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlink_assets_and_creates_private_files() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().join("results");
        let bytes = b"\x89PNG\r\n\x1a\nfixture-image";
        let saved = save(&root, bytes).unwrap();
        let file = root.join(&saved.asset_id);
        assert_eq!(
            fs::metadata(&file).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(
            fs::metadata(&root).unwrap().permissions().mode() & 0o777,
            0o700
        );
        fs::remove_file(&file).unwrap();
        let outside = directory.path().join("outside.png");
        fs::write(&outside, bytes).unwrap();
        symlink(&outside, &file).unwrap();
        assert!(load(&root, &saved).is_err());
        assert!(save(&root, bytes).is_err());
    }
}
