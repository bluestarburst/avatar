//! Isolated headless CLI host for running a secondary Avatar instance
//! (separate bundle identifier, app data, Hermes home, credentials, Fabric
//! ports, and control endpoint) alongside a primary desktop Avatar install.
//!
//! Example:
//!   avatar-headless --instance app.openrtc.avatar.reviewer \
//!     --fabric-http-port 7437 --fabric-proxy-port 7438 \
//!     --computer-name "Demo Computer"
//!
//! Pass `--visible` once if you need the window visible for interactive sign-in.

use assistant_desktop::NativeProductIdentity;
use std::path::PathBuf;

struct Args {
    instance: String,
    fabric_http_port: u16,
    fabric_proxy_port: u16,
    computer_name: Option<String>,
    ctl_socket: Option<PathBuf>,
    visible: bool,
}

fn usage() -> &'static str {
    "Usage: avatar-headless --instance <bundle-id> --fabric-http-port <port> --fabric-proxy-port <port> [--computer-name <name>] [--ctl-socket <path>] [--visible]\n\n\
     Runs an isolated, minimal-footprint Avatar host with no avatar overlay, no local LLM engine auto-resume, and no file search indexing."
}

fn parse_args(raw: impl IntoIterator<Item = String>) -> Result<Args, String> {
    let mut iter = raw.into_iter();
    let mut instance = None;
    let mut fabric_http_port = None;
    let mut fabric_proxy_port = None;
    let mut computer_name = None;
    let mut ctl_socket = None;
    let mut visible = false;

    while let Some(flag) = iter.next() {
        match flag.as_str() {
            "-h" | "--help" => {
                println!("{}", usage());
                std::process::exit(0);
            }
            "--instance" => {
                instance = Some(iter.next().ok_or("--instance requires a bundle identifier")?);
            }
            "--fabric-http-port" => {
                let value = iter.next().ok_or("--fabric-http-port requires a port number")?;
                fabric_http_port = Some(value.parse::<u16>().map_err(|_| format!("invalid --fabric-http-port: {value}"))?);
            }
            "--fabric-proxy-port" => {
                let value = iter.next().ok_or("--fabric-proxy-port requires a port number")?;
                fabric_proxy_port = Some(value.parse::<u16>().map_err(|_| format!("invalid --fabric-proxy-port: {value}"))?);
            }
            "--computer-name" => {
                let value = iter.next().ok_or("--computer-name requires a display name")?;
                let trimmed = value.trim();
                if trimmed.is_empty() {
                    return Err("--computer-name cannot be empty".into());
                }
                computer_name = Some(trimmed.to_string());
            }
            "--ctl-socket" => {
                let value = iter.next().ok_or("--ctl-socket requires a socket or pipe path")?;
                if value.trim().is_empty() {
                    return Err("--ctl-socket cannot be empty".into());
                }
                ctl_socket = Some(PathBuf::from(value));
            }
            "--visible" => {
                visible = true;
            }
            other => return Err(format!("unknown argument: {other}\n\n{}", usage())),
        }
    }

    Ok(Args {
        instance: instance.ok_or_else(|| format!("missing --instance\n\n{}", usage()))?,
        fabric_http_port: fabric_http_port.ok_or_else(|| format!("missing --fabric-http-port\n\n{}", usage()))?,
        fabric_proxy_port: fabric_proxy_port.ok_or_else(|| format!("missing --fabric-proxy-port\n\n{}", usage()))?,
        computer_name,
        ctl_socket,
        visible,
    })
}

fn default_ctl_socket(instance: &str) -> Result<PathBuf, String> {
    #[cfg(windows)]
    {
        Ok(PathBuf::from(format!(r"\\.\pipe\openrtc-avatar-ctl-{instance}")))
    }
    #[cfg(not(windows))]
    {
        dirs::data_dir()
            .map(|dir| dir.join(instance).join("ctl").join("control.sock"))
            .ok_or_else(|| "Cannot determine application data directory for control socket".into())
    }
}

fn main() {
    let args = match parse_args(std::env::args().skip(1)) {
        Ok(args) => args,
        Err(error) => {
            eprintln!("{error}");
            std::process::exit(2);
        }
    };

    let identity = match NativeProductIdentity::namespaced(
        &args.instance,
        args.fabric_http_port,
        args.fabric_proxy_port,
    )
    .and_then(NativeProductIdentity::with_headless_host)
    {
        Ok(identity) => identity,
        Err(error) => {
            eprintln!("Invalid headless instance configuration: {error}");
            std::process::exit(2);
        }
    };

    let ctl_socket = match args.ctl_socket {
        Some(path) => path,
        None => match default_ctl_socket(&args.instance) {
            Ok(path) => path,
            Err(error) => {
                eprintln!("{error}");
                std::process::exit(2);
            }
        },
    };
    std::env::set_var("ASSISTANT_CTL_SOCKET", &ctl_socket);

    if let Some(name) = args.computer_name.as_deref() {
        #[cfg(windows)]
        std::env::set_var("COMPUTERNAME", name);
        #[cfg(not(windows))]
        std::env::set_var("HOSTNAME", name);
    }

    let mut context = tauri::generate_context!();
    context.config_mut().identifier = args.instance.clone();
    for window in &mut context.config_mut().app.windows {
        if window.label == "main" {
            window.visible = args.visible;
            window.title = format!("Avatar ({})", args.instance);
        }
    }

    eprintln!(
        "[avatar-headless] starting instance={} visible={} fabric=127.0.0.1:{}/{} ctl={}",
        args.instance,
        args.visible,
        args.fabric_http_port,
        args.fabric_proxy_port,
        ctl_socket.display()
    );

    assistant_desktop::run_with_native_composition(context, identity, |builder| builder);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_required_and_optional_flags() {
        let parsed = parse_args([
            "--instance", "app.openrtc.avatar.reviewer",
            "--fabric-http-port", "7437",
            "--fabric-proxy-port", "7438",
            "--computer-name", "Demo Computer",
        ].map(String::from)).unwrap();
        assert_eq!(parsed.instance, "app.openrtc.avatar.reviewer");
        assert_eq!(parsed.fabric_http_port, 7437);
        assert_eq!(parsed.fabric_proxy_port, 7438);
        assert_eq!(parsed.computer_name.as_deref(), Some("Demo Computer"));
        assert!(!parsed.visible);
    }

    #[test]
    fn default_ctl_socket_is_scoped_to_instance() {
        let path = default_ctl_socket("app.openrtc.avatar.reviewer").unwrap();
        let rendered = path.to_string_lossy();
        assert!(rendered.contains("app.openrtc.avatar.reviewer"));
        assert_ne!(rendered, r"\\.\pipe\openrtc-avatar-ctl");
    }
}
