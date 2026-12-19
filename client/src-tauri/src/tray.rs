//! Desktop login starts the usual webview (and its bundled server), but without showing it.
use auto_launch::{AutoLaunchBuilder, WindowsEnableMode};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager,
};
use tauri_plugin_dialog::DialogExt;

pub const BACKGROUND: &str = "--background";

// Consume the quit request once: cancelling the existing busy-work prompt must restore hide-on-close.
struct QuitRequested(AtomicBool);

pub fn hide_on_close(app: &AppHandle) -> bool {
    let Some(quit) = app.try_state::<QuitRequested>() else {
        return false;
    };
    !quit.0.swap(false, Ordering::SeqCst)
        && app
            .get_webview_window("main")
            .is_some_and(|w| w.hide().is_ok())
}

pub fn show(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

pub fn install(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    let name = &app.package_info().name;
    let icon = app.default_window_icon().ok_or("missing tray icon")?;
    let launch = AutoLaunchBuilder::new()
        .set_app_name(name)
        .set_app_path(
            std::env::current_exe()?
                .to_str()
                .ok_or("invalid executable path")?,
        )
        .set_windows_enable_mode(WindowsEnableMode::CurrentUser)
        .set_args(&[BACKGROUND])
        .build()?;
    let open = MenuItem::with_id(app, "tray-open", format!("Open {name}"), true, None::<&str>)?;
    let login = CheckMenuItem::with_id(
        app,
        "tray-login",
        "Start in Background at Login",
        true,
        launch.is_enabled().unwrap_or(false),
        None::<&str>,
    )?;
    let quit = MenuItem::with_id(
        app,
        "tray-quit",
        format!("Quit {name} and Stop Server"),
        true,
        None::<&str>,
    )?;
    let menu = Menu::with_items(
        app,
        &[&open, &login, &PredefinedMenuItem::separator(app)?, &quit],
    )?;
    TrayIconBuilder::new()
        .icon(icon.clone())
        .tooltip(name)
        .menu(&menu)
        // Only Windows emits DoubleClick. Keep the left-click menu elsewhere.
        .show_menu_on_left_click(!cfg!(windows))
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            } = event
            {
                show(tray.app_handle());
            }
        })
        .on_menu_event(move |app, event| match event.id().as_ref() {
            "tray-open" => show(app),
            "tray-login" => {
                let Ok(wanted) = login.is_checked() else { return };
                let result = if wanted { launch.enable() } else { launch.disable() };
                let actual = launch.is_enabled().unwrap_or(!wanted);
                let _ = login.set_checked(actual);
                if result.is_err() || actual != wanted {
                    app.dialog().message("Couldn't update the start-at-login setting. Check your system settings and try again.").show(|_| {});
                }
            }
            "tray-quit" => {
                // The webview owns the running-work confirmation. Make it visible before requesting close.
                show(app);
                if let Some(window) = app.get_webview_window("main") {
                    let quit = app.state::<QuitRequested>();
                    quit.0.store(true, Ordering::SeqCst);
                    if window.close().is_err() { quit.0.store(false, Ordering::SeqCst); }
                }
            }
            _ => {}
        })
        .build(app)?;
    app.manage(QuitRequested(AtomicBool::new(false)));
    Ok(())
}
