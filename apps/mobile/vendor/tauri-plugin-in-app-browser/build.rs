const COMMANDS: &[&str] = &[
  "open_safari",
  "open_auth_session",
  "close_safari",
  "open_chrome",
];

fn main() {
  tauri_plugin::Builder::new(COMMANDS)
    .android_path("android")
    .ios_path("ios")
    .build();
}
