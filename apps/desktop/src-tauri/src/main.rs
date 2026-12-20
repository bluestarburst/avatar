// No console window on Windows; child processes use crate::hidden_process.
#![windows_subsystem = "windows"]

// A plain Cargo release otherwise starts a WebView that requires Vite on localhost.
#[cfg(all(windows, not(debug_assertions), not(test)))]
const _: () = assert!(
    !tauri::is_dev(),
    "Avatar's Windows release requires the bundled frontend. Run `pnpm tauri build --no-bundle` from apps/desktop."
);

fn main() {
    assistant_desktop::run();
}
