//! Makes the test folders. Every file is invented here.
use chrono::{Days, Local, NaiveDate, TimeZone};
use std::{fs::{self, File}, io::Write, path::{Path, PathBuf}, time::{Duration, UNIX_EPOCH}};

pub fn today() -> NaiveDate { Local::now().date_naive() }
pub fn ago(days: u64) -> NaiveDate { today().checked_sub_days(Days::new(days)).unwrap() }

pub fn stamp(path: &Path, day: NaiveDate) {
    let ms = Local.from_local_datetime(&day.and_hms_opt(12, 0, 0).unwrap()).unwrap().timestamp_millis() as u64;
    let time = UNIX_EPOCH + Duration::from_millis(ms);
    #[allow(unused_mut)]
    let mut times = fs::FileTimes::new().set_modified(time).set_accessed(time);
    #[cfg(windows)]
    { use std::os::windows::fs::FileTimesExt; times = times.set_created(time); }
    #[cfg(target_os = "macos")]
    { use std::os::macos::fs::FileTimesExt; times = times.set_created(time); }
    File::options().write(true).open(path).unwrap().set_times(times).unwrap();
}

fn place(root: &Path, relative: &str) -> PathBuf {
    let path = root.join(relative);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    path
}

fn escape(text: &str) -> String { text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;") }

fn packed(path: &Path, entries: &[(&str, String)]) {
    let mut zip = zip::ZipWriter::new(File::create(path).unwrap());
    for (name, content) in entries {
        zip.start_file(*name, zip::write::SimpleFileOptions::default()).unwrap();
        zip.write_all(content.as_bytes()).unwrap();
    }
    zip.finish().unwrap();
}

fn pdf(text: &str) -> Vec<u8> {
    let lines: String = text.as_bytes().chunks(80).map(|line| format!("({}) Tj T* ", String::from_utf8_lossy(line).replace('\\', "").replace('(', "\\(").replace(')', "\\)"))).collect();
    let stream = format!("BT /F1 12 Tf 14 TL 50 750 Td {lines}ET");
    let objects = [
        "<< /Type /Catalog /Pages 2 0 R >>".to_string(),
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".into(),
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>".into(),
        format!("<< /Length {} >>\nstream\n{stream}\nendstream", stream.len()),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>".into(),
    ];
    let mut out = b"%PDF-1.4\n".to_vec();
    let mut offsets = Vec::new();
    for (i, object) in objects.iter().enumerate() {
        offsets.push(out.len());
        out.extend(format!("{} 0 obj\n{object}\nendobj\n", i + 1).bytes());
    }
    let start = out.len();
    out.extend(format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1).bytes());
    for offset in offsets { out.extend(format!("{offset:010} 00000 n \n").bytes()); }
    out.extend(format!("trailer << /Size {} /Root 1 0 R >>\nstartxref\n{start}\n%%EOF", objects.len() + 1).bytes());
    out
}

/// Writes one file of the kind its name says, holding `text`.
pub fn write(root: &Path, relative: &str, text: &str, day: NaiveDate) -> PathBuf {
    let path = place(root, relative);
    let p = escape(text);
    match relative.rsplit('.').next().unwrap() {
        "pdf" => fs::write(&path, pdf(text)).unwrap(),
        "docx" => packed(&path, &[("word/document.xml", format!("<w:document xmlns:w=\"w\"><w:body><w:p><w:r><w:t>{p}</w:t></w:r></w:p></w:body></w:document>"))]),
        "pptx" => packed(&path, &[("ppt/slides/slide1.xml", format!("<p:sld xmlns:p=\"p\" xmlns:a=\"a\"><a:p><a:r><a:t>{p}</a:t></a:r></a:p></p:sld>"))]),
        "xlsx" => packed(&path, &[
            ("xl/workbook.xml", "<workbook><sheets><sheet name=\"Sheet1\"/></sheets></workbook>".into()),
            ("xl/sharedStrings.xml", format!("<sst><si><t>{p}</t></si></sst>")),
            ("xl/worksheets/sheet1.xml", "<worksheet><sheetData><row><c t=\"s\"><v>0</v></c><c><v>1250</v></c></row></sheetData></worksheet>".into()),
        ]),
        "odt" => packed(&path, &[("content.xml", format!("<o:doc xmlns:o=\"o\" xmlns:t=\"t\"><t:p>{p}</t:p></o:doc>"))]),
        "jpg" | "png" => image::DynamicImage::new_rgb8(64, 48).save(&path).unwrap(),
        _ => fs::write(&path, text).unwrap(),
    }
    stamp(&path, day);
    path
}
