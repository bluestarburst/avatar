//! Reads words and small previews out of files. Files are untrusted, so the
//! desktop runs [`document`] and [`picture`] in a separate short-lived process.
use std::{fs::File, io::{Cursor, Read}, path::Path};

pub const TEXT_LIMIT: usize = 1024 * 1024;
/// Plain text above this is a log or a data dump, not something a person wrote.
const PLAIN_LIMIT: u64 = 2 * 1024 * 1024;
const DOCUMENT_LIMIT: u64 = 64 * 1024 * 1024;
const PICTURE_LIMIT: u64 = 80 * 1024 * 1024;

pub fn extension(path: &Path) -> String {
    path.extension().and_then(|ext| ext.to_str()).unwrap_or_default().to_lowercase()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Source { Plain, Document, None }

/// How this file's words can be read.
pub fn source(extension: &str) -> Source {
    match extension {
        "pdf" | "docx" | "xlsx" | "xlsm" | "pptx" | "odt" | "ods" | "odp" | "epub" => Source::Document,
        "txt" | "md" | "markdown" | "csv" | "tsv" | "html" | "htm" | "rtf" | "log" | "json" | "yaml" | "yml" | "toml" | "xml" | "ini" | "tex" | "srt" | "ics" | "eml"
        | "rs" | "py" | "js" | "ts" | "tsx" | "jsx" | "java" | "c" | "h" | "cpp" | "hpp" | "cs" | "go" | "rb" | "php" | "swift" | "kt" | "sh" | "ps1" | "sql" | "css" => Source::Plain,
        _ => Source::None,
    }
}

fn open(path: &Path, limit: u64) -> Result<File, String> {
    let file = File::open(path).map_err(|e| e.to_string())?;
    let metadata = file.metadata().map_err(|e| e.to_string())?;
    if !metadata.is_file() || metadata.len() > limit { return Err("Too large to read.".into()); }
    Ok(file)
}

fn cap(mut text: String) -> String {
    if text.len() > TEXT_LIMIT {
        let mut end = TEXT_LIMIT;
        while !text.is_char_boundary(end) { end -= 1; }
        text.truncate(end);
    }
    text
}

/// A plain text file's words, or nothing when it is not text after all.
pub fn plain(path: &Path) -> Result<String, String> {
    let mut bytes = Vec::new();
    open(path, PLAIN_LIMIT)?.take(PLAIN_LIMIT).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    let text = match bytes.get(..2) {
        Some([0xFF, 0xFE]) => utf16(&bytes[2..], u16::from_le_bytes),
        Some([0xFE, 0xFF]) => utf16(&bytes[2..], u16::from_be_bytes),
        _ if bytes.contains(&0) => return Err("Not a text file.".into()),
        _ => String::from_utf8_lossy(&bytes).into_owned(),
    };
    Ok(cap(match extension(path).as_str() {
        "html" | "htm" => markup(&text),
        "rtf" => rtf(&text),
        _ => text,
    }))
}

fn utf16(bytes: &[u8], join: fn([u8; 2]) -> u16) -> String {
    String::from_utf16_lossy(&bytes.chunks_exact(2).map(|pair| join([pair[0], pair[1]])).collect::<Vec<_>>())
}

fn markup(text: &str) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some(start) = rest.find('<') {
        out.push_str(&rest[..start]);
        out.push(' ');
        let lower = rest[start..].get(..8).unwrap_or_default().to_ascii_lowercase();
        let close = if lower.starts_with("<script") { "</script>" } else if lower.starts_with("<style") { "</style>" } else { ">" };
        // ASCII-lowercasing keeps byte offsets.
        let Some(end) = rest[start..].to_ascii_lowercase().find(close) else { return out; };
        rest = &rest[start + end + close.len()..];
        if out.len() > TEXT_LIMIT { return out; }
    }
    out.push_str(rest);
    out.replace("&nbsp;", " ").replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">")
}

fn rtf(text: &str) -> String {
    let mut out = String::new();
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\\' => {
                let mut word = String::new();
                while chars.peek().is_some_and(|c| c.is_ascii_alphanumeric() || *c == '-') { word.extend(chars.next()); }
                if chars.peek() == Some(&' ') { chars.next(); }
                if word.starts_with("par") || word.starts_with("line") || word.starts_with("tab") { out.push(' '); }
                if word.is_empty() { chars.next(); }
            }
            '{' | '}' | '\r' | '\n' => {}
            c => out.push(c),
        }
    }
    out
}

/// The words in a PDF, Office, OpenDocument or EPUB file.
pub fn document(path: &Path) -> Result<String, String> {
    let extension = extension(path);
    if extension == "pdf" {
        let mut bytes = Vec::new();
        open(path, DOCUMENT_LIMIT)?.read_to_end(&mut bytes).map_err(|e| e.to_string())?;
        return pdf_extract::extract_text_from_mem(&bytes).map(cap).map_err(|e| e.to_string());
    }
    let mut archive = zip::ZipArchive::new(open(path, DOCUMENT_LIMIT)?).map_err(|e| e.to_string())?;
    let wanted = |name: &str| match extension.as_str() {
        "docx" => matches!(name, "word/document.xml" | "word/footnotes.xml") || (name.starts_with("word/header") && name.ends_with(".xml")),
        "xlsx" | "xlsm" => matches!(name, "xl/sharedStrings.xml" | "xl/workbook.xml") || (name.starts_with("xl/worksheets/") && name.ends_with(".xml")),
        "pptx" => (name.starts_with("ppt/slides/") || name.starts_with("ppt/notesSlides/")) && name.ends_with(".xml"),
        "epub" => name.ends_with(".xhtml") || name.ends_with(".html"),
        _ => name == "content.xml",
    };
    let mut names: Vec<String> = archive.file_names().flatten().filter(|name| wanted(name)).map(|name| name.into_owned()).collect();
    names.sort_by_key(|name| (name.len(), name.clone()));
    let mut out = String::new();
    for name in names.into_iter().take(400) {
        if out.len() >= TEXT_LIMIT { break; }
        let Ok(entry) = archive.by_name(&name) else { continue; };
        // A packed file can unfold to any size; read only what is kept.
        let mut xml = Vec::new();
        entry.take(16 * 1024 * 1024).read_to_end(&mut xml).map_err(|e| e.to_string())?;
        xml_text(&xml, &extension, &mut out);
    }
    Ok(cap(out))
}

fn xml_text(xml: &[u8], extension: &str, out: &mut String) {
    use quick_xml::events::Event;
    let mut reader = quick_xml::Reader::from_reader(Cursor::new(xml));
    let mut buffer = Vec::new();
    // Spreadsheet cells hold shared-string numbers in <v>; those are not content.
    let sheet = extension.starts_with("xls");
    let mut shared_cell = false;
    loop {
        match reader.read_event_into(&mut buffer) {
            Ok(Event::Start(tag)) | Ok(Event::Empty(tag)) => {
                let name = tag.local_name();
                if sheet && name.as_ref() == "c" {
                    shared_cell = tag.attributes().flatten().any(|attribute| attribute.key.as_ref() == "t" && attribute.value.as_ref() == "s");
                } else if sheet && name.as_ref() == "sheet" {
                    for attribute in tag.attributes().flatten().filter(|attribute| attribute.key.as_ref() == "name") {
                        out.push_str(&attribute.value);
                        out.push(' ');
                    }
                }
            }
            Ok(Event::End(tag)) => match tag.local_name().as_ref() {
                "p" | "h" | "c" | "si" | "tr" | "table-cell" | "div" | "li" => { out.push(' '); shared_cell = false; }
                _ => {}
            },
            Ok(Event::Text(text)) if !shared_cell => out.push_str(&text),
            Ok(Event::GeneralRef(entity)) => out.push(match entity.as_ref() { "amp" => '&', "lt" => '<', "gt" => '>', "quot" => '"', "apos" => '\'', _ => ' ' }),
            Ok(Event::Eof) | Err(_) => return,
            _ => {}
        }
        if out.len() >= TEXT_LIMIT { return; }
        buffer.clear();
    }
}

/// When a photo was taken, from the photo itself.
pub fn taken(path: &Path) -> Option<i64> {
    use chrono::{Local, NaiveDateTime, TimeZone};
    let file = open(path, PICTURE_LIMIT).ok()?;
    let exif = exif::Reader::new().read_from_container(&mut std::io::BufReader::new(file)).ok()?;
    let field = exif.get_field(exif::Tag::DateTimeOriginal, exif::In::PRIMARY)?;
    let exif::Value::Ascii(values) = &field.value else { return None; };
    let time = NaiveDateTime::parse_from_str(std::str::from_utf8(values.first()?).ok()?.trim(), "%Y:%m:%d %H:%M:%S").ok()?;
    Local.from_local_datetime(&time).earliest().map(|time| time.timestamp_millis())
}

/// A small upright JPEG of a picture, at most `side` pixels wide or tall.
pub fn picture(path: &Path, side: u32) -> Result<Vec<u8>, String> {
    use image::ImageDecoder;
    let mut reader = image::ImageReader::new(std::io::BufReader::new(open(path, PICTURE_LIMIT)?)).with_guessed_format().map_err(|e| e.to_string())?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(20_000);
    limits.max_image_height = Some(20_000);
    limits.max_alloc = Some(512 * 1024 * 1024);
    reader.limits(limits);
    let mut decoder = reader.into_decoder().map_err(|e| e.to_string())?;
    let orientation = decoder.orientation().unwrap_or(image::metadata::Orientation::NoTransforms);
    let mut image = image::DynamicImage::from_decoder(decoder).map_err(|e| e.to_string())?;
    image.apply_orientation(orientation);
    let side = side.clamp(32, 2048);
    if image.width() > side || image.height() > side { image = image.thumbnail(side, side); }
    let mut bytes = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut bytes, 80).encode_image(&image.to_rgb8()).map_err(|e| e.to_string())?;
    Ok(bytes)
}

/// A picture of one colour, to check that a model can see.
pub fn plain_picture(colour: [u8; 3]) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    image::codecs::jpeg::JpegEncoder::new(&mut bytes).encode_image(&image::RgbImage::from_pixel(128, 128, image::Rgb(colour))).map_err(|e| e.to_string())?;
    Ok(bytes)
}
