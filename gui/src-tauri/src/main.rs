#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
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
            let mut command = Command::new(&server);
            command
                .current_dir(&runtime)
                .env("PI_WEB_ENV_FILE", env_file)
                .env("HOST", "127.0.0.1")
                .env("PORT", port.to_string())
                .env("PI_DIR", data.join("pi"))
                .env("PI_WS", data.join("workspace"))
                .env("PI_WEB_DATA_DIR", data.join("data"))
                .env("PI_WEB_TERM_BRIDGE", "pipes");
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
