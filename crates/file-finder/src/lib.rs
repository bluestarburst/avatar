//! Finds files on this computer inside folders the person chose. The index, the
//! descriptions and the files stay here; nothing in this crate uses a network.
pub mod manage;
mod read;
pub mod report;
pub mod request;
pub mod rules;

use chrono::Local;
use request::{Kind, Request};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, path::{Path, PathBuf}, time::UNIX_EPOCH};

pub use read::{document as read_document, extension, picture as small_picture, plain_picture};

const INDEX: &str = "index.db";
const SETTINGS: &str = "settings.json";
const MAX_FILES: usize = 500_000;
pub const MAX_RESULTS: usize = 20;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Settings {
    pub enabled: bool,
    pub folders: Vec<PathBuf>,
}

pub const OFF: &str = "File search is off on this computer. It can be turned on in Settings, under This computer.";

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Found {
    pub id: String,
    pub name: String,
    /// The chosen folder's name and the way down to the file.
    pub folder: String,
    pub kind: Kind,
    pub size: u64,
    pub modified: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub taken: Option<i64>,
    /// The share of the words asked for that this file has, which compares files of several computers.
    #[serde(default)]
    pub fit: f64,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Answer {
    pub files: Vec<Found>,
    /// What the person asked for that had to be ignored to find anything: "date", "folder" or "kind".
    pub ignored: Vec<String>,
    /// The request was for a picture, and this many here have no description yet.
    pub undescribed: u64,
    pub progress: Progress,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    /// Every chosen folder has been listed at least once.
    pub listed: bool,
    pub files: u64,
    pub unread: u64,
    pub pictures: u64,
    pub undescribed: u64,
}

/// A file that was checked again just now and may be opened, sent or changed.
#[derive(Clone, Debug)]
pub struct Checked {
    pub id: String,
    pub path: PathBuf,
    pub root: PathBuf,
    pub found: Found,
}

pub struct Finder {
    data: PathBuf,
    /// Avatar's own data, never searchable.
    private: Vec<PathBuf>,
    home: PathBuf,
    settings: Settings,
    index: Option<Connection>,
    listing: Option<Listing>,
}

/// A listing that is under way, so it can stop between folders and go on later.
struct Listing {
    pass: i64,
    roots: Vec<PathBuf>,
    waiting: Vec<PathBuf>,
    total: usize,
}

/// A file whose words are still to be read. Reading it needs no [`Finder`], so a
/// slow file never keeps a search waiting.
#[derive(Clone, Debug)]
pub struct Unread { row: i64, modified: i64, pub path: PathBuf, picture: bool }

/// A picture nobody has described yet.
#[derive(Clone, Debug)]
pub struct Undescribed { row: i64, modified: i64, pub path: PathBuf }

pub struct Contents { words: Option<String>, taken: Option<i64> }

impl Unread {
    /// `document` reads a PDF or Office file, in its own process on a real computer.
    /// An error means the work was stopped and the file is still unread.
    pub fn read(&self, document: &dyn Fn(&Path) -> Result<Option<String>, String>) -> Result<Contents, String> {
        let near = std::fs::metadata(&self.path).is_ok_and(|metadata| !rules::cloud_only(&metadata));
        if !near { return Ok(Contents { words: None, taken: None }); }
        Ok(Contents {
            words: match read::source(&extension(&self.path)) {
                read::Source::Plain => read::plain(&self.path).ok(),
                read::Source::Document => document(&self.path)?,
                read::Source::None => None,
            },
            taken: if self.picture { read::taken(&self.path) } else { None },
        })
    }
}

fn text(error: impl std::fmt::Display) -> String { error.to_string() }

fn ms(time: std::io::Result<std::time::SystemTime>) -> i64 {
    time.ok().and_then(|time| time.duration_since(UNIX_EPOCH).ok()).map_or(0, |since| since.as_millis() as i64)
}

/// `leaseAgreement2025` also reads as "lease Agreement 2025".
fn spaced(name: &str) -> String {
    let mut out = String::with_capacity(name.len() * 2);
    let mut previous = ' ';
    for c in name.chars() {
        if (c.is_uppercase() && previous.is_lowercase()) || (c.is_ascii_digit() != previous.is_ascii_digit() && c.is_alphanumeric() && previous.is_alphanumeric()) {
            out.push(' ');
        }
        out.push(c);
        previous = c;
    }
    if out == name { out } else { format!("{name} {out}") }
}

fn folder_name(root: &Path) -> String {
    root.file_name().map_or_else(|| root.display().to_string(), |name| name.to_string_lossy().into_owned())
}

fn shown_folder(root: &Path, relative: &str) -> String {
    let parent = relative.rsplit_once('/').map(|(parent, _)| parent).unwrap_or_default();
    if parent.is_empty() { folder_name(root) } else { format!("{}/{parent}", folder_name(root)) }
}

fn portable(relative: &Path) -> Option<String> {
    relative.components().map(|part| part.as_os_str().to_str()).collect::<Option<Vec<_>>>().map(|parts| parts.join("/"))
}

impl Finder {
    /// `data` holds the settings and the index; `private` lists other folders of the app;
    /// `home` is the person's own folder.
    pub fn open(data: PathBuf, private: Vec<PathBuf>, home: PathBuf) -> Result<Self, String> {
        std::fs::create_dir_all(&data).map_err(text)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&data, std::fs::Permissions::from_mode(0o700)).map_err(text)?;
        }
        let settings = match std::fs::read(data.join(SETTINGS)) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| format!("File search settings could not be read: {e}"))?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Settings::default(),
            Err(e) => return Err(text(e)),
        };
        let mut finder = Self { data, private, home, settings, index: None, listing: None };
        if finder.settings.enabled { finder.index = Some(finder.connect()?); } else { finder.erase()?; }
        Ok(finder)
    }

    pub fn settings(&self) -> &Settings { &self.settings }

    fn connect(&self) -> Result<Connection, String> {
        let connection = Connection::open(self.data.join(INDEX)).map_err(text)?;
        connection.busy_timeout(std::time::Duration::from_secs(5)).map_err(text)?;
        connection.execute_batch("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA secure_delete = ON;").map_err(text)?;
        connection.execute_batch(include_str!("schema.sql")).map_err(text)?;
        Ok(connection)
    }

    /// Deletes the index and every description in it.
    fn erase(&mut self) -> Result<(), String> {
        self.index = None;
        for suffix in ["", "-wal", "-shm", "-journal"] {
            match std::fs::remove_file(self.data.join(format!("{INDEX}{suffix}"))) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(format!("The file index could not be deleted: {e}")),
            }
        }
        Ok(())
    }

    /// Why this folder cannot be searched, or its real location.
    pub fn check_folder(&self, folder: &Path) -> Result<PathBuf, String> {
        let real = std::fs::canonicalize(folder).map_err(|_| "This folder cannot be opened.".to_string())?;
        if !real.is_dir() { return Err("Choose a folder.".into()); }
        if real.parent().is_none() { return Err("Choose a folder, not a whole drive.".into()); }
        let own = std::iter::once(&self.data).chain(&self.private).filter_map(|path| std::fs::canonicalize(path).ok());
        for own in own {
            if real.starts_with(&own) { return Err("Avatar's own data cannot be searched.".into()); }
        }
        // The way to the folder follows the same rules as the way to a file inside it.
        let home = std::fs::canonicalize(&self.home).unwrap_or_else(|_| self.home.clone());
        let excluded = real.strip_prefix(&home).unwrap_or(&real).components()
            .any(|part| matches!(part, std::path::Component::Normal(name) if rules::name_excluded(&name.to_string_lossy(), true)));
        if excluded { return Err("App data, keys and hidden folders cannot be searched.".into()); }
        Ok(real)
    }

    /// Turns search on for exactly these folders, or off, which deletes the index.
    pub fn configure(&mut self, enabled: bool, folders: &[PathBuf]) -> Result<(), String> {
        let mut chosen: Vec<PathBuf> = Vec::new();
        for folder in folders {
            // A folder that is gone for now, such as one on a removed drive, stays chosen.
            let real = match self.check_folder(folder) {
                Ok(real) => real,
                Err(_) if !folder.exists() && self.settings.folders.contains(folder) => folder.clone(),
                Err(error) => return Err(format!("{}: {error}", folder.display())),
            };
            if !chosen.contains(&real) { chosen.push(real); }
        }
        // A folder inside another chosen one is already covered.
        let all = chosen.clone();
        chosen.retain(|folder| !all.iter().any(|other| other != folder && folder.starts_with(other)));
        if enabled && chosen.is_empty() { return Err("Choose at least one folder.".into()); }
        let settings = Settings { enabled, folders: chosen };
        if !enabled { self.erase()?; }
        let temporary = self.data.join(format!("{SETTINGS}.new"));
        std::fs::write(&temporary, serde_json::to_vec_pretty(&settings).map_err(text)?).map_err(text)?;
        std::fs::rename(&temporary, self.data.join(SETTINGS)).map_err(text)?;
        self.settings = settings;
        self.listing = None;
        if enabled {
            if self.index.is_none() { self.index = Some(self.connect()?); }
            self.forget_unchosen()?;
        }
        Ok(())
    }

    fn forget_unchosen(&self) -> Result<(), String> {
        let index = self.index()?;
        let roots: Vec<String> = index.prepare("SELECT DISTINCT root FROM files").map_err(text)?
            .query_map([], |row| row.get(0)).map_err(text)?.collect::<Result<_, _>>().map_err(text)?;
        for root in roots {
            if !self.settings.folders.iter().any(|folder| folder.to_str() == Some(root.as_str())) {
                self.forget("root = ?1", &[&root])?;
            }
        }
        Ok(())
    }

    fn forget(&self, filter: &str, values: &[&dyn rusqlite::ToSql]) -> Result<(), String> {
        let index = self.index()?;
        let transaction = index.unchecked_transaction().map_err(text)?;
        for table in ["words", "names"] {
            transaction.execute(&format!("DELETE FROM {table} WHERE rowid IN (SELECT row FROM files WHERE {filter})"), values).map_err(text)?;
        }
        transaction.execute(&format!("DELETE FROM files WHERE {filter}"), values).map_err(text)?;
        transaction.commit().map_err(text)
    }

    fn index(&self) -> Result<&Connection, String> {
        self.index.as_ref().ok_or_else(|| OFF.into())
    }

    fn private(&self, path: &Path) -> bool {
        std::iter::once(&self.data).chain(&self.private).any(|own| path.starts_with(own) || std::fs::canonicalize(own).is_ok_and(|own| path.starts_with(own)))
    }

    /// Lists every chosen folder. Stops between folders once `go_on` says no, and
    /// goes on from there the next time. Returns whether it finished.
    pub fn list(&mut self, go_on: &dyn Fn() -> bool) -> Result<bool, String> {
        let private: Vec<PathBuf> = std::iter::once(&self.data).chain(&self.private).filter_map(|own| std::fs::canonicalize(own).ok()).collect();
        let mut listing = match self.listing.take() {
            Some(listing) => listing,
            None => Listing {
                pass: self.index()?.query_row("SELECT COALESCE(MAX(seen), 0) + 1 FROM files", [], |row| row.get(0)).map_err(text)?,
                roots: self.settings.folders.clone(),
                waiting: Vec::new(),
                total: 0,
            },
        };
        while let Some(root) = listing.roots.last().cloned() {
            let root_text = root.to_str().unwrap_or_default().to_owned();
            // A missing drive keeps its entries; opening one checks the file again.
            if root_text.is_empty() || !root.is_dir() { listing.roots.pop(); continue; }
            if listing.waiting.is_empty() { listing.waiting.push(root.clone()); }
            while let Some(folder) = listing.waiting.pop() {
                if !go_on() {
                    listing.waiting.push(folder);
                    self.listing = Some(listing);
                    return Ok(false);
                }
                self.list_folder(&root, &root_text, &folder, &private, &mut listing)?;
            }
            self.forget("root = ?1 AND seen < ?2", &[&root_text, &listing.pass])?;
            listing.roots.pop();
        }
        self.index()?.execute_batch("PRAGMA user_version = 1").map_err(text)?;
        Ok(true)
    }

    fn list_folder(&self, root: &Path, root_text: &str, folder: &Path, private: &[PathBuf], listing: &mut Listing) -> Result<(), String> {
        let Ok(entries) = std::fs::read_dir(folder) else { return Ok(()); };
        let transaction = self.index()?.unchecked_transaction().map_err(text)?;
        for entry in entries.flatten() {
            let (Ok(kind), Ok(name)) = (entry.file_type(), entry.file_name().into_string()) else { continue; };
            // Links are not followed: they can lead out of the chosen folder.
            if kind.is_symlink() || rules::name_excluded(&name, kind.is_dir()) { continue; }
            let Ok(metadata) = entry.metadata() else { continue; };
            if rules::hidden(&metadata) { continue; }
            let path = entry.path();
            if kind.is_dir() {
                if !private.contains(&path) { listing.waiting.push(path); }
                continue;
            }
            if !kind.is_file() || listing.total >= MAX_FILES { continue; }
            let Some(relative) = path.strip_prefix(root).ok().and_then(portable) else { continue; };
            listing.total += 1;
            note(&transaction, root, root_text, &relative, &name, &metadata, listing.pass)?;
        }
        transaction.commit().map_err(text)
    }

    /// The next file whose words are not in the index yet, newest first.
    pub fn next_unread(&self) -> Result<Option<Unread>, String> {
        let index = self.index()?;
        loop {
            let next: Option<(i64, String, i64)> = index
                .query_row("SELECT row, id, modified FROM files WHERE read_state = 0 ORDER BY modified DESC LIMIT 1", [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
                .optional().map_err(text)?;
            let Some((row, id, modified)) = next else { return Ok(None); };
            if let Ok(file) = self.check(&id) {
                return Ok(Some(Unread { row, modified, path: file.path, picture: file.found.kind == Kind::Picture }));
            }
            // Gone, moved or no longer allowed; the next listing decides.
            index.execute("UPDATE files SET read_state = 2 WHERE row = ?1", [row]).map_err(text)?;
        }
    }

    /// Keeps what was read, unless the file or the choice of folders changed meanwhile.
    pub fn keep(&self, file: &Unread, contents: Contents) -> Result<(), String> {
        let index = self.index()?;
        let current: bool = index.query_row("SELECT EXISTS (SELECT 1 FROM files WHERE row = ?1 AND modified = ?2 AND read_state = 0)", [file.row, file.modified], |row| row.get(0)).map_err(text)?;
        if !current { return Ok(()); }
        if contents.words.as_deref().is_some_and(rules::text_is_secret) {
            // Kept out, and marked so it is not read again until it changes.
            index.execute("DELETE FROM words WHERE rowid = ?1", [file.row]).map_err(text)?;
            index.execute("DELETE FROM names WHERE rowid = ?1", [file.row]).map_err(text)?;
            index.execute("UPDATE files SET read_state = 3 WHERE row = ?1", [file.row]).map_err(text)?;
            return Ok(());
        }
        let transaction = index.unchecked_transaction().map_err(text)?;
        if let Some(words) = &contents.words {
            transaction.execute("UPDATE words SET body = ?2 WHERE rowid = ?1", params![file.row, words]).map_err(text)?;
        }
        transaction.execute("UPDATE files SET read_state = ?2, taken = ?3 WHERE row = ?1", params![file.row, if contents.words.is_some() { 1 } else { 2 }, contents.taken]).map_err(text)?;
        transaction.commit().map_err(text)
    }

    /// The next picture without a description, newest first.
    pub fn next_undescribed(&self) -> Result<Option<Undescribed>, String> {
        let index = self.index()?;
        loop {
            let next: Option<(i64, String, i64)> = index
                .query_row("SELECT row, id, modified FROM files WHERE kind = 'picture' AND described = 0 AND read_state <> 3 ORDER BY modified DESC LIMIT 1", [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
                .optional().map_err(text)?;
            let Some((row, id, modified)) = next else { return Ok(None); };
            if let Ok(file) = self.check(&id) {
                // A picture that is only in the cloud is not downloaded for this.
                if std::fs::metadata(&file.path).is_ok_and(|metadata| !rules::cloud_only(&metadata)) { return Ok(Some(Undescribed { row, modified, path: file.path })); }
            }
            index.execute("UPDATE files SET described = 2 WHERE row = ?1", [row]).map_err(text)?;
        }
    }

    /// Keeps what a picture shows. `None` marks one that cannot be opened or described.
    pub fn keep_description(&self, picture: &Undescribed, shown: Option<&str>) -> Result<(), String> {
        let index = self.index()?;
        let current: bool = index.query_row("SELECT EXISTS (SELECT 1 FROM files WHERE row = ?1 AND modified = ?2 AND described = 0)", [picture.row, picture.modified], |row| row.get(0)).map_err(text)?;
        if !current { return Ok(()); }
        let shown = shown.map(|shown| shown.chars().take(2_000).collect::<String>()).filter(|shown| !shown.trim().is_empty());
        let transaction = index.unchecked_transaction().map_err(text)?;
        if let Some(shown) = &shown { transaction.execute("UPDATE words SET description = ?2 WHERE rowid = ?1", params![picture.row, shown]).map_err(text)?; }
        transaction.execute("UPDATE files SET described = ?2 WHERE row = ?1", params![picture.row, if shown.is_some() { 1 } else { 2 }]).map_err(text)?;
        transaction.commit().map_err(text)
    }

    pub fn progress(&self) -> Result<Progress, String> {
        let index = self.index()?;
        let count = |filter: &str| index.query_row(&format!("SELECT COUNT(*) FROM files WHERE {filter}"), [], |row| row.get::<_, i64>(0)).map(|n| n as u64).map_err(text);
        Ok(Progress {
            listed: index.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0)).map_err(text)? > 0,
            files: count("read_state <> 3")?,
            unread: count("read_state = 0")?,
            pictures: count("kind = 'picture'")?,
            undescribed: count("kind = 'picture' AND described <> 1")?,
        })
    }

    /// The best matches for a request in the person's own words.
    pub fn search(&self, words: &str, limit: usize) -> Result<Answer, String> {
        let index = self.index()?;
        let mut folders: Vec<String> = self.settings.folders.iter().map(|root| folder_name(root)).collect();
        let mut statement = index.prepare("SELECT DISTINCT relative FROM files WHERE relative LIKE '%/%'").map_err(text)?;
        for relative in statement.query_map([], |row| row.get::<_, String>(0)).map_err(text)? {
            let relative = relative.map_err(text)?;
            for part in relative.split('/').rev().skip(1) {
                if !folders.iter().any(|known| known == part) { folders.push(part.to_owned()); }
            }
        }
        let request = request::parse(words, &folders, Local::now().date_naive());
        let mut answer = Answer { progress: self.progress()?, ..Answer::default() };
        if request.picture { answer.undescribed = answer.progress.undescribed; }
        let scores = self.scores(&request)?;
        // Ask for everything first, then drop one condition at a time and say so.
        let mut attempt = request.clone();
        let steps: [(&str, fn(&mut Request) -> bool); 3] = [
            ("date", |r| r.when.take().is_some()),
            ("folder", |r| r.folder.take().is_some()),
            ("kind", |r| !std::mem::take(&mut r.kinds).is_empty()),
        ];
        let mut steps = steps.into_iter();
        loop {
            answer.files = self.pick(&attempt, scores.as_ref(), limit.clamp(1, MAX_RESULTS))?;
            if !answer.files.is_empty() || scores.is_none() { break; }
            let Some((name, drop)) = steps.next() else { break; };
            if drop(&mut attempt) { answer.ignored.push(name.into()); }
        }
        if answer.files.is_empty() { answer.ignored.clear(); }
        Ok(answer)
    }

    /// How well each file matches the words, or nothing when there are no words to match.
    fn scores(&self, request: &Request) -> Result<Option<HashMap<i64, (f64, f64)>>, String> {
        if !request.terms.iter().any(|term| term.weight >= 1.0) { return Ok(None); }
        let index = self.index()?;
        let total: f64 = index.query_row("SELECT COUNT(*) FROM files", [], |row| row.get::<_, i64>(0)).map_err(text)? as f64;
        let mut scores: HashMap<i64, (f64, f64)> = HashMap::new();
        let mut matched: HashMap<i64, f64> = HashMap::new();
        let mut possible = 0.0;
        for term in &request.terms {
            let mut best: HashMap<i64, f64> = HashMap::new();
            let spellings = if term.weight >= 1.0 { self.spellings(&term.text)? } else { vec![(term.text.clone(), 1.0)] };
            for (spelling, trust) in spellings {
                for (column, weight) in [("name", 3.0), ("description", 2.6), ("folder", 1.3), ("body", 1.0)] {
                    let quoted = spelling.replace('"', "");
                    // The start of a longer word counts in names ("photo" in "photography").
                    let pattern = if column == "name" && quoted.chars().count() >= 4 { format!("{column} : (\"{quoted}\" OR \"{quoted}\" *)") } else { format!("{column} : \"{quoted}\"") };
                    let mut statement = index.prepare_cached("SELECT rowid FROM words WHERE words MATCH ?1 ORDER BY rank LIMIT 5000").map_err(text)?;
                    let rows: Vec<i64> = statement.query_map([pattern], |row| row.get(0)).map_err(text)?.collect::<Result<_, _>>().map_err(text)?;
                    let hits = rows.len() as f64;
                    // Even a word every file has says something when there are only a few files.
                    let rare = (1.0 + (total - hits + 0.5).max(0.5) / (hits + 0.5)).ln().max(0.3);
                    for (place, row) in rows.into_iter().enumerate() {
                        // Files that use the word most come first; it matters most in long text.
                        let order = if column == "body" { 0.6 + 0.4 * (1.0 - place as f64 / hits) } else { 1.0 };
                        *best.entry(row).or_default() += rare * weight * trust * order;
                    }
                }
            }
            if term.weight >= 1.0 { possible += 1.0; }
            for (row, value) in best {
                scores.entry(row).or_default().0 += value * term.weight;
                *matched.entry(row).or_default() += term.weight.min(1.0);
            }
        }
        for (row, (score, fit)) in &mut scores {
            // A file with all the words beats one that repeats a single word.
            let share = (matched.get(row).copied().unwrap_or_default() / f64::max(possible, 1.0)).min(1.0);
            *score *= 0.25 + share * share;
            *fit = share;
        }
        // A word such as "picture" alone does not make a match.
        scores.retain(|row, _| matched.get(row).copied().unwrap_or_default() >= 0.4);
        Ok(Some(scores))
    }

    /// The word itself, or file-name words one slip away when it appears nowhere.
    fn spellings(&self, word: &str) -> Result<Vec<(String, f64)>, String> {
        let index = self.index()?;
        let exact = vec![(word.to_owned(), 1.0)];
        let length = word.chars().count();
        if length < 5 || word.chars().any(|c| c.is_ascii_digit()) { return Ok(exact); }
        let known: bool = index.query_row("SELECT EXISTS (SELECT 1 FROM words WHERE words MATCH ?1)", [format!("\"{}\"", word.replace('"', ""))], |row| row.get(0)).map_err(text)?;
        if known { return Ok(exact); }
        let allowed = if length >= 8 { 2 } else { 1 };
        let mut statement = index.prepare("SELECT term FROM vocabulary WHERE LENGTH(term) BETWEEN ?1 AND ?2 LIMIT 100000").map_err(text)?;
        let mut near: Vec<(usize, String)> = statement.query_map([(length - allowed) as i64, (length + allowed) as i64], |row| row.get::<_, String>(0)).map_err(text)?
            .flatten().filter_map(|term| { let slips = slips(word, &term); (slips <= allowed).then_some((slips, term)) }).collect();
        near.sort();
        Ok(near.into_iter().take(3).map(|(_, term)| (term, 0.7)).collect())
    }

    fn pick(&self, request: &Request, scores: Option<&HashMap<i64, (f64, f64)>>, limit: usize) -> Result<Vec<Found>, String> {
        let index = self.index()?;
        let kinds = request.kinds.iter().map(|kind| format!("'{}'", kind.as_str())).collect::<Vec<_>>().join(",");
        let mut filter = if kinds.is_empty() { "1".to_string() } else { format!("kind IN ({kinds})") };
        if request.when.is_some() {
            filter += " AND ((modified >= ?1 AND modified < ?2) OR (created >= ?1 AND created < ?2) OR (taken >= ?1 AND taken < ?2))";
        } else {
            filter += " AND ?1 <= ?2";
        }
        let (from, to) = request.when.unwrap_or((0, 0));
        let mut statement = index.prepare(&format!("SELECT row, id, root, relative, modified FROM files WHERE read_state <> 3 AND {filter} ORDER BY modified DESC")).map_err(text)?;
        let mut rows = statement.query([from, to]).map_err(text)?;
        let mut ranked: Vec<(f64, i64, String, f64)> = Vec::new();
        while let Some(row) = rows.next().map_err(text)? {
            let (score, fit) = match scores {
                Some(scores) => match scores.get(&row.get::<_, i64>(0).map_err(text)?) { Some(score) => *score, None => continue },
                None => (0.0, 1.0),
            };
            if let Some(folder) = &request.folder {
                let (root, relative): (String, String) = (row.get(2).map_err(text)?, row.get(3).map_err(text)?);
                let inside = folder_name(Path::new(&root)).eq_ignore_ascii_case(folder) || relative.split('/').rev().skip(1).any(|part| part.eq_ignore_ascii_case(folder));
                if !inside { continue; }
            }
            ranked.push((score, row.get(4).map_err(text)?, row.get(1).map_err(text)?, fit));
        }
        ranked.sort_by(|a, b| b.0.total_cmp(&a.0).then(b.1.cmp(&a.1)));
        // Weak matches after a strong one are noise.
        let floor = ranked.first().map_or(0.0, |best| best.0 * 0.12);
        let mut files = Vec::new();
        for (score, _, id, fit) in ranked {
            if files.len() >= limit || score < floor { break; }
            // The index can be behind; only files that are still there and still allowed are shown.
            if let Ok(file) = self.check(&id) { files.push(Found { fit, ..file.found }); }
        }
        Ok(files)
    }

    /// Finds the file for `id` and applies every rule again, right before it is used.
    pub fn check(&self, id: &str) -> Result<Checked, String> {
        const GONE: &str = "This file is no longer available. Search again.";
        let row: Option<(String, String, Option<i64>)> = self.index()?
            .query_row("SELECT root, relative, taken FROM files WHERE id = ?1 AND read_state <> 3", [id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .optional().map_err(text)?;
        let (root, relative, taken) = row.ok_or(GONE)?;
        let root = PathBuf::from(root);
        if !self.settings.folders.contains(&root) || rules::relative_excluded(Path::new(&relative)) { return Err(GONE.into()); }
        let path = std::fs::canonicalize(root.join(&relative)).map_err(|_| GONE)?;
        // A folder on the way may have become a link to somewhere else.
        if path != root.join(relative.split('/').collect::<PathBuf>()) || self.private(&path) { return Err(GONE.into()); }
        let metadata = std::fs::symlink_metadata(&path).map_err(|_| GONE)?;
        if !metadata.is_file() || rules::hidden(&metadata) { return Err(GONE.into()); }
        let name = path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
        let found = Found {
            id: id.into(), folder: shown_folder(&root, &relative), kind: Kind::of(&extension(&path)), size: metadata.len(), modified: ms(metadata.modified()), taken, name, fit: 0.0,
        };
        Ok(Checked { id: id.into(), path, root, found })
    }

    /// The part of a file's text around the words that were asked for, for the person's screen only.
    pub fn excerpt(&self, id: &str, words: &str) -> Result<Option<String>, String> {
        self.check(id)?;
        let request = request::parse(words, &[], Local::now().date_naive());
        let pattern = request.terms.iter().map(|term| format!("\"{}\"", term.text.replace('"', ""))).collect::<Vec<_>>().join(" OR ");
        let index = self.index()?;
        let row: i64 = index.query_row("SELECT row FROM files WHERE id = ?1", [id], |row| row.get(0)).map_err(text)?;
        let around: Option<String> = if pattern.is_empty() { None } else {
            index.query_row("SELECT snippet(words, 3, '', '', '…', 32) FROM words WHERE words MATCH ?1 AND rowid = ?2", params![format!("body : ({pattern})"), row], |row| row.get(0)).optional().map_err(text)?
        };
        let shown = match around {
            Some(shown) => shown,
            None => index.query_row("SELECT SUBSTR(COALESCE(body, ''), 1, 240) FROM words WHERE rowid = ?1", [row], |row| row.get(0)).map_err(text)?,
        };
        let shown = shown.split_whitespace().collect::<Vec<_>>().join(" ");
        Ok((!shown.is_empty()).then_some(shown))
    }
}

/// Adds or refreshes one listed file, keeping its id.
fn note(index: &Connection, root: &Path, root_text: &str, relative: &str, name: &str, metadata: &std::fs::Metadata, pass: i64) -> Result<(), String> {
    let (size, modified) = (metadata.len() as i64, ms(metadata.modified()));
    let known: Option<(i64, i64, i64)> = index.prepare_cached("SELECT row, size, modified FROM files WHERE root = ?1 AND relative = ?2").map_err(text)?
        .query_row([root_text, relative], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).optional().map_err(text)?;
    if let Some((row, old_size, old_modified)) = known {
        if (old_size, old_modified) == (size, modified) {
            index.prepare_cached("UPDATE files SET seen = ?2 WHERE row = ?1").map_err(text)?.execute([row, pass]).map_err(text)?;
        } else {
            index.execute("UPDATE files SET seen = ?2, size = ?3, modified = ?4, read_state = 0, described = 0, taken = NULL WHERE row = ?1", [row, pass, size, modified]).map_err(text)?;
            index.execute("DELETE FROM words WHERE rowid = ?1", [row]).map_err(text)?;
            index.execute("DELETE FROM names WHERE rowid = ?1", [row]).map_err(text)?;
            named(index, row, root, relative, name)?;
        }
        return Ok(());
    }
    let kind = Kind::of(&extension(Path::new(name)));
    index.prepare_cached("INSERT INTO files (id, root, relative, name, kind, size, modified, created, seen) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)").map_err(text)?
        .execute(params![uuid::Uuid::new_v4().simple().to_string(), root_text, relative, name, kind.as_str(), size, modified, ms(metadata.created()), pass]).map_err(text)?;
    named(index, index.last_insert_rowid(), root, relative, name)
}

/// The searchable name and folder of a file whose words are not read yet.
fn named(index: &Connection, row: i64, root: &Path, relative: &str, name: &str) -> Result<(), String> {
    index.prepare_cached("INSERT INTO words (rowid, name, folder, description, body) VALUES (?1, ?2, ?3, '', '')").map_err(text)?
        .execute(params![row, spaced(name), spaced(&shown_folder(root, relative))]).map_err(text)?;
    index.prepare_cached("INSERT INTO names (rowid, name) VALUES (?1, ?2)").map_err(text)?.execute(params![row, spaced(name)]).map_err(text)?;
    Ok(())
}

/// Letters added, dropped, changed or swapped between two words.
fn slips(a: &str, b: &str) -> usize {
    let (a, b): (Vec<char>, Vec<char>) = (a.chars().collect(), b.chars().collect());
    let mut rows = vec![(0..=b.len()).collect::<Vec<_>>()];
    for i in 1..=a.len() {
        let mut row = vec![i];
        for j in 1..=b.len() {
            let mut cost = (rows[i - 1][j] + 1).min(row[j - 1] + 1).min(rows[i - 1][j - 1] + usize::from(a[i - 1] != b[j - 1]));
            if i > 1 && j > 1 && a[i - 1] == b[j - 2] && a[i - 2] == b[j - 1] { cost = cost.min(rows[i - 2][j - 2] + 1); }
            row.push(cost);
        }
        rows.push(row);
    }
    rows[a.len()][b.len()]
}
