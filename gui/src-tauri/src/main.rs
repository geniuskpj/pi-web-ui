#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    collections::HashSet,
    fs,
    io,
    net::{TcpListener, TcpStream},
    path::Path,
    process::{Child, Command},
    sync::{Arc, Mutex},
    thread,
    time::Duration,
};
use tauri::{Manager, RunEvent};

#[cfg(target_os = "windows")]
const SERVER_BYTES: &[u8] = include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/runtime/pi-web-ui.exe"));
#[cfg(not(target_os = "windows"))]
const SERVER_BYTES: &[u8] = include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/runtime/pi-web-ui"));
const PHOTON_BYTES: &[u8] = include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/runtime/photon_rs_bg.wasm"));

#[cfg(target_os = "windows")]
const SERVER_NAME: &str = "pi-web-ui.exe";
#[cfg(not(target_os = "windows"))]
const SERVER_NAME: &str = "pi-web-ui";

fn write_if_changed(path: &Path, bytes: &[u8]) -> io::Result<()> {
    if fs::read(path).map(|old| old.as_slice() == bytes).unwrap_or(false) {
        return Ok(());
    }
    fs::write(path, bytes)
}

fn unused_port() -> io::Result<u16> {
    Ok(TcpListener::bind(("127.0.0.1", 0))?.local_addr()?.port())
}

fn configured_keys(path: &Path) -> HashSet<String> {
    let Ok(bytes) = fs::read(path) else { return HashSet::new() };
    let text = if bytes.starts_with(&[0xff, 0xfe]) {
        let units: Vec<u16> = bytes[2..].chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
        String::from_utf16_lossy(&units)
    } else if bytes.starts_with(&[0xfe, 0xff]) {
        let units: Vec<u16> = bytes[2..].chunks_exact(2).map(|c| u16::from_be_bytes([c[0], c[1]])).collect();
        String::from_utf16_lossy(&units)
    } else {
        let start = if bytes.starts_with(&[0xef, 0xbb, 0xbf]) { 3 } else { 0 };
        String::from_utf8_lossy(&bytes[start..]).trim_start_matches('\u{feff}').to_string()
    };
    text.lines()
        .filter_map(|line| {
            let (raw_key, _) = line.split_once('=')?;
            let key = raw_key.trim().trim_start_matches('\u{feff}');
            let key = key.strip_prefix("export ").unwrap_or(key).trim();
            if key.chars().next().is_some_and(|c| c.is_ascii_alphabetic() || c == '_') {
                Some(key.to_string())
            } else {
                None
            }
        })
        .collect()
}

fn main() {
    let child: Arc<Mutex<Option<Child>>> = Arc::new(Mutex::new(None));
    let child_on_run = Arc::clone(&child);
    let app = tauri::Builder::default()
        .setup(move |app| {
            let app_data = app.path().app_data_dir()?;
            let runtime = app_data.join("runtime");
            fs::create_dir_all(&runtime)?;
            let server = runtime.join(SERVER_NAME);
            write_if_changed(&server, SERVER_BYTES)?;
            write_if_changed(&runtime.join("photon_rs_bg.wasm"), PHOTON_BYTES)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mut permissions = fs::metadata(&server)?.permissions();
                permissions.set_mode(0o755);
                fs::set_permissions(&server, permissions)?;
            }

            let port = unused_port()?;
            let data = app.path().app_data_dir()?;
            fs::create_dir_all(data.join("workspace"))?;
            fs::create_dir_all(data.join("pi"))?;
            // Per-user config wins; otherwise accept an optional .env beside the
            // desktop executable. The sidecar resolves this through PI_WEB_ENV_FILE.
            let mut env_file = data.join(".env");
            if !env_file.exists() {
                if let Some(install_dir) = std::env::current_exe().ok().and_then(|exe| exe.parent().map(|dir| dir.to_path_buf())) {
                    env_file = install_dir.join(".env");
                }
            }
            let configured = configured_keys(&env_file);
            let mut command = Command::new(&server);
            command
                .current_dir(&runtime)
                .env("PI_WEB_ENV_FILE", env_file)
                .env("HOST", "127.0.0.1")
                .env("PORT", port.to_string());
            // GUI values are defaults, not overrides: an explicitly configured
            // directory/backend must survive the sidecar launch.
            if !configured.contains("PI_DIR") {
                command.env("PI_DIR", data.join("pi"));
            }
            if !configured.contains("PI_WS") {
                command.env("PI_WS", data.join("workspace"));
            }
            if !configured.contains("PI_WEB_DATA_DIR") {
                command.env("PI_WEB_DATA_DIR", data.join("data"));
            }
            if !configured.contains("PI_WEB_TERM_BRIDGE") {
                command.env("PI_WEB_TERM_BRIDGE", "pipes");
            }
            *child.lock().expect("sidecar mutex") = Some(command.spawn()?);

            let window = app.get_webview_window("main").expect("main window");
            thread::spawn(move || {
                for _ in 0..150 {
                    if TcpStream::connect(("127.0.0.1", port)).is_ok() {
                        let url = format!("http://127.0.0.1:{port}/")
                            .parse()
                            .expect("loopback URL");
                        if let Err(error) = window.navigate(url) {
                            eprintln!("pi web: failed to open the local UI: {error}");
                        }
                        return;
                    }
                    thread::sleep(Duration::from_millis(100));
                }
                eprintln!("pi web: local server did not become ready; see the application log");
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to build pi web desktop");

    app.run(move |_handle, event| {
        if matches!(event, RunEvent::ExitRequested { .. } | RunEvent::Exit) {
            if let Some(mut child) = child_on_run.lock().expect("sidecar mutex").take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    });
}
