//! Shipping Avatar composition with a unique data directory for the local UI scenario.

fn main() {
    let run = std::env::var("AVATAR_RESEARCHERS_TEST_RUN").expect("temporary researchers test run");
    assert!(run.len() == 12 && run.bytes().all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase()));
    let identifier = format!("app.openrtc.avatar.researchers-{run}");
    let http_port = std::env::var("AVATAR_RESEARCHERS_FABRIC_HTTP_PORT")
        .expect("temporary researchers Fabric HTTP port").parse().expect("valid Fabric HTTP port");
    let proxy_port = std::env::var("AVATAR_RESEARCHERS_FABRIC_PROXY_PORT")
        .expect("temporary researchers Fabric proxy port").parse().expect("valid Fabric proxy port");
    let identity = assistant_desktop::NativeProductIdentity::namespaced(&identifier, http_port, proxy_port)
        .expect("isolated test identity");
    let mut context = tauri::generate_context!();
    context.config_mut().identifier = identifier;
    assistant_desktop::run_standalone(context, identity);
}
