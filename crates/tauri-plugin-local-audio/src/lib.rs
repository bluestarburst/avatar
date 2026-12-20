use tauri::{
    plugin::{Builder, TauriPlugin},
    Manager, Runtime,
};

mod commands;
#[cfg(desktop)]
mod desktop;
mod error;
#[cfg(mobile)]
mod mobile;
mod models;

#[cfg(desktop)]
use desktop::LocalAudio;
pub use error::{Error, Result};
#[cfg(mobile)]
use mobile::LocalAudio;
pub use models::*;

pub trait LocalAudioExt<R: Runtime> {
    fn local_audio(&self) -> &LocalAudio<R>;
}

impl<R: Runtime, T: Manager<R>> LocalAudioExt<R> for T {
    fn local_audio(&self) -> &LocalAudio<R> {
        self.state::<LocalAudio<R>>().inner()
    }
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("local-audio")
        .invoke_handler(tauri::generate_handler![
            commands::start_capture,
            commands::stop_capture,
            commands::cancel_capture,
            commands::call_control,
            commands::prepare_playback
        ])
        .setup(|app, api| {
            #[cfg(mobile)]
            let local_audio = mobile::init(app, api)?;
            #[cfg(desktop)]
            let local_audio = desktop::init(app, api)?;
            app.manage(local_audio);
            Ok(())
        })
        .build()
}
