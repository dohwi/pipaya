//! Desktop native media ducking during voice input (STT).
//!
//! - **Windows**: WASAPI per-session volume (`IAudioSessionManager2` + `ISimpleAudioVolume`).
//!   Tracks each render endpoint ID (`IMMDevice::GetId`) so switching output devices mid-recording
//!   still restores the original endpoint, and excludes this process plus its WebView2 descendant
//!   PIDs so pipaya's own cues (`recStart`/`recStop`/notifications) are never ducked.
//! - **macOS & Linux**: intentionally disabled at the OS level (CoreAudio/PipeWire master output
//!   volume mutation risks affecting system alerts/calls or mis-restoring across Bluetooth/headphone
//!   switches and crashes). Those platforms duck in-page `<audio>`/`<video>` elements only.

use crate::media_duck_core::{clamp_factor, DuckTracker};
use std::sync::{Arc, Mutex, MutexGuard};

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Default)]
pub struct State {
    inner: Mutex<DuckTracker>,
}

impl Drop for State {
    fn drop(&mut self) {
        restore(self, true);
    }
}

/// Restores any ducked audio sessions. When `closing` is true (app exit), further duck requests
/// are rejected so a late background task can never re-lower volumes during shutdown.
pub fn restore(state: &State, closing: bool) {
    let mut guard = lock(&state.inner);
    guard.accept_restore(0, closing);
    let _ = platform::restore(&mut guard, closing);
}

#[tauri::command]
pub async fn set_media_duck(
    state: tauri::State<'_, Arc<State>>,
    duck: bool,
    level: f32,
    seq: Option<u64>,
) -> Result<(), String> {
    let st = state.inner().clone();
    let factor = clamp_factor(level);
    let seq = seq.unwrap_or(0);
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = lock(&st.inner);
        if duck {
            if !guard.accept_duck(seq) {
                return Ok(());
            }
            platform::duck(&mut guard, factor)
        } else {
            guard.accept_restore(seq, false);
            platform::restore(&mut guard, false)
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(windows)]
mod platform {
    use crate::media_duck_core::{
        collect_descendant_pids, DuckTracker, SessionSnapshot,
    };
    use std::collections::{HashMap, HashSet};
    use windows::core::{IUnknown, Interface, GUID, HSTRING};
    use windows::Win32::Foundation::{CloseHandle, RPC_E_CHANGED_MODE, S_OK};
    use windows::Win32::Media::Audio::{
        eMultimedia, eRender, AudioSessionStateActive, IAudioSessionControl2,
        IAudioSessionManager2, IMMDevice, IMMDeviceEnumerator, ISimpleAudioVolume,
        MMDeviceEnumerator,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
        COINIT_MULTITHREADED,
    };
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };

    /// Fixed context GUID tagging volume changes made by pipaya's media ducking.
    const DUCK_CONTEXT: GUID = GUID::from_u128(0x7c8e_5a31_4b2f_49d1_9f62_3a4c_8e10_5d2b);

    struct ComGuard(bool);

    impl ComGuard {
        fn init() -> Result<Self, String> {
            let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
            if hr.is_ok() {
                Ok(Self(true))
            } else if hr == RPC_E_CHANGED_MODE {
                Ok(Self(false))
            } else {
                Err(format!("CoInitializeEx failed: {hr:?}"))
            }
        }
    }

    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize() };
            }
        }
    }

    /// Collects this process's PID plus all descendant PIDs (including WebView2 audio utility
    /// processes) so pipaya never ducks its own chimes or notifications.
    fn own_process_tree() -> HashSet<u32> {
        let root = std::process::id();
        let mut procs = Vec::new();
        unsafe {
            if let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) {
                let mut entry = PROCESSENTRY32W {
                    dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
                    ..Default::default()
                };
                if Process32FirstW(snap, &mut entry).is_ok() {
                    loop {
                        procs.push((entry.th32ProcessID, entry.th32ParentProcessID));
                        if Process32NextW(snap, &mut entry).is_err() {
                            break;
                        }
                    }
                }
                let _ = CloseHandle(snap);
            }
        }
        collect_descendant_pids(root, &procs)
    }

    fn device_id_string(device: &IMMDevice) -> Result<String, String> {
        unsafe {
            let raw = device.GetId().map_err(|e| e.to_string())?;
            if raw.is_null() {
                return Err("empty endpoint id".into());
            }
            let id = raw.to_string().unwrap_or_default();
            CoTaskMemFree(Some(raw.0 as *const core::ffi::c_void));
            if id.is_empty() {
                Err("empty endpoint id".into())
            } else {
                Ok(id)
            }
        }
    }

    fn read_endpoint_sessions(
        device: &IMMDevice,
    ) -> Result<(Vec<SessionSnapshot>, HashMap<String, ISimpleAudioVolume>), String> {
        unsafe {
            let manager: IAudioSessionManager2 = device
                .Activate(CLSCTX_ALL, None)
                .map_err(|e| e.to_string())?;
            let sessions = manager.GetSessionEnumerator().map_err(|e| e.to_string())?;
            let count = sessions.GetCount().map_err(|e| e.to_string())?;
            let mut snapshots = Vec::new();
            let mut volumes = HashMap::new();
            for i in 0..count {
                let Ok(ctrl) = sessions.GetSession(i) else {
                    continue;
                };
                let Ok(ctrl2) = ctrl.cast::<IAudioSessionControl2>() else {
                    continue;
                };
                let Ok(vol) = ctrl.cast::<ISimpleAudioVolume>() else {
                    continue;
                };
                let Ok(raw_id) = ctrl2.GetSessionInstanceIdentifier() else {
                    continue;
                };
                if raw_id.is_null() {
                    continue;
                }
                let id = raw_id.to_string().unwrap_or_default();
                CoTaskMemFree(Some(raw_id.0 as *const core::ffi::c_void));
                if id.is_empty() {
                    continue;
                }
                let active = ctrl2.GetState().ok() == Some(AudioSessionStateActive);
                let is_system = ctrl2.IsSystemSoundsSession() == S_OK;
                let pid = ctrl2.GetProcessId().unwrap_or(0);
                let muted = vol.GetMute().map(|b| b.as_bool()).unwrap_or(true);
                let Ok(volume) = vol.GetMasterVolume() else {
                    continue;
                };
                snapshots.push(SessionSnapshot {
                    id: id.clone(),
                    pid,
                    active,
                    is_system,
                    muted,
                    volume,
                });
                volumes.insert(id, vol);
            }
            Ok((snapshots, volumes))
        }
    }

    pub fn duck(tracker: &mut DuckTracker, factor: f32) -> Result<(), String> {
        let _com = ComGuard::init()?;
        let enumerator: IMMDeviceEnumerator = unsafe {
            CoCreateInstance(&MMDeviceEnumerator, None::<&IUnknown>, CLSCTX_ALL)
                .map_err(|e| e.to_string())?
        };
        let device = unsafe {
            enumerator
                .GetDefaultAudioEndpoint(eRender, eMultimedia)
                .map_err(|e| e.to_string())?
        };
        let endpoint_id = device_id_string(&device)?;
        let (snapshots, volumes) = read_endpoint_sessions(&device)?;
        let excluded = own_process_tree();
        let planned = tracker.plan_duck(&endpoint_id, &snapshots, &excluded, factor);
        for (session_id, entry) in planned {
            if let Some(vol) = volumes.get(&session_id) {
                if unsafe { vol.SetMasterVolume(entry.ducked, &DUCK_CONTEXT) }.is_ok() {
                    tracker.record_ducked(&endpoint_id, session_id, entry);
                }
            }
        }
        Ok(())
    }

    pub fn restore(tracker: &mut DuckTracker, force_clear: bool) -> Result<(), String> {
        if tracker.is_empty() {
            return Ok(());
        }
        let endpoint_ids = tracker.saved_endpoint_ids();
        let com = ComGuard::init();
        let Ok(_com) = com else {
            if force_clear {
                tracker.clear_all();
            }
            return Err("COM init failed during restore".into());
        };
        let enumerator: Result<IMMDeviceEnumerator, _> =
            unsafe { CoCreateInstance(&MMDeviceEnumerator, None::<&IUnknown>, CLSCTX_ALL) };
        let Ok(enumerator) = enumerator else {
            if force_clear {
                tracker.clear_all();
            }
            return Err("MMDeviceEnumerator unavailable during restore".into());
        };

        let mut first_err: Option<String> = None;
        for endpoint_id in endpoint_ids {
            let h_id = HSTRING::from(&endpoint_id);
            let device = unsafe { enumerator.GetDevice(&h_id) };
            let Ok(device) = device else {
                // Endpoint disconnected or removed: nothing left to restore on this device.
                tracker.mark_endpoint_restored(&endpoint_id);
                continue;
            };
            match read_endpoint_sessions(&device) {
                Ok((snapshots, volumes)) => {
                    let actions = tracker.plan_restore(&endpoint_id, &snapshots);
                    for action in actions {
                        if let Some(vol) = volumes.get(&action.session_id) {
                            let _ = unsafe {
                                vol.SetMasterVolume(action.target_volume, &DUCK_CONTEXT)
                            };
                        }
                    }
                    tracker.mark_endpoint_restored(&endpoint_id);
                }
                Err(e) => {
                    if force_clear {
                        tracker.mark_endpoint_restored(&endpoint_id);
                    }
                    if first_err.is_none() {
                        first_err = Some(e);
                    }
                }
            }
        }
        if force_clear {
            tracker.clear_all();
        }
        match first_err {
            Some(e) => Err(e),
            None => Ok(()),
        }
    }
}

#[cfg(not(windows))]
mod platform {
    use crate::media_duck_core::DuckTracker;

    pub fn duck(_tracker: &mut DuckTracker, _factor: f32) -> Result<(), String> {
        Ok(())
    }

    pub fn restore(tracker: &mut DuckTracker, _force_clear: bool) -> Result<(), String> {
        tracker.clear_all();
        Ok(())
    }
}
