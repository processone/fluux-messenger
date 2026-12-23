//! The saved graphics acceleration setting.
//!
//! A bad choice can stop the window from opening, so an accelerated start is
//! recorded before the window opens and only cleared once it worked. A start
//! that finds that record paints on the CPU and turns the setting off.
//!
//! The first accelerated start is a trial that the user has to keep. A page
//! that loaded is not proof enough: with a grey window it loads and nobody can
//! see it.

use super::{Launch, Plan, Rendering, DISABLE_DMABUF_RENDERER};
use crate::diagnostics::replace_file;
use serde::{Deserialize, Serialize};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;
use tauri::{plugin::TauriPlugin, AppHandle, Manager, RunEvent, Runtime, State};

pub const FILE_NAME: &str = "graphics-acceleration.json";

/// How long Fluux must survive its page before a start counts as finished. The
/// page can mount before the first accelerated frame reaches the display, which
/// is where the Wayland crash happens.
const SETTLE_DELAY: Duration = Duration::from_secs(5);

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Saved {
    /// Never used, so Fluux decides. Stands for a missing file and is never written.
    #[default]
    Unset,
    Off,
    /// Turned on, not started with yet.
    Trial,
    /// Started, not kept yet.
    TrialStarted,
    /// Kept.
    On,
    /// Kept, and this start has not finished yet.
    OnStarting,
}

/// An unreadable or unknown file means off: it may hold the record of a crash.
pub fn load(file: &Path) -> Saved {
    match std::fs::read(file) {
        Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or(Saved::Off),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Saved::Unset,
        Err(_) => Saved::Off,
    }
}

/// Synced to disk: a graphics driver can take the whole system down with it.
fn save(file: &Path, saved: Saved) -> io::Result<()> {
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir)?;
    }
    replace_file(file, |out| out.write_all(&serde_json::to_vec(&saved)?))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Session {
    saved: Saved,
    plan: Plan,
    /// The user kept acceleration, in this session or before it.
    kept: bool,
    page_ready: bool,
}

impl Session {
    /// The setting, and not a variable, accelerated this launch.
    fn accelerated_by_setting(&self) -> bool {
        self.plan.rendering == Rendering::Accelerated && self.plan.decided_by.is_none()
    }

    fn enabled(&self) -> bool {
        !matches!(self.saved, Saved::Unset | Saved::Off)
    }

    fn set(&mut self, enabled: bool) {
        self.saved = match (enabled, self.accelerated_by_setting()) {
            (false, _) => Saved::Off,
            (true, true) if self.kept => Saved::On,
            (true, true) => Saved::TrialStarted,
            (true, false) if !self.enabled() => Saved::Trial,
            (true, false) => self.saved,
        };
    }

    fn keep(&mut self) {
        if self.accelerated_by_setting() && self.saved == Saved::TrialStarted {
            self.kept = true;
            self.saved = Saved::On;
        }
    }

    /// Paints on the CPU after all. A start Fluux chose by itself leaves no trace,
    /// so the user is not asked to restart for a setting they never used.
    fn give_up(&mut self) {
        self.plan.rendering = Rendering::Default;
        if std::mem::take(&mut self.plan.automatic) {
            self.saved = Saved::Unset;
        }
    }

    fn settle(&mut self) {
        if self.accelerated_by_setting() && self.page_ready && self.saved == Saved::OnStarting {
            self.saved = Saved::On;
        }
    }

    /// The user has not said yet whether this accelerated launch works.
    fn on_trial(&self) -> bool {
        self.accelerated_by_setting() && self.saved == Saved::TrialStarted
    }

    fn status(&self) -> Status {
        let enabled = self.enabled();
        let accelerated = self.plan.rendering == Rendering::Accelerated;
        Status {
            enabled,
            accelerated,
            trial: self.on_trial(),
            automatic: self.plan.automatic,
            fell_back: self.plan.fell_back,
            restart_needed: self.plan.decided_by.is_none() && enabled != accelerated,
            decided_by: self.plan.decided_by,
        }
    }
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    enabled: bool,
    /// Fluux asked for acceleration in this launch; WebKitGTK can still refuse it.
    accelerated: bool,
    /// The user has not said yet whether this accelerated launch works.
    trial: bool,
    /// Fluux chose acceleration for this launch, not the user.
    automatic: bool,
    fell_back: bool,
    restart_needed: bool,
    decided_by: Option<&'static str>,
}

pub struct Setting {
    file: Option<PathBuf>,
    session: Mutex<Session>,
}

impl Setting {
    /// Saves what a crash during this start has to leave behind. Without that
    /// record nothing would stop the next start from crashing too, so a failure
    /// to save gives acceleration up.
    fn begin(launch: &Launch) -> Self {
        let mut session = Session {
            saved: launch.plan.saved,
            plan: launch.plan,
            kept: launch.plan.saved == Saved::OnStarting,
            page_ready: false,
        };
        if launch.plan.decided_by.is_none() {
            if let Err(error) = write(launch.file.as_deref(), launch.plan.saved) {
                tracing::warn!(%error, "Could not save the graphics acceleration setting");
                if session.accelerated_by_setting() {
                    // No webview exists yet, so WebKitGTK has not read it.
                    std::env::set_var(DISABLE_DMABUF_RENDERER, "1");
                    session.give_up();
                }
            }
        }
        Self {
            file: launch.file.clone(),
            session: Mutex::new(session),
        }
    }

    fn lock(&self) -> MutexGuard<'_, Session> {
        self.session.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Keeps the previous state when the new one cannot be saved.
    fn update(&self, change: impl FnOnce(&mut Session)) -> Result<Status, String> {
        let mut session = self.lock();
        let mut next = *session;
        change(&mut next);
        if next.saved != session.saved {
            write(self.file.as_deref(), next.saved).map_err(|error| error.to_string())?;
        }
        *session = next;
        Ok(session.status())
    }

    /// Closing the window has to quit during a trial. A blank window would
    /// otherwise wait in the tray and come back blank, and only a new start
    /// falls back to the CPU.
    pub fn quits_on_close(&self) -> bool {
        self.lock().on_trial()
    }

    fn settle(&self) {
        if let Err(error) = self.update(Session::settle) {
            tracing::warn!(%error, "Could not save the graphics acceleration setting");
        }
    }
}

/// Nothing to write while the setting has never been used.
fn write(file: Option<&Path>, saved: Saved) -> io::Result<()> {
    match file {
        Some(file) if saved == load(file) => Ok(()),
        Some(file) => save(file, saved),
        None if matches!(saved, Saved::Unset | Saved::Off) => Ok(()),
        None => Err(io::Error::new(
            io::ErrorKind::NotFound,
            "no configuration directory",
        )),
    }
}

/// Must be registered right after the single-instance plugin: past the guard
/// that ends a second copy, and before Tauri creates the window.
pub fn plugin<R: Runtime>(launch: Launch) -> TauriPlugin<R> {
    tauri::plugin::Builder::new("graphics-acceleration")
        .setup(move |app, _api| {
            app.manage(Setting::begin(&launch));
            tracing::info!("[Graphics] {}", launch.describe().join(", "));
            Ok(())
        })
        .on_event(|app, event| {
            // Quitting before the delay is over is not a crash.
            if let RunEvent::Exit = event {
                app.state::<Setting>().settle();
            }
        })
        .build()
}

#[tauri::command]
pub fn graphics_acceleration_status(setting: State<'_, Setting>) -> Status {
    setting.lock().status()
}

#[tauri::command]
pub fn graphics_acceleration_set(
    setting: State<'_, Setting>,
    enabled: bool,
) -> Result<Status, String> {
    setting.update(|session| session.set(enabled))
}

#[tauri::command]
pub fn graphics_acceleration_keep(setting: State<'_, Setting>) -> Result<Status, String> {
    setting.update(Session::keep)
}

/// The page is up. The start counts as finished after [`SETTLE_DELAY`].
#[tauri::command]
pub fn graphics_acceleration_page_ready<R: Runtime>(app: AppHandle<R>) {
    let first = !std::mem::replace(&mut app.state::<Setting>().lock().page_ready, true);
    if first {
        std::thread::spawn(move || {
            std::thread::sleep(SETTLE_DELAY);
            app.state::<Setting>().settle();
        });
    }
}

#[tauri::command]
pub fn graphics_acceleration_restart<R: Runtime>(app: AppHandle<R>) {
    app.request_restart();
}

#[cfg(test)]
mod tests {
    use super::super::{plan, Environment, GPU};
    use super::*;

    struct Profile(PathBuf);

    impl Profile {
        fn new() -> Self {
            Self(std::env::temp_dir().join(format!("fluux-graphics-{}", uuid::Uuid::new_v4())))
        }
        fn file(&self) -> PathBuf {
            // The configuration directory may not exist on a first launch.
            self.0.join("config").join(FILE_NAME)
        }
        fn saved(&self) -> Saved {
            load(&self.file())
        }
        fn launch_with(&self, env: &Environment) -> Setting {
            Setting::begin(&Launch {
                plan: plan(self.saved(), env),
                file: Some(self.file()),
            })
        }
        fn launch(&self) -> Setting {
            self.launch_with(&Environment::default())
        }
    }

    impl Drop for Profile {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn status(setting: &Setting) -> Status {
        setting.lock().status()
    }

    fn set(setting: &Setting, enabled: bool) -> Status {
        setting.update(|session| session.set(enabled)).unwrap()
    }

    /// Turned on, restarted and kept.
    fn kept() -> Profile {
        let profile = Profile::new();
        set(&profile.launch(), true);
        profile.launch().update(Session::keep).unwrap();
        assert_eq!(profile.saved(), Saved::On);
        profile
    }

    #[test]
    fn unused_setting_writes_no_file() {
        let profile = Profile::new();
        let first = profile.launch();
        assert!(!status(&first).enabled && !status(&first).accelerated);
        first.settle();
        assert!(!profile.0.exists());
    }

    fn on_a_trusted_card() -> Environment {
        Environment {
            trusted_card: true,
            ..Environment::default()
        }
    }

    #[test]
    fn a_trusted_card_starts_a_trial_that_the_user_can_keep() {
        let profile = Profile::new();
        let first = profile.launch_with(&on_a_trusted_card());
        let trial = status(&first);
        assert!(trial.accelerated && trial.enabled && trial.trial && trial.automatic);
        assert!(!trial.restart_needed);
        assert_eq!(profile.saved(), Saved::TrialStarted, "a crash leaves this");
        first.update(Session::keep).unwrap();

        let next = status(&profile.launch_with(&on_a_trusted_card()));
        assert!(next.accelerated && !next.trial && !next.automatic);
    }

    #[test]
    fn an_automatic_trial_nobody_kept_is_not_repeated() {
        let profile = Profile::new();
        let first = profile.launch_with(&on_a_trusted_card());
        first.lock().page_ready = true;
        first.settle();

        let second = status(&profile.launch_with(&on_a_trusted_card()));
        assert!(second.fell_back && !second.accelerated && !second.enabled);
        let third = status(&profile.launch_with(&on_a_trusted_card()));
        assert!(!third.fell_back && !third.accelerated);
        assert_eq!(profile.saved(), Saved::Off);
    }

    #[test]
    fn closing_the_window_quits_only_while_the_trial_has_no_answer() {
        let profile = Profile::new();
        let first = profile.launch_with(&on_a_trusted_card());
        assert!(first.quits_on_close());
        first.lock().page_ready = true;
        first.settle();
        assert!(first.quits_on_close(), "a ready page may still be blank");
        first.update(Session::keep).unwrap();
        assert!(!first.quits_on_close());
        assert!(!profile.launch().quits_on_close());
        assert!(!Profile::new().launch().quits_on_close());
    }

    #[test]
    fn turning_an_automatic_trial_off_is_remembered() {
        let profile = Profile::new();
        let first = profile.launch_with(&on_a_trusted_card());
        assert!(set(&first, false).restart_needed);
        let next = status(&profile.launch_with(&on_a_trusted_card()));
        assert!(!next.accelerated && !next.fell_back);
    }

    #[test]
    fn an_automatic_trial_that_cannot_be_recorded_looks_like_an_unused_setting() {
        let profile = Profile::new();
        let first = profile.launch_with(&on_a_trusted_card());
        first.lock().give_up();
        let given_up = status(&first);
        assert!(!given_up.accelerated && !given_up.enabled && !given_up.restart_needed);
        assert!(!given_up.trial && !given_up.automatic);
    }

    #[test]
    fn turning_it_on_needs_a_restart_then_asks_to_keep_it() {
        let profile = Profile::new();
        let first = profile.launch();
        let turned_on = set(&first, true);
        assert!(turned_on.enabled && turned_on.restart_needed);
        assert!(!turned_on.accelerated && !turned_on.trial);

        let second = profile.launch();
        let trial = status(&second);
        assert!(trial.accelerated && trial.trial && !trial.restart_needed);
        let kept = second.update(Session::keep).unwrap();
        assert!(kept.enabled && !kept.trial);

        let third = status(&profile.launch());
        assert!(third.accelerated && !third.trial && !third.fell_back);
    }

    #[test]
    fn a_trial_nobody_kept_falls_back_even_after_a_ready_page_and_a_clean_exit() {
        let profile = Profile::new();
        set(&profile.launch(), true);
        let trial = profile.launch();
        trial.lock().page_ready = true;
        trial.settle();

        let next = status(&profile.launch());
        assert!(next.fell_back && !next.accelerated && !next.enabled);
        assert!(!status(&profile.launch()).fell_back, "said once");
    }

    #[test]
    fn a_kept_setting_falls_back_when_a_later_start_never_finishes() {
        let profile = kept();
        drop(profile.launch());
        assert!(status(&profile.launch()).fell_back);
        assert_eq!(profile.saved(), Saved::Off);
    }

    #[test]
    fn exiting_before_the_page_is_ready_does_not_finish_a_start() {
        let profile = kept();
        profile.launch().settle();
        assert_eq!(profile.saved(), Saved::OnStarting);
    }

    #[test]
    fn a_finished_start_keeps_the_setting() {
        let profile = kept();
        for _ in 0..3 {
            let next = profile.launch();
            assert!(status(&next).accelerated);
            next.lock().page_ready = true;
            next.settle();
            assert_eq!(profile.saved(), Saved::On);
        }
    }

    #[test]
    fn settling_does_not_undo_turning_it_off() {
        let profile = kept();
        let session = profile.launch();
        assert!(set(&session, false).restart_needed);
        session.lock().page_ready = true;
        session.settle();
        assert_eq!(profile.saved(), Saved::Off);
    }

    #[test]
    fn turning_it_off_and_on_again_returns_to_the_same_step() {
        let profile = Profile::new();
        let first = profile.launch();
        set(&first, true);
        set(&first, false);
        assert_eq!(profile.saved(), Saved::Off);
        set(&first, true);
        assert_eq!(profile.saved(), Saved::Trial);

        let trial = profile.launch();
        set(&trial, false);
        assert!(set(&trial, true).trial, "still has to be kept");

        let profile = kept();
        let session = profile.launch();
        set(&session, false);
        assert!(!set(&session, true).trial, "already kept");
        assert_eq!(profile.saved(), Saved::On);
    }

    #[test]
    fn keeping_after_turning_it_off_does_nothing() {
        let profile = Profile::new();
        set(&profile.launch(), true);
        let trial = profile.launch();
        set(&trial, false);
        trial.update(Session::keep).unwrap();
        assert_eq!(profile.saved(), Saved::Off);
    }

    #[test]
    fn a_launch_decided_by_a_variable_can_still_turn_the_setting_off() {
        let profile = kept();
        let forced = Environment {
            gpu: Some("0".into()),
            ..Environment::default()
        };
        let session = profile.launch_with(&forced);
        assert_eq!(profile.saved(), Saved::On, "untouched");
        let before = status(&session);
        assert_eq!(before.decided_by, Some(GPU));
        assert!(before.enabled && !before.accelerated && !before.restart_needed);
        set(&session, false);
        assert_eq!(profile.saved(), Saved::Off);
    }

    #[test]
    fn unknown_file_contents_mean_off() {
        let profile = Profile::new();
        assert_eq!(profile.saved(), Saved::Unset);
        std::fs::create_dir_all(profile.file().parent().unwrap()).unwrap();
        for contents in ["", "{", "\"later-version\"", "true"] {
            std::fs::write(profile.file(), contents).unwrap();
            assert_eq!(profile.saved(), Saved::Off, "{contents}");
        }
    }

    #[test]
    fn saved_names_are_stable() {
        for (saved, name) in [
            (Saved::Off, "off"),
            (Saved::Trial, "trial"),
            (Saved::TrialStarted, "trial-started"),
            (Saved::On, "on"),
            (Saved::OnStarting, "on-starting"),
        ] {
            assert_eq!(serde_json::to_value(saved).unwrap(), name);
        }
    }

    #[test]
    fn a_change_that_cannot_be_saved_is_refused() {
        let profile = Profile::new();
        let session = profile.launch();
        // A file where the configuration directory should be.
        std::fs::create_dir_all(&profile.0).unwrap();
        std::fs::write(profile.0.join("config"), "").unwrap();
        assert!(session.update(|session| session.set(true)).is_err());
        assert!(!status(&session).enabled);
    }
}
