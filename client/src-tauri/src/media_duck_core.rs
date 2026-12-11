//! Pure state machine and safety logic for desktop media ducking, kept free of Tauri/OS crates
//! so every edge case (manual volume edits, output device switches, stale async ordering, exit
//! guards, descendant-PID exclusion) compiles and unit-tests on headless Linux via `rustc --test`.

use std::collections::{HashMap, HashSet};

/// Tight tolerance for detecting whether a session volume still matches the value we wrote
/// (accounts for float/mixer rounding without mistaking a user's +2% volume step for drift).
pub const MAX_VOLUME_EPSILON: f32 = 0.01;
pub const MIN_VOLUME_EPSILON: f32 = 0.002;
pub const MIN_DUCKABLE_VOLUME: f32 = 0.001;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct DuckedSession {
    pub original: f32,
    pub ducked: f32,
}

#[derive(Clone, Debug, PartialEq)]
pub struct SessionSnapshot {
    pub id: String,
    pub pid: u32,
    pub active: bool,
    pub is_system: bool,
    pub muted: bool,
    pub volume: f32,
}

#[derive(Clone, Debug, PartialEq)]
pub struct VolumeAction {
    pub session_id: String,
    pub target_volume: f32,
}

pub fn clamp_factor(level: f32) -> f32 {
    if level.is_finite() {
        level.clamp(0.0, 1.0)
    } else {
        0.25
    }
}

/// Effective comparison epsilon bounded by 40% of the attenuation delta so low-volume sessions
/// (e.g. original=0.10, ducked=0.025) still recognize a user muting down to 0.00 as a manual edit.
pub fn effective_epsilon(original: f32, ducked: f32) -> f32 {
    let delta_bound = (original - ducked).abs() * 0.4;
    delta_bound.min(MAX_VOLUME_EPSILON).max(MIN_VOLUME_EPSILON)
}

/// True only when the session was NOT manually muted and its volume is still within tolerance of
/// the value we set.
pub fn is_unmodified_by_user(entry: DuckedSession, current: f32, muted: bool) -> bool {
    if muted || !current.is_finite() {
        return false;
    }
    (current - entry.ducked).abs() <= effective_epsilon(entry.original, entry.ducked)
}

/// Collects `root_pid` and all descendant PIDs (e.g. WebView2 audio utility children on Windows)
/// from a snapshot of `(pid, parent_pid)` pairs. Bounded to prevent pathological cycles.
pub fn collect_descendant_pids(root_pid: u32, procs: &[(u32, u32)]) -> HashSet<u32> {
    let mut set = HashSet::new();
    if root_pid == 0 {
        return set;
    }
    set.insert(root_pid);
    for _ in 0..6 {
        let mut added = false;
        for &(pid, ppid) in procs {
            if pid != 0 && set.contains(&ppid) && set.insert(pid) {
                added = true;
            }
        }
        if !added {
            break;
        }
    }
    set
}

/// Endpoint-keyed session ducking state with monotonic sequence and exit guards so out-of-order
/// background tasks or mid-recording output device switches can never leave audio stuck lowered.
#[derive(Default, Debug)]
pub struct DuckTracker {
    /// `endpoint_id -> (session_instance_id -> DuckedSession)`
    endpoints: HashMap<String, HashMap<String, DuckedSession>>,
    last_seq: u64,
    closing: bool,
}

impl DuckTracker {
    /// Rejects stale or post-exit `duck` calls. A `seq` of 0 bypasses sequence filtering only
    /// when no sequence has been seen yet.
    pub fn accept_duck(&mut self, seq: u64) -> bool {
        if self.closing {
            return false;
        }
        if seq != 0 && seq < self.last_seq {
            return false;
        }
        if seq > self.last_seq {
            self.last_seq = seq;
        }
        true
    }

    /// Accepts a restore request; records `seq` so any earlier in-flight `duck` is rejected.
    pub fn accept_restore(&mut self, seq: u64, mark_closing: bool) {
        if mark_closing {
            self.closing = true;
        }
        if seq > self.last_seq {
            self.last_seq = seq;
        }
    }

    pub fn is_empty(&self) -> bool {
        self.endpoints.is_empty()
    }

    pub fn saved_endpoint_ids(&self) -> Vec<String> {
        self.endpoints.keys().cloned().collect()
    }

    /// Plans volume writes for a single render endpoint without mutating saved entries until the
    /// caller confirms each write succeeded via `record_ducked`. If a previously ducked session was
    /// manually changed or muted by the user, it is forgotten immediately so we stop touching it.
    pub fn plan_duck(
        &mut self,
        endpoint_id: &str,
        sessions: &[SessionSnapshot],
        excluded_pids: &HashSet<u32>,
        factor: f32,
    ) -> Vec<(String, DuckedSession)> {
        let factor = clamp_factor(factor);
        let mut actions = Vec::new();
        let existing = self.endpoints.get_mut(endpoint_id);
        let mut manually_changed = Vec::new();

        for s in sessions {
            if s.id.is_empty() || s.is_system || excluded_pids.contains(&s.pid) {
                continue;
            }
            if let Some(prev) = existing.as_ref().and_then(|m| m.get(&s.id).copied()) {
                if !is_unmodified_by_user(prev, s.volume, s.muted) {
                    manually_changed.push(s.id.clone());
                    continue;
                }
                let next = (prev.original * factor).clamp(0.0, 1.0);
                if (next - prev.ducked).abs() > 0.0005 {
                    actions.push((
                        s.id.clone(),
                        DuckedSession {
                            original: prev.original,
                            ducked: next,
                        },
                    ));
                }
                continue;
            }
            if !s.active || s.muted || !s.volume.is_finite() || s.volume <= MIN_DUCKABLE_VOLUME {
                continue;
            }
            let next = (s.volume * factor).clamp(0.0, 1.0);
            actions.push((
                s.id.clone(),
                DuckedSession {
                    original: s.volume,
                    ducked: next,
                },
            ));
        }

        if let Some(map) = self.endpoints.get_mut(endpoint_id) {
            for id in manually_changed {
                map.remove(&id);
            }
            if map.is_empty() {
                self.endpoints.remove(endpoint_id);
            }
        }

        actions
    }

    pub fn record_ducked(&mut self, endpoint_id: &str, session_id: String, entry: DuckedSession) {
        self.endpoints
            .entry(endpoint_id.to_string())
            .or_default()
            .insert(session_id, entry);
    }

    /// Plans restore writes for one endpoint (using all sessions on that endpoint, active OR
    /// inactive, so a media app paused mid-recording still gets its volume restored).
    pub fn plan_restore(
        &self,
        endpoint_id: &str,
        sessions: &[SessionSnapshot],
    ) -> Vec<VolumeAction> {
        let Some(saved) = self.endpoints.get(endpoint_id) else {
            return Vec::new();
        };
        let mut actions = Vec::new();
        for s in sessions {
            let Some(&entry) = saved.get(&s.id) else {
                continue;
            };
            if is_unmodified_by_user(entry, s.volume, s.muted) {
                actions.push(VolumeAction {
                    session_id: s.id.clone(),
                    target_volume: entry.original,
                });
            }
        }
        actions
    }

    /// Marks an endpoint as restored (or drops it on forced exit cleanup). Transient endpoint open
    /// failures leave the endpoint tracked so a subsequent restore can retry.
    pub fn mark_endpoint_restored(&mut self, endpoint_id: &str) {
        self.endpoints.remove(endpoint_id);
    }

    pub fn clear_all(&mut self) {
        self.endpoints.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snap(id: &str, pid: u32, active: bool, muted: bool, volume: f32) -> SessionSnapshot {
        SessionSnapshot {
            id: id.to_string(),
            pid,
            active,
            is_system: false,
            muted,
            volume,
        }
    }

    #[test]
    fn clamp_factor_handles_bounds_and_non_finite() {
        assert_eq!(clamp_factor(0.0), 0.0);
        assert_eq!(clamp_factor(0.25), 0.25);
        assert_eq!(clamp_factor(1.0), 1.0);
        assert_eq!(clamp_factor(-0.5), 0.0);
        assert_eq!(clamp_factor(2.0), 1.0);
        assert_eq!(clamp_factor(f32::NAN), 0.25);
        assert_eq!(clamp_factor(f32::INFINITY), 0.25);
    }

    #[test]
    fn descendant_pids_includes_webview_children_and_ignores_cycles() {
        let procs = vec![(100, 1), (200, 100), (300, 200), (400, 50), (500, 600), (600, 500)];
        let set = collect_descendant_pids(100, &procs);
        assert!(set.contains(&100));
        assert!(set.contains(&200));
        assert!(set.contains(&300));
        assert!(!set.contains(&400));
        assert!(!set.contains(&500));
    }

    #[test]
    fn manual_volume_step_from_zero_and_low_volume_mute_are_respected() {
        // Ducked to 0% mute from 80%; user presses +2% volume key -> must NOT jump back to 80%.
        let from_mute = DuckedSession {
            original: 0.80,
            ducked: 0.0,
        };
        assert!(!is_unmodified_by_user(from_mute, 0.02, false));
        assert!(is_unmodified_by_user(from_mute, 0.0, false));

        // Low original volume 10% -> ducked 2.5%; user drags to 0% -> must NOT jump back to 10%.
        let low_vol = DuckedSession {
            original: 0.10,
            ducked: 0.025,
        };
        assert!(!is_unmodified_by_user(low_vol, 0.0, false));
        assert!(is_unmodified_by_user(low_vol, 0.025, false));

        // User muted session mid-recording -> must NOT restore volume.
        let normal = DuckedSession {
            original: 0.80,
            ducked: 0.20,
        };
        assert!(!is_unmodified_by_user(normal, 0.20, true));
        // Tiny float rounding jitter -> still restores.
        assert!(is_unmodified_by_user(normal, 0.201, false));
    }

    #[test]
    fn output_device_switch_still_restores_original_endpoint_even_when_paused() {
        let mut tracker = DuckTracker::default();
        let excluded = collect_descendant_pids(10, &[(10, 1), (11, 10)]);

        // Duck on speakers endpoint: skips own PID 10, WebView2 child PID 11, system, muted, inactive.
        let mut sys = snap("sys", 4, true, false, 1.0);
        sys.is_system = true;
        let speaker_sessions = vec![
            snap("spotify", 200, true, false, 0.80),
            snap("webview", 11, true, false, 1.0),
            snap("muted-app", 201, true, true, 0.90),
            snap("inactive-app", 202, false, false, 0.90),
            sys,
        ];

        assert!(tracker.accept_duck(1));
        let writes = tracker.plan_duck("endpoint-speakers", &speaker_sessions, &excluded, 0.25);
        assert_eq!(writes.len(), 1);
        assert_eq!(writes[0].0, "spotify");
        assert!((writes[0].1.ducked - 0.20).abs() < 1e-5);
        for (id, entry) in writes {
            tracker.record_ducked("endpoint-speakers", id, entry);
        }

        // User plugs in headphones (default endpoint switches), and pauses Spotify (active=false).
        assert_eq!(tracker.saved_endpoint_ids(), vec!["endpoint-speakers"]);
        let speakers_after = vec![snap("spotify", 200, false, false, 0.20)];
        let restore_writes = tracker.plan_restore("endpoint-speakers", &speakers_after);
        assert_eq!(restore_writes.len(), 1);
        assert_eq!(restore_writes[0].session_id, "spotify");
        assert!((restore_writes[0].target_volume - 0.80).abs() < 1e-5);

        tracker.mark_endpoint_restored("endpoint-speakers");
        assert!(tracker.is_empty());
    }

    #[test]
    fn reduck_respects_manual_change_and_avoids_double_ducking() {
        let mut tracker = DuckTracker::default();
        let excluded = HashSet::new();
        let initial = vec![
            snap("music", 200, true, false, 0.80),
            snap("browser", 201, true, false, 0.60),
        ];
        for (id, entry) in tracker.plan_duck("ep1", &initial, &excluded, 0.25) {
            tracker.record_ducked("ep1", id, entry);
        }

        // User raises browser manually to 0.70 while recording; slider moves from 25% -> 50%.
        let mid = vec![
            snap("music", 200, true, false, 0.20),
            snap("browser", 201, true, false, 0.70),
        ];
        let reduck = tracker.plan_duck("ep1", &mid, &excluded, 0.50);
        // Only music is updated (0.80 * 0.50 = 0.40, NOT 0.20 * 0.50); browser was forgotten.
        assert_eq!(reduck.len(), 1);
        assert_eq!(reduck[0].0, "music");
        assert!((reduck[0].1.ducked - 0.40).abs() < 1e-5);
        for (id, entry) in reduck {
            tracker.record_ducked("ep1", id, entry);
        }

        // Restore touches only music (back to 0.80), leaving browser at user's 0.70.
        let end = vec![
            snap("music", 200, true, false, 0.40),
            snap("browser", 201, true, false, 0.70),
        ];
        let restore = tracker.plan_restore("ep1", &end);
        assert_eq!(restore.len(), 1);
        assert_eq!(restore[0].session_id, "music");
        assert!((restore[0].target_volume - 0.80).abs() < 1e-5);
    }

    #[test]
    fn stale_duck_after_restore_or_exit_is_rejected() {
        let mut tracker = DuckTracker::default();
        assert!(tracker.accept_duck(1));
        tracker.accept_restore(2, false);
        // Stale seq=1 arriving late from a timed-out IPC must be ignored.
        assert!(!tracker.accept_duck(1));
        // Newer seq=3 is accepted while app is alive.
        assert!(tracker.accept_duck(3));
        // Once app is closing, even higher seq is rejected.
        tracker.accept_restore(4, true);
        assert!(!tracker.accept_duck(5));
    }

    #[test]
    fn transient_restore_failure_retains_endpoint_for_retry() {
        let mut tracker = DuckTracker::default();
        tracker.record_ducked(
            "ep1",
            "spotify".into(),
            DuckedSession {
                original: 0.8,
                ducked: 0.2,
            },
        );
        // If opening ep1 fails transiently, caller does not call mark_endpoint_restored -> stays tracked.
        assert_eq!(tracker.saved_endpoint_ids(), vec!["ep1"]);
        // On forced exit cleanup, clear_all drops everything.
        tracker.clear_all();
        assert!(tracker.is_empty());
    }
}
