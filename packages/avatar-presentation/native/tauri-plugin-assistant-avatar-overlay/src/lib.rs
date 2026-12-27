//! Native Avatar presentation. No agent loop, OS input or tool execution owner.
mod tray;
mod window_target;
mod guidance_execution;
mod guidance_goal;
// Windows port: `placement` holds the platform-neutral placement rules (tested
// everywhere), `win32` observes and drives the avatar window.
#[cfg(any(windows, test))]
mod placement;
#[cfg(windows)]
mod win32;
#[cfg(windows)]
mod window_layout;
pub use guidance_execution::GuidanceExecution;
use window_target::caller_label;
use serde::{Deserialize, Serialize};
use std::sync::{Arc, Mutex};
use tauri::{Manager, WebviewWindow, Wry};

/// macOS keeps the retained NSPanel controller handle; Windows keeps its Win32 owner.
#[derive(Default, Clone)]
struct OverlayState(Arc<Mutex<Option<usize>>>, #[cfg(windows)] win32::Slot);
#[derive(Default, Clone)]
struct GuidanceExecutionState(Arc<Mutex<guidance_execution::GuidanceExecutions>>);
#[derive(Default)]
struct DesktopControlCalls(tokio::sync::Mutex<()>);
#[derive(Default)]
struct GuidanceGoalSelection(tokio::sync::Mutex<guidance_goal::GoalSelection>);

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DesktopControlReceipt {
    schema_version: u8,
    supported: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    holder: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    owned: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    epoch: Option<u64>,
}

/// Native product composition supplies the existing Hermes cancellation owner.
/// This hook stops work only; it cannot inject input or grant tool permissions.
pub struct GuidanceControlHost {
    pub stop: fn(&tauri::AppHandle<Wry>, GuidanceExecution) -> Result<(), String>,
    pub desktop: fn(&tauri::AppHandle<Wry>, &str) -> Result<serde_json::Value, String>,
    pub bind_goal: fn(&tauri::AppHandle<Wry>, GuidanceExecution) -> Result<(String, String), String>,
    pub goal: fn(&tauri::AppHandle<Wry>, &str, &str, &str) -> Result<serde_json::Value, String>,
}

/// Called only by the native Hermes execution owner, never by public events or
/// frontend IPC. Preserve ordered admission/retirement on AppKit's main thread.
pub fn record_guidance_execution(app: &tauri::AppHandle<Wry>, event: GuidanceExecution) -> Result<(), String> {
    let state = app.try_state::<GuidanceExecutionState>().ok_or("Native guidance owner is unavailable.")?.inner().clone();
    let overlay = app.try_state::<OverlayState>().ok_or("Avatar native owner is unavailable.")?.inner().clone();
    app.run_on_main_thread(move || {
        let Ok(mut state) = state.0.lock() else { return; };
        if !state.observe(&event) { return; }
        #[cfg(not(target_os = "macos"))]
        let _ = overlay;
        #[cfg(target_os = "macos")]
        if let Ok(handle) = overlay.0.lock() {
            if let Some(handle) = *handle { notify_guidance_execution(handle, &event); }
        }
    }).map_err(|error| error.to_string())
}
#[cfg(target_os = "macos")]
fn notify_guidance_execution(handle: usize, event: &GuidanceExecution) {
    if let Ok(json) = serde_json::to_string(event) {
        if let Ok(json) = std::ffi::CString::new(json) {
            unsafe { ffi::assistant_avatar_overlay_guidance_execution(handle as *mut _, json.as_ptr()); }
        }
    }
}
#[derive(Serialize)]
struct Support {
    supported: bool,
    nonactivating: bool,
    reason: Option<String>,
    /// Native pointer ownership (Windows): the plugin observes presses and moves the
    /// window itself, so the page must not also drag it. macOS consumes the events instead.
    #[serde(rename = "nativeDrag", skip_serializing_if = "std::ops::Not::not")]
    native_drag: bool,
}
#[derive(Deserialize, Serialize)]
struct Region {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}
#[derive(Deserialize)]
struct Viewport {
    width: f64,
    height: f64,
}
fn caller(window: &WebviewWindow) -> Result<(), String> {
    caller_label(window.label())
}
fn validate_regions(regions: &[Region], viewport: &Viewport) -> Result<(), String> {
    if ![viewport.width, viewport.height]
        .iter()
        .all(|x| x.is_finite() && *x > 0. && *x <= 16384.)
        || regions.len() > 32
    {
        return Err("Invalid viewport or region count.".into());
    }
    if !regions.iter().all(|r| {
        [r.x, r.y, r.width, r.height].iter().all(|x| x.is_finite())
            && r.x >= 0.
            && r.y >= 0.
            && r.width > 0.
            && r.height > 0.
            && r.x + r.width <= viewport.width
            && r.y + r.height <= viewport.height
    }) {
        return Err("Invalid hit region.".into());
    }
    Ok(())
}
async fn on_main<T: Send + 'static>(
    window: WebviewWindow,
    job: impl FnOnce(WebviewWindow) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let target = window.clone();
    window
        .run_on_main_thread(move || {
            let _ = tx.send(job(target));
        })
        .map_err(|e| e.to_string())?;
    rx.await
        .map_err(|_| "Native main-thread operation ended.".to_string())?
}
#[cfg(target_os = "macos")]
mod ffi {
    use std::ffi::{c_char, c_void};
    extern "C" {
        pub fn assistant_avatar_overlay_attach(window: *mut c_void) -> *mut c_void;
        pub fn assistant_avatar_overlay_dispose(handle: *mut c_void);
        pub fn assistant_avatar_overlay_resize(handle: *mut c_void, width: f64, height: f64) -> bool;
        pub fn assistant_avatar_overlay_set_visible(handle: *mut c_void, visible: bool) -> bool;
        pub fn assistant_avatar_overlay_is_visible(handle: *mut c_void) -> bool;
        pub fn assistant_avatar_overlay_geometry(handle:*mut c_void,json:*const c_char)->i32;
        pub fn assistant_avatar_overlay_cursor(handle:*mut c_void,x:*mut f64,y:*mut f64)->bool;
        pub fn assistant_avatar_overlay_support_bounds(handle:*mut c_void,x:*mut f64,y:*mut f64,width:*mut f64,height:*mut f64)->bool;
        pub fn assistant_avatar_overlay_placement_targets(handle:*mut c_void,output:*mut c_char,capacity:i32)->i32;
        pub fn assistant_avatar_overlay_guidance_placement(handle:*mut c_void,request:*const c_char,output:*mut c_char,capacity:i32)->i32;
        pub fn assistant_avatar_overlay_guidance_execution(handle:*mut c_void,request:*const c_char)->bool;
        pub fn assistant_avatar_window_action(handle:*mut c_void,request:*const c_char,output:*mut c_char,capacity:i32)->i32;
        pub fn assistant_avatar_overlay_guidance_element(handle:*mut c_void,request:*const c_char,output:*mut c_char,capacity:i32)->i32;
        pub fn assistant_avatar_overlay_guidance_state(handle:*mut c_void,output:*mut c_char,capacity:i32)->i32;
        pub fn assistant_avatar_overlay_guidance_human_control(handle:*mut c_void,held:bool)->bool;
        pub fn assistant_avatar_overlay_visible_bounds(handle:*mut c_void,x:*mut f64,y:*mut f64,width:*mut f64,height:*mut f64)->bool;
        pub fn assistant_avatar_overlay_space_transitions(handle:*mut c_void)->u32;
        pub fn assistant_avatar_overlay_clicks(handle:*mut c_void)->u32;
        pub fn assistant_avatar_overlay_double_clicks(handle:*mut c_void)->u32;
        pub fn assistant_avatar_overlay_single_clicks(handle:*mut c_void)->u32;
        pub fn assistant_avatar_overlay_panel_position(handle:*mut c_void,x:*mut f64,y:*mut f64)->bool;
        pub fn assistant_avatar_overlay_context_click(handle:*mut c_void,x:*mut f64,y:*mut f64)->u32;
        pub fn assistant_avatar_overlay_pointer_click(handle:*mut c_void,x:*mut f64,y:*mut f64)->u32;
        pub fn assistant_avatar_overlay_debug(handle:*mut c_void,enabled:bool);
        pub fn assistant_avatar_overlay_mode(handle:*mut c_void,mode:i32)->bool;
        pub fn assistant_avatar_overlay_move_by(handle: *mut c_void, x: f64, y: f64) -> bool;
        pub fn assistant_avatar_overlay_set_regions(
            handle: *mut c_void,
            json: *const c_char,
            width: f64,
            height: f64,
        ) -> bool;
    }
}

/// Native presentation provider boundary. These are deliberately not WebView
/// commands: the qualified local MCP/Fabric provider must own their admission.
pub async fn inspect_guidance_targets(app: &tauri::AppHandle<Wry>) -> Result<serde_json::Value, String> {
    guidance_native_request(app, GuidanceRequest::Targets).await
}
pub async fn request_guidance_placement(app: &tauri::AppHandle<Wry>, request: serde_json::Value) -> Result<serde_json::Value, String> {
    let json = serde_json::to_string(&request).map_err(|e| e.to_string())?;
    if json.len() > 4096 { return Err("Guidance command exceeds 4 KiB.".into()); }
    guidance_native_request(app, GuidanceRequest::Placement(json)).await
}
pub async fn inspect_guidance_element(app: &tauri::AppHandle<Wry>, selector: serde_json::Value) -> Result<serde_json::Value, String> {
    let json = serde_json::to_string(&selector).map_err(|e| e.to_string())?;
    if json.len() > 4096 { return Err("Guidance selector exceeds 4 KiB.".into()); }
    guidance_native_request(app, GuidanceRequest::Element(json)).await
}
enum GuidanceRequest { Targets, Placement(String), Element(String) }
async fn guidance_native_request(app: &tauri::AppHandle<Wry>, request: GuidanceRequest) -> Result<serde_json::Value, String> {
    guidance_native_request_owned(app, request, None).await
}
/// Fabric's authenticated native endpoint calls this boundary. Revalidate the
/// actual operational lease on the main thread immediately before geometry,
/// rather than trusting model-supplied run/device/profile fields.
pub async fn request_guidance_from_execution(app: &tauri::AppHandle<Wry>, execution: GuidanceExecution,
    tool: &str, mut arguments: serde_json::Value) -> Result<serde_json::Value,String> {
    let object=arguments.as_object_mut().ok_or("Invalid presentation arguments.")?;
    let request=match tool {
        "avatar.inspect_placement" if object.is_empty()=>GuidanceRequest::Targets,
        "avatar.inspect_element" if object.len()==4 && ["windowID","pid","role","label"].iter().all(|key|object.contains_key(*key))=>
            GuidanceRequest::Element(serde_json::to_string(&arguments).map_err(|_|"Invalid target selector.")?),
        "avatar.present" if !object.contains_key("runID") && !object.contains_key("deviceID")=>{
            object.insert("runID".into(),serde_json::json!(execution.run_id));
            object.insert("deviceID".into(),serde_json::json!(execution.device_id));
            GuidanceRequest::Placement(serde_json::to_string(&arguments).map_err(|_|"Invalid presentation command.")?)
        },
        _=>return Err("Unsupported presentation arguments.".into()),
    };
    let size=match &request {GuidanceRequest::Targets=>0,GuidanceRequest::Placement(json)|GuidanceRequest::Element(json)=>json.len()};
    if size>4096{return Err("Presentation arguments exceed 4 KiB.".into());}
    guidance_native_request_owned(app, request, Some(execution)).await
}
async fn guidance_native_request_owned(app: &tauri::AppHandle<Wry>, request: GuidanceRequest, execution: Option<GuidanceExecution>) -> Result<serde_json::Value, String> {
    // Screen semantics, like screenshots, must stop while the person may be
    // entering credentials. Read the real Hermes lease before native AX access.
    let control = project_desktop_control(app, "read").await?;
    if !control.supported { return Err("Desktop control is unsupported by the managed Hermes release.".into()); }
    if control.holder.as_deref() == Some("human") { return Err("human_has_control: Hand back desktop control before observing or presenting targets.".into()); }
    let window = app.get_webview_window(window_target::AVATAR_WINDOW_LABEL).ok_or("Avatar presentation is unavailable.")?;
    let state = app.try_state::<OverlayState>().ok_or("Avatar native owner is unavailable.")?.inner().clone();
    let executions=app.try_state::<GuidanceExecutionState>().ok_or("Native guidance owner is unavailable.")?.inner().clone();
    on_main(window, move |_| {
        #[cfg(target_os = "macos")] {
            if let Some(execution)=execution.as_ref() {
                if !executions.0.lock().map_err(|_|"Guidance ownership unavailable.")?.admit_presentation(execution) {
                    return Err("Presentation is busy or its native execution lease is unavailable.".into());
                }
            }
            let handle = state.0.lock().map_err(|_| "Overlay ownership lock failed.")?.ok_or("Overlay is not attached.")?;
            let mut output = vec![0_i8; 65536];
            let size = match request {
                GuidanceRequest::Targets => unsafe { ffi::assistant_avatar_overlay_placement_targets(handle as *mut _, output.as_mut_ptr(), output.len() as i32) },
                GuidanceRequest::Placement(json) => {
                    let request = std::ffi::CString::new(json).map_err(|e| e.to_string())?;
                    unsafe { ffi::assistant_avatar_overlay_guidance_placement(handle as *mut _, request.as_ptr(), output.as_mut_ptr(), output.len() as i32) }
                },
                GuidanceRequest::Element(json) => {
                    let request = std::ffi::CString::new(json).map_err(|e| e.to_string())?;
                    unsafe { ffi::assistant_avatar_overlay_guidance_element(handle as *mut _, request.as_ptr(), output.as_mut_ptr(), output.len() as i32) }
                },
            };
            if size < 0 || size as usize >= output.len() { return Err("Native guidance contract rejected the payload or output size.".into()); }
            let bytes: Vec<u8> = output[..size as usize].iter().map(|value| *value as u8).collect();
            serde_json::from_slice(&bytes).map_err(|e| format!("Decode native guidance response: {e}"))
        }
        #[cfg(not(target_os = "macos"))] { let _ = (state, request, execution, executions); Err("Native guidance is unsupported on this platform.".into()) }
    }).await
}
#[tauri::command]
async fn attach(
    window: WebviewWindow,
    state: tauri::State<'_, OverlayState>,
    executions: tauri::State<'_, GuidanceExecutionState>,
) -> Result<Support, String> {
    caller(&window)?;
    let state = state.inner().clone();
    let executions = executions.inner().clone();
    on_main(window,move |window| {
        let _=tauri::Emitter::emit_to(window.app_handle(),window_target::AVATAR_WINDOW_LABEL,"avatar-visibility",is_shown(window.app_handle()));
        #[cfg(target_os="macos")] {
            let active: Vec<_> = executions.0.lock().map_err(|_| "Guidance ownership lock failed.")?.current().cloned().collect();
            let mut owned=state.0.lock().map_err(|_|"Overlay ownership lock failed.")?;
            if owned.is_none() {
                let pointer=window.ns_window().map_err(|e|e.to_string())?;
                let handle=unsafe{ffi::assistant_avatar_overlay_attach(pointer)};
                if !handle.is_null(){
                    *owned=Some(handle as usize);
                    for event in &active { notify_guidance_execution(handle as usize, event); }
                }
            }
            if let Some(handle)=*owned {
                let visible=tray::shown(&window.app_handle().state::<tray::TrayState>());
                unsafe{ffi::assistant_avatar_overlay_set_visible(handle as *mut _,visible)};
                let debug=window.app_handle().state::<tray::TrayState>().debug.load(std::sync::atomic::Ordering::SeqCst);
                unsafe{ffi::assistant_avatar_overlay_debug(handle as *mut _,debug)};
            }
            let supported=owned.is_some();
            Ok(Support{supported,nonactivating:supported,reason:if supported{None}else{Some("Panel attachment failed; retain the ordinary window for manual positioning.".into())},native_drag:false})
        }
        #[cfg(target_os="windows")] {
            let _=executions;
            Ok(match win32::attach(&window,&state.1){
                Ok(_)=>Support{supported:true,nonactivating:false,reason:None,native_drag:true},
                Err(_)=>Support{supported:false,nonactivating:false,reason:Some("Window attachment failed; retain the ordinary window for manual positioning.".into()),native_drag:false},
            })
        }
        #[cfg(not(any(target_os="macos",target_os="windows")))] {let _=(state,window);Ok(Support{supported:false,nonactivating:false,reason:Some("macOS overlay unavailable; use the ordinary window.".into()),native_drag:false})}
    }).await
}
#[tauri::command]
async fn resize(window: WebviewWindow, state: tauri::State<'_, OverlayState>, viewport: Viewport) -> Result<(), String> {
    caller(&window)?;
    validate_regions(&[], &viewport)?;
    let state=state.inner().clone();
    on_main(window, move |_| {
        #[cfg(target_os="macos")] {
            let owned=state.0.lock().map_err(|_|"Overlay ownership lock failed.")?;
            let handle=owned.ok_or("Overlay is not attached.")?;
            if !unsafe { ffi::assistant_avatar_overlay_resize(handle as *mut _, viewport.width, viewport.height) } {
                return Err("Native overlay resize failed.".into());
            }
            Ok(())
        }
        #[cfg(target_os="windows")] {
            win32::overlay(&state.1)?.resize(viewport.width,viewport.height)
        }
        #[cfg(not(any(target_os="macos",target_os="windows")))] {let _=(state,viewport);Err("macOS overlay unavailable.".into())}
    }).await
}
#[tauri::command]
async fn set_regions(
    window: WebviewWindow,
    state: tauri::State<'_, OverlayState>,
    regions: Vec<Region>,
    viewport: Viewport,
) -> Result<(), String> {
    caller(&window)?;
    validate_regions(&regions, &viewport)?;
    let json = serde_json::to_string(&regions).map_err(|e| e.to_string())?;
    if json.len() > 8192 {
        return Err("Region payload exceeds 8 KiB.".into());
    }
    let state = state.inner().clone();
    on_main(window, move |_| {
        #[cfg(target_os = "macos")]
        {
            let owned = state
                .0
                .lock()
                .map_err(|_| "Overlay ownership lock failed.")?;
            let handle = owned.ok_or("Overlay is not attached.")?;
            let json = std::ffi::CString::new(json).map_err(|e| e.to_string())?;
            if !unsafe {
                ffi::assistant_avatar_overlay_set_regions(
                    handle as *mut _,
                    json.as_ptr(),
                    viewport.width,
                    viewport.height,
                )
            } {
                return Err("Native viewport or hit-region validation failed.".into());
            }
            Ok(())
        }
        #[cfg(target_os = "windows")]
        {
            let _ = json;
            let rects = regions.iter().map(|r| placement::Rect::new(r.x, r.y, r.width, r.height)).collect();
            win32::overlay(&state.1)?.set_regions(rects, placement::Point { x: viewport.width, y: viewport.height })
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            let _ = (state, json, viewport);
            Err("macOS overlay unavailable.".into())
        }
    })
    .await
}
#[tauri::command]
async fn move_by(
    window: WebviewWindow,
    state: tauri::State<'_, OverlayState>,
    x: f64,
    y: f64,
) -> Result<(), String> {
    caller(&window)?;
    if ![x, y].iter().all(|v| v.is_finite() && v.abs() <= 4096.) {
        return Err("Invalid movement.".into());
    }
    let state = state.inner().clone();
    on_main(window, move |_| {
        #[cfg(target_os = "macos")]
        {
            let owned = state
                .0
                .lock()
                .map_err(|_| "Overlay ownership lock failed.")?;
            let handle = owned.ok_or("Overlay is not attached.")?;
            if !unsafe { ffi::assistant_avatar_overlay_move_by(handle as *mut _, x, y) } {
                return Err("Native movement failed.".into());
            }
            Ok(())
        }
        #[cfg(target_os = "windows")]
        {
            win32::overlay(&state.1)?.move_by(x, y)
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            let _ = state;
            Err("macOS overlay unavailable.".into())
        }
    })
    .await
}
fn release(state: &OverlayState) {
    release_with(state, |handle| {
        #[cfg(target_os = "macos")]
        unsafe {
            ffi::assistant_avatar_overlay_dispose(handle as *mut _)
        };
        #[cfg(not(target_os = "macos"))]
        let _ = handle;
    });
    #[cfg(target_os = "windows")]
    win32::release(&state.1);
}
fn release_with(state: &OverlayState, restore: impl FnOnce(usize)) {
    let owned = state.0.lock().ok().and_then(|mut value| value.take());
    if let Some(handle) = owned {
        restore(handle);
    }
}
#[tauri::command]
async fn dispose(
    window: WebviewWindow,
    state: tauri::State<'_, OverlayState>,
) -> Result<(), String> {
    caller(&window)?;
    let state = state.inner().clone();
    on_main(window, move |_| {
        release(&state);
        Ok(())
    })
    .await
}
#[tauri::command]
async fn set_visible(window: WebviewWindow, visible: bool) -> Result<bool, String> {
    caller(&window)?;
    on_main(window,move |window| tray::set_visible(window.app_handle(),visible)).await
}
#[tauri::command]
async fn read_selected_model(window: WebviewWindow, state: tauri::State<'_, tray::TrayState>) -> Result<tauri::ipc::Response,String> {
    caller(&window)?;
    let app=window.app_handle().clone();
    let vrm_enabled=state.vrm_enabled.load(std::sync::atomic::Ordering::SeqCst);
    let model_id=state.model_id.lock().map_err(|_|"Model selection lock failed.")?.clone();
    let bytes=tauri::async_runtime::spawn_blocking(move || {
        if !vrm_enabled { return Err("Custom VRM is off.".into()); }
        let id=model_id.ok_or("No custom VRM is installed.")?;
        tray::read_stored_model(&app,&id)
    }).await.map_err(|e|e.to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}
#[tauri::command]
async fn placement(window:WebviewWindow,state:tauri::State<'_,OverlayState>,geometry:Option<serde_json::Value>,presenting:Option<bool>)->Result<serde_json::Value,String>{
    caller(&window)?;let state=state.inner().clone();
    let json=geometry.map(|value|serde_json::to_string(&value)).transpose().map_err(|e|e.to_string())?;
    if json.as_ref().is_some_and(|v|v.len()>2048){return Err("Geometry payload exceeds 2 KiB.".into())}
    on_main(window,move |_|{
        #[cfg(target_os="macos")] {
            let handle=state.0.lock().map_err(|_|"Overlay ownership lock failed.")?.ok_or("Overlay is not attached.")?;
            let json=json.map(std::ffi::CString::new).transpose().map_err(|e|e.to_string())?;
            let value=unsafe{ffi::assistant_avatar_overlay_geometry(handle as *mut _,json.as_ref().map_or(std::ptr::null(),|v|v.as_ptr()))};
            if value<0{return Err("Native geometry validation failed.".into())}
            let (mut x,mut y)=(0.,0.);let valid=unsafe{ffi::assistant_avatar_overlay_cursor(handle as *mut _,&mut x,&mut y)};
            let transitions=unsafe{ffi::assistant_avatar_overlay_space_transitions(handle as *mut _)};
            let clicks=unsafe{ffi::assistant_avatar_overlay_clicks(handle as *mut _)};
            let double_clicks=unsafe{ffi::assistant_avatar_overlay_double_clicks(handle as *mut _)};
            let single_clicks=unsafe{ffi::assistant_avatar_overlay_single_clicks(handle as *mut _)};
            let (mut panel_x,mut panel_y)=(0.,0.);let dragging=unsafe{ffi::assistant_avatar_overlay_panel_position(handle as *mut _,&mut panel_x,&mut panel_y)};
            let (mut cx,mut cy)=(0.,0.);let context_revision=unsafe{ffi::assistant_avatar_overlay_context_click(handle as *mut _,&mut cx,&mut cy)};
            let (mut px,mut py)=(0.,0.);let pointer_revision=unsafe{ffi::assistant_avatar_overlay_pointer_click(handle as *mut _,&mut px,&mut py)};
            let (mut vx,mut vy,mut vw,mut vh)=(0.,0.,0.,0.);
            let bounds_valid=unsafe{ffi::assistant_avatar_overlay_visible_bounds(handle as *mut _,&mut vx,&mut vy,&mut vw,&mut vh)};
            let (mut sx,mut sy,mut sw,mut sh)=(0.,0.,0.,0.);
            let support_valid=unsafe{ffi::assistant_avatar_overlay_support_bounds(handle as *mut _,&mut sx,&mut sy,&mut sw,&mut sh)};
            let mut guidance_output = vec![0_i8; 65536];
            let guidance_size = unsafe { ffi::assistant_avatar_overlay_guidance_state(handle as *mut _, guidance_output.as_mut_ptr(), guidance_output.len() as i32) };
            if guidance_size < 0 || guidance_size as usize >= guidance_output.len() { return Err("Native guidance state unavailable.".into()); }
            let guidance_bytes: Vec<u8> = guidance_output[..guidance_size as usize].iter().map(|v| *v as u8).collect();
            let guidance: serde_json::Value = serde_json::from_slice(&guidance_bytes).map_err(|e| format!("Invalid native guidance state: {e}"))?;
            Ok(serde_json::json!({"supportSurface":if support_valid {Some(serde_json::json!({"x":sx,"y":sy,"width":sw,"height":sh,"cornerRadius":if value==2 {20.}else{12.}}))}else{None},"kind":value,"spaceTransitions":transitions,"avatarClicks":clicks,"avatarDoubleClicks":double_clicks,"avatarSingleClicks":single_clicks,"panelPosition":{"x":panel_x,"y":panel_y,"dragging":dragging},"avatarContextClick":{"revision":context_revision,"x":cx,"y":cy},"pointerClick":{"revision":pointer_revision,"x":px,"y":py},
                "visibleViewport":if bounds_valid {Some(serde_json::json!({"x":vx,"y":vy,"width":vw,"height":vh}))}else{None},
                "guidance":guidance,"cursor":if valid {Some(serde_json::json!({"x":x,"y":y}))}else{None}}))
        }
        #[cfg(target_os="windows")] {
            let geometry=json.map(|text|serde_json::from_str::<placement::Geometry>(&text)).transpose().map_err(|_|"Native geometry validation failed.")?;
            use windows_sys::Win32::UI::{Shell::{QUNS_ACCEPTS_NOTIFICATIONS,QUNS_BUSY,SHQueryUserNotificationState},Input::KeyboardAndMouse::{GetAsyncKeyState,VK_ESCAPE}};
            let mut notifications=0;
            let overlay=win32::overlay(&state.1)?;
            let quiet=unsafe { SHQueryUserNotificationState(&mut notifications) } != 0
                || (notifications != QUNS_ACCEPTS_NOTIFICATIONS && (notifications != QUNS_BUSY || overlay.screen_covered()));
            // The overlay is nonactivating. Check only Escape during an active performance.
            let dismiss=presenting==Some(true) && unsafe { GetAsyncKeyState(VK_ESCAPE as i32) } < 0;
            let (reply,kind)=overlay.placement(geometry)?;
            let rect=|r:&placement::Rect|serde_json::json!({"x":r.x,"y":r.y,"width":r.width,"height":r.height});
            Ok(serde_json::json!({
                "supportSurface":reply.support_surface.map(|(r,radius)|serde_json::json!({"x":r.x,"y":r.y,"width":r.width,"height":r.height,"cornerRadius":radius})),
                "kind":kind,"spaceTransitions":0,"systemQuiet":quiet,"dismissPerformance":dismiss,"windowNotice":window_layout::notice(quiet||dismiss||reply.dragging),
                "avatarClicks":reply.avatar_clicks,"avatarDoubleClicks":reply.avatar_double_clicks,"avatarSingleClicks":reply.avatar_single_clicks,
                "panelPosition":{"x":reply.position.x,"y":reply.position.y,"dragging":reply.dragging},
                "avatarContextClick":{"revision":reply.context_click.0,"x":reply.context_click.1.x,"y":reply.context_click.1.y},
                "pointerClick":{"revision":reply.pointer_click.0,"x":reply.pointer_click.1.x,"y":reply.pointer_click.1.y},
                "visibleViewport":reply.visible_viewport.as_ref().map(rect),
                // Computer guidance targets use macOS accessibility; Windows reports it idle.
                "guidance":{"schemaVersion":1,"ownerEpoch":"windows","status":"idle","markerDrawn":false},
                "cursor":{"x":reply.cursor.x,"y":reply.cursor.y},
                "front":reply.front.as_ref().map(rect),
                "errand":reply.errand.as_ref().map(|(part,window)|{let mut value=rect(part);value["window"]=window.as_ref().map(rect).into();value}),
            }))
        }
        #[cfg(not(any(target_os="macos",target_os="windows")))] {let _=(state,json);Err("macOS overlay unavailable.".into())}
    }).await
}
#[tauri::command]
async fn read_selected_animation(window:WebviewWindow,state:tauri::State<'_,tray::TrayState>,kind:String)->Result<tauri::ipc::Response,String>{
    caller(&window)?;if !matches!(kind.as_str(),"idle"|"idle-alt"|"thinking"|"sitting"|"wave"|"fall"|"celebrate"){return Err("Unknown animation slot.".into())}
    let path=state.animations.lock().map_err(|_|"Animation selection lock failed.")?.get(&kind).cloned().ok_or("Choose an FBX or VRMA animation from the tray.")?;
    let bytes=tauri::async_runtime::spawn_blocking(move || tray::read_animation(&path)).await.map_err(|e|e.to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}
#[cfg(target_os="macos")]
fn apple_layout(window:&WebviewWindow,id:&str)->Result<serde_json::Value,String>{
    let state=window.state::<OverlayState>();
    let handle=state.0.lock().map_err(|_|"Overlay ownership lock failed.")?.ok_or("Overlay is not attached.")?;
    let action=std::ffi::CString::new(id).map_err(|_|"Invalid layout command.")?;
    let mut buf=vec![0u8;16384];
    let count=unsafe{ffi::assistant_avatar_window_action(handle as *mut _,action.as_ptr(),buf.as_mut_ptr().cast(),buf.len() as i32)};
    if count<=0 || count as usize>=buf.len(){return Err("Window operation unavailable.".into());}
    let value:serde_json::Value=serde_json::from_slice(&buf[..count as usize]).map_err(|_|"Invalid window operation reply.")?;
    if let Some(message)=value.get("error").and_then(|v|v.as_str()){return Err(message.into());}
    Ok(value)
}

#[tauri::command]
async fn settings_menu(window:WebviewWindow)->Result<Vec<tray::SettingsMenuItem>,String>{
    caller(&window)?;
    on_main(window,|window| tray::settings_menu(window.app_handle())).await
}
#[tauri::command]
async fn settings_action(window:WebviewWindow,id:String)->Result<serde_json::Value,String>{
    caller(&window)?;
    on_main(window,move |window| {
        if id.starts_with("window-") && !window.try_state::<WindowPermission>().is_some_and(|allowed| (allowed.0)(window.app_handle())) {
            return Err("Moving windows is off. It is in Settings, Character: Let Avatar move my windows.".into());
        }
        #[cfg(target_os="macos")]
        if ["window-","track-window-","advance-window-"].iter().any(|start|id.starts_with(start)){
            return apple_layout(&window,&id);
        }
        #[cfg(windows)]
        if let Some(action)=id.strip_prefix("window-"){
            let (kind,for_fun)=action.strip_suffix("-fun").map_or((action,false),|kind|(kind,true));
            let windows=win32::overlay(&window.state::<OverlayState>().1)?.windows_in_view()?;
            return window_layout::begin(kind,for_fun,&windows).map(|id|serde_json::json!({"id":id}));
        }
        #[cfg(windows)]
        if let Some(token)=id.strip_prefix("track-").or_else(||id.strip_prefix("advance-")){
            let overlay=win32::overlay(&window.state::<OverlayState>().1)?;
            let step=window_layout::advance(token,id.starts_with("advance-"))?;
            if step.shift!=(0,0){
                let (_,_,scale)=overlay.layout_origin()?;
                overlay.move_by(step.shift.0 as f64/scale,step.shift.1 as f64/scale)?;
            }
            return Ok(step.report(overlay.layout_origin()?));
        }
        tray::settings_action(window.app_handle(),&id).map(|_| serde_json::Value::Null)
    }).await
}
#[tauri::command]
async fn stop_guidance(window: WebviewWindow, run_id: String, owner_epoch: String) -> Result<serde_json::Value, String> {
    caller(&window)?;
    if std::env::var("ASSISTANT_AVATAR_GUIDANCE_VERSION").as_deref() != Ok("1") {
        return Err("Native guidance controls are unqualified.".into());
    }
    let app = window.app_handle().clone();
    let stop = app.try_state::<GuidanceControlHost>().ok_or("Guidance cancellation is unsupported.")?.stop;
    let expected_run = run_id.clone();
    let execution = presented_execution(window, run_id, owner_epoch).await?;
    tauri::async_runtime::spawn_blocking(move || stop(&app, execution)).await.map_err(|e|e.to_string())??;
    // This acknowledges a cancellation request, never terminal execution or
    // release of the desktop. Native lifecycle events remain authoritative.
    Ok(serde_json::json!({"schemaVersion":1,"runID":expected_run,"status":"cancellation_requested"}))
}

/// Human controls retain only a native-selected goal, never a stale marker or
/// an input lease. Hermes remains the sole source of goal state and mutations.
#[tauri::command]
async fn guidance_goal(window: WebviewWindow, operation: String, run_id: Option<String>, owner_epoch: Option<String>, goal_id: Option<String>) -> Result<serde_json::Value, String> {
    caller(&window)?;
    if std::env::var("ASSISTANT_AVATAR_GUIDANCE_VERSION").as_deref() != Ok("1") {
        return Ok(serde_json::json!({"schemaVersion":1,"supported":false}));
    }
    let app = window.app_handle().clone();
    let host = app.try_state::<GuidanceControlHost>().ok_or("Native goal controls unsupported.")?;
    let bind = host.bind_goal; let control = host.goal;
    let selection = app.state::<GuidanceGoalSelection>();
    let mut selected = selection.0.lock().await;
    let bookmark = app.path().app_data_dir().map_err(|_| "Native guidance storage unavailable.")?.join("avatar-guidance-goal.json");
    selected.load(&bookmark)?;
    if operation == "select" && goal_id.is_none() {
        let execution = presented_execution(window, run_id.ok_or("Guidance run required.")?, owner_epoch.ok_or("Guidance epoch required.")?).await?;
        let target = app.clone();
        let (task, delivery) = tauri::async_runtime::spawn_blocking(move || bind(&target, execution)).await.map_err(|_| "Native goal unavailable.")??;
        selected.select(&bookmark, guidance_goal::SelectedGoal::new(task, delivery)?)?;
    } else if run_id.is_some() || owner_epoch.is_some() || !matches!(operation.as_str(), "read" | "pause" | "resume" | "stop")
        || (operation == "read" && goal_id.is_some()) {
        return Err("Invalid native goal control request.".into());
    }
    let Some(binding) = selected.current() else { return Ok(serde_json::json!({"schemaVersion":1,"supported":true,"state":"none"})); };
    let id = binding.id();
    if matches!(operation.as_str(), "pause" | "resume" | "stop") && goal_id.as_deref() != Some(id.as_str()) {
        return Err("Goal selection changed; refresh its controls.".into());
    }
    let task = binding.task.clone(); let delivery = binding.delivery.clone();
    let target = app.clone(); let request = if operation == "select" { "read".to_owned() } else { operation.clone() };
    let result = tauri::async_runtime::spawn_blocking(move || control(&target, &task, &delivery, &request)).await.map_err(|_| "Goal outcome unknown; inspect its state before retrying.")??;
    if result["status"] != "ok" {
        return Ok(serde_json::json!({"schemaVersion":1,"supported":true,"goalID":id,"status":result["status"],"reason":result["reason"]}));
    }
    let task = binding.task.clone(); let delivery = binding.delivery.clone(); let target = app.clone();
    let status = if matches!(operation.as_str(), "read" | "select") { result } else {
        tauri::async_runtime::spawn_blocking(move || control(&target, &task, &delivery, "read")).await.map_err(|_| "Goal state unavailable.")??
    };
    if status["status"] != "ok" { return Err("Goal state unavailable; no operation was repeated.".into()); }
    let state = status["state"].as_str().ok_or("Invalid native goal state.")?;
    if !matches!(state, "active" | "paused" | "stopped" | "completed" | "blocked") { return Err("Unsupported goal state.".into()); }
    if matches!(state, "stopped" | "completed" | "blocked") { selected.clear(&bookmark)?; }
    Ok(serde_json::json!({"schemaVersion":1,"supported":true,"goalID":id,"status":"ok","state":state}))
}

async fn presented_execution(window: WebviewWindow, run_id: String, owner_epoch: String) -> Result<GuidanceExecution, String> {
    let app = window.app_handle().clone();
    let executions = app.state::<GuidanceExecutionState>().inner().clone();
    let overlay = app.state::<OverlayState>().inner().clone();
    on_main(window, move |_| {
        #[cfg(target_os="macos")] {
            let handle = overlay.0.lock().map_err(|_| "Overlay ownership unavailable.")?.ok_or("Overlay is not attached.")?;
            let mut output = vec![0_i8; 65536];
            let size = unsafe { ffi::assistant_avatar_overlay_guidance_state(handle as *mut _, output.as_mut_ptr(), output.len() as i32) };
            if size < 0 || size as usize >= output.len() { return Err("Guidance state unavailable.".into()); }
            let bytes: Vec<_> = output[..size as usize].iter().map(|v| *v as u8).collect();
            let state: serde_json::Value = serde_json::from_slice(&bytes).map_err(|_| "Guidance state unavailable.")?;
            if state["schemaVersion"] != 1 || state["ownerEpoch"] != owner_epoch || state["runID"] != run_id {
                return Err("Guidance changed; refresh before controlling it.".into());
            }
            executions.0.lock().map_err(|_| "Guidance ownership unavailable.")?.control(&run_id)
                .ok_or_else(|| "The presented native execution has ended.".into())
        }
        #[cfg(not(target_os="macos"))] { let _ = (executions, overlay, run_id, owner_epoch); Err("Native guidance is unsupported.".into()) }
    }).await
}

async fn project_desktop_control(app: &tauri::AppHandle<Wry>, operation: &str) -> Result<DesktopControlReceipt, String> {
    if std::env::var("ASSISTANT_AVATAR_GUIDANCE_VERSION").as_deref() != Ok("1") {
        return Ok(DesktopControlReceipt { schema_version:1,supported:false,holder:None,owned:None,epoch:None });
    }
    let calls = app.state::<DesktopControlCalls>();
    // Management calls are serialized; they never sit behind an inference turn
    // or the geometry queue. No mirror of Hermes's lease is retained here.
    let _call = calls.0.lock().await;
    let control = app.try_state::<GuidanceControlHost>().ok_or("Desktop control is unsupported.")?.desktop;
    let target = app.clone();
    let operation = operation.to_owned();
    let value = tauri::async_runtime::spawn_blocking(move || control(&target,&operation)).await.map_err(|_|"Desktop control outcome is unavailable.")??;
    let receipt:DesktopControlReceipt = serde_json::from_value(value).map_err(|_|"Desktop control receipt is invalid.")?;
    if receipt.schema_version != 1 || (receipt.supported && (!matches!(receipt.holder.as_deref(),Some("agent"|"human")) || receipt.owned.is_none() || receipt.epoch.is_none() || receipt.epoch.is_some_and(|epoch| epoch > 9_007_199_254_740_991)))
        || (!receipt.supported && (receipt.holder.is_some() || receipt.owned.is_some() || receipt.epoch.is_some()))
        || (receipt.owned == Some(true) && receipt.holder.as_deref() != Some("human")) {
        return Err("Desktop control receipt is invalid.".into());
    }
    if receipt.supported {
        let window=app.get_webview_window(window_target::AVATAR_WINDOW_LABEL).ok_or("Avatar presentation unavailable.")?;
        let overlay=app.state::<OverlayState>().inner().clone();
        let held=receipt.holder.as_deref()==Some("human");
        on_main(window,move |_| {
            #[cfg(target_os="macos")] {
                if let Some(handle)=*overlay.0.lock().map_err(|_|"Overlay ownership unavailable.")? {
                    if !unsafe { ffi::assistant_avatar_overlay_guidance_human_control(handle as *mut _,held) } { return Err("Desktop presentation was not retired.".into()); }
                }
                Ok(())
            }
            #[cfg(not(target_os="macos"))] {let _=(overlay,held);Err("Native desktop control is unsupported.".into())}
        }).await?;
    }
    Ok(receipt)
}

#[tauri::command]
async fn desktop_control(window: WebviewWindow, operation: String, run_id: Option<String>, owner_epoch: Option<String>) -> Result<DesktopControlReceipt,String> {
    caller(&window)?;
    let app=window.app_handle().clone();
    match operation.as_str() {
        "takeover" => {
            if std::env::var("ASSISTANT_AVATAR_GUIDANCE_VERSION").as_deref()!=Ok("1") {return Err("Desktop control is unqualified.".into());}
            presented_execution(window,run_id.ok_or("Guidance run is required.")?,owner_epoch.ok_or("Guidance epoch is required.")?).await?;
        },
        "read"|"handback" if run_id.is_none() && owner_epoch.is_none()=>{},
        _=>return Err("Unsupported desktop control request.".into()),
    }
    // Hand back does not require a live run: Hermes's private controller
    // identity survives task retirement and application restart.
    project_desktop_control(&app,&operation).await
}
/// Whether the person lets her move their windows. The host owns the setting; without one she may not.
pub struct WindowPermission(pub fn(&tauri::AppHandle<Wry>) -> bool);
pub struct SpeechSettingsHost {
    pub read: fn(&tauri::AppHandle<Wry>) -> Result<bool, String>,
    pub toggle: fn(&tauri::AppHandle<Wry>) -> Result<bool, String>,
}
/// Something Hermes is operating in another application, as its computer-use tool
/// describes it.
#[derive(Clone, Debug, Default)]
pub struct ErrandTarget {
    pub app: Option<String>,
    pub title: Option<String>,
    pub pid: Option<u32>,
    pub window_id: Option<i64>,
    pub at: Option<ErrandAt>,
}
#[derive(Clone, Copy, Debug)]
pub enum ErrandAt {
    /// x, y, width, height in physical screen pixels.
    Screen([f64; 4]),
    /// A point on a screenshot of the window.
    Image { point: [f64; 2], size: [f64; 2] },
}

/// Send her to work on `target`, or home with `None`. True when it was found.
pub async fn set_errand(app: &tauri::AppHandle<Wry>, target: Option<ErrandTarget>) -> Result<bool, String> {
    let window = app.get_webview_window(window_target::AVATAR_WINDOW_LABEL).ok_or("Avatar window unavailable.")?;
    let app = app.clone();
    on_main(window, move |_| {
        #[cfg(target_os = "windows")]
        return win32::set_errand(&app, target);
        #[cfg(not(target_os = "windows"))]
        {
            let _ = (app, target);
            Ok(false)
        }
    })
    .await
}

pub fn init() -> tauri::plugin::TauriPlugin<Wry> { init_with_host(None, None) }

/// Host-owned Avatar mode on: show the settings tray. The host creates the
/// `avatar` window itself. Call on the main thread.
pub fn activate(app: &tauri::AppHandle<Wry>) -> Result<(), String> {
    tray::turn_on(app)?;
    if tray::tray_installed(app) {
        return tray::set_tray_visible(app, true);
    }
    tray::install(app).map_err(|error| error.to_string())
}

/// Host-owned Avatar mode off: release the native panel, hide the tray and
/// close the avatar window. Hermes and the conversation are not touched.
pub use tray::{import_model_from_path, overlay_picker_status, set_here, set_vrm_enabled, OverlayPickerStatus};

/// Whether the character window should be on screen now: she is on this computer and not hidden here.
pub fn is_shown(app: &tauri::AppHandle<Wry>) -> bool { tray::shown(&tray::ensure_state(app)) }

pub fn settings_action_from_app(app: &tauri::AppHandle<Wry>, id: &str) -> Result<(), String> {
    tray::settings_action(app, id)
}

pub fn deactivate(app: &tauri::AppHandle<Wry>) -> Result<(), String> {
    if let Some(state) = app.try_state::<OverlayState>() { release(&state); }
    if app.try_state::<tray::TrayState>().is_some() { tray::set_tray_visible(app, false)?; }
    if let Some(window) = app.get_webview_window(window_target::AVATAR_WINDOW_LABEL) {
        window.close().map_err(|error| error.to_string())?;
    }
    Ok(())
}
pub fn init_with_host(speech: Option<SpeechSettingsHost>, windows: Option<WindowPermission>) -> tauri::plugin::TauriPlugin<Wry> {
    tauri::plugin::Builder::new("assistant-avatar-overlay")
        .invoke_handler(tauri::generate_handler![
            attach,
            resize,
            set_regions,
            move_by,
            dispose,
            set_visible,
            read_selected_model,
            read_selected_animation,
            placement,
            settings_menu,
            settings_action,
            stop_guidance,
            desktop_control,
            guidance_goal
        ])
        .setup(move |app, _| {
            app.manage(OverlayState::default());
            app.manage(GuidanceExecutionState::default());
            app.manage(DesktopControlCalls::default());
            app.manage(GuidanceGoalSelection::default());
            if let Some(speech) = speech { app.manage(speech); }
            if let Some(windows) = windows { app.manage(windows); }
            // The host turns the overlay on with `activate`; nothing is shown until then.
            Ok(())
        })
        .on_event(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                release(&app.state::<OverlayState>());
            }
        })
        .build()
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_invalid_regions() {
        let viewport = Viewport {
            width: 420.,
            height: 660.,
        };
        assert!(validate_regions(
            &[Region {
                x: 0.,
                y: 0.,
                width: 10.,
                height: 10.
            }],
            &viewport
        )
        .is_ok());
        assert!(validate_regions(
            &[Region {
                x: f64::NAN,
                y: 0.,
                width: 10.,
                height: 10.
            }],
            &viewport
        )
        .is_err());
        assert!(validate_regions(
            &[Region {
                x: 419.,
                y: 0.,
                width: 10.,
                height: 10.
            }],
            &viewport
        )
        .is_err());
    }
    #[test]
    fn only_avatar_caller_allowed() {
        assert!(caller_label("main").is_err());
        assert!(caller_label("avatar").is_ok());
        assert!(caller_label("").is_err());
    }
    #[test]
    fn restores_owned_handle_once_and_empty_fallback_is_safe() {
        let state = OverlayState::default();
        release_with(&state, |_| panic!("unsupported fallback owns no handle"));
        *state.0.lock().unwrap() = Some(42);
        let mut count = 0;
        release_with(&state, |handle| {
            assert_eq!(handle, 42);
            count += 1;
        });
        release_with(&state, |_| panic!("teardown must be idempotent"));
        assert_eq!(count, 1);
    }
}
