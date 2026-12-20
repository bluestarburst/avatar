use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    time::Duration,
};
use tauri::Manager;

pub(crate) const SETTINGS_FILE: &str = "ollama-residency.json";
const IDLE_SECONDS: i64 = 600;
static UPDATE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ResidencyState {
    pub keep_model_ready: bool,
    pub pinned_model: Option<String>,
}

#[derive(Default, Deserialize, Serialize)]
struct Preference {
    enabled: bool,
    // Remember the model this app pinned so a switch or opt-out can release it
    // even after a restart. Hermes also uses this identity on inference calls.
    model: Option<String>,
}

pub(crate) fn settings_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let directory = match crate::hermes_backend::e2e_real_hermes_root() {
        Some(root) => root,
        None => app
            .path()
            .app_data_dir()
            .map_err(|error| error.to_string())?,
    };
    Ok(directory.join(SETTINGS_FILE))
}

pub(crate) fn idle_seconds() -> i64 {
    if cfg!(debug_assertions) {
        if let Some(seconds) = std::env::var("ASSISTANT_E2E_OLLAMA_IDLE_SECONDS")
            .ok()
            .and_then(|value| value.parse().ok())
            .filter(|value| (1..IDLE_SECONDS).contains(value))
        {
            return seconds;
        }
    }
    IDLE_SECONDS
}

fn read(path: &Path) -> Result<Preference, String> {
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|error| error.to_string()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Preference::default()),
        Err(error) => Err(error.to_string()),
    }
}

fn save(path: &Path, preference: &Preference) -> Result<(), String> {
    let directory = path
        .parent()
        .ok_or("Ollama settings directory is unavailable.")?;
    fs::create_dir_all(directory).map_err(|error| error.to_string())?;
    let mut temporary =
        tempfile::NamedTempFile::new_in(directory).map_err(|error| error.to_string())?;
    temporary
        .write_all(&serde_json::to_vec(preference).map_err(|error| error.to_string())?)
        .map_err(|error| error.to_string())?;
    temporary.persist(path).map_err(|error| error.to_string())?;
    Ok(())
}

pub(crate) fn state(app: &tauri::AppHandle) -> Result<ResidencyState, String> {
    let preference = read(&settings_path(app)?)?;
    Ok(ResidencyState {
        keep_model_ready: preference.enabled,
        pinned_model: preference.model,
    })
}

pub(crate) fn canonical_ollama_tag(model: &str) -> String {
    if model
        .rsplit('/')
        .next()
        .is_some_and(|name| name.contains(':'))
    {
        model.to_owned()
    } else {
        format!("{model}:latest")
    }
}

/// Clears `pinned_model` when it matches `tag`, preserving `keep_model_ready`.
pub(crate) async fn clear_pinned_model_at(path: &Path, tag: &str) -> Result<bool, String> {
    let _update = UPDATE.lock().await;
    let mut preference = read(path)?;
    let matches = preference.model.as_deref().is_some_and(|pinned| {
        pinned == tag || canonical_ollama_tag(pinned) == canonical_ollama_tag(tag)
    });
    if matches {
        preference.model = None;
        save(path, &preference)?;
        Ok(true)
    } else {
        Ok(false)
    }
}

pub(crate) async fn setting(app: &tauri::AppHandle, enabled: Option<bool>) -> Result<bool, String> {
    let path = settings_path(app)?;
    if let Some(enabled) = enabled {
        let _update = UPDATE.lock().await;
        let mut preference = read(&path)?;
        preference.enabled = enabled;
        save(&path, &preference)?;
        refresh(app.clone());
        Ok(enabled)
    } else {
        Ok(read(&path)?.enabled)
    }
}

pub(crate) fn refresh(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        if let Err(error) = reconcile(&app).await {
            eprintln!("[ollama] Could not apply model residency: {error}");
        }
    });
}

async fn reconcile(app: &tauri::AppHandle) -> Result<(), String> {
    let _update = UPDATE.lock().await;
    let path = settings_path(app)?;
    let mut preference = read(&path)?;
    if !preference.enabled && preference.model.is_none() {
        return Ok(());
    }
    let endpoint = crate::llm_backend::ollama_endpoint();
    if !crate::managed_ollama::local_endpoint(&endpoint)? {
        return Ok(());
    }
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(3))
        .timeout(Duration::from_secs(180))
        .build()
        .map_err(|error| error.to_string())?;
    let endpoint = endpoint.trim_end_matches('/');
    let next = if preference.enabled {
        let app = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            crate::hermes_backend::avatar_ollama_model(&app)
        })
        .await
        .map_err(|error| error.to_string())??
    } else {
        None
    };
    if let Some(previous) = preference
        .model
        .as_deref()
        .filter(|previous| Some(*previous) != next.as_deref())
    {
        let loaded: Value = client
            .get(format!("{endpoint}/api/ps"))
            .send()
            .await
            .and_then(reqwest::Response::error_for_status)
            .map_err(|error| error.to_string())?
            .json()
            .await
            .map_err(|error| error.to_string())?;
        let canonical = if previous
            .rsplit('/')
            .next()
            .is_some_and(|name| name.contains(':'))
        {
            previous.to_owned()
        } else {
            format!("{previous}:latest")
        };
        if let Some(model) = loaded["models"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|model| model["name"].as_str() == Some(&canonical))
        {
            generate(
                &client,
                endpoint,
                previous,
                model["context_length"].as_u64(),
                idle_seconds(),
            )
            .await?;
        }
    }
    if preference.model != next {
        preference.model = next;
        save(&path, &preference)?;
    }
    if let Some(model) = preference.model.as_deref() {
        crate::managed_ollama::ensure_serving(app).await?;
        let details: Value = client
            .post(format!("{endpoint}/api/show"))
            .json(&json!({"model": model}))
            .send()
            .await
            .and_then(reqwest::Response::error_for_status)
            .map_err(|error| error.to_string())?
            .json()
            .await
            .map_err(|error| error.to_string())?;
        let context = details["parameters"].as_str().and_then(context_parameter);
        generate(&client, endpoint, model, context, -1).await?;
    }
    Ok(())
}

pub(crate) fn context_parameter(parameters: &str) -> Option<u64> {
    parameters.lines().find_map(|line| {
        let mut fields = line.split_whitespace();
        if fields.next()? != "num_ctx" {
            return None;
        }
        fields.next()?.parse().ok().filter(|&value| value > 0)
    })
}

async fn generate(
    client: &reqwest::Client,
    endpoint: &str,
    model: &str,
    context: Option<u64>,
    keep_alive: i64,
) -> Result<(), String> {
    let mut body = json!({"model": model, "prompt": "", "stream": false, "keep_alive": keep_alive});
    if let Some(num_ctx) = context {
        body["options"] = json!({"num_ctx": num_ctx});
    }
    client
        .post(format!("{endpoint}/api/generate"))
        .json(&body)
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map(|_| ())
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    #[test]
    fn preference_defaults_off_and_persists_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join(SETTINGS_FILE);
        let initial = read(&file).unwrap();
        assert!(!initial.enabled);
        assert!(initial.model.is_none());

        save(&file, &Preference { enabled: true, model: Some("qwen3.5:4b".into()) }).unwrap();
        let loaded = read(&file).unwrap();
        assert!(loaded.enabled);
        assert_eq!(loaded.model.as_deref(), Some("qwen3.5:4b"));
    }

    #[test]
    fn parses_positive_num_ctx_from_ollama_parameters() {
        assert_eq!(context_parameter("temperature 0.7\nnum_ctx 65536\nstop \"x\"\n"), Some(65536));
        assert_eq!(context_parameter("num_ctx 0\n"), None);
        assert_eq!(context_parameter("num_ctx invalid\n"), None);
        assert_eq!(context_parameter("temperature 0.2\n"), None);
    }

    #[tokio::test]
    async fn generate_sends_empty_prompt_num_ctx_and_keep_alive() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let received = std::sync::Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
        let log = received.clone();
        let server = std::thread::spawn(move || {
            for _ in 0..2 {
                let (mut socket, _) = listener.accept().unwrap();
                let mut buf = vec![0u8; 4096];
                let n = socket.read(&mut buf).unwrap();
                let req = String::from_utf8_lossy(&buf[..n]);
                let body = req.split_once("\r\n\r\n").map(|(_, b)| b).unwrap_or("");
                log.lock().unwrap().push(serde_json::from_str(body).unwrap());
                let reply = r#"{"done":true}"#;
                let _ = write!(
                    socket,
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",
                    reply.len()
                );
            }
        });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        generate(&client, &endpoint, "avatar:qwen-64k", Some(65536), -1).await.unwrap();
        generate(&client, &endpoint, "avatar:qwen-64k", Some(65536), IDLE_SECONDS).await.unwrap();
        server.join().unwrap();

        let calls = received.lock().unwrap();
        assert_eq!(calls[0], json!({
            "model": "avatar:qwen-64k",
            "prompt": "",
            "stream": false,
            "keep_alive": -1,
            "options": {"num_ctx": 65536}
        }));
        assert_eq!(calls[1], json!({
            "model": "avatar:qwen-64k",
            "prompt": "",
            "stream": false,
            "keep_alive": 600,
            "options": {"num_ctx": 65536}
        }));
    }
}
