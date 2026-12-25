//! Copy, move, rename and delete. A plan names every exact file first, so the person
//! can approve it; carrying it out checks each file again and never replaces one.
use crate::{rules, shown_folder, text, Finder};
use serde::{Deserialize, Serialize};
use std::{collections::HashSet, fs, io, ops::DerefMut, path::{Path, PathBuf}};

/// Few enough for the person to read every name before approving.
pub const MAX_CHANGES: usize = 25;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum Change {
    Copy { files: Vec<String>, folder: String },
    Move { files: Vec<String>, folder: String },
    Rename { file: String, name: String },
    Delete { files: Vec<String> },
}

impl Change {
    fn files(&self) -> Vec<&str> {
        match self {
            Self::Copy { files, .. } | Self::Move { files, .. } | Self::Delete { files } => files.iter().map(String::as_str).collect(),
            Self::Rename { file, .. } => vec![file],
        }
    }
}

/// One exact file and where it goes. No destination means the system trash.
#[derive(Clone, Debug, PartialEq)]
pub struct Step { pub id: String, pub from: PathBuf, pub to: Option<PathBuf>, size: u64, modified: i64 }

#[derive(Clone, Debug, PartialEq)]
pub struct Plan { pub change: Change, pub steps: Vec<Step> }

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Outcome {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub folder: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl Finder {
    /// Works out every exact file and destination. Nothing changes yet.
    pub fn plan(&self, change: Change) -> Result<Plan, String> {
        let wanted = change.files();
        if wanted.is_empty() || wanted.len() > MAX_CHANGES { return Err(format!("Choose 1 to {MAX_CHANGES} files.")); }
        let files = wanted.into_iter().map(|file| self.check(&self.named(file)?)).collect::<Result<Vec<_>, _>>()?;
        if files.iter().map(|file| &file.id).collect::<HashSet<_>>().len() != files.len() { return Err("The same file is listed twice.".into()); }
        let folder = match &change {
            Change::Copy { folder, .. } | Change::Move { folder, .. } => Some(self.folder(folder)?),
            _ => None,
        };
        let mut taken = HashSet::new();
        let steps = files.into_iter().map(|file| {
            let to = match (&change, &folder) {
                (Change::Rename { name, .. }, _) => {
                    let to = file.path.with_file_name(new_name(&file.path, name)?);
                    // Changing only capitals names the same file on Windows and macOS.
                    if to == file.path { return Err("The file already has this name.".to_string()); }
                    if exists(&to) && !same_file(&to, &file.path) { return Err(format!("There is already a file named {}.", file_name(&to))); }
                    Some(to)
                }
                (Change::Move { .. }, Some(folder)) if file.path.parent() == Some(folder) => return Err(format!("{} is already in that folder.", file.found.name)),
                (_, Some(folder)) => Some(free_name(folder, &file.found.name, &taken)),
                _ => None,
            };
            if let Some(to) = &to { taken.insert(to.clone()); }
            Ok(Step { id: file.id, from: file.path, to, size: file.found.size, modified: file.found.modified })
        }).collect::<Result<_, _>>()?;
        Ok(Plan { change, steps })
    }

    /// The files a person chose by name, to send them elsewhere.
    pub fn chosen(&self, files: &[String]) -> Result<Vec<crate::Found>, String> {
        if files.is_empty() || files.len() > MAX_CHANGES { return Err(format!("Choose 1 to {MAX_CHANGES} files.")); }
        files.iter().map(|file| Ok(self.check(&self.named(file)?)?.found)).collect()
    }

    /// The one file with this id, this name, or this folder and name, as search shows them.
    fn named(&self, wanted: &str) -> Result<String, String> {
        let shown = crate::report::plain_name(wanted);
        let mut rows = self.index()?.prepare("SELECT id, root, relative FROM files WHERE read_state <> 3 AND (id = ?1 OR relative = ?2 COLLATE NOCASE OR relative LIKE ?3 ESCAPE '!')").map_err(text)?;
        let wanted = wanted.trim().replace('\\', "/");
        let name = wanted.rsplit('/').next().unwrap_or_default();
        let like: String = name.chars().flat_map(|c| matches!(c, '%' | '_' | '!').then_some('!').into_iter().chain([c])).collect();
        let found = rows.query_map([&wanted, name, &format!("%/{like}")], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?))).map_err(text)?
            .collect::<Result<Vec<_>, _>>().map_err(text)?;
        let same = |(id, root, relative): &&(String, String, String)| {
            *id == wanted || !wanted.contains('/') || format!("{}/{name}", shown_folder(Path::new(root), relative)).eq_ignore_ascii_case(&wanted)
        };
        match found.iter().filter(same).collect::<Vec<_>>().as_slice() {
            [(id, ..)] => Ok(id.clone()),
            [] => Err(format!("No file named \"{shown}\" was found. Search for it first.")),
            several => {
                let places: Vec<String> = several.iter().take(5).map(|(_, root, relative)| format!("\"{}\"", crate::report::plain_name(&shown_folder(Path::new(root), relative)))).collect();
                Err(format!("Several files are named \"{shown}\", in {}. Name the one they mean with its folder, such as Documents/name.pdf.", places.join(", ")))
            }
        }
    }

    /// A folder inside the chosen ones, by the name search shows for it.
    fn folder(&self, wanted: &str) -> Result<PathBuf, String> {
        let parts: Vec<&str> = wanted.split(['/', '\\']).filter(|part| !part.is_empty()).collect();
        if parts.is_empty() || parts.iter().any(|part| matches!(*part, "." | "..") || part.contains(':') || rules::name_excluded(part, true)) {
            return Err("Name a folder that file search covers.".into());
        }
        let roots = &self.settings().folders;
        let named = |root: &&PathBuf| root.file_name().is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case(parts[0]));
        let mut found: Vec<PathBuf> = roots.iter().filter(named).map(|root| parts[1..].iter().fold(root.clone(), |path, part| path.join(part)))
            // "Taxes" alone, for Documents/Taxes.
            .chain(roots.iter().map(|root| parts.iter().fold(root.clone(), |path, part| path.join(part))))
            .filter_map(|path| Some((fs::canonicalize(&path).ok()?, path)))
            .filter(|(real, _)| real.is_dir() && !self.private(real) && roots.iter().any(|root| real.strip_prefix(root).is_ok_and(|below| !rules::relative_excluded(&below.join("x")))))
            .map(|(real, _)| real).collect();
        found.sort();
        found.dedup();
        match found.as_slice() {
            [one] => Ok(one.clone()),
            [] => Err(format!("There is no folder \"{}\" in the folders file search covers.", crate::report::plain_name(wanted))),
            _ => Err(format!("Several folders are named \"{}\". Name it with the folder above it.", crate::report::plain_name(wanted))),
        }
    }

    /// The file, if it is still the one the plan names.
    fn unchanged(&self, step: &Step) -> Result<(), String> {
        let file = self.check(&step.id)?;
        if file.path != step.from || (file.found.size, file.found.modified) != (step.size, step.modified) { return Err("It changed since you approved this, so it was left alone.".into()); }
        Ok(())
    }

    fn shown(&self, path: &Path) -> Option<String> {
        let (root, relative) = self.place(path)?;
        Some(shown_folder(&root, &relative))
    }

    fn place(&self, path: &Path) -> Option<(PathBuf, String)> {
        self.settings().folders.iter().find_map(|root| Some((root.clone(), crate::portable(path.strip_prefix(root).ok()?)?)))
    }

    /// The index follows at once, so the file can be found and changed again.
    fn moved(&self, id: &str, copied: bool, to: Option<&Path>) -> Result<(), String> {
        if !copied { self.forget("id = ?1", &[&id])?; }
        let Some((root, relative)) = to.and_then(|to| self.place(to)) else { return Ok(()); };
        let Some(metadata) = to.and_then(|to| fs::symlink_metadata(to).ok()) else { return Ok(()); };
        let pass: i64 = self.index()?.query_row("SELECT COALESCE(MAX(seen), 0) FROM files", [], |row| row.get(0)).map_err(text)?;
        let name = relative.rsplit('/').next().unwrap_or_default().to_owned();
        crate::note(self.index()?, &root, root.to_str().unwrap_or_default(), &relative, &name, &metadata, pass)
    }
}

/// Carries out an approved plan. Every file is checked again right before its turn, and one
/// that changed since the plan is left alone. `finder` is not held while a file is copied,
/// so a search never waits for it.
pub fn carry_out<F: DerefMut<Target = Finder>>(plan: &Plan, finder: impl Fn() -> Result<F, String>) -> Vec<Outcome> {
    let copied = matches!(plan.change, Change::Copy { .. });
    let one = |step: &Step| -> Result<Option<String>, String> {
        finder()?.unchanged(step)?;
        match &step.to {
            Some(to) if copied => copy(&step.from, to)?,
            Some(to) => relocate(&step.from, to)?,
            None => discard(&step.from)?,
        }
        // The change is made; an index that lags behind catches up in the next idle moment.
        let finder = finder()?;
        let _ = finder.moved(&step.id, copied, step.to.as_deref());
        Ok(step.to.as_deref().and_then(|to| finder.shown(to)))
    };
    let outcomes = plan.steps.iter().map(|step| match one(step) {
        Ok(folder) => Outcome { name: step.to.as_deref().map_or_else(|| file_name(&step.from), file_name), folder, error: None },
        Err(error) => Outcome { name: file_name(&step.from), folder: None, error: Some(error) },
    }).collect();
    // The next idle moment lists the folders again.
    if let Ok(mut finder) = finder() { finder.listing = None; }
    outcomes
}

fn file_name(path: &Path) -> String { path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default() }

fn exists(path: &Path) -> bool { fs::symlink_metadata(path).is_ok() }

fn same_file(a: &Path, b: &Path) -> bool { matches!((fs::canonicalize(a), fs::canonicalize(b)), (Ok(a), Ok(b)) if a == b) }

/// A plain name for the same kind of file.
fn new_name(old: &Path, wanted: &str) -> Result<String, String> {
    let wanted = wanted.trim().trim_end_matches('.');
    let extension = old.extension().map(|extension| extension.to_string_lossy().into_owned()).unwrap_or_default();
    let has = Path::new(wanted).extension().is_some_and(|new| new.to_string_lossy().eq_ignore_ascii_case(&extension));
    let name = if extension.is_empty() || has { wanted.to_owned() } else { format!("{wanted}.{extension}") };
    let stem = name.split('.').next().unwrap_or_default().trim().to_ascii_uppercase();
    let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL") || ((stem.starts_with("COM") || stem.starts_with("LPT")) && stem.len() == 4 && stem.ends_with(|c: char| c.is_ascii_digit()));
    let bad = wanted.is_empty() || name.chars().count() > 200 || name.chars().any(|c| c.is_control() || r#"/\:*?"<>|"#.contains(c)) || crate::report::plain_name(&name) != name;
    if bad || reserved { return Err("That name cannot be used for a file.".into()); }
    if rules::name_excluded(&name, false) { return Err("File search leaves files with that name out, so it could not be found again.".into()); }
    Ok(name)
}

/// The name itself, or "name (2)" and so on when it is taken.
fn free_name(folder: &Path, name: &str, taken: &HashSet<PathBuf>) -> PathBuf {
    let path = Path::new(name);
    let (stem, extension) = (path.file_stem().map(|stem| stem.to_string_lossy().into_owned()).unwrap_or_default(), path.extension().map(|extension| format!(".{}", extension.to_string_lossy())).unwrap_or_default());
    (1..).map(|n| folder.join(if n == 1 { name.to_owned() } else { format!("{stem} ({n}){extension}") })).find(|path| !exists(path) && !taken.contains(path)).unwrap_or_else(|| folder.join(name))
}

const TAKEN: &str = "There is already a file with that name, so nothing was replaced.";

/// Copies beside the destination first, so a copy that stops half way is never mistaken for the file.
fn copy(from: &Path, to: &Path) -> Result<(), String> {
    let folder = to.parent().ok_or("There is no such folder.")?;
    let part = folder.join(format!(".{}.avatar-part", uuid::Uuid::new_v4().simple()));
    let done = (|| -> io::Result<()> {
        let mut source = fs::File::open(from)?;
        let mut target = fs::OpenOptions::new().write(true).create_new(true).open(&part)?;
        let expected = source.metadata()?;
        if io::copy(&mut source, &mut target)? != expected.len() { return Err(io::Error::other("the file changed while it was copied")); }
        if let Ok(modified) = expected.modified() { let _ = target.set_modified(modified); }
        target.sync_all()?;
        drop(target);
        rename_new(&part, to)
    })();
    done.map_err(|error| {
        let _ = fs::remove_file(&part);
        said(error)
    })
}

fn relocate(from: &Path, to: &Path) -> Result<(), String> {
    match rename_new(from, to) {
        // Another drive: the original goes only once the copy is complete.
        Err(error) if error.kind() == io::ErrorKind::CrossesDevices => {
            copy(from, to)?;
            if !same_contents(from, to).unwrap_or(false) { let _ = fs::remove_file(to); return Err("The copy did not match, so the original was kept.".into()); }
            fs::remove_file(from).map_err(|error| format!("It was copied, but the original could not be removed: {error}"))
        }
        other => other.map_err(said),
    }
}

fn said(error: io::Error) -> String {
    if error.kind() == io::ErrorKind::AlreadyExists { TAKEN.into() } else { text(error) }
}

fn same_contents(a: &Path, b: &Path) -> io::Result<bool> {
    use io::Read;
    let (mut a, mut b) = (fs::File::open(a)?, fs::File::open(b)?);
    if a.metadata()?.len() != b.metadata()?.len() { return Ok(false); }
    let (mut left, mut right) = (vec![0; 1 << 20], vec![0; 1 << 20]);
    loop {
        let read = a.read(&mut left)?;
        if read == 0 { return Ok(true); }
        b.read_exact(&mut right[..read])?;
        if left[..read] != right[..read] { return Ok(false); }
    }
}

/// Renames without ever replacing a file, as one step of the system.
#[cfg(windows)]
fn rename_new(from: &Path, to: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    let wide = |path: &Path| path.as_os_str().encode_wide().chain([0]).collect::<Vec<u16>>();
    // SAFETY: both names end with a zero; without the replace flag an existing file is refused.
    let done = unsafe { windows_sys::Win32::Storage::FileSystem::MoveFileExW(wide(from).as_ptr(), wide(to).as_ptr(), windows_sys::Win32::Storage::FileSystem::MOVEFILE_WRITE_THROUGH) };
    if done == 0 { Err(io::Error::last_os_error()) } else { Ok(()) }
}

#[cfg(unix)]
fn rename_new(from: &Path, to: &Path) -> io::Result<()> {
    use std::os::unix::ffi::OsStrExt;
    let name = |path: &Path| std::ffi::CString::new(path.as_os_str().as_bytes()).map_err(io::Error::other);
    let (from, to) = (name(from)?, name(to)?);
    // SAFETY: both names end with a zero; the flag refuses an existing file.
    #[cfg(target_os = "macos")]
    let done = unsafe { libc::renamex_np(from.as_ptr(), to.as_ptr(), libc::RENAME_EXCL) };
    // SAFETY: as above.
    #[cfg(not(target_os = "macos"))]
    let done = unsafe { libc::renameat2(libc::AT_FDCWD, from.as_ptr(), libc::AT_FDCWD, to.as_ptr(), libc::RENAME_NOREPLACE) };
    if done == 0 { Ok(()) } else { Err(io::Error::last_os_error()) }
}

fn discard(path: &Path) -> Result<(), String> {
    if !has_trash(path) { return Err("This drive has no trash, so the file was kept.".into()); }
    trash::delete(path).map_err(|error| format!("It could not be moved to the trash: {error}"))?;
    if exists(path) { return Err("It could not be moved to the trash.".into()); }
    Ok(())
}

/// Windows deletes for good on network and removable drives.
#[cfg(windows)]
fn has_trash(path: &Path) -> bool {
    use std::os::windows::ffi::OsStrExt;
    let Some(std::path::Component::Prefix(prefix)) = path.components().next() else { return false; };
    let letter = match prefix.kind() { std::path::Prefix::Disk(letter) | std::path::Prefix::VerbatimDisk(letter) => letter, _ => return false };
    let root: Vec<u16> = std::ffi::OsString::from(format!("{}:\\", letter as char)).encode_wide().chain([0]).collect();
    // SAFETY: the name ends with a zero.
    unsafe { windows_sys::Win32::Storage::FileSystem::GetDriveTypeW(root.as_ptr()) == 3 }
}

#[cfg(not(windows))]
fn has_trash(_: &Path) -> bool { true }
