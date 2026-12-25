//! Reads a request in the person's own words: what kind of file, from when, in
//! which folder, and which words to look for. No model is involved.
use chrono::{Datelike, Days, Local, Months, NaiveDate, TimeZone};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind { Picture, Video, Audio, Pdf, Document, Sheet, Slides, Text, Code, Archive, Other }

impl Kind {
    pub fn of(extension: &str) -> Self {
        match extension {
            "jpg" | "jpeg" | "png" | "gif" | "webp" | "heic" | "heif" | "tif" | "tiff" | "bmp" | "svg" | "avif" | "raw" | "dng" | "cr2" | "nef" | "arw" => Self::Picture,
            "mp4" | "mov" | "mkv" | "avi" | "webm" | "m4v" | "wmv" => Self::Video,
            "mp3" | "wav" | "m4a" | "flac" | "aac" | "ogg" | "opus" | "wma" | "aiff" => Self::Audio,
            "pdf" => Self::Pdf,
            "doc" | "docx" | "odt" | "rtf" | "pages" | "epub" => Self::Document,
            "xls" | "xlsx" | "xlsm" | "ods" | "csv" | "tsv" | "numbers" => Self::Sheet,
            "ppt" | "pptx" | "odp" => Self::Slides,
            "txt" | "md" | "markdown" | "log" | "html" | "htm" => Self::Text,
            "rs" | "py" | "js" | "ts" | "tsx" | "jsx" | "java" | "c" | "h" | "cpp" | "hpp" | "cs" | "go" | "rb" | "php" | "swift" | "kt" | "sh" | "ps1" | "sql" | "css"
            | "json" | "yaml" | "yml" | "toml" | "xml" | "ini" | "ipynb" => Self::Code,
            "zip" | "7z" | "rar" | "tar" | "gz" | "tgz" | "dmg" | "iso" => Self::Archive,
            _ => Self::Other,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Picture => "picture", Self::Video => "video", Self::Audio => "audio", Self::Pdf => "pdf", Self::Document => "document",
            Self::Sheet => "sheet", Self::Slides => "slides", Self::Text => "text", Self::Code => "code", Self::Archive => "archive", Self::Other => "other",
        }
    }

    fn named(word: &str) -> Option<&'static [Kind]> {
        use Kind::*;
        Some(match word {
            "picture" | "pictures" | "photo" | "photos" | "image" | "images" | "pic" | "pics" | "photograph" | "photographs" | "screenshot" | "screenshots" | "selfie" | "selfies" => &[Picture],
            "video" | "videos" | "movie" | "movies" => &[Video],
            "audio" | "song" | "songs" | "recording" | "recordings" => &[Audio, Video],
            "pdf" | "pdfs" => &[Pdf],
            "document" | "documents" | "doc" | "docs" => &[Document, Pdf, Text],
            "word" => &[Document],
            "spreadsheet" | "spreadsheets" | "excel" | "csv" => &[Sheet],
            "presentation" | "presentations" | "slides" | "slideshow" | "powerpoint" | "deck" => &[Slides, Pdf],
            "script" | "code" => &[Code],
            "zip" | "archive" => &[Archive],
            _ => return None,
        })
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Term {
    pub text: String,
    pub weight: f64,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Request {
    pub terms: Vec<Term>,
    pub kinds: Vec<Kind>,
    /// Local time in milliseconds, end excluded.
    pub when: Option<(i64, i64)>,
    pub folder: Option<String>,
    /// The person wants something they saw, not something they read.
    pub picture: bool,
}

const STOP: &[&str] = &[
    "a", "an", "the", "that", "this", "those", "these", "my", "our", "your", "me", "i", "we", "you", "it", "its", "he", "she", "they", "his", "her", "their",
    "is", "are", "was", "were", "be", "been", "am", "do", "does", "did", "has", "have", "had", "can", "could", "would", "will", "please", "find", "show", "get",
    "open", "give", "search", "look", "looking", "locate", "where", "what", "which", "who", "when", "how", "for", "from", "of", "on", "in", "at", "to", "by",
    "with", "about", "and", "or", "as", "into", "all", "any", "some", "one", "file", "files", "folder", "saved", "save", "made", "wrote", "written", "sent",
    "got", "took", "taken", "put", "called", "named", "titled", "says", "said", "mentions", "mentioning", "mentioned", "containing", "contains", "computer",
    "laptop", "pc", "mac", "macbook", "desktop", "there", "just", "need", "want", "again", "thing", "stuff", "something", "back", "up", "out", "s", "t", "ve",
    "last", "recent", "recently", "latest", "newest", "showing", "somewhere", "think", "remember", "downloaded", "created", "edited", "worked", "working", "using",
];
const SYNONYMS: &[&[&str]] = &[
    &["resume", "cv", "curriculum"], &["contract", "agreement"], &["invoice", "bill"], &["receipt", "purchase"], &["lease", "rental", "tenancy"],
    &["holiday", "vacation", "trip"], &["photo", "picture", "image"], &["car", "vehicle", "auto"], &["flight", "airline", "boarding"],
    &["doctor", "medical"], &["recipe", "ingredients"], &["meeting", "minutes"], &["budget", "expenses"], &["house", "home"], &["presentation", "slides"],
    &["guide", "manual", "instructions"], &["dog", "puppy"], &["cat", "kitten"], &["kid", "child", "children"], &["job", "employment"], &["tax", "taxes"],
];
const MONTHS: &[&str] = &["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

fn month(word: &str) -> Option<u32> {
    MONTHS.iter().position(|name| *name == word || (word.len() == 3 && name.starts_with(word)) || (word == "sept" && *name == "september")).map(|i| i as u32 + 1)
}

fn year(word: &str) -> Option<i32> {
    word.parse().ok().filter(|year| word.len() == 4 && (1970..2100).contains(year))
}

fn first(year: i32, month: u32) -> Option<NaiveDate> { NaiveDate::from_ymd_opt(year, month, 1) }

fn month_span(year: i32, month: u32) -> Option<(NaiveDate, NaiveDate)> {
    let start = first(year, month)?;
    Some((start, start.checked_add_months(Months::new(1))?))
}

fn count(word: &str) -> Option<u64> {
    Some(match word {
        "a" | "an" | "one" => 1, "two" | "couple" => 2, "three" | "few" => 3, "four" => 4, "five" => 5, "six" => 6,
        _ => word.parse().ok().filter(|n| (1..=400).contains(n))?,
    })
}

/// The date phrase in these words and the positions it used.
fn when(words: &[String], today: NaiveDate) -> Option<((NaiveDate, NaiveDate), Vec<usize>)> {
    let at = |i: usize| words.get(i).map(String::as_str).unwrap_or_default();
    let tomorrow = today.succ_opt()?;
    let week = today.checked_sub_days(Days::new(u64::from(today.weekday().num_days_from_monday())))?;
    for i in 0..words.len() {
        let exact = |value: &str| NaiveDate::parse_from_str(value, "%Y-%m-%d").ok();
        if let Some(day) = exact(at(i)) {
            return match exact(at(i + 1)).or_else(|| exact(at(i + 2))) {
                Some(end) if end >= day => Some(((day, end.succ_opt()?), vec![i, i + 1, i + 2])),
                _ => Some(((day, day.succ_opt()?), vec![i])),
            };
        }
        match (at(i), at(i + 1)) {
            ("today", _) => return Some(((today, tomorrow), vec![i])),
            ("yesterday", _) => return Some(((today.pred_opt()?, today), vec![i])),
            ("this", "week") => return Some(((week, tomorrow), vec![i, i + 1])),
            ("this", "month") => return Some(((first(today.year(), today.month())?, tomorrow), vec![i, i + 1])),
            ("this", "year") => return Some(((first(today.year(), 1)?, tomorrow), vec![i, i + 1])),
            // People use "last week" for the past seven days as often as for the calendar week.
            ("last" | "past", "week") => return Some(((week.checked_sub_days(Days::new(7))?, tomorrow), vec![i, i + 1])),
            ("last" | "past", "month") => {
                let start = first(today.year(), today.month())?.checked_sub_months(Months::new(1))?;
                return Some(((start, first(today.year(), today.month())?), vec![i, i + 1]));
            }
            ("last" | "past", "year") => return Some(((first(today.year() - 1, 1)?, first(today.year(), 1)?), vec![i, i + 1])),
            _ => {}
        }
        if let (Some(n), unit, "ago") = (count(at(i)), at(i + 1).trim_end_matches('s'), at(i + 2)) {
            let used = vec![i, i + 1, i + 2];
            match unit {
                "day" => { let day = today.checked_sub_days(Days::new(n))?; return Some(((day.pred_opt()?, day.succ_opt()?.succ_opt()?), used)); }
                "week" => { let day = today.checked_sub_days(Days::new(n * 7))?; return Some(((day.checked_sub_days(Days::new(4))?, day.checked_add_days(Days::new(5))?), used)); }
                "month" => { let day = today.checked_sub_months(Months::new(n as u32))?; return Some(((day.checked_sub_days(Days::new(20))?, day.checked_add_days(Days::new(20))?), used)); }
                "year" => { let y = today.year() - n as i32; return Some(((first(y, 1)?, first(y + 1, 1)?), used)); }
                _ => {}
            }
        }
        let season = match at(i) { "spring" => 3, "summer" => 6, "autumn" | "fall" => 9, "winter" => 12, _ => 0 };
        let previous = if i > 0 { at(i - 1) } else { "" };
        if season != 0 && (matches!(previous, "last" | "this" | "in") || year(at(i + 1)).is_some()) {
            let mut used = vec![i];
            let mut y = today.year();
            if let Some(named) = year(at(i + 1)) { y = named; used.push(i + 1); }
            else if first(y, season)?.checked_add_months(Months::new(if previous == "last" { 3 } else { 0 }))? > today { y -= 1; }
            let start = first(y, season)?;
            return Some(((start, start.checked_add_months(Months::new(3))?), used));
        }
        if let Some(m) = month(at(i)) {
            // "may" and "march" are also ordinary words; they need a date beside them.
            let ordinary = matches!(at(i), "may" | "march" | "mar" | "jun" | "sun");
            let mut used = vec![i];
            if let Some(y) = year(at(i + 1)) { used.push(i + 1); return month_span(y, m).map(|span| (span, used)); }
            if let Some(day) = at(i + 1).trim_end_matches(|c: char| c.is_ascii_alphabetic()).parse::<u32>().ok().filter(|d| (1..=31).contains(d)) {
                used.push(i + 1);
                let mut y = today.year();
                if let Some(named) = year(at(i + 2)) { y = named; used.push(i + 2); }
                else if NaiveDate::from_ymd_opt(y, m, day)? > today { y -= 1; }
                let day = NaiveDate::from_ymd_opt(y, m, day)?;
                return Some(((day, day.succ_opt()?), used));
            }
            if !ordinary || matches!(previous, "in" | "last" | "since" | "from" | "during") {
                let y = if first(today.year(), m)? > today { today.year() - 1 } else { today.year() };
                return month_span(y, m).map(|span| (span, used));
            }
        }
    }
    // A bare year is a hint about the content as often as the date, so it stays a word too.
    None
}

fn local_ms(day: NaiveDate) -> i64 {
    day.and_hms_opt(0, 0, 0).and_then(|time| Local.from_local_datetime(&time).earliest()).map_or(0, |time| time.timestamp_millis())
}

pub fn split_words(text: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut word = String::new();
    let characters: Vec<char> = text.chars().collect();
    for (i, &c) in characters.iter().enumerate() {
        let near_digit = |j: Option<usize>| j.and_then(|j| characters.get(j)).is_some_and(char::is_ascii_digit);
        if c.is_alphanumeric() || (c == '-' && word.len() >= 4 && near_digit(i.checked_sub(1)) && near_digit(Some(i + 1)) && year(&word[..4]).is_some()) {
            word.extend(c.to_lowercase());
        } else if !word.is_empty() && c != '\'' && c != '’' {
            words.push(std::mem::take(&mut word));
        }
    }
    if !word.is_empty() { words.push(word); }
    words
}

/// Understands `text`, given the names of the folders that exist.
pub fn parse(text: &str, folders: &[String], today: NaiveDate) -> Request {
    let words: Vec<String> = split_words(text).into_iter().take(64).collect();
    let mut request = Request::default();
    let mut used = vec![false; words.len()];
    if let Some(((from, to), positions)) = when(&words, today) {
        request.when = Some((local_ms(from), local_ms(to)));
        for position in positions { if let Some(slot) = used.get_mut(position) { *slot = true; } }
    }
    // "in downloads", "in my taxes folder": only a folder that is really there.
    let mut best: Option<(usize, usize, &String)> = None;
    for folder in folders {
        let name = split_words(folder);
        if name.is_empty() { continue; }
        for start in 0..words.len().saturating_sub(name.len() - 1) {
            let end = start + name.len();
            if words[start..end] != name[..] { continue; }
            let before = words[..start].iter().rev().find(|word| !matches!(word.as_str(), "my" | "the" | "our")).map(String::as_str);
            let named = words.get(end).is_some_and(|word| word == "folder");
            // "on my desktop" can mean the computer, so it needs "in", "from" or "folder".
            if (named || matches!(before, Some("in" | "from" | "inside" | "under"))) && best.is_none_or(|(_, length, _)| name.len() > length) {
                best = Some((start, name.len(), folder));
            }
        }
    }
    if let Some((start, length, folder)) = best {
        request.folder = Some(folder.clone());
        used[start..start + length].fill(true);
    }
    for (i, word) in words.iter().enumerate() {
        if used[i] { continue; }
        if let Some(kinds) = Kind::named(word) {
            // "word" is a kind only beside "document" or "file".
            if word == "word" && !words.get(i + 1).is_some_and(|next| matches!(next.as_str(), "document" | "doc" | "file")) { request.push(word, 1.0); continue; }
            request.picture |= kinds == [Kind::Picture];
            for kind in kinds { if !request.kinds.contains(kind) { request.kinds.push(*kind); } }
            request.push(word, 0.2);
        } else if !STOP.contains(&word.as_str()) {
            request.push(word, 1.0);
            for group in SYNONYMS.iter().filter(|group| group.contains(&word.as_str())) {
                for other in group.iter().filter(|other| **other != word) { request.push(other, 0.45); }
            }
        }
    }
    // "word document": the narrower kind wins.
    if words.windows(2).any(|pair| pair[0] == "word" && matches!(pair[1].as_str(), "document" | "doc" | "file")) { request.kinds = vec![Kind::Document]; }
    request
}

impl Request {
    fn push(&mut self, text: &str, weight: f64) {
        match self.terms.iter_mut().find(|term| term.text == text) {
            Some(term) => term.weight = term.weight.max(weight),
            None => self.terms.push(Term { text: text.into(), weight }),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn day(y: i32, m: u32, d: u32) -> NaiveDate { NaiveDate::from_ymd_opt(y, m, d).unwrap() }
    fn span(text: &str) -> Option<(NaiveDate, NaiveDate)> {
        let parsed = parse(text, &[], day(2026, 12, 24)).when?;
        let date = |ms| Local.timestamp_millis_opt(ms).unwrap().date_naive();
        Some((date(parsed.0), date(parsed.1)))
    }

    #[test]
    fn reads_the_dates_people_say() {
        assert_eq!(span("the pdf from yesterday"), Some((day(2026, 12, 23), day(2026, 12, 24))));
        assert_eq!(span("notes from march 2025"), Some((day(2025, 3, 1), day(2025, 4, 1))));
        assert_eq!(span("photos from last summer"), Some((day(2026, 6, 1), day(2026, 9, 1))));
        assert_eq!(span("the budget I made last year"), Some((day(2025, 1, 1), day(2026, 1, 1))));
        assert_eq!(span("scan from 3 days ago"), Some((day(2026, 12, 20), day(2026, 12, 23))));
        assert_eq!(span("anything between 2026-01-05 and 2026-01-09"), Some((day(2026, 1, 5), day(2026, 1, 10))));
        assert_eq!(span("receipt from july 4th"), Some((day(2026, 7, 4), day(2026, 7, 5))));
        assert_eq!(span("the march for climate flyer"), None);
        assert_eq!(span("a file that may help"), None);
    }

    #[test]
    fn a_folder_counts_only_when_it_exists_and_is_named_as_a_place() {
        let folders = vec!["Downloads".to_string(), "Tax Papers".to_string()];
        let today = day(2026, 12, 24);
        assert_eq!(parse("pdfs in my downloads", &folders, today).folder.as_deref(), Some("Downloads"));
        assert_eq!(parse("the w2 in the tax papers folder", &folders, today).folder.as_deref(), Some("Tax Papers"));
        assert_eq!(parse("list of downloads per month", &folders, today).folder, None);
        assert_eq!(parse("notes in my archive", &folders, today).folder, None);
    }

    #[test]
    fn keeps_the_words_that_matter_and_the_kind() {
        let request = parse("find that picture of a red canoe", &[], day(2026, 12, 24));
        assert!(request.picture);
        assert_eq!(request.kinds, [Kind::Picture]);
        let strong: Vec<_> = request.terms.iter().filter(|term| term.weight == 1.0).map(|term| term.text.as_str()).collect();
        assert_eq!(strong, ["red", "canoe"]);
        assert_eq!(parse("the word document about bees", &[], day(2026, 12, 24)).kinds, [Kind::Document]);
    }
}
