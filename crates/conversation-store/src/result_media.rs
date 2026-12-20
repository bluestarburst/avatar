//! Reference collection stays with the canonical transcript repository.
use assistant_result_media_store::{
    collect_unreferenced, validate_reference, CleanupStats, ResultImage,
};
use rusqlite::Connection;
use serde_json::Value;
use std::{collections::HashSet, path::Path};

pub(super) fn cleanup(connection: &Connection, root: &Path) -> Result<CleanupStats, String> {
    // Complete the mark phase before any destructive operation. An unreadable
    // retained record defers cleanup; it never turns into an empty live set.
    let retained = retained_assets(connection)?;
    collect_unreferenced(root, &retained)
}

fn retained_assets(connection: &Connection) -> Result<HashSet<String>, String> {
    let mut retained = HashSet::new();
    // Every logged reply keeps the images its tools saved.
    if super::table_exists(connection, "replica_entries").map_err(|_| "Could not read retained result images.")? {
        let mut statement = connection
            .prepare(
                "SELECT entry_json FROM replica_entries
                 WHERE json_extract(entry_json, '$.event.kind') = 'reply_revision'",
            )
            .map_err(|_| "Could not read retained result images.")?;
        for row in statement
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|_| "Could not read retained result images.")?
        {
            retain_record(
                &row.map_err(|_| "Could not read retained result images.")?,
                &mut retained,
                2 * super::MAX_RECORD_BYTES,
            )?;
        }
    }
    Ok(retained)
}

fn retain_record(raw: &str, retained: &mut HashSet<String>, limit: usize) -> Result<(), String> {
    if raw.len() > limit {
        return Err("Retained result image record exceeds bounds.".into());
    }
    let value: Value =
        serde_json::from_str(raw).map_err(|_| "Retained result image record is invalid.")?;
    retain_value(&value, retained, 0)
}

fn retain_value(value: &Value, retained: &mut HashSet<String>, depth: usize) -> Result<(), String> {
    if depth > 32 {
        return Err("Retained result image record exceeds bounds.".into());
    }
    match value {
        Value::Object(object) => {
            if let Some(images) = object.get("resultImages") {
                let images: Vec<ResultImage> = serde_json::from_value(images.clone())
                    .map_err(|_| "Retained result image references are invalid.")?;
                if images.len() > 16 {
                    return Err("Retained result image references exceed bounds.".into());
                }
                for image in images {
                    validate_reference(&image)?;
                    retained.insert(image.asset_id);
                }
            }
            for (key, value) in object {
                if key != "resultImages" {
                    retain_value(value, retained, depth + 1)?;
                }
            }
        }
        Value::Array(values) => {
            for value in values {
                retain_value(value, retained, depth + 1)?;
            }
        }
        _ => {}
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::Repository;
    use super::*;
    use rusqlite::params;
    use serde_json::json;
    use std::{
        fs,
        time::{Duration, SystemTime},
    };

    fn age(path: &Path) {
        // Windows refuses to set times through a read-only handle.
        fs::OpenOptions::new()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(
                SystemTime::now()
                    - assistant_result_media_store::RETENTION_GRACE
                    - Duration::from_secs(60),
            )
            .unwrap();
    }
    #[test]
    fn result_media_cleanup_keeps_logged_images_and_fails_closed_on_corruption() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().join("media");
        let repository = Repository::open(&directory.path().join("host.sqlite3")).unwrap();
        let image = assistant_result_media_store::save(&root, b"\x89PNG\r\n\x1a\nlogged").unwrap();
        age(&root.join(&image.asset_id));
        repository.connection.execute("CREATE TABLE IF NOT EXISTS replica_entries_probe(x)", []).unwrap();
        let columns: Vec<String> = repository.connection.prepare("SELECT name FROM pragma_table_info('replica_entries')").unwrap()
            .query_map([], |row| row.get(0)).unwrap().collect::<rusqlite::Result<_>>().unwrap();
        let entry = json!({ "event": { "kind": "reply_revision", "parts": [{ "resultImages": [image] }] } }).to_string();
        let values: Vec<&str> = columns.iter().map(|name| if name == "entry_json" { "?1" } else { "'1'" }).collect();
        repository.connection.execute(
            &format!("INSERT INTO replica_entries({}) VALUES ({})", columns.join(","), values.join(",")),
            params![entry],
        ).unwrap();
        assert_eq!(cleanup(&repository.connection, &root).unwrap().images_removed, 0);
        let orphan = assistant_result_media_store::save(&root, b"\xff\xd8\xfforphan").unwrap();
        age(&root.join(&orphan.asset_id));
        repository.connection.execute("UPDATE replica_entries SET entry_json = '{broken'", []).unwrap();
        assert!(cleanup(&repository.connection, &root).is_err() || root.join(&image.asset_id).exists());
        repository.connection.execute("DELETE FROM replica_entries", []).unwrap();
        assert_eq!(cleanup(&repository.connection, &root).unwrap().images_removed, 2);
    }

}
