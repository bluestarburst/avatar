//! Derivative tray settings. The file capability reads only a native-picker selection.
use super::{OverlayState, window_target::AVATAR_WINDOW_LABEL};
#[cfg(target_os="macos")] use super::ffi;
use std::{io::Read, path::{Path, PathBuf}, sync::{Mutex, atomic::{AtomicBool, Ordering}}};
use tauri::{AppHandle, Emitter, Manager, Wry, menu::{Menu, MenuItem, MenuItemKind, Submenu, CheckMenuItem}, tray::{TrayIcon, TrayIconBuilder}};
use tauri_plugin_dialog::DialogExt;

pub struct TrayState {
    pub model_id: Mutex<Option<String>>,
    pub vrm_enabled: AtomicBool,
    pub animations:Mutex<std::collections::HashMap<String,PathBuf>>,
    pub visible: AtomicBool,
    /// She is on another of the person's computers (`set_here`). Apart from `visible`, which is their own choice here.
    pub away: AtomicBool,
    pub debug:AtomicBool,
    speech_item: Mutex<Option<CheckMenuItem<Wry>>>,
    debug_item:Mutex<Option<MenuItem<Wry>>>,
    toggle: Mutex<Option<MenuItem<Wry>>>,
    icon: Mutex<Option<TrayIcon<Wry>>>,
    menu: Mutex<Option<Menu<Wry>>>,
}
impl Default for TrayState {
    fn default() -> Self { Self { speech_item: Mutex::new(None), menu:Mutex::new(None),debug:AtomicBool::new(false),debug_item:Mutex::new(None),animations:Mutex::new(std::collections::HashMap::new()),model_id: Mutex::new(None),vrm_enabled:AtomicBool::new(false), visible: AtomicBool::new(true), away: AtomicBool::new(false), toggle: Mutex::new(None), icon: Mutex::new(None) } }
}
const PICKER_VERSION: u8 = 2;
#[derive(serde::Serialize,serde::Deserialize,Default)]
struct PickerPreferences { version:u8, #[serde(default,skip_serializing_if="Option::is_none")] model_id:Option<String>, #[serde(default)] vrm_enabled:bool, #[serde(default)] animations:std::collections::HashMap<String,PathBuf> }
#[derive(serde::Deserialize)]
struct LegacyPickerPreferences { version:u8, model:Option<PathBuf>, #[serde(default)] animations:std::collections::HashMap<String,PathBuf> }
fn valid_model_id(id:&str)->bool { !id.is_empty() && id.len()<=64 && id.bytes().all(|b| b.is_ascii_alphanumeric()||b==b'-') }
fn models_dir(app:&AppHandle<Wry>)->Result<PathBuf,String> { Ok(app.path().app_data_dir().map_err(|_|"Avatar preferences unavailable")?.join("avatar").join("models")) }
fn model_internal_path(app:&AppHandle<Wry>,id:&str)->PathBuf { models_dir(app).map(|dir|dir.join(format!("{id}.vrm"))).unwrap_or_else(|_|PathBuf::from(format!("{id}.vrm"))) }
fn model_id_from_internal_path(app:&AppHandle<Wry>,path:&Path)->Option<String> {
    let root=models_dir(app).ok()?;
    let stem=path.strip_prefix(&root).ok()?.file_stem()?.to_str()?;
    valid_model_id(stem).then(||stem.to_owned())
}
/// Clip slots the tray can fill. Movement and celebration slots are optional:
/// without them the renderer moves her itself.
const ANIMATION_KINDS:[&str;7]=["idle","idle-alt","thinking","sitting","wave","fall","celebrate"];
/// Humanoid FBX (e.g. Mixamo, exported "In Place") or VRM Animation (.vrma).
fn animation_extension(path:&Path)->bool { path.extension().is_some_and(|v|v.eq_ignore_ascii_case("fbx")||v.eq_ignore_ascii_case("vrma")) }
fn filter_animation_paths(map:std::collections::HashMap<String,PathBuf>)->std::collections::HashMap<String,PathBuf> {
    map.into_iter().filter(|(kind,p)|ANIMATION_KINDS.contains(&kind.as_str())&&p.is_absolute()&&animation_extension(p)).collect()
}
fn apply_picker(app:&AppHandle<Wry>,state:&TrayState,saved:PickerPreferences) {
    let model_id=saved.model_id.filter(|id|valid_model_id(id)&&model_internal_path(app,id).is_file());
    *state.model_id.lock().unwrap()=model_id;
    state.vrm_enabled.store(saved.vrm_enabled,Ordering::SeqCst);
    *state.animations.lock().unwrap()=filter_animation_paths(saved.animations);
}
fn restore_picker(app:&AppHandle<Wry>,state:&TrayState) {
    let Some(path)=app.path().app_data_dir().ok().map(|p|p.join("avatar-picker.json")) else{return};
    let Ok(bytes)=std::fs::read(path) else{return};
    if bytes.len()>32*1024{return}
  if let Ok(saved)=serde_json::from_slice::<PickerPreferences>(&bytes) {
      if saved.version==PICKER_VERSION { apply_picker(app,state,saved); return; }
  }
  if let Ok(legacy)=serde_json::from_slice::<LegacyPickerPreferences>(&bytes) {
      if legacy.version!=1{return;}
      let model_id=legacy.model.as_ref().and_then(|path|model_id_from_internal_path(app,path));
      let vrm_enabled=model_id.is_some();
      apply_picker(app,state,PickerPreferences{version:PICKER_VERSION,model_id,vrm_enabled,animations:legacy.animations});
  }
}
/// The picker state, restored from disk on first use. Settings read it while
/// Avatar mode is off, before the tray exists.
pub(crate) fn ensure_state(app:&AppHandle<Wry>)->tauri::State<'_,TrayState> {
    if app.try_state::<TrayState>().is_none() {
        let state=TrayState::default();
        restore_picker(app,&state);
        app.manage(state);
    }
    app.state::<TrayState>()
}
/// Whether the tray icon has been created by `install`.
pub(crate) fn tray_installed(app:&AppHandle<Wry>)->bool {
    app.try_state::<TrayState>().is_some_and(|state|state.icon.lock().map(|icon|icon.is_some()).unwrap_or(false))
}
fn notify_preferences(app:&AppHandle<Wry>) { let _=app.emit("assistant-overlay-preferences",()); }
fn save_picker(app:&AppHandle<Wry>)->Result<(),String> {
    use std::io::Write;
    let state=ensure_state(app);
    let saved=PickerPreferences{version:PICKER_VERSION,model_id:state.model_id.lock().map_err(|_|"Model selection lock failed")?.clone(),vrm_enabled:state.vrm_enabled.load(Ordering::SeqCst),animations:state.animations.lock().map_err(|_|"Animation selection lock failed")?.clone()};
    let dir=app.path().app_data_dir().map_err(|_|"Avatar preferences unavailable")?;
    std::fs::create_dir_all(&dir).map_err(|_|"Avatar preferences cannot be saved")?;
    let mut options=std::fs::OpenOptions::new();options.write(true).create(true).truncate(true);
    #[cfg(unix)] { use std::os::unix::fs::OpenOptionsExt;options.mode(0o600); }
    let temporary=dir.join("avatar-picker.json.tmp");
    let mut file=options.open(&temporary).map_err(|_|"Avatar preferences cannot be saved")?;
    file.write_all(&serde_json::to_vec(&saved).map_err(|_|"Invalid avatar preferences")?).and_then(|_|file.sync_all()).map_err(|_|"Avatar preferences cannot be saved")?;
    std::fs::rename(temporary,dir.join("avatar-picker.json")).map_err(|_|"Avatar preferences cannot be saved".to_owned())?;
    notify_preferences(app);
    Ok(())
}
fn new_model_id()->String {
    let nanos=std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|value|value.as_nanos()).unwrap_or(0);
    format!("{nanos:x}")
}
pub fn import_model_from_path(app:&AppHandle<Wry>,source:&Path)->Result<String,String> {
    let bytes=read_model(source)?;
    let id=new_model_id();
    if !valid_model_id(&id) { return Err("Avatar model id could not be allocated.".into()); }
    let dir=models_dir(app)?;
    std::fs::create_dir_all(&dir).map_err(|_|"Avatar model storage is unavailable.")?;
    let destination=dir.join(format!("{id}.vrm"));
    let temporary=dir.join(format!("{id}.vrm.tmp"));
    std::fs::write(&temporary,bytes).map_err(|_|"Avatar model could not be saved.")?;
    std::fs::rename(temporary,destination).map_err(|_|"Avatar model could not be saved.")?;
    let state=ensure_state(app);
    *state.model_id.lock().map_err(|_|"Model selection lock failed.")? =Some(id.clone());
    state.vrm_enabled.store(true,Ordering::SeqCst);
    save_picker(app)?;
    let _=app.emit_to(AVATAR_WINDOW_LABEL,"avatar-menu","model-selected");
    Ok(id)
}
pub fn set_vrm_enabled(app:&AppHandle<Wry>,enabled:bool)->Result<(),String> {
    ensure_state(app).vrm_enabled.store(enabled,Ordering::SeqCst);
    save_picker(app)
}
#[derive(serde::Serialize)]
#[serde(rename_all="camelCase")]
pub struct OverlayPickerStatus { pub vrm_enabled:bool, pub model_id:Option<String>, pub custom_model_installed:bool }
pub fn overlay_picker_status(app:&AppHandle<Wry>)->Result<OverlayPickerStatus,String> {
    let state=ensure_state(app);
    let model_id=state.model_id.lock().map_err(|_|"Model selection lock failed.")?.clone();
    let custom_model_installed=model_id.as_ref().is_some_and(|id|model_internal_path(app,id).is_file());
    Ok(OverlayPickerStatus{vrm_enabled:state.vrm_enabled.load(Ordering::SeqCst),model_id,custom_model_installed})
}
pub fn read_stored_model(app:&AppHandle<Wry>,id:&str)->Result<Vec<u8>,String> {
    if !valid_model_id(id) { return Err("Stored Avatar model is invalid.".into()); }
    read_model(&model_internal_path(app,id))
}
pub fn read_selected_model_bytes(app:&AppHandle<Wry>,state:&TrayState)->Result<Vec<u8>,String> {
    if !state.vrm_enabled.load(Ordering::SeqCst) { return Err("Custom VRM is off.".into()); }
    let id=state.model_id.lock().map_err(|_|"Model selection lock failed.")?.clone().ok_or("No custom VRM is installed.")?;
    read_stored_model(app,&id)
}
fn label(visible: bool) -> &'static str { if visible { "Hide avatar" } else { "Show avatar" } }
/// Called on the native main thread. Hiding keeps the existing panel/content/host alive.
pub fn set_visible(app: &AppHandle<Wry>, visible: bool) -> Result<bool,String> {
    let state=app.state::<TrayState>();
    if visible && state.away.load(Ordering::SeqCst) {
        // The host moves her between computers; asking for her here is a reason to.
        state.visible.store(true,Ordering::SeqCst);
        let _=app.emit_to("main","assistant-character-wanted",());
        return Ok(false);
    }
    present(app,visible)?;
    state.visible.store(visible,Ordering::SeqCst);
    Ok(visible)
}
/// She is on one computer at a time. The host says whether that is this one;
/// the person's own hide choice stays as it was. Called on the native main thread.
pub fn set_here(app: &AppHandle<Wry>, here: bool) -> Result<(),String> {
    let state=ensure_state(app);
    if state.away.swap(!here,Ordering::SeqCst)==!here || app.get_webview_window(AVATAR_WINDOW_LABEL).is_none() { return Ok(()); }
    present(app,shown(&state))
}
pub(crate) fn shown(state: &TrayState) -> bool { state.visible.load(Ordering::SeqCst) && !state.away.load(Ordering::SeqCst) }
/// The person turned her on: an earlier hide no longer applies.
pub(crate) fn turn_on(app: &AppHandle<Wry>) -> Result<(),String> {
    let state=ensure_state(app);
    state.visible.store(true,Ordering::SeqCst);
    if app.get_webview_window(AVATAR_WINDOW_LABEL).is_none() { return Ok(()); }
    present(app,shown(&state))
}
fn present(app: &AppHandle<Wry>, visible: bool) -> Result<(),String> {
    let state=app.state::<TrayState>();
    let overlay=app.state::<OverlayState>();
    let handle=*overlay.0.lock().map_err(|_|"Overlay ownership lock failed.")?;
    #[cfg(target_os="macos")]
    if let Some(handle)=handle {
        if !unsafe{ffi::assistant_avatar_overlay_set_visible(handle as *mut _,visible)} { return Err("Panel visibility change failed.".into()); }
    } else if let Some(window)=app.get_webview_window(AVATAR_WINDOW_LABEL) {
        if visible { window.show() } else { window.hide() }.map_err(|e|e.to_string())?;
    } else {
        return Err("Avatar window unavailable.".into());
    }
    #[cfg(target_os="windows")]
    { let _=handle;super::win32::set_visible(app,visible)?; }
    #[cfg(not(any(target_os="macos",target_os="windows")))]
    { let _=handle;return Err("macOS overlay unavailable.".into()); }
    if let Some(item)=state.toggle.lock().map_err(|_|"Tray state lock failed.")?.as_ref() { item.set_text(label(visible)).map_err(|e|e.to_string())?; }
    let _=app.emit_to(AVATAR_WINDOW_LABEL,"avatar-visibility",visible);
    Ok(())
}
fn actual_visible(app: &AppHandle<Wry>) -> bool {
    #[cfg(target_os="macos")]
    let state=app.state::<OverlayState>();
    #[cfg(target_os="macos")]
    if let Ok(handle)=state.0.lock() { if let Some(handle)=*handle { return unsafe{ffi::assistant_avatar_overlay_is_visible(handle as *mut _)}; } }
    app.get_webview_window(AVATAR_WINDOW_LABEL).and_then(|window|window.is_visible().ok()).unwrap_or(false)
}
pub fn read_model(path: &Path) -> Result<Vec<u8>,String> {
    if !path.extension().is_some_and(|value|value.eq_ignore_ascii_case("vrm")) { return Err("Choose a .vrm model.".into()); }
    let file=std::fs::File::open(path).map_err(|_|"Selected model cannot be opened.")?;
    let metadata=file.metadata().map_err(|_|"Selected model cannot be inspected.")?;
    if !metadata.is_file() || metadata.len()==0 || metadata.len()>32*1024*1024 { return Err("Choose a VRM up to 32 MiB.".into()); }
    let mut bytes=Vec::with_capacity(metadata.len() as usize);
    file.take(32*1024*1024+1).read_to_end(&mut bytes).map_err(|_|"Selected model cannot be read.")?;
    if bytes.len()>32*1024*1024 { return Err("Selected model grew beyond 32 MiB.".into()); }
    Ok(bytes)
}
pub fn read_animation(path:&Path)->Result<Vec<u8>,String>{
    if !animation_extension(path){return Err("Choose an FBX or VRMA animation.".into())}
    let file=std::fs::File::open(path).map_err(|_|"Selected animation cannot be opened.")?;
    let meta=file.metadata().map_err(|_|"Selected animation cannot be inspected.")?;
    if !meta.is_file()||meta.len()==0||meta.len()>16*1024*1024{return Err("Choose an FBX or VRMA animation up to 16 MiB.".into())}
    let mut bytes=Vec::new();file.take(16*1024*1024+1).read_to_end(&mut bytes).map_err(|_|"Animation read failed.")?;
    if bytes.len()>16*1024*1024{return Err("Animation grew beyond 16 MiB.".into())}Ok(bytes)
}
fn placement_mode(app:&AppHandle<Wry>,mode:i32){
    #[cfg(target_os="macos")] if let Ok(handle)=app.state::<OverlayState>().0.lock(){if let Some(handle)=*handle{unsafe{ffi::assistant_avatar_overlay_mode(handle as *mut _,mode)};}}
    #[cfg(target_os="windows")] super::win32::set_mode(app,mode);
    #[cfg(not(any(target_os="macos",target_os="windows")))] let _=(app,mode);
}
fn move_panel(app:&AppHandle<Wry>,x:f64,y:f64) {
    #[cfg(target_os="macos")]
    let state=app.state::<OverlayState>();
    #[cfg(target_os="macos")]
    if let Ok(handle)=state.0.lock() { if let Some(handle)=*handle { unsafe{ffi::assistant_avatar_overlay_move_by(handle as *mut _,x,y)}; } };
    #[cfg(target_os="windows")] super::win32::move_by(app,x,y);
    #[cfg(not(any(target_os="macos",target_os="windows")))] let _=(app,x,y);
}
fn model_credit(bytes:&[u8]) -> Option<String> {
    if bytes.get(..4)?!=b"glTF" {return None;}
    let size=u32::from_le_bytes(bytes.get(12..16)?.try_into().ok()?) as usize;
    let doc:serde_json::Value=serde_json::from_slice(bytes.get(20..20usize.checked_add(size)?)?).ok()?;
    let extensions=doc.get("extensions")?;
    let meta=extensions.get("VRMC_vrm").or_else(||extensions.get("VRM"))?.get("meta")?;
    let author=meta.get("author").and_then(|v|v.as_str()).map(str::to_owned).or_else(||meta.get("authors").and_then(|v|v.as_array()).map(|items|items.iter().filter_map(|v|v.as_str()).collect::<Vec<_>>().join(", "))).unwrap_or_else(||"Not specified".into());
    let title=meta.get("title").or_else(||meta.get("name")).and_then(|v|v.as_str()).unwrap_or("Not specified");
    let license=meta.get("licenseName").or_else(||meta.get("licenseUrl")).and_then(|v|v.as_str()).unwrap_or("See embedded metadata");
    Some(format!("Author: {}\nModel: {}\nLicense: {}",author.chars().take(300).collect::<String>(),title.chars().take(300).collect::<String>(),license.chars().take(300).collect::<String>()))
}
#[derive(serde::Serialize)]
pub struct SettingsMenuItem {
    id: String,
    label: String,
    enabled: bool,
    #[serde(skip_serializing_if="Option::is_none")]
    items: Option<Vec<SettingsMenuItem>>,
    #[serde(skip_serializing_if="Option::is_none")]
    checked: Option<bool>,
}
// Only the local overlay menu receives a one-use layout offer. It is
// deliberately absent from settings_action_from_app and the agent tools.
#[cfg(windows)]
pub fn with_window_layout(mut items: Vec<SettingsMenuItem>) -> Vec<SettingsMenuItem> {
    if let Some((id, label)) = super::window_layout::offer() {
        items.push(SettingsMenuItem {
            id, label: label.into(), enabled: true, items: None, checked: None,
        });
    }
    if let Some((id,label))=super::window_layout::watch_menu(){
        items.push(SettingsMenuItem{id:id.into(),label:label.into(),enabled:true,items:None,checked:None});
    }
    if super::win32::monitors().len()>1{
        items.push(SettingsMenuItem{id:"avatar-next-display".into(),label:"Move Avatar to next display".into(),enabled:true,items:None,checked:None});
    }
    items
}
fn project_menu(items: Vec<MenuItemKind<Wry>>) -> Result<Vec<SettingsMenuItem>, String> {
    items.into_iter().map(|item| match item {
        MenuItemKind::MenuItem(item) => Ok(SettingsMenuItem {id:item.id().as_ref().to_owned(),label:item.text().map_err(|e|e.to_string())?,enabled:item.is_enabled().map_err(|e|e.to_string())?,items:None,checked:None}),
        MenuItemKind::Submenu(item) => Ok(SettingsMenuItem {id:item.id().as_ref().to_owned(),label:item.text().map_err(|e|e.to_string())?,enabled:item.is_enabled().map_err(|e|e.to_string())?,items:Some(project_menu(item.items().map_err(|e|e.to_string())?)?),checked:None}),
        MenuItemKind::Check(item) => Ok(SettingsMenuItem { id:item.id().as_ref().to_owned(),label:item.text().map_err(|e|e.to_string())?,enabled:item.is_enabled().map_err(|e|e.to_string())?,items:None,checked:Some(item.is_checked().map_err(|e|e.to_string())?) }),
        _ => Err("Unsupported tray menu item.".into()),
    }).collect()
}
/// Read the same native menu, including its current visibility/debug labels.
pub fn settings_menu(app: &AppHandle<Wry>) -> Result<Vec<SettingsMenuItem>, String> {
    let state=app.state::<TrayState>();
    if let Some(host)=app.try_state::<super::SpeechSettingsHost>() {
        if let Some(item)=state.speech_item.lock().map_err(|_|"Speech menu lock failed.")?.as_ref() {
            item.set_checked((host.read)(app)?).map_err(|e|e.to_string())?;
        }
    }
    let menu=state.menu.lock().map_err(|_|"Tray menu lock failed.")?.clone().ok_or("Tray menu unavailable.")?;
    project_menu(menu.items().map_err(|e|e.to_string())?)
}
fn enabled_leaf(items:&[SettingsMenuItem],id:&str)->bool {
    items.iter().any(|item| item.enabled && match &item.items {Some(children)=>enabled_leaf(children,id),None=>item.id==id})
}
pub fn settings_action(app:&AppHandle<Wry>,id:&str)->Result<(),String> {
    if id.len()>128 || !enabled_leaf(&settings_menu(app)?,id) {return Err("Unknown or disabled settings action.".into())}
    if id=="avatar-tts-auto" { return toggle_speech(app); }
    handle_menu_action(app,id);Ok(())
}
fn toggle_speech(app:&AppHandle<Wry>)->Result<(),String> {
    let host=app.try_state::<super::SpeechSettingsHost>().ok_or("Speech settings are unavailable.")?;
    let enabled=(host.toggle)(app)?;
    if let Some(item)=app.state::<TrayState>().speech_item.lock().map_err(|_|"Speech menu lock failed.")?.as_ref() {
        item.set_checked(enabled).map_err(|e|e.to_string())?;
    }
    Ok(())
}
fn handle_menu_action(app:&AppHandle<Wry>,id:&str) {
    let current=app.clone();
match id {
            "assistant-open" => {
                if let Some(window)=current.get_webview_window("main") {
                    let _=window.show();
                    let _=window.set_focus();
                }
            },
            "assistant-quit" => { current.exit(0); },
            "avatar-tts-auto" => { if let Err(error)=toggle_speech(&current) { let _=current.emit("assistant-tts-error",error); } },
            "avatar-toggle" => { let _=set_visible(&current,!actual_visible(&current)); },
            "avatar-model" => {
                let selected=current.clone();
                current.dialog().file().add_filter("VRM model",&["vrm"]).pick_file(move |file| {
                    let Some(path)=file.and_then(|file|file.into_path().ok()) else {return;};
                    if let Err(error)=import_model_from_path(&selected,&path) { let _=selected.emit("avatar-preferences-error",error); }
                });
            },
            "avatar-credits" => {
                let state=current.state::<TrayState>();let bytes=read_selected_model_bytes(&current,&state).ok();
                let credit=bytes.and_then(|bytes|model_credit(&bytes)).unwrap_or_else(||"Choose a model to inspect its embedded author and license.".into());
                current.dialog().message(credit).title("Model credits").show(|_|{});
            },
            "avatar-debug"=>{
                let state=current.state::<TrayState>();let enabled=!state.debug.fetch_xor(true,Ordering::SeqCst);
                if let Ok(item)=state.debug_item.lock(){if let Some(item)=item.as_ref(){let _=item.set_text(if enabled{"Hide window outlines"}else{"Show window outlines"});}};
                #[cfg(target_os="macos")] if let Ok(handle)=current.state::<OverlayState>().0.lock(){if let Some(handle)=*handle{unsafe{ffi::assistant_avatar_overlay_debug(handle as *mut _,enabled)};}}
            },
            "avatar-place-auto"=>placement_mode(&current,0),
            "avatar-place-dock"=>placement_mode(&current,1),
            "avatar-place-bottom"=>placement_mode(&current,2),
            "avatar-place-free"=>placement_mode(&current,3),
            id if id.starts_with("avatar-animation-")=>{
                let kind=id.trim_start_matches("avatar-animation-").to_owned();
                let selected=current.clone();
                current.dialog().file().add_filter("Humanoid animation (FBX or VRMA)",&["fbx","vrma"]).pick_file(move |file|{
                    let Some(path)=file.and_then(|f|f.into_path().ok()) else{return};
                    if !animation_extension(&path){return}
                    if read_animation(&path).is_err(){return;}
                    if let Ok(mut slots)=selected.state::<TrayState>().animations.lock(){slots.insert(kind.clone(),path);}
                    if let Err(error)=save_picker(&selected){let _=selected.emit("avatar-preferences-error",error);}
                    let _=selected.emit_to(AVATAR_WINDOW_LABEL,"avatar-menu",format!("animation-selected:{kind}"));
                });
            },
            "avatar-wave" => {let _=current.emit_to(AVATAR_WINDOW_LABEL,"avatar-menu","wave");},
            "avatar-left" => move_panel(&current,-20.,0.),
            "avatar-right" => move_panel(&current,20.,0.),
            "avatar-up" => move_panel(&current,0.,-20.),
            "avatar-down" => move_panel(&current,0.,20.),
            "avatar-quit" => {
                // Return the borrowed avatar content before closing its source window.
                // IceCreamHarness main and the shared backend remain alive.
                if let Some(window)=current.get_webview_window(AVATAR_WINDOW_LABEL) {
                    super::release(&current.state::<OverlayState>());
                    let _=window.close();
                }
            },
            _ => {},
    }
}
pub fn set_tray_visible(app: &AppHandle<Wry>, visible: bool) -> Result<(), String> {
    let state = app.state::<TrayState>();
    let icon = state.icon.lock().map_err(|_| "Tray ownership lock failed.")?;
    if let Some(icon) = icon.as_ref() { icon.set_visible(visible).map_err(|error| error.to_string())?; }
    Ok(())
}
pub fn install(app: &AppHandle<Wry>) -> tauri::Result<()> {
    let state=ensure_state(app);
    if let Some(path)=std::env::var_os("ASSISTANT_AVATAR_INITIAL_THINKING_PATH"){let path=PathBuf::from(path);if path.is_absolute()&&path.extension().is_some_and(|v|v.eq_ignore_ascii_case("fbx")){state.animations.lock().unwrap().insert("thinking".into(),path);}}
    if let Some(path)=std::env::var_os("ASSISTANT_AVATAR_INITIAL_WAVE_PATH"){let path=PathBuf::from(path);if path.is_absolute()&&path.extension().is_some_and(|v|v.eq_ignore_ascii_case("fbx")){state.animations.lock().unwrap().insert("wave".into(),path);}}
    for (variable,kind) in [("ASSISTANT_AVATAR_INITIAL_IDLE_PATH","idle"),("ASSISTANT_AVATAR_INITIAL_IDLE_ALT_PATH","idle-alt")] {
        if let Some(path)=std::env::var_os(variable){let path=PathBuf::from(path);if path.is_absolute()&&path.extension().is_some_and(|v|v.eq_ignore_ascii_case("fbx")){state.animations.lock().unwrap().insert(kind.into(),path);}}
    }
    drop(state);
    if let Some(path)=std::env::var_os("ASSISTANT_AVATAR_INITIAL_MODEL_PATH") {
        let path=PathBuf::from(path);
        if path.is_absolute() && path.extension().is_some_and(|value|value.eq_ignore_ascii_case("vrm")) { let _=import_model_from_path(app,&path); }
    }
    let open=MenuItem::with_id(app,"assistant-open","Open Avatar",true,None::<&str>)?;
    let exit=MenuItem::with_id(app,"assistant-quit","Quit Avatar",true,None::<&str>)?;
    let toggle=MenuItem::with_id(app,"avatar-toggle",label(true),true,None::<&str>)?;
    let choose=MenuItem::with_id(app,"avatar-model","Choose VRM…",true,None::<&str>)?;
    let wave=MenuItem::with_id(app,"avatar-wave","Wave",true,None::<&str>)?;
    let left=MenuItem::with_id(app,"avatar-left","Move left",true,None::<&str>)?;
    let right=MenuItem::with_id(app,"avatar-right","Move right",true,None::<&str>)?;
    let up=MenuItem::with_id(app,"avatar-up","Move up",true,None::<&str>)?;
    let down=MenuItem::with_id(app,"avatar-down","Move down",true,None::<&str>)?;
    let auto=MenuItem::with_id(app,"avatar-place-auto","Snap to windows",true,None::<&str>)?;
    let dock=MenuItem::with_id(app,"avatar-place-dock",if cfg!(target_os="windows"){"Sit above taskbar"}else{"Sit above Dock"},true,None::<&str>)?;
    let bottom=MenuItem::with_id(app,"avatar-place-bottom","Sit at display bottom",true,None::<&str>)?;
    let free=MenuItem::with_id(app,"avatar-place-free","Free placement",true,None::<&str>)?;
    let position=Submenu::with_items(app,"Position",true,&[&auto,&dock,&bottom,&free,&left,&right,&up,&down])?;
    let idle=MenuItem::with_id(app,"avatar-animation-idle","Idle…",true,None::<&str>)?;
    let idle_alt=MenuItem::with_id(app,"avatar-animation-idle-alt","Alternate idle…",true,None::<&str>)?;
    let thinking=MenuItem::with_id(app,"avatar-animation-thinking","Thinking…",true,None::<&str>)?;
    let sitting=MenuItem::with_id(app,"avatar-animation-sitting","Sitting…",true,None::<&str>)?;
    let waving=MenuItem::with_id(app,"avatar-animation-wave","Waving…",true,None::<&str>)?;
    let falling=MenuItem::with_id(app,"avatar-animation-fall","Falling…",true,None::<&str>)?;
    let celebrating=MenuItem::with_id(app,"avatar-animation-celebrate","Celebrating…",true,None::<&str>)?;
    let animations=Submenu::with_items(app,"Load animation",true,&[&idle,&idle_alt,&thinking,&sitting,&waving,&falling,&celebrating])?;
    let credits=MenuItem::with_id(app,"avatar-credits","Model credits…",true,None::<&str>)?;
    let quit=MenuItem::with_id(app,"avatar-quit","Close avatar",true,None::<&str>)?;
    let debug=MenuItem::with_id(app,"avatar-debug","Show window outlines",true,None::<&str>)?;
    let host=app.try_state::<super::SpeechSettingsHost>();
    let speech=CheckMenuItem::with_id(app,"avatar-tts-auto","TTS auto-response",host.is_some(),host.as_ref().and_then(|h|(h.read)(app).ok()).unwrap_or(false),None::<&str>)?;
    *app.state::<TrayState>().speech_item.lock().unwrap()=Some(speech.clone());
    let current=app.clone();
    tauri::Listener::listen(app,"assistant-tts-preferences",move |_| {
        let refresh=current.clone();
        let _=current.run_on_main_thread(move || { let _=settings_menu(&refresh); });
    });
    let menu=Menu::with_items(app,&[&open,&toggle,&choose,&position,&animations,&wave,&speech,&debug,&credits,&quit,&exit])?;
    // Window outlines draw macOS Quartz window bounds; Windows has no equivalent overlay yet.
    #[cfg(target_os="windows")] menu.remove(&debug)?;
    *app.state::<TrayState>().toggle.lock().unwrap()=Some(toggle);
    *app.state::<TrayState>().debug_item.lock().unwrap()=Some(debug);
    *app.state::<TrayState>().menu.lock().unwrap()=Some(menu.clone());
    // The tray uses a silhouette with transparent background and eye cutouts.
    // macOS template rendering follows the menu bar's light/dark appearance.
    let tray=TrayIconBuilder::with_id("assistant-avatar-settings").tooltip("Avatar").menu(&menu)
        .icon(tauri::include_image!("../../../../apps/desktop/src-tauri/icons/tray.png"))
        .icon_as_template(cfg!(target_os="macos"));
    let icon=tray.on_menu_event(|app,event| {
        let id=event.id.as_ref().to_owned();let current=app.clone();
        let _=app.run_on_main_thread(move || handle_menu_action(&current,&id));
    }).build(app)?;
    *app.state::<TrayState>().icon.lock().unwrap()=Some(icon);
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test] fn visibility_labels_match_repeated_toggles() {let mut visible=true;for _ in 0..10 {assert_eq!(label(visible),if visible {"Hide avatar"} else {"Show avatar"});visible=!visible;}assert!(visible);}
    #[test] fn being_away_does_not_change_the_persons_own_hide_choice() {
        let state=TrayState::default();assert!(shown(&state));
        state.away.store(true,Ordering::SeqCst);assert!(!shown(&state)&&state.visible.load(Ordering::SeqCst));
        state.visible.store(false,Ordering::SeqCst);state.away.store(false,Ordering::SeqCst);assert!(!shown(&state));
    }
    #[test] fn model_read_rejects_non_vrm_and_missing_selection() {assert!(read_model(Path::new("/not/a/model.txt")).is_err());assert!(read_model(Path::new("/not/a/model.vrm")).is_err());}
    #[test] fn model_ids_reject_unsafe_paths() {assert!(valid_model_id("abc-123"));assert!(!valid_model_id(""));assert!(!valid_model_id("../escape"));assert!(!valid_model_id("a/b"));}
}
