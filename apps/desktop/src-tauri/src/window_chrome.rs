// Same AppKit traffic-light guard used by Notebook. Only opaque desktop host
// windows receive chrome; transparent avatar surfaces retain their own owner.
pub fn configure(mut context: tauri::Context<tauri::Wry>) -> tauri::Context<tauri::Wry> {
    for window in &mut context.config_mut().app.windows {
        if window.label != "main" || window.transparent { continue; }
        window.decorations = false;
        #[cfg(target_os = "macos")]
        {
            window.decorations = true;
            window.title_bar_style = tauri::utils::TitleBarStyle::Overlay;
            window.hidden_title = true;
            window.traffic_light_position = Some(tauri::utils::config::LogicalPosition { x: 12.0, y: 21.0 });
        }
    }
    context
}

pub fn install(_app: &tauri::App) -> tauri::Result<()> {
    #[cfg(target_os = "macos")]
    {
        use std::ffi::c_void;
        use tauri::Manager;
        extern "C" { fn assistant_install_traffic_light_guard(window: *mut c_void); }
        if _app.config().app.windows.iter().any(|window| window.label == "main" && !window.transparent) {
            if let Some(window) = _app.get_webview_window("main") {
                unsafe { assistant_install_traffic_light_guard(window.ns_window()?); }
            }
        }
    }
    Ok(())
}
