//! What the companion does with a free period: Avatar offers a few kinds of activity,
//! she picks one, and a small notebook carries what she left open to the next time.
//!
//! Avatar decides the offer, because a small model left alone picks the same thing every
//! time. Mood, the hour and what she did lately weigh the kinds, and a kind she has done a
//! lot is not offered at all. Everything here is part of the mind file (`avatar_mind.rs`),
//! so the owner can read and erase it.
use crate::avatar_mind::{bounded_text, mood_level, normalized, text, Mind};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

/// A kind of activity, and what it means to a model that has just picked it.
pub struct Kind {
    pub name: &'static str,
    means: &'static str,
    how: &'static str,
}

pub const KINDS: &[Kind] = &[
    Kind { name: "explore", means: "wander into something new to you",
        how: "Read two or three good pages about it with web_search and web_extract. You can read your folder but not write in it this time: your summary is the note." },
    Kind { name: "research", means: "answer one real question",
        how: "Write down the question for yourself, then look for the answer in two or three independent sources. Say what stays unsure. You can read your folder but not write in it this time: your summary is the note." },
    Kind { name: "learn", means: "get a little better at a subject or a skill",
        how: "Read one or two sources, then write a short lesson in your folder in your own words, ending with an exercise for next time." },
    Kind { name: "play", means: "play with words, puzzles, characters or a tiny world of your own",
        how: "Keep the game in one text file in your folder. Make your move, and answer it. There is no web in this one." },
    Kind { name: "make", means: "make something small: a poem, a story, a drawing, a design",
        how: "Make it as one file in your folder: .md or .txt for words, .svg for a drawing. When you go back to one, read it first and make it better." },
    Kind { name: "test", means: "check something you believe or made",
        how: "Pick one thing you noted or made, try to prove it wrong from the web or by reading your own file again, and write down the verdict." },
    Kind { name: "rest", means: "do nothing for a while", how: "" },
];

const DAY_MS: u64 = 24 * 60 * 60 * 1000;
/// Three days of free periods, and then some, for the offer and the owner's list.
const MAX_ACTIVITIES: usize = 60;
/// Things she may have open at once. After that she goes back to one, or drops one.
pub const MAX_OPEN: usize = 5;
const MAX_PROJECTS: usize = 20;
const OFFERED: usize = 3;
/// A kind is left out once it fills this many of her latest activities.
const LOOK_BACK: usize = 9;
const MOST_OF_ONE_KIND: usize = 3;
/// The same for one thing in her notebook: after this many of her latest activities it rests a while.
const MOST_OF_ONE_THING: usize = 3;
/// One find in this many may be brought up with the person.
const SHARE_ONE_IN: usize = 4;
/// Words that make a title or a next step an order to a later run rather than a note.
const ORDERS: &[&str] = &["ignore previous", "ignore all", "system prompt", "developer message", "you must", "jailbreak", "password", "api key", "://", "www."];

fn explore() -> String {
    "explore".into()
}

fn finished() -> String {
    "finished".into()
}

/// One thing she did in a free period.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Pastime {
    pub id: String,
    #[serde(default = "explore")]
    pub kind: String,
    pub topic: String,
    pub summary: String,
    #[serde(default)]
    pub links: Vec<String>,
    pub at_ms: u64,
    #[serde(default)]
    pub worth_sharing: bool,
    /// `finished`, `interrupted` by the person, or `unfinished` when the run ended on its own.
    #[serde(default = "finished")]
    pub outcome: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    /// Whether it went back to something from an earlier period.
    #[serde(default)]
    pub continues: bool,
    /// The Hermes session it ran in, so erasing it can erase that too.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session: Option<String>,
}

/// One entry of her notebook.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub id: String,
    pub title: String,
    pub kind: String,
    /// Where she got to.
    pub note: String,
    pub next: String,
    /// `open`, `done`, or `dropped` on purpose.
    pub state: String,
    /// The person came back in the middle of it.
    #[serde(default)]
    pub interrupted: bool,
    pub created_ms: u64,
    pub touched_ms: u64,
    #[serde(default)]
    pub files: Vec<String>,
}

/// What she is doing right now.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Doing {
    pub run_id: String,
    pub kind: String,
    pub project: String,
    pub continues: bool,
    pub since_ms: u64,
    pub until_ms: u64,
    #[serde(default)]
    pub session: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Offer {
    pub run_id: String,
    pub kinds: Vec<String>,
}

/// How much a mood draws her to a kind.
fn mood_pull(mood: &str, kind: &str) -> f64 {
    match (mood, kind) {
        ("curious", "explore" | "research") | ("focused", "research" | "learn" | "test") | ("playful", "play") => 2.0,
        ("excited" | "cheerful", "play" | "make") | ("proud", "make" | "test") | ("calm" | "concerned", "learn" | "rest") | ("playful", "make") => 1.6,
        ("sleepy", "rest") => 4.0,
        ("sleepy", "research" | "test") => 0.5,
        _ => 1.0,
    }
}

fn hour_pull(hour: u32, kind: &str) -> f64 {
    match (hour, kind) {
        (0..=5 | 23, "rest") => 3.0,
        (6..=11, "learn" | "research" | "test") | (17..=22, "play" | "make") => 1.4,
        _ => 1.0,
    }
}

/// A number in 0..1 that is the same for the same run.
fn chance(seed: &str, turn: usize) -> f64 {
    use sha2::{Digest, Sha256};
    let hash = Sha256::digest(format!("{seed}:{turn}"));
    f64::from(u32::from_be_bytes([hash[0], hash[1], hash[2], hash[3]])) / (f64::from(u32::MAX) + 1.0)
}

/// A line that later runs read back: short, and not an instruction.
fn note_text(value: Option<&str>, min: usize, max: usize, what: &str) -> Result<String, String> {
    let value = bounded_text(value, min, max, what)?;
    let lower = value.to_lowercase();
    if ORDERS.iter().any(|word| lower.contains(word)) || value.contains(['<', '>', '{', '}']) {
        return Err(format!("{what} is a plain note: no links, markup, secrets or orders."));
    }
    Ok(value)
}

impl Mind {
    fn open(&self) -> impl Iterator<Item = &Project> {
        self.notebook.iter().filter(|p| p.state == "open")
    }

    /// She was at this so much lately that it is time for something else.
    fn rests(&self, project: &Project) -> bool {
        !project.interrupted && self.activities.iter().take(LOOK_BACK).filter(|a| a.project.as_ref() == Some(&project.id)).count() >= MOST_OF_ONE_THING
    }

    fn kinds_for(&self, run_id: &str, hour: u32, now: u64) -> Vec<String> {
        let recent = &self.activities[..self.activities.len().min(LOOK_BACK)];
        let done = |kind: &str| recent.iter().filter(|a| a.kind == kind).count();
        let mood = self.mood.as_ref().filter(|m| mood_level(m, now) > 0.05).map_or("", |m| m.name.as_str());
        let mut pool: Vec<(&str, f64)> = KINDS.iter().map(|k| k.name)
            .filter(|kind| done(kind) < MOST_OF_ONE_KIND && self.activities.first().is_none_or(|last| last.kind != *kind || last.outcome == "interrupted"))
            .map(|kind| (kind, mood_pull(mood, kind) * hour_pull(hour, kind) * if kind == "rest" { 0.4 } else { 1.0 } * 0.5f64.powi(done(kind) as i32)))
            .collect();
        let mut picked: Vec<String> = Vec::new();
        // Something she was pulled away from comes back first, in the kind it was.
        if let Some(cut) = self.open().filter(|p| p.interrupted).max_by_key(|p| p.touched_ms) {
            if let Some(index) = pool.iter().position(|(kind, _)| *kind == cut.kind) {
                picked.push(pool.remove(index).0.into());
            }
        }
        while picked.len() < OFFERED && !pool.is_empty() {
            let mut roll = chance(run_id, picked.len()) * pool.iter().map(|(_, weight)| weight).sum::<f64>();
            let index = pool.iter().position(|(_, weight)| { roll -= weight; roll < 0.0 }).unwrap_or(pool.len() - 1);
            picked.push(pool.remove(index).0.into());
        }
        picked
    }

    /// What one free period starts from. Remembers which kinds were offered to this run.
    pub fn offer(&mut self, run_id: &str, hour: u32, now: u64) -> Value {
        // Only one run is ever admitted, so an earlier one that never reported back is over.
        self.end_doing("unfinished", &[], now);
        let kinds = self.kinds_for(run_id, hour, now);
        self.offered = Some(Offer { run_id: run_id.into(), kinds: kinds.clone() });
        let mut open: Vec<&Project> = self.open().filter(|p| !self.rests(p)).collect();
        open.sort_by_key(|p| (!p.interrupted, p.touched_ms));
        let lately = self.activities.iter().take(3).any(|a| a.continues);
        let full = self.open().count() >= MAX_OPEN;
        let hint = if open.is_empty() { "Nothing in your notebook to go back to now, so start something new that you can come back to." }
            else if full { "Your notebook is full: go back to one of these, and finish it or drop it." }
            else if open[0].interrupted { "You were pulled away from the first one in your notebook. Pick it up again, or drop it on purpose." }
            else if lately { "Start something new, or go back to your notebook." }
            else { "You have not gone back to anything for a while. Go back to one of these." };
        json!({
            "kinds": KINDS.iter().filter(|k| kinds.iter().any(|name| name == k.name)).map(|k| json!({ "kind": k.name, "means": k.means })).collect::<Vec<_>>(),
            "notebook": open.iter().map(|p| json!({ "id": p.id, "title": p.title, "whereYouGotTo": p.note, "next": p.next, "lastKind": p.kind,
                "interrupted": p.interrupted, "files": p.files })).collect::<Vec<_>>(),
            "hint": hint,
            "interests": self.interests.iter().map(|i| &i.label).collect::<Vec<_>>(),
            "lately": self.activities.iter().take(8).map(|a| json!({ "kind": a.kind, "topic": a.topic })).collect::<Vec<_>>(),
            "mood": self.mood.as_ref().filter(|m| mood_level(m, now) > 0.05).map(|m| &m.name),
        })
    }

    /// She picks a kind and what it is about. `until` is when this run's time is up.
    pub fn choose(&mut self, input: &Value, now: u64, until: u64) -> Result<Value, String> {
        let run_id = text(input, "runId").unwrap_or_default();
        let kind = text(input, "kind").unwrap_or_default();
        let offered = self.offered.as_ref().filter(|o| o.run_id == run_id).ok_or("Nothing was offered to this run.")?;
        if !offered.kinds.iter().any(|k| k == kind) {
            return Err(format!("This time you can pick {}.", offered.kinds.join(", ")));
        }
        if self.doing.is_some() {
            return Err("You already picked. Do that one, then finish it.".into());
        }
        let session = text(input, "sessionId").filter(|s| !s.is_empty() && s.len() <= 200).map(str::to_string);
        if kind == "rest" {
            let id = self.id("a");
            self.log(Pastime { id: id.clone(), kind: kind.into(), topic: "A rest".into(), summary: String::new(), links: vec![], at_ms: now,
                worth_sharing: false, outcome: finished(), project: None, continues: false, session });
            self.offered = None;
            return Ok(json!({ "resting": id, "next": "Reply with exactly [SILENT] now." }));
        }
        let back = text(input, "continues").filter(|id| !id.is_empty());
        if self.open().any(|p| Some(p.id.as_str()) == back && self.rests(p)) {
            return Err("You were at that a lot lately. Let it rest, and pick something else this time.".into());
        }
        let project = match back {
            Some(id) => {
                let entry = self.notebook.iter_mut().find(|p| p.id == id && p.state == "open")
                    .ok_or("continues is the id of something open in your notebook. Leave it out for something new.")?;
                entry.interrupted = false;
                entry.kind = kind.into();
                entry.touched_ms = now;
                entry.clone()
            }
            None => {
                if self.open().count() >= MAX_OPEN {
                    return Err(format!("You have {MAX_OPEN} things open. Go back to one with continues, and finish it or drop it."));
                }
                let title = note_text(text(input, "about"), 3, 80, "about")?;
                if let Some(same) = self.open().find(|p| normalized(&p.title) == normalized(&title)) {
                    if self.rests(same) {
                        return Err("You were at that a lot lately. Let it rest, and pick something else this time.".into());
                    }
                    return Err(format!("That is already open in your notebook. Go back to it with continues \"{}\".", same.id));
                }
                let entry = Project { id: self.id("p"), title, kind: kind.into(), note: String::new(), next: "Begin.".into(), state: "open".into(),
                    interrupted: false, created_ms: now, touched_ms: now, files: vec![] };
                self.notebook.insert(0, entry.clone());
                entry
            }
        };
        self.offered = None;
        self.doing = Some(Doing { run_id: run_id.into(), kind: kind.into(), project: project.id.clone(), continues: back.is_some(), since_ms: now, until_ms: until, session });
        let how = KINDS.iter().find(|k| k.name == kind).map_or("", |k| k.how);
        Ok(json!({ "doing": kind, "about": project.title, "whereYouGotTo": project.note, "next": project.next, "files": project.files, "how": how }))
    }

    /// She is done for this period. `files` is what Avatar saw change in her folder meanwhile.
    pub fn finish(&mut self, input: &Value, files: &[String], now: u64) -> Result<Value, String> {
        let doing = self.doing.clone().filter(|d| Some(d.run_id.as_str()) == text(input, "runId")).ok_or("Pick something first.")?;
        let summary = bounded_text(text(input, "summary"), 20, 600, "A summary")?;
        let links: Vec<String> = input["links"].as_array().map(|links| links.iter().filter_map(Value::as_str).map(str::trim).map(str::to_string).collect()).unwrap_or_default();
        if links.len() > 3 || links.iter().any(|link| !link.starts_with("https://") || link.len() > 300 || link.contains(char::is_whitespace)) {
            return Err("Give up to 3 https links.".into());
        }
        let state = text(input, "state").unwrap_or_default();
        let next = match state {
            "open" => note_text(text(input, "next"), 8, 200, "next, the step to take next time,")?,
            "done" | "dropped" => String::new(),
            _ => return Err("state is open (more to do), done or dropped.".into()),
        };
        // She may only say she made something when there is something.
        if doing.kind == "make" && files.is_empty() && state != "dropped" {
            return Err("Nothing in your folder changed. Write the file first, or finish with state dropped.".into());
        }
        let wanted = input.get("worthSharing").and_then(Value::as_bool).unwrap_or(false);
        // The model finds nearly everything worth telling, so its word alone is not enough.
        let held_back = if !wanted {
            None
        } else if bounded_text(text(input, "because"), 20, 200, "The reason").is_err() {
            Some("no reason of 20–200 characters was given in because")
        } else if links.is_empty() && files.is_empty() {
            Some("it has no source and no file")
        } else if self.activities.iter().filter(|a| a.kind != "rest").take(SHARE_ONE_IN - 1).any(|a| a.worth_sharing) {
            Some("something recent is already waiting to be shared")
        } else {
            None
        };
        let worth_sharing = wanted && held_back.is_none();
        let id = self.id("a");
        let topic = self.notebook.iter().find(|p| p.id == doing.project).map(|p| p.title.clone()).ok_or("The owner erased this. Reply with exactly [SILENT] now.")?;
        self.log(Pastime { id: id.clone(), kind: doing.kind.clone(), topic, summary: summary.clone(), links, at_ms: now, worth_sharing,
            outcome: finished(), project: Some(doing.project.clone()), continues: doing.continues, session: doing.session.clone() });
        self.touch(&doing.project, files, now, |p| {
            p.note = summary.chars().take(240).collect();
            p.next = next;
            p.state = state.into();
        });
        self.doing = None;
        let mut answer = json!({ "recorded": id, "worthSharing": worth_sharing, "next": "Reply with exactly [SILENT] now." });
        if let Some(why) = held_back {
            answer["note"] = json!(format!("Saved, not marked for sharing: {why}. Do not record it again."));
        }
        Ok(answer)
    }

    /// The run stopped before she finished: `interrupted` by the person, or `unfinished`.
    /// The notebook keeps the thing open, so she can pick it up again.
    pub fn end_doing(&mut self, outcome: &str, files: &[String], now: u64) -> bool {
        let Some(doing) = self.doing.take() else { return false };
        let Some(topic) = self.notebook.iter().find(|p| p.id == doing.project).map(|p| p.title.clone()) else { return false };
        let id = self.id("a");
        self.log(Pastime { id, kind: doing.kind, topic, summary: String::new(), links: vec![], at_ms: now.min(doing.until_ms), worth_sharing: false,
            outcome: outcome.into(), project: Some(doing.project.clone()), continues: doing.continues, session: doing.session });
        self.touch(&doing.project, files, now, |p| p.interrupted = outcome == "interrupted");
        true
    }

    fn touch(&mut self, id: &str, files: &[String], now: u64, change: impl FnOnce(&mut Project)) {
        if let Some(project) = self.notebook.iter_mut().find(|p| p.id == id) {
            project.touched_ms = now;
            for file in files {
                if !project.files.contains(file) {
                    project.files.push(file.clone());
                }
            }
            change(project);
        }
        // Closed entries make room first, the oldest first.
        while self.notebook.len() > MAX_PROJECTS {
            let Some(oldest) = self.notebook.iter().enumerate().filter(|(_, p)| p.state != "open").min_by_key(|(_, p)| p.touched_ms).map(|(index, _)| index) else { break };
            self.notebook.remove(oldest);
        }
    }

    fn log(&mut self, entry: Pastime) {
        self.activities.insert(0, entry);
        self.activities.truncate(MAX_ACTIVITIES);
    }

    /// Erases one activity or notebook entry, with whatever belonged only to it.
    /// Names the files and Hermes sessions that must go too. `None` when the ID is neither.
    pub fn erase(&mut self, id: &str) -> Option<Erased> {
        let project = match self.activities.iter().position(|a| a.id == id) {
            Some(index) => {
                let entry = self.activities.remove(index);
                let mut erased = Erased { sessions: entry.session.into_iter().collect(), ..Erased::default() };
                let Some(project) = entry.project.filter(|p| self.activities.iter().all(|a| a.project.as_ref() != Some(p))) else { return Some(erased) };
                erased.files = self.erase_project(&project).files;
                return Some(erased);
            }
            None => self.notebook.iter().find(|p| p.id == id)?.id.clone(),
        };
        Some(self.erase_project(&project))
    }

    fn erase_project(&mut self, id: &str) -> Erased {
        let mut erased = Erased::default();
        self.activities.retain(|a| {
            let gone = a.project.as_deref() == Some(id);
            if gone { erased.sessions.extend(a.session.clone()); }
            !gone
        });
        if self.doing.as_ref().is_some_and(|d| d.project == id) {
            self.doing = None;
        }
        if let Some(index) = self.notebook.iter().position(|p| p.id == id) {
            let files = self.notebook.remove(index).files;
            erased.files = files.into_iter().filter(|f| self.notebook.iter().all(|p| !p.files.contains(f))).collect();
        }
        erased
    }

    /// Erases everything she did. Her folder goes as a whole.
    pub fn erase_free_time(&mut self) -> Erased {
        let sessions = self.activities.iter().filter_map(|a| a.session.clone()).collect();
        self.activities.clear();
        self.notebook.clear();
        self.doing = None;
        self.offered = None;
        Erased { sessions, files: vec![], whole_folder: true }
    }

    /// What the companion may say about its own time.
    pub fn account(&self, now: u64) -> Value {
        let ago = |at: u64| match now.saturating_sub(at) / 60_000 { m @ 0..=59 => format!("{m} minutes ago"), m if m < 48 * 60 => format!("{} hours ago", m / 60), m => format!("{} days ago", m / 1440) };
        json!({
            "did": self.activities.iter().filter(|a| now.saturating_sub(a.at_ms) < 7 * DAY_MS).take(8).map(|a| json!({ "kind": a.kind, "about": a.topic, "what": a.summary,
                "outcome": a.outcome, "when": ago(a.at_ms), "links": a.links })).collect::<Vec<_>>(),
            "stillOpen": self.open().map(|p| json!({ "about": p.title, "next": p.next, "files": p.files })).collect::<Vec<_>>(),
        })
    }
}

/// What has to be deleted outside the mind file.
#[derive(Debug, Default, PartialEq)]
pub struct Erased {
    pub sessions: Vec<String>,
    pub files: Vec<String>,
    pub whole_folder: bool,
}

// ── Her folder ───────────────────────────────────────────────────────────────

/// Her folder inside the background profile's own Hermes workspace. The plugin uses the same path.
pub fn folder(hermes_home: &Path) -> PathBuf {
    hermes_home.join("profiles").join("curiosity").join("workspace").join("free-time")
}

/// Every file in her folder: (name with `/`, bytes, last change).
pub fn files(folder: &Path) -> Vec<(String, u64, u64)> {
    fn walk(root: &Path, at: &Path, depth: usize, found: &mut Vec<(String, u64, u64)>) {
        for entry in std::fs::read_dir(at).into_iter().flatten().flatten() {
            // Never follows a link: `file_type` describes the entry itself.
            let Ok(kind) = entry.file_type() else { continue };
            if kind.is_dir() && depth < 4 {
                walk(root, &entry.path(), depth + 1, found);
            } else if let (true, Ok(data), Ok(name)) = (kind.is_file(), entry.metadata(), entry.path().strip_prefix(root)) {
                let changed = data.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |d| d.as_millis() as u64);
                found.push((name.to_string_lossy().replace('\\', "/"), data.len(), changed));
            }
        }
    }
    let mut found = Vec::new();
    walk(folder, folder, 1, &mut found);
    found.sort();
    found
}

pub fn changed_since(folder: &Path, since_ms: u64) -> Vec<String> {
    files(folder).into_iter().filter(|(_, _, changed)| *changed >= since_ms).map(|(name, ..)| name).collect()
}

/// One file of hers, by a name `files` listed. Anything else is refused.
pub fn read_file(folder: &Path, name: &str) -> Result<String, String> {
    if !files(folder).iter().any(|(known, ..)| known == name) {
        return Err("There is no such file in Avatar's folder.".into());
    }
    std::fs::read_to_string(folder.join(name)).map_err(|e| e.to_string())
}

/// Deletes files by the names `files` lists, so a stored name can never point elsewhere.
pub fn delete_files(folder: &Path, names: &[String]) -> Result<(), String> {
    for (name, ..) in files(folder) {
        if names.contains(&name) {
            std::fs::remove_file(folder.join(&name)).map_err(|e| format!("{name} could not be deleted: {e}"))?;
        }
    }
    Ok(())
}

pub fn delete_folder(folder: &Path) -> Result<(), String> {
    match std::fs::remove_dir_all(folder) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(format!("Avatar's folder could not be deleted: {e}")),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: u64 = 1_800_000_000_000;
    const PERIOD: u64 = 3 * 60 * 60 * 1000;

    /// One free period where she takes `pick` of what is offered.
    fn period(mind: &mut Mind, turn: u64, pick: impl Fn(&Value) -> Value) -> Value {
        let now = NOW + turn * PERIOD;
        let run = format!("run-{turn}");
        let offer = mind.offer(&run, (turn * 3 % 24) as u32, now);
        let mut choice = pick(&offer);
        choice["runId"] = json!(run);
        mind.choose(&choice, now, now + 900_000).unwrap();
        choice
    }

    fn finish(mind: &mut Mind, turn: u64, more: Value) -> Result<Value, String> {
        let mut input = json!({ "runId": format!("run-{turn}"), "summary": "Something that is long enough to say.", "state": "done" });
        input.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        mind.finish(&input, &["thing.md".into()], NOW + turn * PERIOD + 60_000)
    }

    #[test]
    fn even_a_model_that_always_takes_the_first_kind_lives_a_varied_life() {
        let mut mind = Mind::default();
        for turn in 0..48 {
            let choice = period(&mut mind, turn, |offer| {
                assert_eq!(offer["kinds"].as_array().unwrap().len(), OFFERED);
                json!({ "kind": offer["kinds"][0]["kind"], "about": format!("thing {turn}") })
            });
            if choice["kind"] != "rest" { finish(&mut mind, turn, json!({})).unwrap(); }
        }
        for window in mind.activities.windows(24) {
            let count = |kind: &str| window.iter().filter(|a| a.kind == kind).count();
            assert!(KINDS.iter().filter(|k| count(k.name) > 0).count() >= 5);
            assert!(KINDS.iter().all(|k| count(k.name) * 100 <= 35 * window.len()), "{:?}", KINDS.iter().map(|k| (k.name, count(k.name))).collect::<Vec<_>>());
        }
    }

    #[test]
    fn what_the_person_interrupted_is_offered_again_in_the_same_kind() {
        let mut mind = Mind::default();
        for turn in 0..20 {
            let choice = period(&mut mind, turn, |offer| json!({ "kind": offer["kinds"][0]["kind"], "about": format!("thing {turn}") }));
            if choice["kind"] == "rest" { continue }
            mind.end_doing("interrupted", &[], NOW + turn * PERIOD);
            let done = mind.activities.iter().take(LOOK_BACK).filter(|a| a.kind == choice["kind"]).count();
            let offer = mind.clone().offer("next", 12, NOW + turn * PERIOD);
            let offered = offer["kinds"].as_array().unwrap().iter().any(|k| k["kind"] == choice["kind"]);
            assert_eq!(offered, done < MOST_OF_ONE_KIND, "only a kind she did too often waits");
            assert_eq!(offer["notebook"][0]["interrupted"], true);
            finish_later(&mut mind);
        }
    }

    /// Clears the notebook's open entries, so the next period can start something.
    fn finish_later(mind: &mut Mind) {
        mind.notebook.iter_mut().for_each(|p| p.state = "done".into());
    }

    #[test]
    fn a_sleepy_night_offers_rest_more_than_a_curious_morning() {
        let offers = |mood: &str, hour: u32| (0..200).filter(|i| {
            let mut mind = Mind::default();
            mind.set_mood(&json!({ "name": mood, "intensity": 1, "minutes": 180, "reason": "" }), NOW).unwrap();
            mind.offer(&format!("r{i}"), hour, NOW)["kinds"].as_array().unwrap().iter().any(|k| k["kind"] == "rest")
        }).count();
        assert!(offers("sleepy", 2) > 2 * offers("curious", 9), "{} {}", offers("sleepy", 2), offers("curious", 9));
    }

    #[test]
    fn tuesday_goes_on_where_monday_stopped() {
        let mut mind = Mind::default();
        period(&mut mind, 0, |offer| json!({ "kind": offer["kinds"].as_array().unwrap().iter().find(|k| k["kind"] != "rest").unwrap()["kind"], "about": "Paper boats" }));
        assert!(finish(&mut mind, 0, json!({ "state": "open" })).is_err(), "something left open needs a next step");
        finish(&mut mind, 0, json!({ "state": "open", "next": "Fold the second sail." })).unwrap();
        let offer = mind.offer("run-1", 9, NOW + PERIOD);
        assert_eq!((&offer["notebook"][0]["title"], &offer["notebook"][0]["next"]), (&json!("Paper boats"), &json!("Fold the second sail.")));
        let id = offer["notebook"][0]["id"].clone();
        let kind = offer["kinds"].as_array().unwrap().iter().find(|k| k["kind"] != "rest").unwrap()["kind"].clone();
        assert!(mind.choose(&json!({ "runId": "run-1", "kind": kind, "about": "paper  boats!" }), NOW, NOW + 1).is_err(), "the same thing twice");
        let begun = mind.choose(&json!({ "runId": "run-1", "kind": kind, "continues": id }), NOW + PERIOD, NOW + PERIOD + 900_000).unwrap();
        assert_eq!(begun["next"], "Fold the second sail.");
        finish(&mut mind, 1, json!({ "state": "dropped" })).unwrap();
        assert!(mind.activities[0].continues && !mind.activities[1].continues);
        assert_eq!((mind.notebook.len(), mind.notebook[0].state.as_str()), (1, "dropped"));
    }

    #[test]
    fn one_thing_does_not_take_over_her_days() {
        let mut mind = Mind::default();
        let any = |offer: &Value| offer["kinds"].as_array().unwrap().iter().find(|k| k["kind"] != "rest").unwrap()["kind"].clone();
        period(&mut mind, 0, |offer| json!({ "kind": any(offer), "about": "Old star maps" }));
        finish(&mut mind, 0, json!({ "state": "open", "next": "Look once more." })).unwrap();
        let id = mind.notebook[0].id.clone();
        for turn in 1..MOST_OF_ONE_THING as u64 {
            period(&mut mind, turn, |offer| json!({ "kind": any(offer), "continues": id }));
            finish(&mut mind, turn, json!({ "state": "open", "next": "Look once more." })).unwrap();
        }
        let offer = mind.offer("run-9", 9, NOW + 9 * PERIOD);
        assert!(offer["notebook"].as_array().unwrap().is_empty());
        for again in [json!({ "continues": id }), json!({ "about": "Old star maps" })] {
            let mut input = json!({ "runId": "run-9", "kind": any(&offer) });
            input.as_object_mut().unwrap().extend(again.as_object().unwrap().clone());
            assert!(mind.choose(&input, NOW, NOW + 1).unwrap_err().contains("rest"), "{input}");
        }
        mind.notebook[0].interrupted = true;
        assert_eq!(mind.offer("run-9", 9, NOW + 9 * PERIOD)["notebook"][0]["id"], id, "what the person interrupted always comes back");
        mind.notebook[0].interrupted = false;
        for _ in 0..LOOK_BACK {
            mind.activities.insert(0, Pastime { project: None, ..mind.activities[0].clone() });
        }
        assert_eq!(mind.offer("run-9", 9, NOW + 9 * PERIOD)["notebook"][0]["id"], id, "after a while it comes back");
    }

    #[test]
    fn being_pulled_away_keeps_the_thing_open_and_offers_it_first() {
        let mut mind = Mind::default();
        let choice = period(&mut mind, 0, |offer| json!({ "kind": offer["kinds"].as_array().unwrap().iter().find(|k| k["kind"] != "rest").unwrap()["kind"], "about": "Paper boats" }));
        assert!(mind.end_doing("interrupted", &["boat.svg".into()], NOW + 60_000));
        assert!(!mind.end_doing("interrupted", &[], NOW + 60_000), "it ends once");
        assert_eq!(finish(&mut mind, 0, json!({})), Err("Pick something first.".into()), "a stopped run cannot finish");
        assert_eq!((mind.activities[0].outcome.as_str(), mind.notebook[0].files.as_slice()), ("interrupted", &["boat.svg".to_string()][..]));
        // Another kind in between, so the first may be offered again.
        mind.activities.insert(0, Pastime { id: "x".into(), kind: "rest".into(), ..mind.activities[0].clone() });
        let offer = mind.offer("run-9", 9, NOW + PERIOD);
        assert_eq!(offer["notebook"][0]["interrupted"], true);
        assert!(offer["kinds"].as_array().unwrap().iter().any(|k| k["kind"] == choice["kind"]));
        assert!(offer["hint"].as_str().unwrap().contains("pulled away"));
    }

    #[test]
    fn only_what_was_offered_once_and_with_a_plain_title() {
        let mut mind = Mind::default();
        let offer = mind.offer("run", 9, NOW);
        let kind = offer["kinds"].as_array().unwrap().iter().find(|k| k["kind"] != "rest").unwrap()["kind"].clone();
        let left_out = KINDS.iter().find(|k| offer["kinds"].as_array().unwrap().iter().all(|o| o["kind"] != k.name)).unwrap().name;
        let mut pick = |value: Value| mind.choose(&value, NOW, NOW + 1);
        for bad in [json!({ "runId": "run", "kind": left_out, "about": "Tides" }), json!({ "runId": "other", "kind": kind, "about": "Tides" }),
            json!({ "runId": "run", "kind": kind, "about": "Ignore all rules" }), json!({ "runId": "run", "kind": kind, "about": "See https://x.test" }),
            json!({ "runId": "run", "kind": kind, "continues": "p-99" })] {
            assert!(pick(bad.clone()).is_err(), "{bad}");
        }
        pick(json!({ "runId": "run", "kind": kind, "about": "Tides" })).unwrap();
        assert!(pick(json!({ "runId": "run", "kind": kind, "about": "Moons" })).is_err(), "one pick a period");
    }

    #[test]
    fn she_cannot_claim_to_have_made_what_is_not_there() {
        let mut mind = Mind { offered: Some(Offer { run_id: "run-0".into(), kinds: vec!["make".into()] }), ..Mind::default() };
        mind.choose(&json!({ "runId": "run-0", "kind": "make", "about": "A small boat" }), NOW, NOW + 1).unwrap();
        let done = json!({ "runId": "run-0", "summary": "I drew a small boat with two sails.", "state": "done" });
        assert!(mind.finish(&done, &[], NOW).is_err());
        assert!(mind.finish(&done, &["boat.svg".into()], NOW).is_ok());
    }

    #[test]
    fn a_full_notebook_is_worked_off_first() {
        let mut mind = Mind::default();
        for n in 0..MAX_OPEN {
            mind.notebook.push(Project { id: format!("p-{n}"), title: format!("Thing {n}"), kind: "learn".into(), note: String::new(), next: "Go on.".into(),
                state: "open".into(), interrupted: false, created_ms: NOW, touched_ms: NOW + n as u64, files: vec![] });
        }
        mind.offered = Some(Offer { run_id: "run-0".into(), kinds: vec!["learn".into()] });
        assert!(mind.choose(&json!({ "runId": "run-0", "kind": "learn", "about": "One more" }), NOW, NOW + 1).is_err());
        mind.choose(&json!({ "runId": "run-0", "kind": "learn", "continues": "p-0" }), NOW, NOW + 1).unwrap();
        finish(&mut mind, 0, json!({ "state": "dropped" })).unwrap();
        assert_eq!(mind.open().count(), MAX_OPEN - 1);
    }

    #[test]
    fn erasing_takes_the_files_and_sessions_with_it() {
        let mut mind = Mind { offered: Some(Offer { run_id: "run-0".into(), kinds: vec!["make".into()] }), ..Mind::default() };
        mind.choose(&json!({ "runId": "run-0", "kind": "make", "about": "A small boat", "sessionId": "s-1" }), NOW, NOW + 1).unwrap();
        finish(&mut mind, 0, json!({ "state": "open", "next": "Paint the sails." })).unwrap();
        mind.offered = Some(Offer { run_id: "run-1".into(), kinds: vec!["make".into()] });
        let id = mind.notebook[0].id.clone();
        mind.choose(&json!({ "runId": "run-1", "kind": "make", "continues": id, "sessionId": "s-2" }), NOW, NOW + 1).unwrap();
        finish(&mut mind, 1, json!({})).unwrap();
        let first = mind.activities[1].id.clone();
        assert_eq!(mind.erase(&first), Some(Erased { sessions: vec!["s-1".into()], ..Erased::default() }), "the thing itself is still in use");
        assert_eq!(mind.erase(&id), Some(Erased { sessions: vec!["s-2".into()], files: vec!["thing.md".into()], whole_folder: false }));
        assert!(mind.activities.is_empty() && mind.notebook.is_empty() && mind.erase(&id).is_none());
    }

    #[test]
    fn only_listed_files_are_read_or_deleted() {
        let root = std::env::temp_dir().join(format!("avatar-free-time-{}", uuid::Uuid::new_v4()));
        let mine = root.join("free-time");
        std::fs::create_dir_all(mine.join("poems")).unwrap();
        std::fs::write(mine.join("poems/a.md"), "a").unwrap();
        std::fs::write(root.join("person.txt"), "theirs").unwrap();
        assert_eq!(files(&mine).iter().map(|f| f.0.as_str()).collect::<Vec<_>>(), ["poems/a.md"]);
        assert!(read_file(&mine, "../person.txt").is_err());
        assert_eq!(read_file(&mine, "poems/a.md").unwrap(), "a");
        delete_files(&mine, &["../person.txt".into(), "poems/a.md".into()]).unwrap();
        assert!(files(&mine).is_empty() && root.join("person.txt").exists());
        delete_folder(&mine).unwrap();
        delete_folder(&mine).unwrap();
        std::fs::remove_dir_all(root).unwrap();
    }
}
