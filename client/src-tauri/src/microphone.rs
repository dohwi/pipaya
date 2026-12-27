//! WebView2 owns the permission, including decisions made before this UI existed.
//! Do not grant from an IPC command, from a renderer preference or from a previous app session.
use std::{
    cell::RefCell,
    sync::atomic::{AtomicBool, Ordering},
};
use tauri::{Manager, Webview, WebviewWindow};
use webview2_com::{
    take_pwstr, Microsoft::Web::WebView2::Win32::*, PermissionRequestedEventHandler,
    SetPermissionStateCompletedHandler,
};
use windows::Win32::{
    Foundation::{HWND, LPARAM, S_FALSE, S_OK, WPARAM},
    UI::{
        Controls::{
            TaskDialogIndirect, TASKDIALOGCONFIG, TASKDIALOG_BUTTON, TASKDIALOG_NOTIFICATIONS,
            TDF_ALLOW_DIALOG_CANCELLATION, TDF_CALLBACK_TIMER, TDF_POSITION_RELATIVE_TO_WINDOW,
            TDF_SIZE_TO_CONTENT, TDM_ENABLE_BUTTON, TDN_BUTTON_CLICKED, TDN_CREATED, TDN_TIMER,
        },
        Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON, VK_RBUTTON, VK_RETURN, VK_SPACE},
        WindowsAndMessaging::{GetForegroundWindow, SendMessageW},
    },
};
use windows_core::{w, Interface, HRESULT, PWSTR};

const MIC: COREWEBVIEW2_PERMISSION_KIND = COREWEBVIEW2_PERMISSION_KIND_MICROPHONE;
static KOREAN: AtomicBool = AtomicBool::new(true);

use crate::microphone_core::{decision, source_ok, voice_window, ALWAYS, LATER, ONCE};

// A focused WebView is a child HWND. Compare the foreground top-level window, not WM_SETFOCUS.
fn foreground(window: &WebviewWindow) -> bool {
    window
        .hwnd()
        .is_ok_and(|hwnd| !hwnd.0.is_null() && hwnd == unsafe { GetForegroundWindow() })
}

// The permission args and deferral are apartment-bound. Keep them on the WebView thread, including completion.
struct Prompt {
    label: String,
    args: ICoreWebView2PermissionRequestedEventArgs3,
    deferral: ICoreWebView2Deferral,
    cancelled: bool,
}
thread_local! { static PENDING: RefCell<Option<Prompt>> = const { RefCell::new(None) }; }

pub fn cancel(label: &str) {
    PENDING.with_borrow_mut(|pending| {
        if let Some(prompt) = pending.as_mut().filter(|p| p.label == label) {
            prompt.cancelled = true;
        }
    });
}

// TaskDialogIndirect calls this synchronously on the dialog thread. `armed` lives for that whole call.
// Space/Enter held to start voice input must not activate an allow button, including auto-repeat.
unsafe extern "system" fn dialog_event(
    hwnd: HWND,
    msg: TASKDIALOG_NOTIFICATIONS,
    param: WPARAM,
    _: LPARAM,
    data: isize,
) -> HRESULT {
    let armed = &*(data as *const std::cell::Cell<bool>);
    if msg == TDN_BUTTON_CLICKED && !armed.get() && matches!(param.0 as i32, ONCE | ALWAYS | LATER)
    {
        return S_FALSE;
    }
    if msg == TDN_CREATED || (msg == TDN_TIMER && !armed.get()) {
        let released = msg == TDN_TIMER
            && [VK_SPACE, VK_RETURN, VK_LBUTTON, VK_RBUTTON]
                .iter()
                .all(|key| GetAsyncKeyState(key.0.into()) >= 0);
        armed.set(released);
        for id in [ONCE, ALWAYS] {
            SendMessageW(
                hwnd,
                TDM_ENABLE_BUTTON.0 as u32,
                Some(WPARAM(id as usize)),
                Some(LPARAM(released as isize)),
            );
        }
    }
    S_OK
}

fn ask(parent: isize, korean: bool) -> Option<bool> {
    let (question, detail, once, always, later) = if korean {
        (w!("마이크 사용을 허용할까요?"), w!("허용하면 바로 녹음이 시작됩니다. 음성 입력은 연결된 서버에서 변환하고, 오디오 첨부는 파일로 추가합니다. 설정 → 입력에서 권한을 초기화할 수 있습니다."), w!("이번만 허용"), w!("계속 허용"), w!("나중에"))
    } else {
        (w!("Allow microphone access?"), w!("Recording starts now if you allow access. Voice input sends audio to the connected server for transcription. Audio attachments are added as files. Reset access in Settings → Input."), w!("Allow once"), w!("Always allow"), w!("Not now"))
    };
    let buttons =
        [(ONCE, once), (ALWAYS, always), (LATER, later)].map(|(id, text)| TASKDIALOG_BUTTON {
            nButtonID: id,
            pszButtonText: text,
        });
    let armed = std::cell::Cell::new(false);
    let config = TASKDIALOGCONFIG {
        cbSize: std::mem::size_of::<TASKDIALOGCONFIG>() as u32,
        hwndParent: HWND(parent as *mut _),
        dwFlags: TDF_ALLOW_DIALOG_CANCELLATION
            | TDF_CALLBACK_TIMER
            | TDF_POSITION_RELATIVE_TO_WINDOW
            | TDF_SIZE_TO_CONTENT,
        pszWindowTitle: w!("pipaya"),
        pszMainInstruction: question,
        pszContent: detail,
        nDefaultButton: LATER,
        cButtons: buttons.len() as u32,
        pButtons: buttons.as_ptr(),
        pfCallback: Some(dialog_event),
        lpCallbackData: std::ptr::from_ref(&armed) as isize,
        ..Default::default()
    };
    let mut result = LATER;
    // Only HWND crosses threads. Text, buttons and callback state stay alive until this modal call returns.
    unsafe {
        if let Err(error) = TaskDialogIndirect(&config, Some(&mut result), None, None) {
            eprintln!("Microphone dialog unavailable: {:?}", error.code());
            return None;
        }
    }
    decision(result, armed.get())
}

fn confirm(
    view: &WebviewWindow,
    args: &ICoreWebView2PermissionRequestedEventArgs,
) -> windows_core::Result<()> {
    let Ok(args) = args.cast::<ICoreWebView2PermissionRequestedEventArgs3>() else {
        return Ok(());
    };
    let label = view.label().to_owned();
    let Ok(parent) = view.hwnd() else {
        return Ok(());
    };
    let parent = parent.0 as isize;
    unsafe {
        let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
        args.PermissionKind(&mut kind)?;
        if kind != MIC {
            return Ok(());
        }
        let mut uri = PWSTR::null();
        args.Uri(&mut uri)?;
        if !source_ok(&take_pwstr(uri)) {
            return Ok(());
        }
        let mut state = COREWEBVIEW2_PERMISSION_STATE_DEFAULT;
        args.State(&mut state)?;
        if state != COREWEBVIEW2_PERMISSION_STATE_DEFAULT {
            return Ok(());
        }
        let mut initiated = windows_core::BOOL::default();
        args.IsUserInitiated(&mut initiated)?;
        // Leave the platform prompt intact if we cannot establish a user gesture or a foreground app window.
        if !initiated.as_bool()
            || !foreground(view)
            || !view.url().is_ok_and(|u| source_ok(u.as_str()))
        {
            return Ok(());
        }
        // Cancellation, a second request and navigation must never be saved as a permanent denial.
        args.SetSavesInProfile(false)?;
        args.SetState(COREWEBVIEW2_PERMISSION_STATE_DENY)?;
        if PENDING.with_borrow(Option::is_some) {
            return Ok(());
        }
        let deferral = args.GetDeferral()?;
        PENDING.set(Some(Prompt {
            label,
            args,
            deferral,
            cancelled: false,
        }));
    }
    let app = view.app_handle().clone();
    // Do not nest a modal message loop in WebView2's permission callback. The UI thread must also
    // remain available to process the microphone_prompt_open request from the renderer's blur event.
    tauri::async_runtime::spawn_blocking(move || {
        let choice = ask(parent, KOREAN.load(Ordering::Relaxed));
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Some(prompt) = PENDING.take() {
                let valid = !prompt.cancelled
                    && handle.get_webview_window(&prompt.label).is_some_and(|w| {
                        foreground(&w)
                            && w.is_visible().unwrap_or(false)
                            && w.url().is_ok_and(|url| source_ok(url.as_str()))
                    });
                unsafe {
                    if let Some(remember) = choice.filter(|_| valid) {
                        // Keep the non-persistent default even if saving the explicit decision fails.
                        if prompt
                            .args
                            .SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW)
                            .is_ok()
                            && remember
                        {
                            let _ = prompt.args.SetSavesInProfile(true);
                        }
                    }
                    let _ = prompt.deferral.Complete();
                }
            }
        });
    });
    Ok(())
}

pub fn install(view: Webview) {
    if tauri::is_dev() || !voice_window(view.label()) {
        return;
    }
    let app = view.app_handle().clone();
    let label = view.label().to_owned();
    let _ = view.with_webview(move |platform| unsafe {
        let Ok(core) = platform.controller().CoreWebView2() else {
            return;
        };
        let handler = PermissionRequestedEventHandler::create(Box::new(move |_, args| {
            if let (Some(window), Some(a)) = (app.get_webview_window(&label), args) {
                confirm(&window, &a)?;
            }
            Ok(())
        }));
        let _ = core.add_PermissionRequested(&handler, &mut 0);
    });
}

#[tauri::command]
pub fn microphone_language(korean: bool) {
    KOREAN.store(korean, Ordering::Relaxed);
}

/// Check only the requesting window's own prompt. A renderer cannot mark a prompt as pending.
#[tauri::command]
pub async fn microphone_prompt_open(window: WebviewWindow) -> bool {
    let label = window.label().to_owned();
    let (tx, mut rx) = tauri::async_runtime::channel(1);
    if window
        .run_on_main_thread(move || {
            let open = PENDING.with_borrow(|pending| {
                pending
                    .as_ref()
                    .is_some_and(|p| !p.cancelled && p.label == label)
            });
            let _ = tx.try_send(open);
        })
        .is_err()
    {
        return false;
    }
    rx.recv().await.unwrap_or(false)
}

/// Only clear this desktop profile's microphone decision, never set an allow or affect another origin.
#[tauri::command]
pub async fn reset_microphone(window: WebviewWindow) -> Result<(), ()> {
    if tauri::is_dev()
        || window.label() != "main"
        || !foreground(&window)
        || !window.url().is_ok_and(|url| source_ok(url.as_str()))
    {
        return Err(());
    }
    let (tx, mut rx) = tauri::async_runtime::channel(1);
    window
        .with_webview(move |platform| unsafe {
            if PENDING.with_borrow(Option::is_some) {
                return;
            }
            let Ok(core) = platform.controller().CoreWebView2() else {
                return;
            };
            let Ok(profile) = core
                .cast::<ICoreWebView2_13>()
                .and_then(|v| v.Profile())
                .and_then(|p| p.cast::<ICoreWebView2Profile4>())
            else {
                return;
            };
            let done = SetPermissionStateCompletedHandler::create(Box::new(move |result| {
                let _ = tx.try_send(result.map_err(|_| ()));
                Ok(())
            }));
            let _ = profile.SetPermissionState(
                MIC,
                windows_core::w!("http://tauri.localhost"),
                COREWEBVIEW2_PERMISSION_STATE_DEFAULT,
                &done,
            );
        })
        .map_err(|_| ())?;
    rx.recv().await.unwrap_or(Err(()))
}
