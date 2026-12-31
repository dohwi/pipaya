//! A download owns one dialog-selected target. JS gets only a per-webview handle, never a path to write.
use std::io::Write;
use std::sync::Mutex;
use tauri::{Manager, ResourceId, Webview};
use tauri_plugin_dialog::DialogExt;
use tempfile::NamedTempFile;

struct Download {
    #[cfg(desktop)]
    target: std::path::PathBuf,
    #[cfg(mobile)]
    target: tauri_plugin_dialog::FilePath,
    size: u64,
    file: Mutex<NamedTempFile>,
}
impl tauri::Resource for Download {}

#[tauri::command]
pub async fn begin_download(
    webview: Webview,
    name: String,
    size: u64,
) -> Result<Option<ResourceId>, String> {
    if webview.label() != "main" && !webview.label().starts_with("conversation-") {
        return Err("unsupported window".into());
    }
    #[cfg(desktop)]
    let name = crate::file_clipboard_core::sanitize_filename(&name);
    #[cfg(mobile)]
    let name = name.rsplit(['/', '\\']).next().unwrap_or("file");
    let dialog = webview.dialog().file().set_file_name(name);
    #[cfg(desktop)]
    let dialog = dialog.set_parent(&webview.window());
    let Some(target) = dialog.blocking_save_file() else {
        return Ok(None);
    };
    #[cfg(desktop)]
    let target = target.into_path().map_err(|e| e.to_string())?;
    #[cfg(desktop)]
    let dir = target.parent().ok_or("invalid destination")?.to_owned();
    #[cfg(mobile)]
    let dir = webview.path().app_cache_dir().map_err(|e| e.to_string())?;
    let file = NamedTempFile::new_in(dir).map_err(|e| e.to_string())?;
    Ok(Some(webview.resources_table().add(Download {
        target,
        size,
        file: Mutex::new(file),
    })))
}

#[tauri::command]
pub async fn write_download(
    webview: Webview,
    request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected bytes".into());
    };
    let id = request
        .headers()
        .get("x-download-id")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse().ok())
        .ok_or("missing download id")?;
    let sink = webview
        .resources_table()
        .get::<Download>(id)
        .map_err(|e| e.to_string())?;
    let mut file = sink.file.lock().map_err(|e| e.to_string())?;
    file.write_all(bytes).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn end_download(webview: Webview, id: ResourceId, commit: bool) -> Result<(), String> {
    let sink = webview
        .resources_table()
        .take::<Download>(id)
        .map_err(|e| e.to_string())?;
    if !commit {
        return Ok(());
    } // Dropping the temp file discards a failed or cancelled transfer.
    let sink = std::sync::Arc::try_unwrap(sink).map_err(|_| "download busy")?;
    let file = sink.file.into_inner().map_err(|e| e.to_string())?;
    if file.as_file().metadata().map_err(|e| e.to_string())?.len() != sink.size {
        return Err("incomplete download".into());
    }
    #[cfg(desktop)]
    file.persist(sink.target).map_err(|e| e.error.to_string())?;
    #[cfg(mobile)]
    {
        // Document-provider URIs cannot be renamed. Open once, only after the download succeeds.
        use tauri_plugin_fs::{FsExt, OpenOptions};
        let mut opts = OpenOptions::new();
        opts.read(false).write(true).create(true).truncate(true);
        let mut source = file.reopen().map_err(|e| e.to_string())?;
        let mut dest = webview
            .fs()
            .open(sink.target, opts)
            .map_err(|e| e.to_string())?;
        std::io::copy(&mut source, &mut dest).map_err(|e| e.to_string())?;
    }
    Ok(())
}
