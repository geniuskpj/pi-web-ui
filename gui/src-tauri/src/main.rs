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

#[cfg(target_os = "windows")]
const SERVER_NAME: &str = "pi-web-ui.exe";
#[cfg(not(target_os = "windows"))]
const SERVER_NAME: &str = "pi-web-ui";

// photon-node reads its WASM from disk beside the executable at runtime, so it
// must sit next to the extracted sidecar (not just in the release archive).
const PHOTON_BYTES: &[u8] = include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/runtime/photon_rs_bg.wasm"));
const PHOTON_NAME: &str = "photon_rs_bg.wasm";

fn write_if_changed(path: &Path, bytes: &[u8]) -> io::Result<()> {
    if fs::read(path).map(|old| old.as_slice() == bytes).unwrap_or(false) {
        return Ok(());
    }
    fs::write(path, bytes)
}

fn unused_port() -> io::Result<u16> {
    Ok(TcpListener::bind(("127.0.0.1", 0))?.local_addr()?.port())
}

/// A wildcard bind host (`0.0.0.0`, `::`, …) is valid for `bind(2)` but not for
/// connecting to the sidecar nor for the WebView — Chromium refuses
/// http://0.0.0.0/ outright (ERR_ADDRESS_INVALID). Probe and navigate via loopback.
fn loopback_host(host: &str) -> &str {
    match host.trim() {
        "" | "0.0.0.0" | "0.0.0.0/0" | "::0" | "::" | "[::]" | "0:0:0:0:0:0:0:0" | "::ffff:0.0.0.0" => {
            if host.trim().contains(':') { "::1" } else { "127.0.0.1" }
        }
        other => other,
    }
}

fn url_host(host: &str) -> String {
    if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_string()
    }
}

fn escape_html(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

fn env_text(path: &Path) -> String {
    let Ok(bytes) = fs::read(path) else { return String::new() };
    if bytes.starts_with(&[0xff, 0xfe]) {
        let units: Vec<u16> = bytes[2..].chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
        String::from_utf16_lossy(&units)
    } else if bytes.starts_with(&[0xfe, 0xff]) {
        let units: Vec<u16> = bytes[2..].chunks_exact(2).map(|c| u16::from_be_bytes([c[0], c[1]])).collect();
        String::from_utf16_lossy(&units)
    } else {
        let start = if bytes.starts_with(&[0xef, 0xbb, 0xbf]) { 3 } else { 0 };
        String::from_utf8_lossy(&bytes[start..]).trim_start_matches('\u{feff}').to_string()
    }
}

fn configured_value(path: &Path, wanted: &str) -> Option<String> {
    env_text(path).lines().find_map(|line| {
        let (raw_key, raw_value) = line.split_once('=')?;
        let key = raw_key.trim().trim_start_matches('\u{feff}');
        let key = key.strip_prefix("export ").unwrap_or(key).trim();
        if key != wanted { return None; }
        let value = raw_value.trim();
        if value.len() >= 2 && ((value.starts_with('"') && value.ends_with('"')) || (value.starts_with('\'') && value.ends_with('\''))) {
            Some(value[1..value.len() - 1].to_string())
        } else {
            Some(value.to_string())
        }
    })
}

fn configured_keys(path: &Path) -> HashSet<String> {
    env_text(path).lines()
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
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mut permissions = fs::metadata(&server)?.permissions();
                permissions.set_mode(0o755);
                fs::set_permissions(&server, permissions)?;
            }
            // photon reads its WASM from disk beside the executable; without it
            // image resizing silently degrades. Best-effort: never block startup.
            let _ = write_if_changed(&runtime.join(PHOTON_NAME), PHOTON_BYTES);
            // Remove sidecars from retired layouts (the Node-era GUI extracted a
            // ~91 MB node.exe here); without this they linger forever.
            for stale in ["node", "node.exe", "server.mjs", "session-worker.mjs", "stop.mjs"] {
                let _ = fs::remove_file(runtime.join(stale));
            }

            let port = unused_port()?;
            let data = app.path().app_data_dir()?;
            let install_dir = std::env::current_exe()
                .ok()
                .and_then(|exe| exe.parent().map(|dir| dir.to_path_buf()))
                .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "cannot locate the desktop executable"))?;
            // Per-user config wins; otherwise accept an optional .env beside the
            // desktop executable. The sidecar resolves this through PI_WEB_ENV_FILE.
            let mut env_file = data.join(".env");
            if !env_file.exists() {
                env_file = install_dir.join(".env");
            }
            let configured = configured_keys(&env_file);
            let configured_port = configured_value(&env_file, "PORT")
                .or_else(|| configured_value(&env_file, "PI_WEB_PORT"))
                .and_then(|value| value.parse::<u16>().ok())
                .filter(|value| *value > 0);
            let app_port = configured_port.unwrap_or(port);
            let app_host = configured_value(&env_file, "HOST")
                .or_else(|| configured_value(&env_file, "PI_WEB_HOST"))
                .unwrap_or_else(|| "127.0.0.1".to_string());
            let runtime_modules = install_dir.join("runtime").join("node_modules");
            let mut command = Command::new(&server);
            command
                .current_dir(&install_dir)
                .env("PI_WEB_PACKAGED", "1")
                .env("PI_WEB_ENV_FILE", env_file)
                .env("HOST", app_host.clone());
            if configured_port.is_none() {
                command.env("PORT", app_port.to_string());
            }
            // Do not invent a Tauri-specific session location: the server uses
            // PI_DIR/web-data (or explicit .env paths), like the Bun package.
            if !configured.contains("PI_WEB_TERM_BRIDGE") {
                command.env("PI_WEB_TERM_BRIDGE", "pipes");
            }
            if runtime_modules.is_dir() {
                command.env("PI_WEB_RUNTIME_MODULES", runtime_modules);
            }
            *child.lock().expect("sidecar mutex") = Some(command.spawn()?);

            let window = app.get_webview_window("main").expect("main window");
            let poll_host = loopback_host(&app_host).to_string();
            let child_for_poll = Arc::clone(&child);
            thread::spawn(move || {
                let show_start_error = |detail: &str| {
                    let safe = escape_html(detail);
                    let html = format!(
                        "<!doctype html><html><head><meta charset=\"utf-8\"><title>pi web</title>\
                         <style>body{{background:#111318;color:#d7dce5;font:14px/1.6 system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0}}\
                         main{{max-width:560px;padding:24px}}h1{{font-size:16px}}code{{background:#1c2030;padding:1px 6px;border-radius:4px}}</style>\
                         </head><body><main><h1>pi web failed to start</h1><p>{safe}</p>\
                         <p>Check the daily log under the pi data directory (<code>web-data/logs/</code>) or run the desktop build from a terminal to see the server output.</p></main></body></html>"
                    );
                    let js = format!("document.open();document.write({html:?});document.close()");
                    let _ = window.eval(&js);
                };
                let deadline = std::time::Instant::now() + Duration::from_secs(30);
                loop {
                    // Sidecar died before binding (bad .env, port already in use, …)?
                    // Surface it instead of spinning the splash forever.
                    let exited = match child_for_poll.lock() {
                        Ok(mut guard) => guard.as_mut().and_then(|c| c.try_wait().ok().flatten()),
                        Err(_) => None,
                    };
                    if let Some(status) = exited {
                        show_start_error(&format!("The local pi web server exited before it became ready ({status}). If the configured PORT is already in use, free it or change PORT in the .env next to the app."));
                        return;
                    }
                    if TcpStream::connect((poll_host.as_str(), app_port)).is_ok() {
                        let url = format!("http://{}:{app_port}/", url_host(&poll_host))
                            .parse()
                            .expect("loopback URL");
                        if let Err(error) = window.navigate(url) {
                            eprintln!("pi web: failed to open the local UI: {error}");
                            show_start_error(&format!("The local UI could not be opened ({error})."));
                        }
                        return;
                    }
                    if std::time::Instant::now() >= deadline {
                        show_start_error("The local pi web server did not become ready within 30 seconds. If the configured PORT is already in use, free it or change PORT in the .env next to the app.");
                        return;
                    }
                    thread::sleep(Duration::from_millis(100));
                }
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
