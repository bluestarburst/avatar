//! Verified report copies. Hermes writes the original; Assistant owns delivery.
use crate::{load_asset, save_asset, ResultImage};
use cap_std::{ambient_authority, fs::Dir};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{io::Read, path::{Component, Path, PathBuf}};

pub const MAX_REPORT_BYTES: usize = 1024 * 1024;
pub const REPORT_DIRECTORY: &str = ".assistant-reports";

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MarkdownReport {
    pub asset_id: String,
    pub byte_length: usize,
    pub title: String,
}

impl MarkdownReport {
    fn asset(&self) -> Result<ResultImage, String> {
        if self.title.len() < 4 || self.title.len() > 128 || !self.title.ends_with(".md")
            || !self.title.bytes().all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c)) {
            return Err("Invalid report title.".into());
        }
        Ok(ResultImage { asset_id: self.asset_id.clone(), byte_length: self.byte_length, mime_type: "text/markdown".into() })
    }
}

/// Only a successful native write's exact bytes in the admitted report folder
/// may become a receipt. A generated filename or success claim is insufficient.
pub fn import_from_workspace(workspace: &Path, directory: &Path, source: &Path, digest: &str, length: usize) -> Result<MarkdownReport, String> {
    import_from_folder(workspace, REPORT_DIRECTORY, directory, source, digest, length)
}

/// Verify a Bot Mode write beneath the OS-selected Documents directory.
pub fn import_from_documents(documents: &Path, directory: &Path, source: &Path, digest: &str, length: usize) -> Result<MarkdownReport, String> {
    import_from_folder(documents, "Avatar/Reports", directory, source, digest, length)
}

fn import_from_folder(workspace: &Path, folder: &str, directory: &Path, source: &Path, digest: &str, length: usize) -> Result<MarkdownReport, String> {
    if !workspace.is_absolute() || !source.is_absolute() || length == 0 || length > MAX_REPORT_BYTES
        || !crate::retention::valid_asset_id(digest) {
        return Err("Invalid report receipt.".into());
    }
    let canonical_workspace = workspace.canonicalize().map_err(|_| "Report workspace is unavailable.")?;
    let relative = source.strip_prefix(workspace).or_else(|_| source.strip_prefix(&canonical_workspace))
        .ok().and_then(|path| path.strip_prefix(folder).ok())
        .ok_or("Report is outside the report folder.")?;
    let mut components = relative.components();
    let Some(Component::Normal(filename)) = components.next() else { return Err("Invalid report filename.".into()); };
    let filename = filename.to_str().ok_or("Invalid report filename.")?;
    if components.next().is_some() || filename.len() < 4 || filename.len() > 128 || !filename.ends_with(".md")
        || !filename.bytes().all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c)) {
        return Err("Invalid report filename.".into());
    }
    // Keep all component reads within the OS-selected root via directory capabilities.
    let mut reports = Dir::open_ambient_dir(workspace, ambient_authority()).map_err(|_| "Report workspace is unavailable.")?;
    for component in Path::new(folder) {
        if reports.symlink_metadata(component).map_err(|_| "Report folder is unavailable.")?.file_type().is_symlink() {
            return Err("Report folder cannot be a symbolic link.".into());
        }
        reports = reports.open_dir(component).map_err(|_| "Report folder is unavailable.")?;
    }
    let metadata = reports.symlink_metadata(filename).map_err(|_| "Report is unavailable.")?;
    if !metadata.is_file() || metadata.len() != length as u64 { return Err("Report does not match its write receipt.".into()); }
    let mut bytes = Vec::new();
    reports.open(filename).map_err(|_| "Report is unavailable.")?.take((MAX_REPORT_BYTES + 1) as u64)
        .read_to_end(&mut bytes).map_err(|_| "Report could not be read.")?;
    if bytes.len() != length || format!("{:x}", Sha256::digest(&bytes)) != digest {
        return Err("Report changed after it was written.".into());
    }
    validate_text(&bytes)?;
    let report = MarkdownReport { asset_id: digest.into(), byte_length: length, title: filename.into() };
    save_asset(directory, &bytes, report.asset()?)?;
    Ok(report)
}

fn validate_text(bytes: &[u8]) -> Result<(), String> {
    let text = std::str::from_utf8(bytes).map_err(|_| "Report must be UTF-8 Markdown.")?;
    if text.trim().is_empty() || text.chars().any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t')) {
        return Err("Report contains unsupported content.".into());
    }
    Ok(())
}

pub fn load(directory: &Path, report: &MarkdownReport) -> Result<Vec<u8>, String> {
    let _state = crate::retention::mutation_state()?;
    let bytes = load_asset(directory, &report.asset()?, MAX_REPORT_BYTES)?;
    validate_text(&bytes)?;
    Ok(bytes)
}

/// Retain a received report by content identity. No remote name becomes a path.
pub fn import_verified_bytes(directory: &Path, report: &MarkdownReport, bytes: &[u8]) -> Result<(), String> {
    if bytes.is_empty() || bytes.len() > MAX_REPORT_BYTES || bytes.len() != report.byte_length
        || format!("{:x}", Sha256::digest(bytes)) != report.asset_id {
        return Err("Received report does not match its reference.".into());
    }
    validate_text(bytes)?;
    save_asset(directory, bytes, report.asset()?)?;
    Ok(())
}

/// Recheck integrity immediately before handing an owner-created .md to the OS.
pub fn verified_open_path(directory: &Path, report: &MarkdownReport) -> Result<PathBuf, String> {
    load(directory, report)?;
    Ok(directory.join(format!("{}.md", report.asset_id)))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn received_copy_is_private_verified_and_independent_of_remote_paths() {
        let fixture = tempfile::tempdir().unwrap();
        let directory = fixture.path().join("received");
        let bytes = b"# Shared findings\n\nVerified evidence.\n";
        let report = MarkdownReport { asset_id: format!("{:x}", Sha256::digest(bytes)),
            byte_length: bytes.len(), title: "findings.md".into() };
        import_verified_bytes(&directory, &report, bytes).unwrap();
        let path = verified_open_path(&directory, &report).unwrap();
        assert_eq!(path, directory.join(format!("{}.md", report.asset_id)));
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        #[cfg(unix)] {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        for invalid in [MarkdownReport { title: "../private.md".into(), ..report.clone() },
            MarkdownReport { byte_length: 1, ..report.clone() },
            MarkdownReport { asset_id: "a".repeat(64), ..report.clone() }] {
            assert!(import_verified_bytes(&directory, &invalid, bytes).is_err());
        }
        for bytes in [b"\0private".as_slice(), b"\xff".as_slice(), b" ".as_slice()] {
            let invalid = MarkdownReport { asset_id: format!("{:x}", Sha256::digest(bytes)), byte_length: bytes.len(), ..report.clone() };
            assert!(import_verified_bytes(&directory, &invalid, bytes).is_err());
        }
        let large = vec![b'a'; MAX_REPORT_BYTES + 1];
        let invalid = MarkdownReport { asset_id: format!("{:x}", Sha256::digest(&large)), byte_length: large.len(), ..report.clone() };
        assert!(import_verified_bytes(&directory, &invalid, &large).is_err());
        std::fs::write(path, b"changed").unwrap();
        assert!(verified_open_path(&directory, &report).is_err());
    }

    #[test]
    fn report_copy_survives_source_removal_and_rejects_changed_or_unowned_files() {
        let fixture = tempfile::tempdir().unwrap();
        let workspace = fixture.path().join("workspace");
        let directory = fixture.path().join("delivery");
        let reports = workspace.join(REPORT_DIRECTORY);
        std::fs::create_dir_all(&reports).unwrap();
        let source = reports.join("findings.md");
        let bytes = "# Findings\n\nVerified result — with sources.\n".as_bytes();
        let digest = format!("{:x}", Sha256::digest(bytes));
        std::fs::write(&source, bytes).unwrap();
        let saved = import_from_workspace(&workspace, &directory, &source, &digest, bytes.len()).unwrap();
        std::fs::remove_file(&source).unwrap();
        assert_eq!(load(&directory, &saved).unwrap(), bytes);
        assert_eq!(std::fs::read(verified_open_path(&directory, &saved).unwrap()).unwrap(), bytes);
        for source in [workspace.join("secret.md"), reports.join("../secret.md"), reports.join("nested/findings.md")] {
            assert!(import_from_workspace(&workspace, &directory, &source, &digest, bytes.len()).is_err());
        }
        std::fs::write(&source, b"changed").unwrap();
        assert!(import_from_workspace(&workspace, &directory, &source, &digest, bytes.len()).is_err());
        #[cfg(unix)] {
            use std::os::unix::fs::{symlink, PermissionsExt};
            assert_eq!(std::fs::metadata(verified_open_path(&directory, &saved).unwrap()).unwrap().permissions().mode() & 0o777, 0o600);
            std::fs::remove_file(&source).unwrap();
            let outside = fixture.path().join("outside.md");
            std::fs::write(&outside, bytes).unwrap();
            symlink(&outside, &source).unwrap();
            assert!(import_from_workspace(&workspace, &directory, &source, &digest, bytes.len()).is_err());
        }
        std::fs::write(directory.join(format!("{}.md", saved.asset_id)), b"corrupt").unwrap();
        assert!(verified_open_path(&directory, &saved).is_err());
        assert!(validate_text(b"\xff").is_err());
        assert!(validate_text(b"\0secret").is_err());
    }
}
