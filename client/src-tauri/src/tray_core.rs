//! Tray rules without Tauri or OS crates, so they unit-test on headless Linux: `rustc --test src/tray_core.rs`.

/// The most urgent thing any conversation reports, named like `Activity` in `src/lib/activity.ts`.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub enum Status {
    #[default]
    Idle,
    Working,
    Done,
    Failed,
    Asking,
}

impl Status {
    pub fn parse(name: &str) -> Option<Self> {
        Some(match name {
            "idle" => Self::Idle,
            "working" => Self::Working,
            "done" => Self::Done,
            "failed" => Self::Failed,
            "asking" => Self::Asking,
            _ => return None,
        })
    }

    /// None: the bar's own black or white. The others keep 3:1 on a white bar and on a black one, because macOS does
    /// not say which of the two the menu bar is showing.
    pub fn color(self) -> Option<[u8; 3]> {
        match self {
            Self::Idle => None,
            Self::Working => Some([0x2f, 0x80, 0xed]),
            Self::Done => Some([0x1a, 0x9a, 0x5c]),
            Self::Failed => Some([0xe5, 0x48, 0x4d]),
            Self::Asking => Some([0xd9, 0x77, 0x06]),
        }
    }
}

/// Paint a silhouette (RGBA) in one colour, keeping its alpha.
pub fn tint(rgba: &[u8], [r, g, b]: [u8; 3]) -> Vec<u8> {
    rgba.chunks_exact(4).flat_map(|p| [r, g, b, p[3]]).collect()
}

/// Whether closing the main window only hides it. A hidden window needs a way back: the tray icon, or the Dock on macOS.
pub fn hides_on_close(quitting: bool, tray_shown: bool, dock: bool) -> bool {
    !quitting && (tray_shown || dock)
}

/// Hiding a full screen macOS window leaves its Space behind, black, so it leaves full screen first and is hidden once the
/// animation is over. The window stops reporting full screen as soon as it starts leaving, so that is tracked here.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Default)]
pub struct FullscreenHide {
    leaving: bool,
    wanted: bool,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Debug, PartialEq)]
pub enum Step {
    Hide,
    /// Leave full screen, then ask `left` after the animation.
    Leave,
    Nothing,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
impl FullscreenHide {
    pub fn close(&mut self, fullscreen: bool) -> Step {
        if !self.leaving && !fullscreen {
            return Step::Hide;
        }
        self.wanted = true;
        if std::mem::replace(&mut self.leaving, true) { Step::Nothing } else { Step::Leave }
    }

    /// The window is being shown: the hide is off, but the animation still runs.
    pub fn show(&mut self) {
        self.wanted = false;
    }

    /// The animation is over. `fullscreen`: the user went back to full screen meanwhile.
    pub fn left(&mut self, fullscreen: bool) -> Step {
        self.leaving = self.wanted && fullscreen;
        if self.leaving {
            return Step::Leave;
        }
        if std::mem::take(&mut self.wanted) { Step::Hide } else { Step::Nothing }
    }
}

/// The smallest drawn size that fills a slot of `slot` px, else the largest one.
pub fn pick_size(sizes: &[u32], slot: u32) -> usize {
    sizes.iter().position(|s| *s >= slot).unwrap_or(sizes.len().saturating_sub(1))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALL: [&str; 5] = ["idle", "working", "done", "failed", "asking"];

    #[test]
    fn every_activity_is_known_and_anything_else_is_refused() {
        assert!(ALL.iter().all(|n| Status::parse(n).is_some()));
        assert_eq!(Status::parse(""), None);
        assert_eq!(Status::parse("Done"), None);
    }

    #[test]
    fn state_colours_differ_and_read_on_light_and_dark_bars() {
        let lum = |c: [u8; 3]| {
            let f = |v: u8| {
                let v = v as f64 / 255.0;
                if v <= 0.04045 { v / 12.92 } else { ((v + 0.055) / 1.055).powf(2.4) }
            };
            0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2])
        };
        let colors: Vec<_> = ALL.iter().filter_map(|n| Status::parse(n).unwrap().color()).collect();
        assert_eq!(colors.len(), 4);
        for (i, c) in colors.iter().enumerate() {
            assert!(1.05 / (lum(*c) + 0.05) >= 3.0, "{c:?} on white");
            assert!((lum(*c) + 0.05) / 0.05 >= 3.0, "{c:?} on black");
            assert!(!colors[..i].contains(c));
        }
    }

    #[test]
    fn tint_keeps_alpha() {
        assert_eq!(tint(&[255, 255, 255, 0, 255, 255, 255, 128], [1, 2, 3]), [1, 2, 3, 0, 1, 2, 3, 128]);
        assert!(tint(&[], [1, 2, 3]).is_empty());
    }

    #[test]
    fn a_window_is_hidden_only_when_it_can_come_back() {
        assert!(hides_on_close(false, true, false));
        assert!(hides_on_close(false, false, true));
        assert!(!hides_on_close(false, false, false));
        assert!(!hides_on_close(true, true, true));
    }

    #[test]
    fn a_full_screen_window_is_hidden_only_after_the_animation() {
        let mut w = FullscreenHide::default();
        assert_eq!(w.close(false), Step::Hide);
        assert_eq!(w.close(true), Step::Leave);
        assert_eq!(w.close(false), Step::Nothing); // a second close while it leaves
        assert_eq!(w.left(false), Step::Hide);
        assert_eq!(w.close(false), Step::Hide);
        // Shown while it leaves: stays, unless closed again before the animation is over.
        assert_eq!(w.close(true), Step::Leave);
        w.show();
        assert_eq!(w.left(false), Step::Nothing);
        assert_eq!(w.close(true), Step::Leave);
        w.show();
        assert_eq!(w.close(false), Step::Nothing);
        assert_eq!(w.left(false), Step::Hide);
        // Back in full screen before it is over.
        assert_eq!(w.close(true), Step::Leave);
        assert_eq!(w.left(true), Step::Leave);
        assert_eq!(w.left(false), Step::Hide);
    }

    #[test]
    fn icon_size_fills_the_slot() {
        let sizes = [16, 20, 24, 32];
        assert_eq!([0, 16, 17, 24, 32, 40].map(|s| pick_size(&sizes, s)), [0, 0, 1, 2, 3, 3]);
    }
}
