// Only the bundled document. Never a dev server, an asset, a file preview, a remote page or a new window.
pub fn source_ok(uri: &str) -> bool {
    matches!(
        uri,
        "http://tauri.localhost" | "http://tauri.localhost/" | "http://tauri.localhost/index.html"
    )
}
pub fn voice_window(label: &str) -> bool {
    label == "main"
        || label
            .strip_prefix("conversation-")
            .is_some_and(|id| id.len() == 16 && id.bytes().all(|c| c.is_ascii_hexdigit()))
}

pub const ONCE: i32 = 1001;
pub const ALWAYS: i32 = 1002;
pub const LATER: i32 = 1003;

/// Unknown results, dismissal, and activation before the initiating keys are released never grant.
pub fn decision(button: i32, armed: bool) -> Option<bool> {
    match (armed, button) {
        (true, ONCE) => Some(false),
        (true, ALWAYS) => Some(true),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn packaged_voice_windows_only() {
        for uri in [
            "http://tauri.localhost/",
            "http://tauri.localhost",
            "http://tauri.localhost/index.html",
        ] {
            assert!(source_ok(uri));
        }
        for uri in [
            "http://tauri.localhost:5173/",
            "http://tauri.localhost.example/",
            "http://other/",
            "http://tauri.localhost/file.html",
            "http://tauri.localhost@other/",
            "about:blank",
        ] {
            assert!(!source_ok(uri));
        }
        assert!(voice_window("main"));
        assert!(voice_window("conversation-123456789abcdef0"));
        for label in [
            "graph",
            "conversation-",
            "conversation-123456789abcdefg",
            "conversation-123456789abcdef0-created-1",
        ] {
            assert!(!voice_window(label));
        }
    }
    #[test]
    fn dismissal_and_unknown_answers_never_grant() {
        assert_eq!(decision(ONCE, true), Some(false));
        assert_eq!(decision(ALWAYS, true), Some(true));
        for button in [ONCE, ALWAYS, LATER, 0, 1, 2, -1] {
            assert_eq!(decision(button, false), None);
        }
        for button in [LATER, 0, 1, 2, -1] {
            assert_eq!(decision(button, true), None);
        }
    }
}
