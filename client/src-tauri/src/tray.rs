//! The tray (menu bar) icon: a silhouette coloured by what the conversations are doing. A login start runs the usual
//! webview (and its bundled server) without showing it.
use crate::tray_core::{hides_on_close, pick_size, tint, Status};
#[cfg(target_os = "macos")]
use crate::tray_core::{FullscreenHide, Step};
use auto_launch::{AutoLaunchBuilder, WindowsEnableMode};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use tauri::{
    image::Image,
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager,
};
use tauri_plugin_dialog::DialogExt;

pub const BACKGROUND: &str = "--background";
const ID: &str = "main";
const HIDDEN_FILE: &str = "tray-hidden";

#[derive(Default)]
pub struct State {
    shown: AtomicBool,
    /// What the page last reported, and its tooltip text.
    status: Mutex<(Status, String)>,
    // Consumed once: cancelling the busy-work prompt must restore hide-on-close.
    quit: AtomicBool,
    /// A repaint is already due (see `refresh`).
    retrying: AtomicBool,
    #[cfg(target_os = "macos")]
    hiding: Mutex<FullscreenHide>,
}

pub fn hide_on_close(app: &AppHandle) -> bool {
    let state = app.state::<State>();
    let quitting = state.quit.swap(false, Ordering::SeqCst);
    if !hides_on_close(quitting, state.shown.load(Ordering::SeqCst), cfg!(target_os = "macos")) {
        return false;
    }
    let Some(window) = app.get_webview_window("main") else {
        return false;
    };
    #[cfg(target_os = "macos")]
    {
        // Either one: a change just asked for shows up in the first at once, in the second when it has happened.
        let fullscreen = window.is_fullscreen().unwrap_or(false) || is_really_fullscreen(&window);
        let step = hiding(app, |h| h.close(fullscreen));
        run_step(app, &window, step)
    }
    #[cfg(not(target_os = "macos"))]
    window.hide().is_ok()
}

#[cfg(target_os = "macos")]
fn hiding<T>(app: &AppHandle, f: impl FnOnce(&mut FullscreenHide) -> T) -> T {
    f(&mut app.state::<State>().hiding.lock().unwrap_or_else(|e| e.into_inner()))
}

/// What AppKit says. `is_fullscreen` is only what was last asked for, also when macOS refused. Main thread only.
#[cfg(target_os = "macos")]
fn is_really_fullscreen(window: &tauri::WebviewWindow) -> bool {
    use objc2_app_kit::{NSWindow, NSWindowStyleMask};
    window.ns_window().is_ok_and(|w| {
        // SAFETY: the live NSWindow of this window, read on the main thread.
        let w = unsafe { &*w.cast::<NSWindow>() };
        w.styleMask().contains(NSWindowStyleMask::FullScreen)
    })
}

/// tao ignores a request equal to its last one, so after an exit macOS refused only AppKit itself can be asked again.
#[cfg(target_os = "macos")]
fn leave_fullscreen(window: &tauri::WebviewWindow) -> bool {
    if window.is_fullscreen().unwrap_or(false) || !is_really_fullscreen(window) {
        return window.set_fullscreen(false).is_ok();
    }
    let Ok(ns_window) = window.ns_window() else {
        return false;
    };
    // SAFETY: the live NSWindow of this window, used on the main thread.
    unsafe { &*ns_window.cast::<objc2_app_kit::NSWindow>() }.toggleFullScreen(None);
    true
}

#[cfg(target_os = "macos")]
fn run_step(app: &AppHandle, window: &tauri::WebviewWindow, step: Step) -> bool {
    match step {
        Step::Hide => window.hide().is_ok(),
        Step::Nothing | Step::Wait(_) => true,
        Step::Leave => {
            // macOS announces the animation a little later.
            let turn = hiding(app, |h| h.moving());
            if !leave_fullscreen(window) {
                hiding(app, |h| *h = FullscreenHide::default());
                return false;
            }
            give_up_later(app, turn);
            true
        }
    }
}

/// An animation takes under a second.
#[cfg(target_os = "macos")]
fn give_up_later(app: &AppHandle, turn: u64) {
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(5));
        let main = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Some(window) = main.get_webview_window("main") {
                let fullscreen = is_really_fullscreen(&window);
                let step = hiding(&main, |h| h.timed_out(turn, fullscreen));
                run_step(&main, &window, step);
            }
        });
    });
}

/// Follow the main window into and out of full screen. The observers live as long as the app.
#[cfg(target_os = "macos")]
fn watch_fullscreen(app: &AppHandle) {
    use objc2_app_kit::{
        NSWindowDidEnterFullScreenNotification, NSWindowDidExitFullScreenNotification,
        NSWindowWillEnterFullScreenNotification, NSWindowWillExitFullScreenNotification,
    };
    use objc2_foundation::NSNotificationCenter;
    let Some(ns_window) = app.get_webview_window("main").and_then(|w| w.ns_window().ok()) else {
        return;
    };
    // SAFETY: a live NSWindow, used on the main thread (setup) only to filter the notifications by sender.
    let ns_window = unsafe { &*ns_window.cast::<objc2::runtime::AnyObject>() };
    let events = unsafe {
        [
            (NSWindowWillEnterFullScreenNotification, false),
            (NSWindowWillExitFullScreenNotification, false),
            (NSWindowDidEnterFullScreenNotification, true),
            (NSWindowDidExitFullScreenNotification, true),
        ]
    };
    for (name, ended) in events {
        let app = app.clone();
        let block = block2::RcBlock::new(move |_| {
            if !ended {
                let turn = hiding(&app, |h| h.moving());
                return give_up_later(&app, turn);
            }
            let turn = hiding(&app, |h| h.settled());
            // Not from inside the notification: the window's own delegate has to finish first.
            let app = app.clone();
            std::thread::spawn(move || {
                let main = app.clone();
                let _ = app.run_on_main_thread(move || {
                    if let Some(window) = main.get_webview_window("main") {
                        let fullscreen = is_really_fullscreen(&window);
                        let step = hiding(&main, |h| h.due(turn, fullscreen));
                        run_step(&main, &window, step);
                    }
                });
            });
        });
        // SAFETY: the block takes the notification it is given, and AppKit posts these on the main thread.
        let observer = unsafe {
            NSNotificationCenter::defaultCenter().addObserverForName_object_queue_usingBlock(
                Some(name),
                Some(ns_window),
                None,
                &block,
            )
        };
        std::mem::forget(observer);
    }
}

/// Call before showing the main window.
#[cfg(target_os = "macos")]
pub fn cancel_hide(app: &AppHandle) {
    hiding(app, |h| h.show());
}

/// The page owns the setting; this copy tells the next start whether to draw the icon before the page has loaded.
fn hidden_file(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
    Ok(dir.join(HIDDEN_FILE))
}

/// Returns whether a window that starts hidden can be opened again.
pub fn install(app: &AppHandle) -> bool {
    #[cfg(windows)]
    watch_taskbar_theme(app.clone());
    #[cfg(target_os = "macos")]
    watch_fullscreen(app);
    let wanted = !hidden_file(app).is_ok_and(|f| f.exists());
    let shown = wanted && build(app).is_ok();
    app.state::<State>().shown.store(shown, Ordering::SeqCst);
    // Marks the idle icon as a template on macOS.
    refresh(app);
    shown || cfg!(target_os = "macos")
}

fn remember(app: &AppHandle, visible: bool) -> Result<(), String> {
    let file = hidden_file(app)?;
    if visible {
        match std::fs::remove_file(&file) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.to_string()),
            _ => {}
        }
    } else if !file.exists() {
        if let Some(dir) = file.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        std::fs::write(&file, "").map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub fn set_visible(app: &AppHandle, visible: bool) -> Result<(), String> {
    // The icon follows the switch even when the file cannot be written: the page sends the setting again at each start.
    let remembered = remember(app, visible);
    let state = app.state::<State>();
    if state.shown.load(Ordering::SeqCst) == visible {
        return remembered;
    }
    match app.tray_by_id(ID) {
        Some(tray) => tray.set_visible(visible).map_err(|e| e.to_string())?,
        None if visible => build(app).map_err(|e| e.to_string())?,
        None => {}
    }
    state.shown.store(visible, Ordering::SeqCst);
    // Windows drops changes made to a removed icon.
    refresh(app);
    // An agent can change the setting while the window is hidden. Without a Dock nothing else would bring it back.
    if !visible && !cfg!(target_os = "macos") {
        if let Some(window) = app.get_webview_window("main") {
            if !window.is_visible().unwrap_or(false) {
                crate::show_main(app);
            }
        }
    }
    remembered
}

pub fn set_status(app: &AppHandle, status: &str, detail: &str) -> Result<(), String> {
    let status = Status::parse(status).ok_or("unknown tray status")?;
    *app.state::<State>().status.lock().unwrap_or_else(|e| e.into_inner()) = (status, detail.into());
    refresh(app);
    Ok(())
}

/// Show the latest status on the icon. Main thread only. Windows refuses while there is no taskbar (login, Explorer
/// restart) and later brings back the old icon, so it is tried again until it works or the icon is turned off.
fn refresh(app: &AppHandle) {
    let state = app.state::<State>();
    if state.shown.load(Ordering::SeqCst) && paint(app).is_err() && !state.retrying.swap(true, Ordering::SeqCst) {
        retry(app.clone(), 2);
    }
}

fn retry(app: AppHandle, seconds: u64) {
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(seconds));
        let main = app.clone();
        let _ = app.run_on_main_thread(move || {
            let state = main.state::<State>();
            if state.shown.load(Ordering::SeqCst) && paint(&main).is_err() {
                retry(main.clone(), (seconds * 2).min(30));
            } else {
                state.retrying.store(false, Ordering::SeqCst);
            }
        });
    });
}

fn paint(app: &AppHandle) -> tauri::Result<()> {
    let Some(tray) = app.tray_by_id(ID) else {
        return Ok(());
    };
    tray.set_tooltip(Some(tooltip(app)))?;
    let status = current_status(app);
    // A template image follows the menu bar's own black or white.
    #[cfg(target_os = "macos")]
    if status.color().is_none() {
        return tray.set_icon_templated(Some(icon(status)));
    }
    tray.set_icon(Some(icon(status)))
}

fn current_status(app: &AppHandle) -> Status {
    app.state::<State>().status.lock().unwrap_or_else(|e| e.into_inner()).0
}

fn tooltip(app: &AppHandle) -> String {
    let name = &app.package_info().name;
    match app.state::<State>().status.lock().unwrap_or_else(|e| e.into_inner()).1.as_str() {
        "" => name.clone(),
        detail => format!("{name} · {detail}"),
    }
}

fn icon(status: Status) -> Image<'static> {
    let shape = silhouette();
    let color = status.color().unwrap_or_else(idle_color);
    Image::new_owned(tint(shape.rgba(), color), shape.width(), shape.height())
}

/// 22pt at 2x. AppKit scales it down on a 1x display.
#[cfg(target_os = "macos")]
fn silhouette() -> Image<'static> {
    let _ = pick_size;
    tauri::include_image!("icons/tray/mac.png")
}

/// Drawn for each slot size (100/125/150/200%), because the shell's own scaling blurs a 16px glyph.
#[cfg(windows)]
fn silhouette() -> Image<'static> {
    use windows::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXSMICON};
    let slot = unsafe { GetSystemMetrics(SM_CXSMICON) }.max(0) as u32;
    match pick_size(&[16, 20, 24, 32], slot) {
        0 => tauri::include_image!("icons/tray/16.png"),
        1 => tauri::include_image!("icons/tray/20.png"),
        2 => tauri::include_image!("icons/tray/24.png"),
        _ => tauri::include_image!("icons/tray/32.png"),
    }
}

#[cfg(target_os = "macos")]
fn idle_color() -> [u8; 3] {
    [0; 3]
}

#[cfg(windows)]
fn idle_color() -> [u8; 3] {
    if taskbar_is_light() { [0x1f; 3] } else { [0xff; 3] }
}

#[cfg(windows)]
const THEME_KEY: windows::core::PCWSTR =
    windows::core::w!(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize");

/// The taskbar has its own light/dark choice, apart from the one for apps. Missing on old versions, where it is dark.
#[cfg(windows)]
fn taskbar_is_light() -> bool {
    use windows::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD};
    let mut value = 0u32;
    let mut size = std::mem::size_of::<u32>() as u32;
    let read = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            THEME_KEY,
            windows::core::w!("SystemUsesLightTheme"),
            RRF_RT_REG_DWORD,
            None,
            Some((&mut value as *mut u32).cast()),
            Some(&mut size),
        )
    };
    read.is_ok() && value != 0
}

/// Repaint when the taskbar switches between light and dark.
#[cfg(windows)]
fn watch_taskbar_theme(app: AppHandle) {
    use windows::Win32::System::Registry::{
        RegNotifyChangeKeyValue, RegOpenKeyExW, HKEY, HKEY_CURRENT_USER, KEY_NOTIFY,
        REG_NOTIFY_CHANGE_LAST_SET,
    };
    std::thread::spawn(move || {
        let mut key = HKEY::default();
        if unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, THEME_KEY, None, KEY_NOTIFY, &mut key) }.is_err() {
            return;
        }
        let mut light = taskbar_is_light();
        // Blocks until a value under the key changes. The key stays open for as long as the app runs.
        while unsafe { RegNotifyChangeKeyValue(key, false, REG_NOTIFY_CHANGE_LAST_SET, None, false) }.is_ok() {
            let now = taskbar_is_light();
            if now != light {
                light = now;
                // Tray handles belong to the main thread, and there no newer status can be painted over.
                let main = app.clone();
                let _ = app.run_on_main_thread(move || refresh(&main));
            }
        }
    });
}

fn build(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    let name = &app.package_info().name;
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
    TrayIconBuilder::with_id(ID)
        .icon(icon(current_status(app)))
        .tooltip(tooltip(app))
        .menu(&menu)
        // A click opens the window, a right click the menu.
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                crate::show_main(tray.app_handle());
            }
        })
        .on_menu_event(move |app, event| match event.id().as_ref() {
            "tray-open" => crate::show_main(app),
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
                crate::show_main(app);
                if let Some(window) = app.get_webview_window("main") {
                    let state = app.state::<State>();
                    state.quit.store(true, Ordering::SeqCst);
                    if window.close().is_err() { state.quit.store(false, Ordering::SeqCst); }
                }
            }
            _ => {}
        })
        .build(app)?;
    Ok(())
}
