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

/// Windows taskbar shortcuts can replay the login arguments. Only a cold start should stay hidden there.
pub fn reopen_on_launch(windows: bool, background: bool) -> bool {
    windows || !background
}

/// Whether closing the main window only hides it. A hidden window needs a way back: the tray icon, or the Dock on macOS.
pub fn hides_on_close(quitting: bool, tray_shown: bool, dock: bool) -> bool {
    !quitting && (tray_shown || dock)
}

/// Hiding a full screen macOS window leaves its Space behind, black, so it leaves full screen first and is hidden once the
/// animation is over. macOS reports the start and end of every such animation, whoever began it.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Default)]
pub struct FullscreenHide {
    moving: bool,
    wanted: bool,
    /// Closed once more while an animation was (or seemed to be) running.
    again: bool,
    /// Changes with every event, so a timeout can tell that nothing happened since it was set.
    turn: u64,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Debug, PartialEq)]
pub enum Step {
    Hide,
    Leave,
    /// An animation is running: `settled` and `due` follow, or `timed_out` with this turn.
    Wait(u64),
    Nothing,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
impl FullscreenHide {
    pub fn close(&mut self, fullscreen: bool) -> Step {
        self.wanted = self.moving || fullscreen;
        self.again = self.moving;
        match (self.moving, fullscreen) {
            (true, _) => Step::Wait(self.turn),
            (false, true) => Step::Leave,
            (false, false) => Step::Hide,
        }
    }

    /// The window is being shown: the hide is off, but an animation goes on.
    pub fn show(&mut self) {
        self.wanted = false;
        self.again = false;
    }

    /// An animation into or out of full screen begins. Returns the turn for `timed_out`.
    pub fn moving(&mut self) -> u64 {
        self.moving = true;
        self.turn += 1;
        self.turn
    }

    /// It is over. Returns the turn for `due`, to be asked once the window has finished its own work.
    pub fn settled(&mut self) -> u64 {
        self.moving = false;
        self.turn += 1;
        self.turn
    }

    /// What is still wanted after `settled`: the window may have been shown or moved since.
    pub fn due(&mut self, turn: u64, fullscreen: bool) -> Step {
        if self.moving || self.turn != turn || !self.wanted {
            return Step::Nothing;
        }
        self.close(fullscreen)
    }

    /// macOS does not report an animation that failed. Hide if that is safe. Else the window stays, unless it was closed
    /// again meanwhile: then macOS is asked once more.
    pub fn timed_out(&mut self, turn: u64, fullscreen: bool) -> Step {
        if !self.moving || self.turn != turn {
            return Step::Nothing;
        }
        self.wanted &= !fullscreen || std::mem::take(&mut self.again);
        let turn = self.settled();
        self.due(turn, fullscreen)
    }
}

/// The smallest drawn size that fills a slot of `slot` px, else the largest one.
pub fn pick_size(sizes: &[u32], slot: u32) -> usize {
    sizes.iter().position(|s| *s >= slot).unwrap_or(sizes.len().saturating_sub(1))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn taskbar_relaunch_opens_even_with_login_arguments() {
        assert!(reopen_on_launch(true, true));
        assert!(reopen_on_launch(true, false));
        assert!(!reopen_on_launch(false, true));
        assert!(reopen_on_launch(false, false));
    }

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

    /// The end of an animation, with nothing happening before the window is asked.
    fn end(w: &mut FullscreenHide, fullscreen: bool) -> Step {
        let turn = w.settled();
        w.due(turn, fullscreen)
    }

    #[test]
    fn a_full_screen_window_is_hidden_only_after_the_animation() {
        let mut w = FullscreenHide::default();
        assert_eq!(w.close(false), Step::Hide);
        assert_eq!(w.close(true), Step::Leave);
        let turn = w.moving();
        assert_eq!(w.close(false), Step::Wait(turn)); // a second close while it leaves
        assert_eq!(end(&mut w, false), Step::Hide);
        assert_eq!(w.close(false), Step::Hide);
        // The user left full screen another way and closes during that animation.
        let turn = w.moving();
        assert_eq!(w.close(false), Step::Wait(turn));
        assert_eq!(end(&mut w, false), Step::Hide);
        // Closed while still entering: leaves again first.
        w.moving();
        w.close(true);
        assert_eq!(end(&mut w, true), Step::Leave);
        w.moving();
        assert_eq!(end(&mut w, false), Step::Hide);
    }

    #[test]
    fn showing_the_window_calls_the_hide_off_until_the_next_close() {
        let mut w = FullscreenHide::default();
        w.close(true);
        w.moving();
        w.show();
        assert_eq!(end(&mut w, false), Step::Nothing);
        // Also after the animation, before the hide has run.
        w.close(true);
        w.moving();
        let turn = w.settled();
        w.show();
        assert_eq!(w.due(turn, false), Step::Nothing);
        // Back into full screen in that gap: the old turn no longer counts.
        w.close(true);
        w.moving();
        let turn = w.settled();
        w.moving();
        assert_eq!(w.due(turn, false), Step::Nothing);
        assert_eq!(end(&mut w, true), Step::Leave);
        let turn = w.moving();
        w.show();
        assert_eq!(w.close(false), Step::Wait(turn));
        assert_eq!(end(&mut w, false), Step::Hide);
    }

    #[test]
    fn an_animation_that_never_reports_its_end_does_not_block_closing() {
        let mut w = FullscreenHide::default();
        let old = w.moving();
        w.settled();
        let turn = w.moving();
        w.close(false);
        assert_eq!(w.timed_out(old, false), Step::Nothing);
        assert_eq!(w.timed_out(turn, false), Step::Hide);
        assert_eq!(w.close(false), Step::Hide);
        // Still full screen: the window stays, and the next close tries again.
        w.close(true);
        let turn = w.moving();
        assert_eq!(w.timed_out(turn, true), Step::Nothing);
        assert_eq!(w.close(true), Step::Leave);
        // Closed again before the timeout: asked once more, and only once.
        let turn = w.moving();
        assert_eq!(w.close(true), Step::Wait(turn));
        assert_eq!(w.timed_out(turn, true), Step::Leave);
        let turn = w.moving();
        assert_eq!(w.timed_out(turn, true), Step::Nothing);
        // Shown after the second close: nothing is asked.
        w.close(true);
        let turn = w.moving();
        w.close(true);
        w.show();
        assert_eq!(w.timed_out(turn, true), Step::Nothing);
    }

    #[test]
    fn icon_size_fills_the_slot() {
        let sizes = [16, 20, 24, 32];
        assert_eq!([0, 16, 17, 24, 32, 40].map(|s| pick_size(&sizes, s)), [0, 0, 1, 2, 3, 3]);
    }
}
