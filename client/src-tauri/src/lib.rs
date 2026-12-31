mod download;
#[cfg(windows)]
mod microphone;
#[cfg(any(windows, test))]
mod microphone_core;
#[cfg(any(windows, target_os = "macos"))]
mod tray;
#[cfg(any(windows, target_os = "macos", test))]
mod tray_core;

/// Brings the main window to the front.
#[cfg(desktop)]
fn show_main(app: &tauri::AppHandle) {
    use tauri::Manager;
    #[cfg(target_os = "macos")]
    tray::cancel_hide(app);
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

#[tauri::command]
fn hide_to_tray(_app: tauri::AppHandle) -> bool {
    #[cfg(any(windows, target_os = "macos"))]
    return tray::hide_on_close(&_app);
    #[cfg(not(any(windows, target_os = "macos")))]
    false
}

/// Show or remove the tray icon, and remember it for the next start.
#[tauri::command]
fn set_tray_visible(app: tauri::AppHandle, visible: bool) -> Result<(), String> {
    #[cfg(any(windows, target_os = "macos"))]
    return tray::set_visible(&app, visible);
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = (app, visible);
        Ok(())
    }
}

/// Colour the tray icon by the most urgent `Activity`; `detail` goes into its tooltip.
#[tauri::command]
fn set_tray_status(app: tauri::AppHandle, status: String, detail: String) -> Result<(), String> {
    #[cfg(any(windows, target_os = "macos"))]
    return tray::set_status(&app, &status, &detail);
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = (app, status, detail);
        Ok(())
    }
}

/// The same as the window's own close button, for the page's shortcut.
#[tauri::command]
fn close_window(window: tauri::WebviewWindow) -> Result<(), String> {
    #[cfg(desktop)]
    return window.close().map_err(|e| e.to_string());
    #[cfg(not(desktop))]
    {
        let _ = window;
        Ok(())
    }
}

#[cfg(desktop)]
mod file_clipboard;
#[cfg(desktop)]
mod file_clipboard_core;
#[cfg(desktop)]
mod media_duck;
#[cfg(desktop)]
mod media_duck_core;

#[cfg(not(desktop))]
mod file_clipboard {
    #[tauri::command]
    pub async fn copy_file_to_clipboard() -> Result<(), String> {
        Err("not available on this platform".into())
    }
}

#[cfg(not(desktop))]
mod media_duck {
    #[tauri::command]
    pub async fn set_media_duck(_duck: bool, _level: f32, _seq: Option<u64>) -> Result<(), String> {
        Ok(())
    }
}

/// Windows toast whose click raises the window and tells the page which session to open.
/// The notification plugin shows toasts without any activation handler, so a click did nothing.
#[cfg(windows)]
#[tauri::command]
fn show_toast(app: tauri::AppHandle, title: String, body: Option<String>, session_id: Option<String>) -> Result<(), String> {
    use tauri::{Emitter, Manager};
    use tauri_winrt_notification::Toast;
    // Same rule as tauri-plugin-notification: the real app id only for an installed build.
    let installed = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
        .map(|d| !(d.ends_with("target\\debug") || d.ends_with("target\\release")))
        .unwrap_or(false);
    let id = app.config().identifier.clone();
    let app_id = if installed { id.as_str() } else { Toast::POWERSHELL_APP_ID };
    let handle = app.clone();
    let mut toast = Toast::new(app_id).title(&title);
    if let Some(b) = body.as_deref() {
        toast = toast.text1(b);
    }
    toast
        .on_activated(move |_| {
            if let Some(w) = handle.get_webview_window("main") {
                let _ = w.show();
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
            if let Some(sid) = session_id.clone().filter(|s| !s.is_empty()) {
                let _ = handle.emit("pipaya://open-session", sid);
            }
            Ok(())
        })
        .show()
        .map_err(|e| e.to_string())
}

#[cfg(not(windows))]
#[tauri::command]
fn show_toast() {}

/// The server bundled with the desktop app (sidecar), loopback-only unless the settings (or `PIPAYA_APP_HOST`) say otherwise.
#[cfg(desktop)]
mod local_server {
    use std::io::Read;
    use std::net::{SocketAddr, TcpListener, TcpStream};
    use std::process::{Child, Command, Stdio};
    use std::sync::{Arc, Mutex, MutexGuard};
    use std::time::{Duration, Instant};
    use tauri::Manager;

    /// Bundle identifier of canary builds (`client/scripts/release-config.ts`).
    pub(super) const CANARY_ID: &str = "work.pipaya.app.canary";
    /// Bundle identifier of stable builds (`tauri.conf.json`).
    const STABLE_ID: &str = "work.pipaya.app";

    /// Locks even after a panic elsewhere poisoned the mutex: what it guards (a child handle, an address) is still valid,
    /// and stopping the server on exit must not fail because of an earlier panic.
    fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
        m.lock().unwrap_or_else(|e| e.into_inner())
    }

    #[derive(Default)]
    pub struct State {
        // A login launch can race the webview's normal local_server request.
        lifecycle: Mutex<Lifecycle>,
        child: Mutex<Option<Child>>,
        info: Mutex<Option<Info>>,
    }

    #[derive(Clone, serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct Info {
        base_url: String,
        token: String,
    }

    /// Where the bundled server listens, chosen in the settings screen (`server-bind.json` in the app data dir).
    #[derive(Clone, Default, serde::Serialize, serde::Deserialize)]
    #[serde(rename_all = "camelCase", default)]
    pub struct Bind {
        /// Empty means loopback only.
        host: String,
        /// 0 means "the channel's default port (8788, canary 8789) if free, else any".
        port: u16,
    }

    fn bind_file(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
        let dir = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        Ok(dir.join("server-bind.json"))
    }

    /// Write the setting file, or remove it when `text` is None (back to the default).
    fn write_bind(file: &std::path::Path, text: Option<&str>) -> Result<(), String> {
        match text {
            Some(t) => std::fs::write(file, t).map_err(|e| e.to_string()),
            None => match std::fs::remove_file(file) {
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
                _ => Ok(()),
            },
        }
    }

    fn read_bind(app: &tauri::AppHandle) -> Bind {
        bind_file(app)
            .ok()
            .and_then(|f| std::fs::read_to_string(f).ok())
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_default()
    }

    /// Address the bundled server binds to: the saved setting, else `PIPAYA_APP_HOST`, else loopback.
    fn bind_host(saved: &Bind) -> String {
        let pick = |h: &str| Some(h.trim().to_string()).filter(|h| !h.is_empty());
        pick(&saved.host)
            .or_else(|| std::env::var("PIPAYA_APP_HOST").ok().and_then(|h| pick(&h)))
            .unwrap_or_else(|| "127.0.0.1".into())
    }

    /// Address the app itself uses to reach the server (a wildcard bind is reached via loopback).
    fn connect_host(bind: &str) -> String {
        match bind.parse::<std::net::IpAddr>() {
            Ok(std::net::IpAddr::V4(ip)) if ip.is_unspecified() => "127.0.0.1".into(),
            Ok(std::net::IpAddr::V6(ip)) if ip.is_unspecified() => "::1".into(),
            _ => bind.to_string(),
        }
    }

    fn format_host_port(host: &str, port: u16) -> String {
        if host.contains(':') && !host.starts_with('[') {
            format!("[{host}]:{port}")
        } else {
            format!("{host}:{port}")
        }
    }

    /// Where a canary takes its configuration from on its first start (`server/src/seed.ts`): the stable desktop app's
    /// bundled server (its data folder sits next to this app's), then a stable standalone server (`~/.pipaya`).
    fn seed_sources(app: &tauri::AppHandle) -> Option<std::ffi::OsString> {
        if app.config().identifier != CANARY_ID {
            return None;
        }
        let mut dirs = Vec::new();
        if let Some(base) = app.path().app_local_data_dir().ok().and_then(|d| d.parent().map(|p| p.to_path_buf())) {
            dirs.push(base.join(STABLE_ID).join("server"));
        }
        if let Ok(home) = app.path().home_dir() {
            dirs.push(home.join(".pipaya"));
        }
        std::env::join_paths(dirs).ok()
    }

    /// Canary installs next to stable: its own default port keeps both saved addresses stable.
    fn default_port(app: &tauri::AppHandle) -> u16 {
        if app.config().identifier == CANARY_ID { 8789 } else { 8788 }
    }

    fn pick_port(host: &str, saved: &Bind, default: u16) -> Result<u16, String> {
        // An explicit port (setting, else `PIPAYA_APP_PORT`) is tried first; otherwise prefer a
        // stable port so the saved address keeps working across launches. Every accepted host must
        // actually be bindable on a local interface of this machine (never a remote IP).
        let forced = Some(saved.port)
            .filter(|p| *p != 0)
            .or_else(|| std::env::var("PIPAYA_APP_PORT").ok().and_then(|p| p.trim().parse::<u16>().ok()));
        let mut candidates = Vec::new();
        candidates.extend(forced);
        candidates.extend([default, 0]);
        for p in candidates {
            if let Ok(l) = TcpListener::bind((host, p)) {
                if let Ok(a) = l.local_addr() {
                    return Ok(a.port());
                }
            }
        }
        Err(format!("cannot bind local address: {host}"))
    }

    #[derive(Default)]
    struct Lifecycle {
        exiting: bool,
    }

    impl State {
        fn begin_start(&self) -> Result<MutexGuard<'_, Lifecycle>, String> {
            let guard = lock(&self.lifecycle);
            if guard.exiting {
                return Err("app is exiting".into());
            }
            Ok(guard)
        }
    }

    // The Windows updater calls cleanup_before_exit (drops app resources) then
    // process::exit, bypassing RunEvent::Exit. Release the exe before NSIS starts.
    #[cfg(windows)]
    pub struct StopOnExit(pub Arc<State>);

    #[cfg(windows)]
    impl tauri::Resource for StopOnExit {}

    #[cfg(windows)]
    impl Drop for StopOnExit {
        fn drop(&mut self) {
            stop(&self.0);
        }
    }

    pub fn stop(state: &State) {
        let mut guard = lock(&state.lifecycle);
        guard.exiting = true;
        stop_child(state);
    }

    #[cfg(all(test, windows))]
    #[test]
    fn updater_cleanup_blocks_late_server_requests() {
        let state = Arc::new(State::default());
        let mut resources = tauri::ResourceTable::default();
        resources.add(StopOnExit(state.clone()));
        assert!(state.begin_start().is_ok());
        drop(resources);
        assert!(state.begin_start().is_err());
        stop(&state); // Normal exit may run the same cleanup again.
    }

    fn stop_child(state: &State) {
        if let Some(mut c) = lock(&state.child).take() {
            let _ = c.kill();
            let _ = c.wait();
        }
        *lock(&state.info) = None;
    }

    fn start(app: &tauri::AppHandle, state: &State) -> Result<Info, String> {
        if let Some(i) = lock(&state.info).clone() {
            return Ok(i);
        }
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let name = if cfg!(windows) && app.config().identifier == CANARY_ID {
            "pipaya-canary-server.exe"
        } else if cfg!(windows) {
            "pipaya-server.exe"
        } else {
            "pipaya-server"
        };
        let bin = exe.parent().ok_or("no exe dir")?.join(name);
        if !bin.exists() {
            return Err(format!("bundled server not found: {}", bin.display()));
        }
        let data = app.path().app_local_data_dir().map_err(|e| e.to_string())?.join("server");
        std::fs::create_dir_all(&data).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&data, std::fs::Permissions::from_mode(0o700));
        }
        let workspace = app.path().home_dir().map_err(|e| e.to_string())?;
        let saved = read_bind(app);
        let host = bind_host(&saved);
        let reach = connect_host(&host);
        let port = pick_port(&host, &saved, default_port(app))?;
        let mut cmd = Command::new(&bin);
        cmd.env("PIPAYA_HOST", &host)
            .env("PIPAYA_PORT", port.to_string())
            .env("PIPAYA_DATA_DIR", &data)
            .env("PIPAYA_WORKSPACE", &workspace)
            .env_remove("PIPAYA_TOKEN")
            .env_remove("PIPAYA_SEED_FROM")
            // Open for as long as this app lives: a server whose app crashed or was killed sees it close, and stops.
            .env("PIPAYA_EXIT_ON_STDIN_END", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if let Some(seed) = seed_sources(app) {
            cmd.env("PIPAYA_SEED_FROM", seed);
        }
        if let Ok(res) = app.path().resource_dir() {
            let skills = res.join("builtin-skills");
            if skills.exists() {
                cmd.env("PIPAYA_BUILTIN_SKILLS", skills);
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        let child = cmd.spawn().map_err(|e| e.to_string())?;
        *lock(&state.child) = Some(child);

        let host_port = format_host_port(&reach, port);
        let addr: SocketAddr = host_port
            .parse()
            .map_err(|_| format!("invalid local socket address: {host_port}"))?;
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            if let Some(c) = lock(&state.child).as_mut() {
                if let Ok(Some(status)) = c.try_wait() {
                    return Err(format!("server exited early: {status}"));
                }
            }
            if TcpStream::connect_timeout(&addr, Duration::from_millis(200)).is_ok() {
                // Re-check child is still alive so a pre-existing listener is not mistaken for an exited child.
                let exited = lock(&state.child)
                    .as_mut()
                    .and_then(|c| c.try_wait().ok().flatten());
                if let Some(status) = exited {
                    return Err(format!("server exited early: {status}"));
                }
                break;
            }
            if Instant::now() > deadline {
                stop_child(state);
                return Err("server did not start in time".into());
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        let mut token = String::new();
        if let Err(e) = std::fs::File::open(data.join("token")).and_then(|mut f| f.read_to_string(&mut token)) {
            // Don't orphan a live sidecar if the webview retries after background startup failed.
            stop_child(state);
            return Err(e.to_string());
        }
        let info = Info { base_url: format!("http://{host_port}"), token: token.trim().to_string() };
        *lock(&state.info) = Some(info.clone());
        Ok(info)
    }

    #[tauri::command]
    pub fn local_server_bind(app: tauri::AppHandle) -> Bind {
        read_bind(&app)
    }

    /// Save where the bundled server listens and restart it there. Reverts the file if it cannot start.
    #[tauri::command]
    pub async fn set_local_server_bind(
        app: tauri::AppHandle,
        state: tauri::State<'_, Arc<State>>,
        host: String,
        port: u16,
    ) -> Result<Info, String> {
        let host = host.trim().to_string();
        if !host.is_empty() && host.parse::<std::net::IpAddr>().is_err() {
            return Err(format!("invalid address: {host}"));
        }
        let file = bind_file(&app)?;
        let next = serde_json::to_string(&Bind { host, port }).map_err(|e| e.to_string())?;
        let st = state.inner().clone();
        tauri::async_runtime::spawn_blocking(move || {
            let _guard = st.begin_start()?;
            let previous = std::fs::read_to_string(&file).ok();
            write_bind(&file, Some(&next))?;
            stop_child(&st);
            match start(&app, &st) {
                Ok(i) => Ok(i),
                Err(e) => {
                    // Put the old setting back and bring the server up where it was.
                    let _ = write_bind(&file, previous.as_deref());
                    stop_child(&st);
                    let _ = start(&app, &st);
                    Err(e)
                }
            }
        })
        .await
        .map_err(|e| e.to_string())?
    }

    #[tauri::command]
    pub async fn local_server(app: tauri::AppHandle, state: tauri::State<'_, Arc<State>>) -> Result<Info, String> {
        let st = state.inner().clone();
        tauri::async_runtime::spawn_blocking(move || {
            let _guard = st.begin_start()?;
            start(&app, &st)
        })
        .await
        .map_err(|e| e.to_string())?
    }

    /// Stop and restart the bundled desktop server so settings and extensions written on disk take effect immediately.
    #[tauri::command]
    pub async fn restart_local_server(app: tauri::AppHandle, state: tauri::State<'_, Arc<State>>) -> Result<Info, String> {
        let st = state.inner().clone();
        tauri::async_runtime::spawn_blocking(move || {
            let _guard = st.begin_start()?;
            stop_child(&st);
            start(&app, &st)
        })
        .await
        .map_err(|e| e.to_string())?
    }

    const CLIENT_STATE_FILE: &str = "client-state.json";
    const MAX_CLIENT_STATE_BYTES: usize = 2 * 1024 * 1024;

    /// Mirror the client's server connections and preferences to this app's local data dir so a sibling canary
    /// install on the same PC can import them without touching WebView storage.
    #[tauri::command]
    pub fn save_client_state(app: tauri::AppHandle, json: String) -> Result<(), String> {
        if json.len() > MAX_CLIENT_STATE_BYTES {
            return Err("client state exceeds 2 MiB".into());
        }
        let dir = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let target = dir.join(CLIENT_STATE_FILE);
        let tmp = dir.join(format!("{CLIENT_STATE_FILE}.tmp"));
        std::fs::write(&tmp, json.as_bytes()).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
        }
        std::fs::rename(&tmp, &target).map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            e.to_string()
        })
    }

    /// Canary builds only: read the stable desktop app's mirrored client state file on this PC, if present.
    #[tauri::command]
    pub fn read_stable_client_state(app: tauri::AppHandle) -> Result<Option<String>, String> {
        if app.config().identifier != CANARY_ID {
            return Ok(None);
        }
        let Some(base) = app
            .path()
            .app_local_data_dir()
            .ok()
            .and_then(|d| d.parent().map(|p| p.to_path_buf()))
        else {
            return Ok(None);
        };
        let path = base.join(STABLE_ID).join(CLIENT_STATE_FILE);
        match std::fs::read_to_string(&path) {
            Ok(s) => Ok(Some(s)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }
}

#[cfg(not(desktop))]
mod local_server {
    #[tauri::command]
    pub fn local_server_bind() {}

    #[tauri::command]
    pub async fn set_local_server_bind(_host: String, _port: u16) -> Result<(), String> {
        Err("not available on this platform".into())
    }

    #[tauri::command]
    pub async fn local_server() -> Result<(), String> {
        Err("not available on this platform".into())
    }

    #[tauri::command]
    pub async fn restart_local_server() -> Result<(), String> {
        Err("not available on this platform".into())
    }

    #[tauri::command]
    pub fn save_client_state(_json: String) -> Result<(), String> {
        Ok(())
    }

    #[tauri::command]
    pub fn read_stable_client_state() -> Result<Option<String>, String> {
        Ok(None)
    }
}

/// The macOS app menu. Without one Tauri adds its default menu, whose File > Close Window (⌘W) and Window > Minimize
/// (⌘M) take those keys before the page sees them, so ⌘W could not be given to another action and ⌘M (the model
/// picker) minimised the window. This is that default menu with both items still there but bound to no key, so the app's
/// own shortcuts get ⌘W (close the window, unless rebound) and ⌘M. Quit, Hide, the Edit items (copy, paste, undo …) and full screen keep their keys.
#[cfg(target_os = "macos")]
fn macos_menu(app: &tauri::AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{AboutMetadata, Menu, MenuItem, PredefinedMenuItem, Submenu};
    let pkg = app.package_info();
    let about = AboutMetadata {
        name: Some(pkg.name.clone()),
        version: Some(pkg.version.to_string()),
        copyright: app.config().bundle.copyright.clone(),
        authors: app.config().bundle.publisher.clone().map(|p| vec![p]),
        ..Default::default()
    };
    let close = MenuItem::with_id(app, MENU_CLOSE_WINDOW, "Close Window", true, None::<&str>)?;
    let minimize = MenuItem::with_id(app, MENU_MINIMIZE, "Minimize", true, None::<&str>)?;
    let app_menu = Submenu::with_items(
        app,
        pkg.name.clone(),
        true,
        &[
            &PredefinedMenuItem::about(app, None, Some(about))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::services(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::quit(app, None)?,
        ],
    )?;
    let file = Submenu::with_items(app, "File", true, &[&close])?;
    let edit = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;
    let view = Submenu::with_items(app, "View", true, &[&PredefinedMenuItem::fullscreen(app, None)?])?;
    let window = Submenu::with_id_and_items(
        app,
        tauri::menu::WINDOW_SUBMENU_ID,
        "Window",
        true,
        &[&minimize, &PredefinedMenuItem::maximize(app, None)?, &PredefinedMenuItem::separator(app)?, &close],
    )?;
    let help = Submenu::with_id_and_items(app, tauri::menu::HELP_SUBMENU_ID, "Help", true, &[])?;
    Menu::with_items(app, &[&app_menu, &file, &edit, &view, &window, &help])
}

#[cfg(target_os = "macos")]
const MENU_CLOSE_WINDOW: &str = "pipaya-close-window";
#[cfg(target_os = "macos")]
const MENU_MINIMIZE: &str = "pipaya-minimize";

/// The keyless Close Window and Minimize items of `macos_menu`, chosen from the menu bar with the mouse.
#[cfg(target_os = "macos")]
fn on_macos_menu(app: &tauri::AppHandle, event: tauri::menu::MenuEvent) {
    use tauri::Manager;
    let Some(window) = app.webview_windows().into_values()
        .find(|w| w.is_focused().unwrap_or(false))
        .or_else(|| app.get_webview_window("main")) else { return };
    match event.id().as_ref() {
        MENU_CLOSE_WINDOW => {
            let _ = window.close();
        }
        MENU_MINIMIZE => {
            let _ = window.minimize();
        }
        _ => {}
    }
}

/// The app has its own shortcuts, so WebView2's browser ones (find, print, reload, zoom, devtools …) must not fire.
#[cfg(windows)]
fn disable_browser_shortcuts(app: &tauri::App) {
    use tauri::Manager;
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings3;
    use windows_core::Interface;
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.with_webview(|webview| unsafe {
            if let Ok(core) = webview.controller().CoreWebView2() {
                if let Ok(settings) = core.Settings() {
                    if let Ok(settings3) = settings.cast::<ICoreWebView2Settings3>() {
                        let _ = settings3.SetAreBrowserAcceleratorKeysEnabled(false);
                    }
                    // No native right-click menu (Print, Save as, Inspect …); the page shows its own where needed.
                    let _ = settings.SetAreDefaultContextMenusEnabled(false);
                }
            }
        });
    }
}

/// The updater unpacks every downloaded installer into `<temp>/pipaya-<version>-updater-*` and never removes it, so each
/// update leaves the whole installer behind. Sweep the old ones at start. Anything younger than an hour is kept: it may
/// be the installer that is still running and about to relaunch the app.
#[cfg(desktop)]
fn sweep_updater_temp() {
    std::thread::spawn(|| {
        let Ok(entries) = std::fs::read_dir(std::env::temp_dir()) else { return };
        let hour = std::time::Duration::from_secs(3600);
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if !(name.starts_with("pipaya-") && name.contains("-updater-")) {
                continue;
            }
            let old = entry
                .metadata()
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| t.elapsed().ok())
                .is_some_and(|age| age > hour);
            if old && entry.path().is_dir() {
                let _ = std::fs::remove_dir_all(entry.path());
            }
        }
    });
}

#[derive(serde::Deserialize)]
struct WindowBounds {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

#[cfg(desktop)]
fn restore_bounds(child: &tauri::WebviewWindow, bounds: Option<WindowBounds>) {
    let Some(b) = bounds else { return };
    let Ok(monitors) = child.available_monitors() else {
        return;
    };
    for monitor in monitors {
        let area = monitor.work_area();
        let scale = monitor.scale_factor();
        let x = (b.x as f64 * scale) as i32;
        let y = (b.y as f64 * scale) as i32;
        let left = area.position.x;
        let top = area.position.y;
        let right = left + area.size.width as i32;
        let bottom = top + area.size.height as i32;
        if x < left || x >= right || y < top || y >= bottom {
            continue;
        }
        let width = ((b.width as f64 * scale) as u32).min(area.size.width);
        let height = ((b.height as f64 * scale) as u32).min(area.size.height);
        let _ = child.set_size(tauri::PhysicalSize::new(width, height));
        let _ = child.set_position(tauri::PhysicalPosition::new(
            x.min(right - width as i32),
            y.min(bottom - height as i32),
        ));
        break;
    }
}

#[tauri::command]
async fn session_window(
    window: tauri::WebviewWindow,
    bounds: Option<WindowBounds>,
    action: String,
    server: String,
    session: String,
) -> Result<(), String> {
    #[cfg(desktop)]
    {
        use std::hash::{Hash, Hasher};
        use tauri::Manager;
        let app = window.app_handle();
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        (&server, &session).hash(&mut hasher);
        let label = format!("conversation-{:016x}", hasher.finish());
        let existing = app.get_webview_window(&label);
        let target = match (window.label(), action.as_str()) {
            ("main" | "graph", "open") => match existing {
                Some(w) => w,
                None => {
                    let route = serde_json::json!({"server": server, "session": session});
                    let child =
                        tauri::WebviewWindowBuilder::new(app, label, tauri::WebviewUrl::default())
                            .title("pipaya")
                            .inner_size(760.0, 800.0)
                            .min_inner_size(400.0, 360.0)
                            .disable_drag_drop_handler()
                            .initialization_script(format!("window.__PIPAYA_SESSION__ = {route};"))
                            .build()
                            .map_err(|e| e.to_string())?;
                    restore_bounds(&child, bounds);
                    child
                }
            },
            ("main", "dock") => {
                if let Some(child) = existing {
                    child.close().map_err(|e| e.to_string())?;
                }
                window
            }
            (caller, "close") if caller == label => {
                return window.close().map_err(|e| e.to_string())
            }
            _ => return Err("Invalid session window action".into()),
        };
        #[cfg(target_os = "macos")]
        if target.label() == "main" {
            tray::cancel_hide(target.app_handle());
        }
        target.show().map_err(|e| e.to_string())?;
        target.unminimize().map_err(|e| e.to_string())?;
        target.set_focus().map_err(|e| e.to_string())
    }
    #[cfg(not(desktop))]
    {
        let _ = (window, action, server, session, bounds);
        Err("Desktop only".into())
    }
}

// Keep creation native: the frontend cannot choose a URL, inject scripts or create arbitrary windows.
#[tauri::command]
async fn graph_window(
    window: tauri::WebviewWindow,
    bounds: Option<WindowBounds>,
    action: String,
) -> Result<(), String> {
    #[cfg(desktop)]
    {
        use tauri::Manager;
        let app = window.app_handle();
        let target = match (window.label(), action.as_str()) {
            ("main", "open") => match app.get_webview_window("graph") {
                Some(graph) => graph,
                None => {
                    let child = tauri::WebviewWindowBuilder::new(
                        app,
                        "graph",
                        tauri::WebviewUrl::default(),
                    )
                    .title("pipaya")
                    .inner_size(1120.0, 800.0)
                    .min_inner_size(640.0, 480.0)
                    .disable_drag_drop_handler()
                    .initialization_script("window.__PIPAYA_GRAPH__ = true;")
                    .build()
                    .map_err(|e| e.to_string())?;
                    restore_bounds(&child, bounds);
                    child
                }
            },
            ("main", "focus") => window,
            ("graph", "close") => return window.close().map_err(|e| e.to_string()),
            _ => return Err("Invalid graph window action".into()),
        };
        #[cfg(target_os = "macos")]
        if target.label() == "main" {
            tray::cancel_hide(target.app_handle());
        }
        target.show().map_err(|e| e.to_string())?;
        target.unminimize().map_err(|e| e.to_string())?;
        target.set_focus().map_err(|e| e.to_string())
    }
    #[cfg(not(desktop))]
    {
        let _ = (window, action, bounds);
        Err("Desktop only".into())
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let context = tauri::generate_context!();
    let builder = tauri::Builder::default();
    // A second app would start a second server on the same data folder.
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _| {
        #[cfg(any(windows, target_os = "macos"))]
        if !tray_core::reopen_on_launch(cfg!(windows), _args.iter().any(|arg| arg == tray::BACKGROUND)) {
            return;
        }
        show_main(app);
    }));
    #[cfg(any(windows, target_os = "macos"))]
    let background = std::env::args_os().any(|arg| arg == tray::BACKGROUND);
    #[cfg(any(windows, target_os = "macos"))]
    let context = {
        let mut context = context;
        #[cfg(windows)]
        {
            // Use a small, pre-rendered window icon instead of the largest frame in the EXE's ICO.
            let icon = if context.config().identifier == local_server::CANARY_ID {
                tauri::include_image!("icons-canary/32x32.png")
            } else {
                tauri::include_image!("icons/32x32.png")
            };
            context.set_default_window_icon(Some(icon));
        }
        if background {
            for window in &mut context.config_mut().app.windows {
                if window.label == "main" {
                    window.visible = false;
                    window.focus = false;
                }
            }
        }
        context
    };
    let builder = builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_os::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_pipaya_push::init())
        .plugin(tauri_plugin_deep_link::init());

    #[cfg(windows)]
    let builder = builder.plugin(tauri::plugin::Builder::<tauri::Wry>::new("pipaya-mic")
        .on_webview_ready(microphone::install)
        .build());

    // Before the page can call a tray command.
    #[cfg(any(windows, target_os = "macos"))]
    let builder = builder.manage(tray::State::default());

    // Self-update is desktop only. Android installs go through the system package installer instead.
    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init());

    // QR scanning for "connect to a server" is phone only.
    #[cfg(mobile)]
    let builder = builder.plugin(tauri_plugin_barcode_scanner::init());

    // macOS: an app menu that leaves ⌘W and ⌘M to the app (see `macos_menu`).
    #[cfg(target_os = "macos")]
    let builder = builder
        .activate_ignoring_other_apps(!background)
        .menu(macos_menu)
        .on_menu_event(on_macos_menu);

    builder
        .invoke_handler(tauri::generate_handler![
            #[cfg(windows)]
            microphone::microphone_language,
            #[cfg(windows)]
            microphone::microphone_prompt_open,
            #[cfg(windows)]
            microphone::reset_microphone,
            graph_window,
            session_window,
            show_toast,
            hide_to_tray,
            set_tray_visible,
            set_tray_status,
            close_window,
            local_server::local_server,
            local_server::restart_local_server,
            local_server::local_server_bind,
            local_server::set_local_server_bind,
            local_server::save_client_state,
            local_server::read_stable_client_state,
            file_clipboard::copy_file_to_clipboard,
            download::begin_download,
            download::write_download,
            download::end_download,
            media_duck::set_media_duck
        ])
        .on_page_load(|window, _payload| {
            #[cfg(windows)]
            if _payload.event() == tauri::webview::PageLoadEvent::Started { microphone::cancel(window.label()); }
            #[cfg(desktop)]
            {
                use tauri::Manager;
                if window.label() != "main" { return; }
                if let Some(st) = window.app_handle().try_state::<std::sync::Arc<media_duck::State>>() {
                    media_duck::restore(&st, false);
                }
            }
            #[cfg(not(desktop))]
            let _ = window;
        })
        .on_window_event(|window, event| {
            #[cfg(desktop)]
            if let tauri::WindowEvent::Destroyed = event {
                #[cfg(windows)]
                microphone::cancel(window.label());
                use tauri::Manager;
                if window.label() != "main" { return; }
                for (label, child) in window.app_handle().webview_windows() {
                    if label == "graph" || label.starts_with("conversation-") {
                        let _ = child.destroy();
                    }
                }
                if let Some(st) = window.app_handle().try_state::<std::sync::Arc<media_duck::State>>() {
                    media_duck::restore(&st, false);
                }
            }
            #[cfg(not(desktop))]
            let _ = (window, event);
        })
        .setup(move |app| {
            #[cfg(desktop)]
            {
                use tauri::Manager;
                let server = std::sync::Arc::new(local_server::State::default());
                #[cfg(windows)]
                app.resources_table().add(local_server::StopOnExit(server.clone()));
                app.manage(server);
                app.manage(std::sync::Arc::new(file_clipboard::State::default()));
                app.manage(std::sync::Arc::new(media_duck::State::default()));
                file_clipboard::sweep_cache(app.handle());
            }
            // Never leave a hidden process without a way to open it.
            #[cfg(any(windows, target_os = "macos"))]
            let hidden = tray::install(app.handle()) && background;
            #[cfg(all(desktop, not(any(windows, target_os = "macos"))))]
            let hidden = false;
            #[cfg(any(windows, target_os = "macos"))]
            if hidden {
                use tauri::Manager;
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    if local_server::local_server(handle.clone(), handle.state()).await.is_err() {
                        show_main(&handle);
                    }
                });
            }
            // A normal launch (including after an update) should land in front.
            #[cfg(desktop)]
            if !hidden {
                show_main(app.handle());
            }
            #[cfg(desktop)]
            sweep_updater_temp();
            #[cfg(windows)]
            disable_browser_shortcuts(app);
            #[cfg(not(desktop))]
            let _ = app;
            Ok(())
        })
        .build(context)
        .expect("error while building tauri application")
        .run(|_app, _event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = _event {
                show_main(_app);
            }
            #[cfg(desktop)]
            if let tauri::RunEvent::Exit = _event {
                use tauri::Manager;
                if let Some(st) = _app.try_state::<std::sync::Arc<media_duck::State>>() {
                    media_duck::restore(&st, true);
                }
                if let Some(st) = _app.try_state::<std::sync::Arc<local_server::State>>() {
                    local_server::stop(&st);
                }
            }
        });
}
