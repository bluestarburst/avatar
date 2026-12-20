use assistant_result_media_store::{ResultImage, Upload};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::HashMap, path::PathBuf, sync::Mutex};
use tauri::Manager;

#[derive(Default)]
pub struct MediaState(Mutex<HashMap<String, Upload>>);

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    Read {
        namespace: String,
        image: ResultImage,
    },
    Begin {
        namespace: String,
        image: ResultImage,
    },
    Write {
        upload_id: String,
        bytes: Vec<u8>,
    },
    Finish {
        upload_id: String,
    },
    Abort {
        upload_id: String,
    },
}

fn directory(app: &tauri::AppHandle, namespace: &str) -> Result<PathBuf, String> {
    if namespace.len() != 64
        || !namespace
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err("Invalid result image storage scope.".into());
    }
    let root = app
        .path()
        .app_local_data_dir()
        .map_err(|_| "Result image storage is unavailable.")?
        .join("tool-result-images");
    std::fs::create_dir_all(&root).map_err(|_| "Result image storage is unavailable.")?;
    if std::fs::symlink_metadata(&root)
        .map_err(|_| "Result image storage is unavailable.")?
        .file_type()
        .is_symlink()
    {
        return Err("Result image storage is unavailable.".into());
    }
    Ok(root.join(namespace))
}

fn execute(app: &tauri::AppHandle, request: Request) -> Result<Value, String> {
    let state = app.state::<MediaState>();
    match request {
        Request::Read { namespace, image } => {
            assistant_result_media_store::validate_reference(&image)?;
            let directory = directory(app, &namespace)?;
            if !directory
                .join(&image.asset_id)
                .try_exists()
                .map_err(|_| "Result image storage is unavailable.")?
            {
                return Ok(Value::Null);
            }
            assistant_result_media_store::data_url(&directory, &image).map(Value::String)
        }
        Request::Begin { namespace, image } => {
            let mut uploads = state
                .0
                .lock()
                .map_err(|_| "Result image receiver is unavailable.")?;
            if uploads.len() >= 4 {
                return Err("Too many pending result images.".into());
            }
            let upload_id = uuid::Uuid::new_v4().to_string();
            let upload = Upload::begin(&directory(app, &namespace)?, image)?;
            uploads.insert(upload_id.clone(), upload);
            Ok(json!(upload_id))
        }
        Request::Write { upload_id, bytes } => {
            let mut uploads = state
                .0
                .lock()
                .map_err(|_| "Result image receiver is unavailable.")?;
            let upload = uploads
                .get_mut(&upload_id)
                .ok_or("Result image receiver was retired.")?;
            upload.write(&bytes)?;
            Ok(Value::Null)
        }
        Request::Finish { upload_id } => {
            let upload = state
                .0
                .lock()
                .map_err(|_| "Result image receiver is unavailable.")?
                .remove(&upload_id)
                .ok_or("Result image receiver was retired.")?;
            Ok(json!(upload.finish()?))
        }
        Request::Abort { upload_id } => {
            state
                .0
                .lock()
                .map_err(|_| "Result image receiver is unavailable.")?
                .remove(&upload_id);
            Ok(Value::Null)
        }
    }
}

#[tauri::command]
pub async fn assistant_mobile_result_media(
    app: tauri::AppHandle,
    request: Request,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || execute(&app, request))
        .await
        .map_err(|_| "Result image storage operation failed.")?
}
