//! Keeps a file that arrives from another of the person's devices. What has
//! arrived stays on disk, so an interrupted file goes on where it stopped, and it
//! only becomes a file the person can see once its SHA-256 is right.
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, fs, io::{self, Read, Write}, path::{Path, PathBuf}, time::{Duration, SystemTime}};

/// An unfinished file nobody went back to.
const FORGET_AFTER: Duration = Duration::from_secs(7 * 24 * 60 * 60);
const NAME_LIMIT: usize = 180;

/// The file as the sending computer described it.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Offer {
    /// The computer it comes from, and the file there.
    pub from: String,
    pub id: String,
    pub name: String,
    pub size: u64,
    pub sha256: String,
}

/// What the window reports while a file arrives. The bytes come apart from these.
#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum Step { Begin { offer: Offer }, Checkpoint, Finish, Pause }

#[derive(Debug, PartialEq, Serialize)]
#[serde(untagged)]
pub enum Answer { Offset(u64), Saved { name: String, folder: String }, Done }

struct Open { file: fs::File, part: PathBuf, offer: Offer, written: u64 }

pub struct Receiver { parts: PathBuf, open: HashMap<String, Open>, saved: HashMap<String, PathBuf> }

impl Receiver {
    pub fn new(parts: PathBuf) -> Self { Self { parts, open: HashMap::new(), saved: HashMap::new() } }

    /// Carries out one step. A finished file lands in `folder`.
    pub fn step(&mut self, transfer: &str, step: Step, folder: &Path) -> Result<Answer, String> {
        match step {
            Step::Begin { offer } => self.begin(transfer, offer).map(Answer::Offset),
            Step::Checkpoint => self.checkpoint(transfer).map(|()| Answer::Done),
            Step::Pause => { self.pause(transfer); Ok(Answer::Done) }
            Step::Finish => {
                let path = self.finish(transfer, folder)?;
                let shown = |path: &Path| path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
                let answer = Answer::Saved { name: shown(&path), folder: shown(folder) };
                self.saved.insert(transfer.into(), path);
                Ok(answer)
            }
        }
    }

    /// The file a transfer brought, while it is still where it was saved.
    pub fn saved(&self, transfer: &str) -> Result<PathBuf, String> {
        self.saved.get(transfer).filter(|path| path.is_file()).cloned().ok_or_else(|| "This file is no longer where it was saved.".into())
    }

    /// How much of this file is already here.
    fn begin(&mut self, transfer: &str, offer: Offer) -> Result<u64, String> {
        if offer.sha256.len() != 64 || !offer.sha256.bytes().all(|b| b.is_ascii_hexdigit()) { return Err("This file came without a checksum.".into()); }
        fs::create_dir_all(&self.parts).map_err(disk)?;
        self.forget_old();
        let part = self.parts.join(format!("{}.part", hex(&Sha256::digest(format!("{}\0{}\0{}", offer.from, offer.id, offer.sha256.to_ascii_lowercase())))));
        if self.open.values().any(|open| open.part == part) { return Err("This file is already on its way.".into()); }
        let mut file = fs::OpenOptions::new().create(true).append(true).open(&part).map_err(disk)?;
        let mut written = file.metadata().map_err(disk)?.len();
        if written > offer.size { file.set_len(0).map_err(disk)?; written = 0; }
        file.flush().map_err(disk)?;
        self.open.insert(transfer.into(), Open { file, part, offer, written });
        Ok(written)
    }

    pub fn write(&mut self, transfer: &str, bytes: &[u8]) -> Result<(), String> {
        let open = self.open.get_mut(transfer).ok_or(GONE)?;
        if open.written + bytes.len() as u64 > open.offer.size { return Err("More arrived than the file holds.".into()); }
        open.file.write_all(bytes).map_err(disk)?;
        open.written += bytes.len() as u64;
        Ok(())
    }

    /// What was written survives a crash.
    fn checkpoint(&mut self, transfer: &str) -> Result<(), String> {
        self.open.get_mut(transfer).ok_or(GONE)?.file.sync_data().map_err(disk)
    }

    /// Checks the whole file and puts it in `folder` under a free name.
    fn finish(&mut self, transfer: &str, folder: &Path) -> Result<PathBuf, String> {
        let Open { file, part, offer, .. } = self.open.remove(transfer).ok_or(GONE)?;
        file.sync_all().map_err(disk)?;
        drop(file);
        let (sha256, size) = digest(&part).map_err(disk)?;
        if size != offer.size || !sha256.eq_ignore_ascii_case(&offer.sha256) {
            let _ = fs::remove_file(&part);
            return Err("The file arrived damaged, so it was not saved. Try again.".into());
        }
        fs::create_dir_all(folder).map_err(disk)?;
        let name = safe_name(&offer.name);
        for n in 1..10_000 {
            let to = folder.join(numbered(&name, n));
            match place(&part, &to) {
                Ok(()) => return Ok(to),
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(disk(error)),
            }
        }
        Err("There is no free name for this file.".into())
    }

    /// Stops for now. What arrived is kept.
    fn pause(&mut self, transfer: &str) { self.open.remove(transfer); }

    fn forget_old(&self) {
        for entry in fs::read_dir(&self.parts).into_iter().flatten().flatten() {
            let old = entry.metadata().and_then(|metadata| metadata.modified()).ok().and_then(|at| SystemTime::now().duration_since(at).ok()).is_some_and(|age| age > FORGET_AFTER);
            if old && entry.path().extension().is_some_and(|extension| extension == "part") && !self.open.values().any(|open| open.part == entry.path()) { let _ = fs::remove_file(entry.path()); }
        }
    }
}

const GONE: &str = "This file is no longer arriving.";

fn disk(error: io::Error) -> String {
    match error.kind() {
        io::ErrorKind::StorageFull | io::ErrorKind::QuotaExceeded => "There is not enough free space for this file.".into(),
        _ => format!("The file could not be saved: {error}"),
    }
}

fn hex(bytes: &[u8]) -> String { bytes.iter().map(|byte| format!("{byte:02x}")).collect() }

/// The SHA-256 of a file and how many bytes that covers, without holding the file in memory.
pub fn digest(path: &Path) -> io::Result<(String, u64)> {
    let mut file = fs::File::open(path)?;
    let (mut hash, mut size, mut buffer) = (Sha256::new(), 0, vec![0; 1024 * 1024]);
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 { return Ok((hex(&hash.finalize()), size)); }
        hash.update(&buffer[..read]);
        size += read as u64;
    }
}

/// Never replaces a file: a hard link fails when the name is taken, and so does the copy.
fn place(part: &Path, to: &Path) -> io::Result<()> {
    match fs::hard_link(part, to) {
        Ok(()) => { let _ = fs::remove_file(part); return Ok(()); }
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => return Err(error),
        // Another drive, or a file system without links.
        Err(_) => {}
    }
    let mut target = fs::OpenOptions::new().write(true).create_new(true).open(to)?;
    let copied = fs::File::open(part).and_then(|mut source| io::copy(&mut source, &mut target)).and_then(|_| target.sync_all());
    if let Err(error) = copied { drop(target); let _ = fs::remove_file(to); return Err(error); }
    let _ = fs::remove_file(part);
    Ok(())
}

/// A plain file name on every system: no folders, no hidden or reserved names, nothing that reorders text.
pub fn safe_name(name: &str) -> String {
    let last = name.rsplit(['/', '\\']).next().unwrap_or_default();
    let mut clean: String = last.chars().filter(|c| !matches!(*c, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{2069}' | '\u{feff}'))
        .map(|c| if c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*') { '_' } else { c }).collect();
    clean = clean.trim_start_matches(['.', ' ']).trim_end_matches(['.', ' ']).to_owned();
    let (stem, extension) = split(&clean);
    let reserved = ["con", "prn", "aux", "nul"].contains(&stem.to_ascii_lowercase().as_str())
        || (stem.len() == 4 && ["com", "lpt"].contains(&stem.get(..3).unwrap_or_default().to_ascii_lowercase().as_str()) && stem.ends_with(|c: char| c.is_ascii_digit()));
    let short: String = stem.chars().take(NAME_LIMIT.saturating_sub(extension.chars().count())).collect();
    match (stem.is_empty(), reserved) { (true, _) => "file".into(), (_, true) => format!("_{short}{extension}"), _ => format!("{short}{extension}") }
}

/// The name and its extension, which is only one when it is short.
fn split(name: &str) -> (&str, &str) {
    match name.rfind('.') { Some(at) if at > 0 && name.len() - at <= 16 => name.split_at(at), _ => (name, "") }
}

fn numbered(name: &str, n: u32) -> String {
    if n == 1 { return name.into(); }
    let (stem, extension) = split(name);
    format!("{stem} ({n}){extension}")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn offer(bytes: &[u8]) -> Offer { Offer { from: "pc".into(), id: "1".into(), name: "report.pdf".into(), size: bytes.len() as u64, sha256: hex(&Sha256::digest(bytes)) } }

    #[test]
    fn an_interrupted_file_goes_on_where_it_stopped() {
        let place = tempfile::tempdir().unwrap();
        let (parts, folder) = (place.path().join("parts"), place.path().join("Downloads"));
        let mut receiver = Receiver::new(parts.clone());
        assert_eq!(receiver.begin("a", offer(b"hello world")).unwrap(), 0);
        receiver.write("a", b"hello ").unwrap();
        receiver.checkpoint("a").unwrap();
        assert!(receiver.begin("b", offer(b"hello world")).is_err(), "one at a time");
        assert!(!folder.exists(), "nothing shows before it is complete");
        // The app closes, and another transfer brings the rest.
        let mut receiver = Receiver::new(parts.clone());
        assert_eq!(receiver.begin("c", offer(b"hello world")).unwrap(), 6);
        receiver.write("c", b"world").unwrap();
        assert!(receiver.write("c", b"!").is_err());
        let saved = receiver.finish("c", &folder).unwrap();
        assert_eq!((saved.clone(), fs::read(&saved).unwrap()), (folder.join("report.pdf"), b"hello world".to_vec()));
        assert_eq!(fs::read_dir(&parts).unwrap().count(), 0);
        // Pausing lets go of it.
        receiver.begin("d", offer(b"hello world")).unwrap();
        receiver.pause("d");
        assert!(receiver.write("d", b"x").is_err());
        assert!(receiver.begin("e", offer(b"hello world")).is_ok());
    }

    #[test]
    fn a_damaged_file_is_never_saved_and_starts_over() {
        let place = tempfile::tempdir().unwrap();
        let mut receiver = Receiver::new(place.path().join("parts"));
        receiver.begin("a", offer(b"hello")).unwrap();
        receiver.write("a", b"jello").unwrap();
        assert!(receiver.finish("a", &place.path().join("out")).unwrap_err().contains("damaged"));
        assert!(!place.path().join("out").exists());
        assert_eq!(receiver.begin("b", offer(b"hello")).unwrap(), 0);
        receiver.write("b", b"hel").unwrap();
        assert!(receiver.finish("b", &place.path().join("out")).is_err(), "an incomplete one is not saved either");
    }

    #[test]
    fn a_file_with_the_same_name_is_kept() {
        let place = tempfile::tempdir().unwrap();
        fs::write(place.path().join("report.pdf"), "mine").unwrap();
        let mut receiver = Receiver::new(place.path().join("parts"));
        for (transfer, name) in [("a", "report (2).pdf"), ("b", "report (3).pdf")] {
            receiver.begin(transfer, offer(b"theirs")).unwrap();
            receiver.write(transfer, b"theirs").unwrap();
            assert_eq!(receiver.finish(transfer, place.path()).unwrap(), place.path().join(name));
        }
        assert_eq!(fs::read(place.path().join("report.pdf")).unwrap(), b"mine");
    }

    #[test]
    fn a_name_cannot_leave_the_folder_or_hide() {
        for (name, safe) in [("../../etc/passwd", "passwd"), ("..\\..\\a.txt", "a.txt"), ("C:evil.txt", "C_evil.txt"), (".bashrc", "bashrc"), ("a\u{202e}fdp.exe", "afdp.exe"), ("nul.txt", "_nul.txt"),
            ("COM1", "_COM1"), ("...", "file"), ("", "file"), ("a.txt. ", "a.txt"), ("line\nbreak", "line_break"), ("Müller & Söhne.pdf", "Müller & Söhne.pdf")] {
            assert_eq!(safe_name(name), safe, "{name:?}");
        }
        assert!(safe_name(&"é".repeat(400)).chars().count() <= NAME_LIMIT);
    }
}
