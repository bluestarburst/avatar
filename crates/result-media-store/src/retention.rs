use cap_std::fs::Dir;
use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard, OnceLock},
    time::{Duration, SystemTime},
};

pub const RETENTION_GRACE: Duration = Duration::from_secs(24 * 60 * 60);

#[derive(Default)]
pub(crate) struct MutationState {
    pub active_uploads: HashSet<PathBuf>,
}

static MUTATIONS: OnceLock<Mutex<MutationState>> = OnceLock::new();
pub(crate) fn mutation_state() -> Result<MutexGuard<'static, MutationState>, String> {
    MUTATIONS
        .get_or_init(|| Mutex::new(MutationState::default()))
        .lock()
        .map_err(|_| "Result image storage is unavailable.".into())
}

pub(crate) fn valid_asset_id(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn temporary_name(value: &str) -> bool {
    value
        .strip_prefix('.')
        .and_then(|value| uuid::Uuid::parse_str(value).ok())
        .is_some_and(|id| id.get_version_num() == 4 && value == format!(".{id}"))
}

#[derive(Default, Debug, PartialEq, Eq)]
pub struct CleanupStats {
    pub images_removed: u64,
    pub temporaries_removed: u64,
    pub bytes_removed: u64,
}

/// Reclaim only recognized, unreferenced media older than the write/commit grace.
/// Call with a complete canonical reference set while holding its repository lock.
/// Directory-relative operations keep the sweep confined to this storage root.
pub fn collect_unreferenced(
    root: &Path,
    retained: &HashSet<String>,
) -> Result<CleanupStats, String> {
    collect_at(root, retained, SystemTime::now(), RETENTION_GRACE)
}

fn collect_at(
    root: &Path,
    retained: &HashSet<String>,
    now: SystemTime,
    grace: Duration,
) -> Result<CleanupStats, String> {
    if retained.iter().any(|id| !valid_asset_id(id)) {
        return Err("Result image retention references are invalid.".into());
    }
    let state = mutation_state()?;
    match fs::symlink_metadata(root) {
        Ok(metadata) if metadata.file_type().is_dir() => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(CleanupStats::default())
        }
        _ => return Err("Result image storage directory is unavailable.".into()),
    }
    let directory = Dir::open_ambient_dir(root, cap_std::ambient_authority())
        .map_err(|_| "Result image storage directory is unavailable.")?;
    let mut stats = CleanupStats::default();
    sweep(
        &directory,
        root,
        retained,
        &state.active_uploads,
        now,
        grace,
        &mut stats,
        true,
    )?;
    Ok(stats)
}

fn sweep(
    directory: &Dir,
    path: &Path,
    retained: &HashSet<String>,
    active: &HashSet<PathBuf>,
    now: SystemTime,
    grace: Duration,
    stats: &mut CleanupStats,
    allow_namespaces: bool,
) -> Result<(), String> {
    let mut changed = false;
    for entry in directory
        .entries()
        .map_err(|_| "Could not inspect result image storage.")?
    {
        let entry = entry.map_err(|_| "Could not inspect result image storage.")?;
        let name = entry.file_name();
        let Some(name_text) = name.to_str() else {
            continue;
        };
        let image = valid_asset_id(name_text);
        let temporary = temporary_name(name_text);
        if !image && !temporary {
            continue;
        }
        let metadata = match directory.symlink_metadata(&name) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return Err("Could not inspect result image storage.".into()),
        };
        if allow_namespaces && image && metadata.file_type().is_dir() {
            let child = directory
                .open_dir(&name)
                .map_err(|_| "Could not inspect result image scope.")?;
            sweep(
                &child,
                &path.join(&name),
                retained,
                active,
                now,
                grace,
                stats,
                false,
            )?;
            continue;
        }
        // No recursion into unknown directories, no symlinks, no caller paths.
        if !metadata.file_type().is_file()
            || (image && retained.contains(name_text))
            || active.contains(&path.join(&name))
        {
            continue;
        }
        let old_enough = metadata
            .modified()
            .ok()
            .and_then(|time| now.duration_since(time.into_std()).ok())
            .is_some_and(|age| age >= grace);
        if !old_enough {
            continue;
        }
        match directory.remove_file(&name) {
            Ok(()) => {
                changed = true;
                if image {
                    stats.images_removed += 1;
                } else {
                    stats.temporaries_removed += 1;
                }
                stats.bytes_removed = stats.bytes_removed.saturating_add(metadata.len());
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err("Could not reclaim result image storage.".into()),
        }
    }
    #[cfg(unix)]
    if changed {
        // The directory handle itself may be path-only on Linux, which cannot sync.
        directory
            .open(".")
            .and_then(|dir| dir.sync_all())
            .map_err(|_| "Could not commit result image cleanup.")?;
    }
    let _ = changed;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn age(path: &Path) {
        let old = SystemTime::now() - RETENTION_GRACE - Duration::from_secs(60);
        fs::OpenOptions::new().write(true).open(path).unwrap().set_modified(old).unwrap();
    }
    #[test]
    fn preserves_live_shared_and_recent_images_and_reclaims_old_orphans() {
        let root = tempfile::tempdir().unwrap();
        let live = crate::save(root.path(), b"\x89PNG\r\n\x1a\nlive").unwrap();
        let old = crate::save(root.path(), b"\xff\xd8\xfforphan").unwrap();
        let recent = crate::save(root.path(), b"\x89PNG\r\n\x1a\nrecent").unwrap();
        age(&root.path().join(&live.asset_id));
        age(&root.path().join(&old.asset_id));
        let temporary = root.path().join(format!(".{}", uuid::Uuid::new_v4()));
        fs::write(&temporary, b"unfinished").unwrap();
        age(&temporary);
        fs::write(root.path().join("notes"), b"keep").unwrap();
        let stats =
            collect_unreferenced(root.path(), &HashSet::from([live.asset_id.clone()])).unwrap();
        assert_eq!((stats.images_removed, stats.temporaries_removed), (1, 1));
        assert!(root.path().join(&recent.asset_id).exists());
        assert!(root.path().join("notes").exists());
        assert!(crate::load(root.path(), &live).is_ok());
        assert!(!root.path().join(&old.asset_id).exists());
    }
    #[test]
    fn active_uploads_and_recent_deduplicated_reads_are_not_swept() {
        let root = tempfile::tempdir().unwrap();
        let image = crate::save(root.path(), b"\x89PNG\r\n\x1a\nshared").unwrap();
        age(&root.path().join(&image.asset_id));
        crate::load(root.path(), &image).unwrap();
        assert_eq!(
            collect_unreferenced(root.path(), &HashSet::new())
                .unwrap()
                .images_removed,
            0
        );
        let upload = crate::Upload::begin(root.path(), image).unwrap();
        age(&upload.temporary);
        assert_eq!(
            collect_unreferenced(root.path(), &HashSet::new())
                .unwrap()
                .temporaries_removed,
            0
        );
        drop(upload);
    }
    #[cfg(unix)]
    #[test]
    fn does_not_follow_root_namespace_or_image_symlinks() {
        use std::os::unix::fs::symlink;
        let root = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let asset = "a".repeat(64);
        fs::write(other.path().join(&asset), b"keep").unwrap();
        age(&other.path().join(&asset));
        symlink(other.path(), root.path().join("b".repeat(64))).unwrap();
        symlink(other.path().join(&asset), root.path().join(&asset)).unwrap();
        assert_eq!(
            collect_unreferenced(root.path(), &HashSet::new()).unwrap(),
            CleanupStats::default()
        );
        assert_eq!(fs::read(other.path().join(&asset)).unwrap(), b"keep");
        symlink(other.path(), root.path().join("linked-root")).unwrap();
        assert!(collect_unreferenced(&root.path().join("linked-root"), &HashSet::new()).is_err());
    }
    #[test]
    fn handles_native_client_namespaces_without_recursing_further() {
        let root = tempfile::tempdir().unwrap();
        let scope = root.path().join("c".repeat(64));
        let old = crate::save(&scope, b"\x89PNG\r\n\x1a\nclient").unwrap();
        age(&scope.join(&old.asset_id));
        let unknown = scope.join("d".repeat(64));
        fs::create_dir(&unknown).unwrap();
        fs::write(unknown.join("e".repeat(64)), b"keep").unwrap();
        assert_eq!(
            collect_unreferenced(root.path(), &HashSet::new())
                .unwrap()
                .images_removed,
            1
        );
        assert!(unknown.join("e".repeat(64)).exists());
    }
}
