//! Daily log destinations, rotation and retention with platform-specific file protection.

use std::{borrow::Cow, fmt};
use tracing::field::{Field, Visit};
use tracing_subscriber::{
    field::{RecordFields, VisitOutput},
    fmt::format::{DefaultVisitor, FormatFields, Writer},
};

pub(super) struct RedactWebSocketUrls;

impl<'a> FormatFields<'a> for RedactWebSocketUrls {
    fn format_fields<R: RecordFields>(&self, writer: Writer<'a>, fields: R) -> fmt::Result {
        let mut visitor = RedactFields(DefaultVisitor::new(writer, true));
        fields.record(&mut visitor);
        visitor.0.finish()
    }
}

struct RedactFields<'a>(DefaultVisitor<'a>);

impl Visit for RedactFields<'_> {
    fn record_str(&mut self, field: &Field, value: &str) {
        if is_xmpp_payload(field) {
            self.0.record_str(field, value);
        } else {
            self.0.record_str(field, &diagnostic_field(value));
        }
    }

    fn record_debug(&mut self, field: &Field, value: &dyn fmt::Debug) {
        if is_xmpp_payload(field) {
            self.0.record_debug(field, value);
        } else {
            let text = format!("{value:?}");
            let safe = diagnostic_field(&text);
            self.0.record_debug(field, &format_args!("{safe}"));
        }
    }
}

fn is_xmpp_payload(field: &Field) -> bool {
    // The proxy uses these fields for raw XMPP frames, not endpoint diagnostics.
    matches!(field.name(), "data" | "stanza")
}

fn diagnostic_field(value: &str) -> Cow<'_, str> {
    // URL parsers remove tabs, CR and LF even between the authority and path.
    static WEBSOCKET: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r"(?i)\bwss?://(?:\S|[\t\r\n])*").unwrap());
    for candidate in WEBSOCKET.find_iter(value) {
        let endpoint = candidate
            .as_str()
            .trim_end_matches(['"', '\'', ')', ',', ';', '.', '>']);
        let origin = websocket_origin(endpoint);
        if origin.as_deref() == Some(endpoint) {
            continue;
        }
        // Truncate the ambiguous value, not any other field in the event.
        return Cow::Owned(format!(
            "{}{}",
            &value[..candidate.start()],
            origin.as_deref().unwrap_or("WebSocket URL")
        ));
    }
    Cow::Borrowed(value)
}

fn websocket_origin(endpoint: &str) -> Option<String> {
    // Do not recover a missing host from the first path segment.
    let (_, authority) = endpoint.split_once("://")?;
    let authority = authority.trim_start_matches(['\t', '\r', '\n']);
    if authority.is_empty() || authority.starts_with(['/', '\\', '?', '#']) {
        return None;
    }
    let url = tauri::Url::parse(endpoint).ok()?;
    Some(url.origin().ascii_serialization())
}

// Ordinary builds share diagnostics for continuity across release and Dev;
// disposable GUI builds must use their isolated identity.
const LOG_DIR_NAME: &str = "net.processone.fluux";

pub(super) fn default_log_identity(identifier: &str) -> &str {
    if cfg!(feature = "windows-gui-test") {
        identifier
    } else {
        LOG_DIR_NAME
    }
}

/// Daily log files kept in [`LOG_DAILY_DIR`], so a reporter's folder holds two weeks of
/// context and never grows without bound.
const LOG_FILES_KEPT: usize = 14;

/// Where the default daily logs live, inside the default log folder. Pruning happens only here:
/// releases without registration write to the folder itself, and could hold a file open there.
pub(super) const LOG_DAILY_DIR: &str = "daily";

/// Whether `name` is exactly a daily log's name, `fluux.YYYY-MM-DD.log` with
/// a date on the calendar. A saved copy such as `fluux.support.log` is the user's file and never
/// matches.
fn is_daily_log_name(name: &str) -> bool {
    let Some(date) = name
        .strip_prefix("fluux.")
        .and_then(|rest| rest.strip_suffix(".log"))
    else {
        return false;
    };
    let shaped = date.len() == 10
        && date.bytes().enumerate().all(|(i, byte)| match i {
            4 | 7 => byte == b'-',
            _ => byte.is_ascii_digit(),
        });
    if !shaped {
        return false;
    }
    let number = |range: std::ops::Range<usize>| date[range].parse::<u32>().unwrap_or(0);
    let (year, month, day) = (number(0..4), number(5..7), number(8..10));
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => 0,
    };
    (1..=days).contains(&day)
}

/// The name of the log of a day counted from the Unix epoch.
fn daily_log_name(day: u64) -> String {
    // Howard Hinnant's civil-from-days, over eras of 400 years that start on 1 March.
    let shifted = day + 719_468;
    let era = shifted / 146_097;
    let of_era = shifted % 146_097;
    let year_of_era = (of_era - of_era / 1460 + of_era / 36_524 - of_era / 146_096) / 365;
    let of_year = of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let shifted_month = (5 * of_year + 2) / 153;
    let day_of_month = of_year - (153 * shifted_month + 2) / 5 + 1;
    let month = if shifted_month < 10 {
        shifted_month + 3
    } else {
        shifted_month - 9
    };
    let year = year_of_era + era * 400 + u64::from(month <= 2);
    format!("fluux.{year:04}-{month:02}-{day_of_month:02}.log")
}

/// Remove all but [`LOG_FILES_KEPT`] daily logs: `active`, which is being written, and the
/// latest-dated ones before it. The date in the name orders them: creation times are coarse,
/// absent on some file systems, and changed by copying.
///
/// A log dated after `active` is never removed: files left ahead by a clock change are not
/// ordered against today's by anything that can be trusted.
fn prune_daily_logs(folder: &OwnFolder, active: &str) {
    let Some(entries) = folder.names() else {
        return;
    };
    let mut names: Vec<String> = entries
        .into_iter()
        .filter_map(|name| name.into_string().ok())
        .filter(|name| is_daily_log_name(name) && name.as_str() < active && folder.is_file(name))
        .collect();
    names.sort_unstable_by(|a, b| b.cmp(a));
    let old = &names[names.len().min(LOG_FILES_KEPT - 1)..];
    if old.is_empty() {
        return;
    }
    let held = files_held_open();
    // `/proc` reports resolved paths. Without the folder's, an open file cannot be recognized.
    let Some(resolved) = folder.resolved() else {
        return;
    };
    for name in old {
        if !held.contains(&resolved.join(name)) {
            // A file that cannot be removed now is tried again at the next start or day.
            folder.remove(name);
        }
    }
}

/// Days since the Unix epoch in UTC, where one day's log ends and the next begins.
fn utc_day() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |since| since.as_secs() / 86_400)
}

/// Held while a writer registers and while one prunes, so none can appear in the middle.
const LOG_PRUNE_LOCK: &str = ".fluux-prune.lock";
const LOG_WRITER_PREFIX: &str = ".fluux-writer-";

/// Exactly a name [`Registration::new`] creates, so cleanup never removes a file of anyone else's.
fn is_writer_marker(name: &str) -> bool {
    name.strip_prefix(LOG_WRITER_PREFIX)
        .and_then(|rest| rest.strip_suffix(".lock"))
        .is_some_and(|id| id.len() == 36 && uuid::Uuid::try_parse(id).is_ok())
}

/// A writer's registration in a folder where logs may be pruned: a lock file of its own, held
/// for as long as it lives and never given up. Ordinary and development builds, and a launch
/// whose `--log-file` points into the default folder, can all write there, and which older file
/// another one holds open cannot be known from its date once a clock has been changed. So logs
/// are removed only by a writer that is alone, since Linux would unlink an open file and its
/// owner would go on writing into nothing.
struct Registration {
    /// Where it registered, and the only folder it prunes.
    folder: OwnFolder,
    /// The name the folder was opened by.
    log_dir: std::path::PathBuf,
    name: String,
    _held: std::fs::File,
}

impl Registration {
    /// `None`, and so no pruning, where the folder is a link or cannot take locks.
    fn new(log_dir: &std::path::Path) -> Option<Self> {
        std::fs::create_dir_all(log_dir).ok()?;
        let folder = OwnFolder::open(log_dir)?;
        let gate = folder.open_lock_file(LOG_PRUNE_LOCK)?;
        gate.lock().ok()?;
        // The folder can have been replaced during the wait for the gate.
        if !folder.is_still_at(log_dir) {
            return None;
        }
        // Random, because sandboxed instances sharing the folder can have the same process id.
        let name = format!("{LOG_WRITER_PREFIX}{}.lock", uuid::Uuid::new_v4());
        let held = folder.create_file(&name)?;
        held.lock().ok()?;
        // Once more with the marker made: the folder can have been replaced meanwhile.
        if !folder.is_still_at(log_dir) {
            return None;
        }
        Some(Self {
            folder,
            log_dir: log_dir.to_path_buf(),
            name,
            _held: held,
        })
    }

    /// Prune around `active` if no other writer is registered.
    fn prune_if_alone(&self, active: &str) {
        // A folder that is no longer the daily one is left as it is.
        if !self.folder.is_still_at(&self.log_dir) {
            return;
        }
        let Some(gate) = self.folder.open_lock_file(LOG_PRUNE_LOCK) else {
            return;
        };
        if gate.lock().is_ok() && self.folder.is_still_at(&self.log_dir) && self.is_alone() {
            prune_daily_logs(&self.folder, active);
        }
    }

    /// Whether every other registration is left over from a process that has ended. Those are
    /// removed. Anything that cannot be read counts as a live writer.
    fn is_alone(&self) -> bool {
        let Some(names) = self.folder.names() else {
            return false;
        };
        for name in names {
            let Some(name) = name.to_str() else {
                continue;
            };
            if !is_writer_marker(name) || name == self.name {
                continue;
            }
            let ended = self
                .folder
                .open_existing(name)
                .is_some_and(|other| other.try_lock().is_ok());
            if !ended {
                return false;
            }
            self.folder.remove(name);
        }
        true
    }
}

/// Pins a directory only while it is a plain one, so nothing is created through a link already
/// there. Checked again afterwards, because sharing cannot stop an empty directory from becoming
/// a junction: then the pin landed beyond it and goes as it closes, before any lock is made.
#[cfg(any(windows, test))]
fn pin_if_plain<P>(is_plain: impl Fn() -> bool, pin: impl FnOnce() -> Option<P>) -> Option<P> {
    if !is_plain() {
        return None;
    }
    let pinned = pin()?;
    is_plain().then_some(pinned)
}

/// A real directory, never a link or junction, held open so that every lock, marker and removal
/// lands in that same directory even if its name comes to lead elsewhere. Through the name,
/// pruning could reach logs outside it, such as those in the folder above the daily one.
///
/// Unix resolves each name against the open directory. Windows has no such calls, so the path is
/// pinned instead: it is resolved through every junction above the directory, the handle on the
/// directory refuses to share deletion, and a pin file held open in it keeps it non-empty. It
/// cannot then be renamed or removed, nor made a junction.
struct OwnFolder {
    handle: std::fs::File,
    #[cfg(windows)]
    path: std::path::PathBuf,
    /// An open file that keeps the directory non-empty, so it cannot be made a junction.
    #[cfg(windows)]
    _pin: std::fs::File,
}

#[cfg(unix)]
impl OwnFolder {
    fn open(dir: &std::path::Path) -> Option<Self> {
        use rustix::fs::{Mode, OFlags};
        let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
        let handle = rustix::fs::open(dir, flags, Mode::empty()).ok()?;
        Some(Self {
            handle: handle.into(),
        })
    }

    fn file_with(&self, name: &str, extra: rustix::fs::OFlags) -> Option<std::fs::File> {
        use rustix::fs::{Mode, OFlags};
        let flags = OFlags::RDWR | OFlags::NOFOLLOW | OFlags::CLOEXEC | extra;
        rustix::fs::openat(&self.handle, name, flags, Mode::from_raw_mode(0o666))
            .ok()
            .map(Into::into)
    }

    fn open_lock_file(&self, name: &str) -> Option<std::fs::File> {
        self.file_with(name, rustix::fs::OFlags::CREATE)
    }

    fn append(&self, name: &str) -> std::io::Result<std::fs::File> {
        use rustix::fs::{Mode, OFlags};
        let flags =
            OFlags::WRONLY | OFlags::APPEND | OFlags::CREATE | OFlags::NOFOLLOW | OFlags::CLOEXEC;
        let file = rustix::fs::openat(&self.handle, name, flags, Mode::from_raw_mode(0o666))?;
        Ok(file.into())
    }

    fn create_file(&self, name: &str) -> Option<std::fs::File> {
        self.file_with(name, rustix::fs::OFlags::CREATE | rustix::fs::OFlags::EXCL)
    }

    fn open_existing(&self, name: &str) -> Option<std::fs::File> {
        self.file_with(name, rustix::fs::OFlags::empty())
    }

    /// `None` if any entry cannot be read.
    fn names(&self) -> Option<Vec<std::ffi::OsString>> {
        use std::os::unix::ffi::OsStrExt;
        rustix::fs::Dir::read_from(&self.handle)
            .ok()?
            .map(|entry| {
                let entry = entry.ok()?;
                Some(std::ffi::OsStr::from_bytes(entry.file_name().to_bytes()).to_os_string())
            })
            .collect()
    }

    fn stat(&self, name: &str) -> Option<rustix::fs::Stat> {
        rustix::fs::statat(&self.handle, name, rustix::fs::AtFlags::SYMLINK_NOFOLLOW).ok()
    }

    fn is_link(&self, name: &str) -> bool {
        self.stat(name)
            .is_some_and(|stat| rustix::fs::FileType::from_raw_mode(stat.st_mode).is_symlink())
    }

    fn is_file(&self, name: &str) -> bool {
        self.stat(name)
            .is_some_and(|stat| rustix::fs::FileType::from_raw_mode(stat.st_mode).is_file())
    }

    fn remove(&self, name: &str) {
        let _ = rustix::fs::unlinkat(&self.handle, name, rustix::fs::AtFlags::empty());
    }

    /// Whether `dir` still names this directory.
    fn is_still_at(&self, dir: &std::path::Path) -> bool {
        use std::os::unix::fs::MetadataExt;
        matches!(
            (self.handle.metadata(), std::fs::symlink_metadata(dir)),
            (Ok(held), Ok(named)) if (held.dev(), held.ino()) == (named.dev(), named.ino())
        )
    }

    /// The directory's current path.
    fn resolved(&self) -> Option<std::path::PathBuf> {
        #[cfg(target_os = "linux")]
        {
            use std::os::fd::AsRawFd;
            std::fs::read_link(format!("/proc/self/fd/{}", self.handle.as_raw_fd())).ok()
        }
        // Only Linux lists open files, so nothing is compared with this elsewhere.
        #[cfg(not(target_os = "linux"))]
        {
            Some(std::path::PathBuf::new())
        }
    }
}

#[cfg(windows)]
impl OwnFolder {
    fn open(dir: &std::path::Path) -> Option<Self> {
        use std::os::windows::fs::OpenOptionsExt;
        const SHARE_READ_AND_WRITE: u32 = 0x1 | 0x2;
        // Needed to open a directory at all.
        const BACKUP_SEMANTICS: u32 = 0x0200_0000;
        // The junction or link itself, not where it leads.
        const OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        let path = Self::resolve(dir)?;
        let handle = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(SHARE_READ_AND_WRITE)
            .custom_flags(BACKUP_SEMANTICS | OPEN_REPARSE_POINT)
            .open(&path)
            .ok()?;
        let pin = pin_if_plain(
            || handle.metadata().is_ok_and(|held| held.is_dir()),
            || Self::pin(&path),
        )?;
        Some(Self {
            handle,
            path,
            _pin: pin,
        })
    }

    /// A new file that Windows removes when it closes.
    fn pin(dir: &std::path::Path) -> Option<std::fs::File> {
        use std::os::windows::fs::OpenOptionsExt;
        const GENERIC_WRITE_AND_DELETE: u32 = 0x4000_0000 | 0x0001_0000;
        const DELETE_ON_CLOSE: u32 = 0x0400_0000;
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .access_mode(GENERIC_WRITE_AND_DELETE)
            .share_mode(0)
            .custom_flags(DELETE_ON_CLOSE)
            .open(dir.join(format!(".fluux-pin-{}.tmp", uuid::Uuid::new_v4())))
            .ok()
    }

    /// `dir` by a path with no junction or link above its last name.
    fn resolve(dir: &std::path::Path) -> Option<std::path::PathBuf> {
        let parent = std::fs::canonicalize(dir.parent()?).ok()?;
        Some(parent.join(dir.file_name()?))
    }

    /// A lock file nobody can delete while it is open, so its folder stays non-empty.
    fn lock_file_options() -> std::fs::OpenOptions {
        use std::os::windows::fs::OpenOptionsExt;
        let mut options = std::fs::OpenOptions::new();
        options.write(true).share_mode(0x1 | 0x2);
        options
    }

    fn open_lock_file(&self, name: &str) -> Option<std::fs::File> {
        Self::lock_file_options()
            .read(true)
            .create(true)
            .truncate(false)
            .open(self.path.join(name))
            .ok()
    }

    fn append(&self, name: &str) -> std::io::Result<std::fs::File> {
        open_append(&self.path.join(name))
    }

    fn is_link(&self, name: &str) -> bool {
        std::fs::symlink_metadata(self.path.join(name)).is_ok_and(|file| file.is_symlink())
    }

    fn create_file(&self, name: &str) -> Option<std::fs::File> {
        Self::lock_file_options()
            .create_new(true)
            .open(self.path.join(name))
            .ok()
    }

    fn open_existing(&self, name: &str) -> Option<std::fs::File> {
        std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(self.path.join(name))
            .ok()
    }

    /// `None` if any entry cannot be read.
    fn names(&self) -> Option<Vec<std::ffi::OsString>> {
        std::fs::read_dir(&self.path)
            .ok()?
            .map(|entry| Some(entry.ok()?.file_name()))
            .collect()
    }

    fn is_file(&self, name: &str) -> bool {
        std::fs::symlink_metadata(self.path.join(name)).is_ok_and(|file| file.is_file())
    }

    fn remove(&self, name: &str) {
        let _ = std::fs::remove_file(self.path.join(name));
    }

    /// Whether `dir` still leads to this directory, and it is still a plain one.
    fn is_still_at(&self, dir: &std::path::Path) -> bool {
        self.handle.metadata().is_ok_and(|held| held.is_dir())
            && Self::resolve(dir).is_some_and(|path| path == self.path)
    }

    fn resolved(&self) -> Option<std::path::PathBuf> {
        Some(self.path.clone())
    }
}

/// Appends to `path` itself, failing where it is a link.
#[cfg(unix)]
fn open_append(path: &std::path::Path) -> std::io::Result<std::fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .custom_flags(rustix::fs::OFlags::NOFOLLOW.bits() as i32)
        .open(path)
}

/// Appends to `path` itself, failing where it is a link.
#[cfg(windows)]
fn open_append(path: &std::path::Path) -> std::io::Result<std::fs::File> {
    use std::os::windows::fs::OpenOptionsExt;
    const OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    let file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .custom_flags(OPEN_REPARSE_POINT)
        .open(path)?;
    // That flag opens a link itself instead of failing.
    if file.metadata()?.file_type().is_symlink() {
        return Err(std::io::Error::other("the log name is a link"));
    }
    Ok(file)
}

/// Files some process has open. Builds released before registration existed are seen only this
/// way, and only where `/proc` lists them, which is Linux.
fn files_held_open() -> std::collections::HashSet<std::path::PathBuf> {
    #[cfg(target_os = "linux")]
    {
        std::fs::read_dir("/proc")
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|process| std::fs::read_dir(process.path().join("fd")).ok())
            .flatten()
            .flatten()
            .filter_map(|descriptor| std::fs::read_link(descriptor.path()).ok())
            .collect()
    }
    #[cfg(not(target_os = "linux"))]
    {
        Default::default()
    }
}

/// What a log writer may do in its folder.
#[derive(Clone, Copy)]
pub(super) enum Retention {
    /// The default daily folder: register and prune.
    Prune,
    /// `--log-file` pointing into the default daily folder: never delete, but be seen by those that do.
    Register,
    /// A folder of the user's own: delete nothing and add nothing.
    Leave,
}

/// The folder logs go to and what may be done there. A `--log-file` folder is the user's own:
/// nothing is ever deleted for such a launch, and it registers only when that folder really is
/// the default daily one, so that a writer which does delete can see it.
pub(super) fn log_destination(
    log_file: Option<&str>,
    default_dir: std::path::PathBuf,
) -> (std::path::PathBuf, Retention) {
    let daily_dir = default_dir.join(LOG_DAILY_DIR);
    let Some(path) = log_file else {
        return (daily_dir, Retention::Prune);
    };
    let dir = match std::path::Path::new(path).parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent.to_path_buf(),
        _ => std::path::PathBuf::from("."),
    };
    // Neither folder may exist yet; two failures to resolve are not a match.
    let _ = std::fs::create_dir_all(&dir);
    let shared = matches!(
        (std::fs::canonicalize(&dir), std::fs::canonicalize(&daily_dir)),
        (Ok(chosen), Ok(default)) if chosen == default
    );
    if shared {
        // By its own name, which the checks around the locks can verify; `.` could not.
        (daily_dir, Retention::Register)
    } else {
        (dir, Retention::Leave)
    }
}

/// Where log lines go.
enum LogWriter {
    /// The default daily folder, whose files Fluux opens itself.
    Daily(DailyLog),
    /// A folder of the user's own.
    Chosen(tracing_appender::rolling::RollingFileAppender),
}

/// The day's log in the default daily folder (`fluux.YYYY-MM-DD.log`, or the spare name). Fluux opens it itself,
/// inside the folder it has just registered in, because a file opened by path after registering
/// can land in a folder that took the name meanwhile, where another writer could remove it.
struct DailyLog {
    dir: std::path::PathBuf,
    // Declared before the registration, so that it also closes first.
    file: std::fs::File,
    /// Held for as long as `file` is open. `None` where the folder is a link or cannot take locks.
    registration: Option<Registration>,
    day: u64,
    /// Whether this writer may delete.
    prunes: bool,
    /// Whether the day's first line has still to prune.
    unpruned: bool,
}

/// A name for the day's log that pruning never matches.
fn spare_log_name(day: u64) -> String {
    daily_log_name(day).replace(".log", ".kept.log")
}

/// The day's file in the registered folder. A writer with no registration, or whose day's name is
/// a link, takes the spare name instead: no other writer could see that it holds the file, and
/// through a link its lines would go to a file that can be removed.
fn open_daily_file(
    dir: &std::path::Path,
    registration: Option<&Registration>,
    day: u64,
) -> std::io::Result<std::fs::File> {
    let Some(registration) = registration else {
        std::fs::create_dir_all(dir)?;
        return open_append(&dir.join(spare_log_name(day)));
    };
    let name = daily_log_name(day);
    let opened = registration.folder.append(&name);
    if opened.is_ok() || !registration.folder.is_link(&name) {
        return opened;
    }
    registration.folder.append(&spare_log_name(day))
}

#[cfg(test)]
thread_local! {
    /// Run once between a writer's registration and the opening of its file.
    static BEFORE_DAILY_OPEN: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::RefCell::new(None) };
}

impl DailyLog {
    fn open(dir: &std::path::Path, prunes: bool, day: u64) -> std::io::Result<Self> {
        let registration = Registration::new(dir);
        #[cfg(test)]
        if let Some(interfere) = BEFORE_DAILY_OPEN.take() {
            interfere();
        }
        let file = open_daily_file(dir, registration.as_ref(), day)?;
        Ok(Self {
            dir: dir.to_path_buf(),
            file,
            registration,
            day,
            prunes,
            unpruned: true,
        })
    }

    /// Move to `day`'s file. A failure leaves the earlier file open and registered.
    fn roll(&mut self, day: u64) -> std::io::Result<()> {
        let next = Self::open(&self.dir, self.prunes, day)?;
        // The earlier file closes and its registration ends here, before pruning looks for others.
        *self = next;
        Ok(())
    }

    /// Write to `today`'s file, and prune around it after the first line it takes. Nothing is
    /// removed while lines still go to an earlier day's file.
    fn write_on(&mut self, today: u64, buf: &[u8]) -> std::io::Result<usize> {
        if today != self.day {
            // Tried again at the next line; meanwhile this one goes to the earlier file.
            let _ = self.roll(today);
        }
        let written = std::io::Write::write(&mut self.file, buf)?;
        if today == self.day && std::mem::take(&mut self.unpruned) && self.prunes {
            if let Some(registration) = &self.registration {
                // Asked once a day, whether or not another writer made this one defer.
                registration.prune_if_alone(&daily_log_name(self.day));
            }
        }
        Ok(written)
    }
}

impl LogWriter {
    fn write_on(&mut self, today: u64, buf: &[u8]) -> std::io::Result<usize> {
        match self {
            Self::Daily(daily) => daily.write_on(today, buf),
            Self::Chosen(appender) => std::io::Write::write(appender, buf),
        }
    }
}

impl std::io::Write for LogWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.write_on(utc_day(), buf)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        match self {
            Self::Daily(daily) => daily.file.flush(),
            Self::Chosen(appender) => appender.flush(),
        }
    }
}

/// The daily-rotating writer. With [`Retention::Prune`], it keeps only [`LOG_FILES_KEPT`] daily
/// logs, today's included, from its first line on.
fn build_log_writer(log_dir: &std::path::Path, retention: Retention) -> std::io::Result<LogWriter> {
    let prunes = match retention {
        Retention::Prune => true,
        Retention::Register => false,
        Retention::Leave => {
            return tracing_appender::rolling::Builder::new()
                .rotation(tracing_appender::rolling::Rotation::DAILY)
                .filename_prefix("fluux")
                .filename_suffix("log")
                .build(log_dir)
                .map(LogWriter::Chosen)
                .map_err(std::io::Error::other);
        }
    };
    DailyLog::open(log_dir, prunes, utc_day()).map(LogWriter::Daily)
}

/// [`build_log_writer`], or `None` where no file there is safe to write: Fluux starts all the same.
pub(super) fn open_log_writer(
    log_dir: &std::path::Path,
    retention: Retention,
) -> Option<impl std::io::Write + Send + 'static> {
    build_log_writer(log_dir, retention)
        .map_err(|error| {
            eprintln!(
                "File logging is off: no log file could be opened in {}: {error}",
                log_dir.display()
            )
        })
        .ok()
}

pub(super) fn default_log_directory(identifier: &str) -> std::path::PathBuf {
    let identity = default_log_identity(identifier);
    let base = dirs::data_local_dir().unwrap_or_else(|| std::path::PathBuf::from("."));
    let dir = base.join(identity).join("logs");
    #[cfg(target_os = "macos")]
    let dir = dirs::home_dir()
        .map(|home| home.join("Library").join("Logs").join(identity))
        .unwrap_or(dir);
    dir
}

/// The default log folder, while logs go to its `daily` folder: releases without
/// that folder wrote there.
pub(super) fn earlier_log_directory(
    log_dir: &std::path::Path,
    default_dir: std::path::PathBuf,
) -> Option<std::path::PathBuf> {
    (log_dir == default_dir.join(LOG_DAILY_DIR)).then_some(default_dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A folder holding twenty January daily logs and files a user might keep beside them.
    fn log_folder(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("fluux-log-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        fill_log_folder(&dir);
        dir
    }

    fn fill_log_folder(dir: &std::path::Path) {
        std::fs::create_dir_all(dir).unwrap();
        // Newest first, so creation order disagrees with the dates in the names.
        for day in (1..=20).rev() {
            std::fs::write(dir.join(format!("fluux.2026-01-{day:02}.log")), "old").unwrap();
        }
        for kept in [
            "fluux.support.log",
            "fluux.2025-12-01.copy.log",
            "notes.txt",
        ] {
            std::fs::write(dir.join(kept), "keep").unwrap();
        }
        std::fs::create_dir(dir.join("fluux.2025-01-01.log")).unwrap();
    }

    fn dated_logs(dir: &std::path::Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap())
            .filter(|entry| entry.file_type().unwrap().is_file())
            .map(|entry| entry.file_name().into_string().unwrap())
            .filter(|name| is_daily_log_name(name))
            .collect();
        names.sort();
        names
    }

    #[test]
    fn only_real_calendar_dates_name_a_daily_log() {
        assert!(is_daily_log_name("fluux.2024-02-29.log"));
        assert!(is_daily_log_name("fluux.2000-02-29.log"));
        for name in [
            "fluux.2025-02-29.log",
            "fluux.1900-02-29.log",
            "fluux.2025-02-31.log",
            "fluux.2025-04-31.log",
            "fluux.2025-13-01.log",
            "fluux.2025-00-10.log",
            "fluux.2025-01-00.log",
        ] {
            assert!(!is_daily_log_name(name), "{name}");
        }
    }

    #[test]
    fn a_day_number_names_the_log_of_that_date() {
        assert_eq!(daily_log_name(0), "fluux.1970-01-01.log");
        assert_eq!(daily_log_name(19_782), "fluux.2024-02-29.log");
        assert_eq!(daily_log_name(20_453), "fluux.2025-12-31.log");
        assert_eq!(daily_log_name(20_454), "fluux.2026-01-01.log");
    }

    // A desktop log can be shared: keep its connection context without the fields
    // used to authenticate, route, or identify a WebSocket session.
    #[test]
    fn desktop_log_writes_only_websocket_origins() {
        let dir = log_folder("websocket-origin");
        let (writer, guard) =
            tracing_appender::non_blocking(open_log_writer(&dir, Retention::Prune).unwrap());
        let subscriber = tracing_subscriber::fmt()
            .with_ansi(false)
            .fmt_fields(RedactWebSocketUrls)
            .with_writer(writer)
            .finish();
        tracing::subscriber::with_default(subscriber, || {
            tracing::info!(target: "webview", "reconnecting to 'wss://bridge:password@[2001:db8::8]:5443/tenant private-path?token=abcd#route'");
            tracing::warn!(listener = %"ws://127.0.0.1:41208/?fluux-listener=9f2d", minimum = 2, "minimum not met");
            tracing::warn!(error = %"Refused wss://edge.example\t/tenant?access=fixture", code = 1011, "Socket closed");
            tracing::info!(data = %"<message><body>See wss://edge.example/team?access=fixture</body></message>", "TLS->WS");
            tracing::warn!(stanza = %"<message><body>See wss://edge.example/team?access=fixture</body></message>", "STARTTLS: Unexpected stanza before features");
            tracing::warn!("Invalid listen address: wss://\t/private-path?token=abcd");
            tracing::warn!("Invalid proxy: wss://relay:password@[bad/path?token=abcd");
            tracing::info!("retrying (ws://127.0.0.1:41208) via tls://edge.example:5223");
        });
        drop(guard);
        let log = std::fs::read_to_string(dir.join(daily_log_name(utc_day()))).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(
            log.contains("reconnecting to 'wss://[2001:db8::8]:5443\n"),
            "{log}"
        );
        assert!(
            log.contains("minimum not met listener=ws://127.0.0.1:41208 minimum=2\n"),
            "{log}"
        );
        assert!(
            log.contains("Socket closed error=Refused wss://edge.example code=1011\n"),
            "{log}"
        );
        assert!(log.contains("TLS->WS data=<message><body>See wss://edge.example/team?access=fixture</body></message>\n"), "{log}");
        assert!(log.contains("Unexpected stanza before features stanza=<message><body>See wss://edge.example/team?access=fixture</body></message>\n"), "{log}");
        assert!(
            log.contains("Invalid listen address: WebSocket URL\n"),
            "{log}"
        );
        assert!(log.contains("Invalid proxy: WebSocket URL\n"), "{log}");
        assert!(
            log.contains("retrying (ws://127.0.0.1:41208) via tls://edge.example:5223\n"),
            "{log}"
        );
    }

    #[test]
    fn logs_dated_after_today_are_neither_removed_nor_counted() {
        use std::io::Write;
        let dir = log_folder("future");
        for day in 1..=20 {
            std::fs::write(dir.join(format!("fluux.2999-01-{day:02}.log")), "ahead").unwrap();
        }
        let today = daily_log_name(utc_day());

        let mut writer = build_log_writer(&dir, Retention::Prune).unwrap();
        writer.write_all(b"started\n").unwrap();

        let kept = dated_logs(&dir);
        assert!(kept.contains(&today), "{today} is being written: {kept:?}");
        // Today and the 13 latest before it, plus the 20 dated ahead.
        assert_eq!(kept.len(), 34, "kept: {kept:?}");
        assert_eq!(kept[0], "fluux.2026-01-08.log");
        drop(writer);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // Intent: the retention filter never removes the file being written, so nothing is removed
    // while a new day's file cannot be opened and lines still go to the earlier one.
    #[test]
    fn nothing_is_removed_while_writes_still_land_in_the_earlier_file() {
        for started in [false, true] {
            let dir = log_folder("midnight");
            let mut writer = build_log_writer(&dir, Retention::Prune).unwrap();
            let earlier = utc_day();
            if started {
                writer.write_on(earlier, b"started\n").unwrap();
            }
            std::fs::create_dir(dir.join(daily_log_name(earlier + 1))).unwrap();
            std::fs::write(dir.join("fluux.2026-01-21.log"), "old").unwrap();
            let all = dated_logs(&dir);

            writer
                .write_on(earlier + 1, b"just after midnight\n")
                .unwrap();

            assert_eq!(dated_logs(&dir), all, "after a first line: {started}");
            let kept = std::fs::read_to_string(dir.join(daily_log_name(earlier))).unwrap();
            assert!(kept.ends_with("just after midnight\n"), "{kept:?}");
            drop(writer);
            std::fs::remove_dir_all(&dir).unwrap();
        }
    }

    // Intent: FLM-1041 part 2, "keep the last 14 daily fluux.*.log files", and the choice to do it
    // with a filter that never deletes saved copies.
    #[test]
    fn startup_keeps_today_and_the_thirteen_latest_dated_logs_on_every_restart() {
        let dir = log_folder("restart");

        let mut first = build_log_writer(&dir, Retention::Prune).unwrap();
        std::io::Write::write_all(&mut first, b"started\n").unwrap();
        let after_first = dated_logs(&dir);
        drop(first);
        let mut again = build_log_writer(&dir, Retention::Prune).unwrap();
        std::io::Write::write_all(&mut again, b"restarted\n").unwrap();

        assert_eq!(after_first.len(), 14, "kept: {after_first:?}");
        assert_eq!(after_first[0], "fluux.2026-01-08.log");
        assert_eq!(after_first[12], "fluux.2026-01-20.log");
        assert_eq!(dated_logs(&dir), after_first);
        for kept in [
            "fluux.support.log",
            "fluux.2025-12-01.copy.log",
            "notes.txt",
            "fluux.2025-01-01.log",
        ] {
            assert!(dir.join(kept).exists(), "{kept} is not a daily log");
        }
        drop(again);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    fn is_registered(writer: &LogWriter) -> bool {
        matches!(writer, LogWriter::Daily(daily) if daily.registration.is_some())
    }

    // Intent: the retention filter never unlinks a log another process still holds open.
    #[test]
    fn a_deferred_writer_prunes_on_the_next_day_once_it_is_alone() {
        for contender in [Retention::Prune, Retention::Register] {
            let dir = log_folder("shared");
            let other = build_log_writer(&dir, contender).unwrap();
            let mut writer = build_log_writer(&dir, Retention::Prune).unwrap();
            let today = utc_day();

            writer.write_on(today, b"started\n").unwrap();
            assert_eq!(dated_logs(&dir).len(), 21);

            drop(other);
            writer.write_on(today, b"same day\n").unwrap();
            assert_eq!(dated_logs(&dir).len(), 21);
            writer.write_on(today + 1, b"next day\n").unwrap();
            let kept = dated_logs(&dir);
            assert_eq!(kept.len(), 14, "kept: {kept:?}");
            assert_eq!(kept[13], daily_log_name(today + 1));
            drop(writer);
            std::fs::remove_dir_all(&dir).unwrap();
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_log_file_launch_into_the_default_folder_is_seen_and_never_prunes() {
        use std::io::Write;
        let dir = log_folder("chosen-default");
        let daily = dir.join("daily");
        fill_log_folder(&daily);
        let alias = dir.join("alias");
        std::os::unix::fs::symlink(&daily, &alias).unwrap();
        let spelled = alias.join("fluux.log");

        let (chosen, retention) = log_destination(spelled.to_str(), dir.clone());
        let mut writer = build_log_writer(&chosen, retention).unwrap();
        writer.write_all(b"alone\n").unwrap();

        assert!(matches!(retention, Retention::Register));
        assert_eq!(chosen, daily);
        assert!(is_registered(&writer));
        assert_eq!(dated_logs(&daily).len(), 21);
        // The folder holding the daily one is, for such a launch, a folder like any other.
        let outside = dir.join("fluux.log");
        let (_, retention) = log_destination(outside.to_str(), dir.clone());
        assert!(matches!(retention, Retention::Leave));
        drop(writer);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn default_logs_are_pruned_in_their_subfolder_and_earlier_logs_stay() {
        use std::io::Write;
        let dir = log_folder("isolated");
        fill_log_folder(&dir.join("daily"));

        let (destination, retention) = log_destination(None, dir.clone());
        let mut writer = build_log_writer(&destination, retention).unwrap();
        writer.write_all(b"started\n").unwrap();

        assert_eq!(destination, dir.join("daily"));
        assert_eq!(dated_logs(&destination).len(), 14);
        assert_eq!(dated_logs(&dir).len(), 20);
        drop(writer);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // Intent: logs outside the daily folder are never removed, even if its name leads to them.
    #[cfg(unix)]
    #[test]
    fn a_linked_daily_folder_is_logged_to_and_never_pruned() {
        use std::io::Write;
        use std::os::unix::fs::symlink;
        let dir = log_folder("linked");
        symlink(&dir, dir.join("daily")).unwrap();

        let (destination, retention) = log_destination(None, dir.clone());
        let mut writer = build_log_writer(&destination, retention).unwrap();
        writer.write_all(b"started\n").unwrap();

        assert_eq!(dated_logs(&dir).len(), 20);
        assert!(dir.join(spare_log_name(utc_day())).exists());
        assert!(!dir.join(LOG_PRUNE_LOCK).exists());
        // An explicit launch there must not fall back to a writer that takes a daily log's name.
        let chosen = dir.join("daily").join("fluux.log");
        let (chosen, retention) = log_destination(chosen.to_str(), dir.clone());
        assert!(matches!(retention, Retention::Register));
        let explicit = build_log_writer(&chosen, retention).unwrap();
        assert!(!is_registered(&explicit));
        assert_eq!(dated_logs(&dir).len(), 20);
        drop((writer, explicit));
        std::fs::remove_dir_all(&dir).unwrap();

        // Replaced by a link while Fluux runs, seen at the next day.
        let dir = log_folder("relinked");
        let daily = dir.join("daily");
        let mut writer = build_log_writer(&daily, Retention::Prune).unwrap();
        writer.write_all(b"started\n").unwrap();
        std::fs::remove_dir_all(&daily).unwrap();
        symlink(&dir, &daily).unwrap();
        let left_over = dir.join(format!("{LOG_WRITER_PREFIX}{}.lock", uuid::Uuid::new_v4()));
        std::fs::write(&left_over, "").unwrap();
        let tomorrow = utc_day() + 1;
        writer.write_on(tomorrow, b"next day\n").unwrap();

        assert_eq!(dated_logs(&dir).len(), 20);
        assert!(dir.join(spare_log_name(tomorrow)).exists());
        assert!(!dir.join(LOG_PRUNE_LOCK).exists());
        assert!(left_over.exists());
        drop(writer);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// Returns once a thread is queued for the lock on `path`, as the kernel lists it.
    #[cfg(target_os = "linux")]
    fn wait_for_a_blocked_lock(path: &std::path::Path) {
        use std::os::unix::fs::MetadataExt;
        let inode = format!(":{}", std::fs::metadata(path).unwrap().ino());
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while !std::fs::read_to_string("/proc/locks")
            .unwrap()
            .lines()
            .any(|line| {
                line.contains("->") && line.split_whitespace().any(|field| field.ends_with(&inode))
            })
        {
            assert!(
                std::time::Instant::now() < deadline,
                "no writer waited for the gate"
            );
            std::thread::yield_now();
        }
    }

    /// A daily folder and its gate, opened but not locked.
    #[cfg(target_os = "linux")]
    fn daily_folder_with_gate(name: &str) -> (std::path::PathBuf, std::fs::File) {
        let dir = log_folder(name);
        fill_log_folder(&dir.join("daily"));
        let gate = OwnFolder::open(&dir.join("daily"))
            .unwrap()
            .open_lock_file(LOG_PRUNE_LOCK)
            .unwrap();
        (dir, gate)
    }

    /// Runs `queued` against the locked gate, calls `meanwhile` once it waits there, then lets it
    /// go. The scope's closure owns the gate, so a panic in it releases the lock before the scope
    /// joins the waiting thread.
    #[cfg(target_os = "linux")]
    fn behind_the_gate<T: Send>(
        gate: std::fs::File,
        gate_path: &std::path::Path,
        queued: impl FnOnce() -> T + Send,
        meanwhile: impl FnOnce(),
    ) -> T {
        gate.lock().unwrap();
        std::thread::scope(move |threads| {
            let gate = gate;
            let waiting = threads.spawn(queued);
            wait_for_a_blocked_lock(gate_path);
            meanwhile();
            drop(gate);
            waiting.join().unwrap()
        })
    }

    #[cfg(target_os = "linux")]
    fn replace_daily_with_a_link(dir: &std::path::Path) {
        std::fs::rename(dir.join("daily"), dir.join("moved")).unwrap();
        std::os::unix::fs::symlink(dir, dir.join("daily")).unwrap();
    }

    // Intent: logs outside the daily folder stay, even if it is replaced while Fluux waits.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_daily_folder_linked_during_the_wait_to_prune_is_left_alone() {
        use std::io::Write;
        let (dir, gate) = daily_folder_with_gate("swapped-prune");
        let mut writer = build_log_writer(&dir.join("daily"), Retention::Prune).unwrap();
        let marker = format!("{LOG_WRITER_PREFIX}{}.lock", uuid::Uuid::new_v4());
        std::fs::write(dir.join(&marker), "").unwrap();
        std::fs::write(dir.join("daily").join(&marker), "").unwrap();

        behind_the_gate(
            gate,
            &dir.join("daily").join(LOG_PRUNE_LOCK),
            || writer.write_all(b"started\n").unwrap(),
            || replace_daily_with_a_link(&dir),
        );

        assert_eq!(dated_logs(&dir).len(), 20);
        assert!(dir.join(&marker).exists());
        // The folder that was checked, now under another name: twenty seeded and today's.
        assert_eq!(dated_logs(&dir.join("moved")).len(), 21);
        assert!(dir.join("moved").join(&marker).exists());
        drop(writer);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_daily_folder_linked_during_the_wait_to_register_gets_no_marker() {
        let (dir, gate) = daily_folder_with_gate("swapped-register");

        let writer = behind_the_gate(
            gate,
            &dir.join("daily").join(LOG_PRUNE_LOCK),
            || build_log_writer(&dir.join("daily"), Retention::Prune).unwrap(),
            || replace_daily_with_a_link(&dir),
        );

        assert!(!is_registered(&writer));
        let markers = std::fs::read_dir(&dir)
            .unwrap()
            .filter(|entry| {
                is_writer_marker(&entry.as_ref().unwrap().file_name().to_string_lossy())
            })
            .count();
        assert_eq!(markers, 0);
        drop(writer);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_failure_while_the_gate_is_held_ends_the_test_instead_of_hanging_it() {
        let (dir, gate) = daily_folder_with_gate("failed-setup");

        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            behind_the_gate(
                gate,
                &dir.join("daily").join(LOG_PRUNE_LOCK),
                || build_log_writer(&dir.join("daily"), Retention::Prune).unwrap(),
                || panic!("setup failed"),
            )
        }));

        let panic = outcome.err().expect("the callback fails");
        assert_eq!(panic.downcast_ref::<&str>(), Some(&"setup failed"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // Intent: logs outside the verified daily folder stay, whatever its name comes to lead to
    // after it was checked.
    #[cfg(unix)]
    #[test]
    fn removal_stays_in_the_verified_folder_after_its_name_is_replaced() {
        for replacement in ["link", "folder"] {
            let dir = log_folder(&format!("verified-{replacement}"));
            let daily = dir.join("daily");
            fill_log_folder(&daily);
            let verified = OwnFolder::open(&daily).unwrap();
            std::fs::rename(&daily, dir.join("moved")).unwrap();
            if replacement == "link" {
                std::os::unix::fs::symlink(&dir, &daily).unwrap();
            } else {
                fill_log_folder(&daily);
            }

            prune_daily_logs(&verified, "fluux.2026-02-01.log");

            assert_eq!(dated_logs(&dir.join("moved")).len(), 13, "{replacement}");
            assert_eq!(dated_logs(&dir).len(), 20, "{replacement}");
            assert_eq!(dated_logs(&daily).len(), 20, "{replacement}");
            drop(verified);
            std::fs::remove_dir_all(&dir).unwrap();
        }
    }

    // Intent: a daily log is opened in the folder its writer registered in, whatever has taken
    // that folder's name since.
    #[cfg(unix)]
    #[test]
    fn the_days_file_is_opened_in_the_folder_registered_in() {
        let dir = log_folder("bound-open");
        let daily = dir.join("daily");
        let registration = Registration::new(&daily).unwrap();
        std::fs::rename(&daily, dir.join("moved")).unwrap();
        std::fs::create_dir(&daily).unwrap();
        // 2025-06-01.
        let day = 20_240;

        open_daily_file(&daily, Some(&registration), day).unwrap();

        assert!(dir.join("moved").join(daily_log_name(day)).exists());
        assert!(!daily.join(daily_log_name(day)).exists());
        drop(registration);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // Intent: the retention filter never unlinks a log another process is writing, at startup
    // or after the daily folder is replaced and a new day begins.
    #[cfg(unix)]
    #[test]
    fn a_writer_is_registered_beside_every_file_it_opens() {
        use std::io::Write;
        for retention in [Retention::Prune, Retention::Register] {
            for rolls_over in [false, true] {
                let dir = log_folder("opens");
                let daily = dir.join("daily");
                let mut first = build_log_writer(&daily, retention).unwrap();
                if rolls_over {
                    std::fs::rename(&daily, dir.join("moved")).unwrap();
                    first.write_on(utc_day() + 1, b"next day\n").unwrap();
                }
                fill_log_folder(&daily);

                let mut second = build_log_writer(&daily, Retention::Prune).unwrap();
                second.write_all(b"started\n").unwrap();

                // The twenty seeded logs stay beside today's, and beside the next day's file where
                // the first writer moved to it: it is still there to be seen.
                let kept = dated_logs(&daily);
                let expected = if rolls_over { 22 } else { 21 };
                assert_eq!(kept.len(), expected, "rolls over: {rolls_over}, {kept:?}");
                drop((first, second));
                std::fs::remove_dir_all(&dir).unwrap();
            }
        }
    }

    // Intent: a daily log opens in the folder its writer registered in and stays protected there,
    // at startup and at rollover, whatever takes the folder's name between the two steps.
    #[cfg(unix)]
    #[test]
    fn a_folder_replaced_between_registration_and_open_still_receives_the_protected_log() {
        for retention in [Retention::Prune, Retention::Register] {
            for rolls_over in [false, true] {
                let dir = log_folder("between");
                let daily = dir.join("daily");
                let moved = dir.join("moved");
                let day = utc_day() + u64::from(rolls_over);
                fill_log_folder(&daily);
                // Enough later logs for the first writer's file to be due for removal.
                for later in 1..=13 {
                    std::fs::write(daily.join(daily_log_name(day + later)), "later").unwrap();
                }
                let replace = {
                    let (daily, moved) = (daily.clone(), moved.clone());
                    move || {
                        BEFORE_DAILY_OPEN.set(Some(Box::new(move || {
                            std::fs::rename(&daily, &moved).unwrap();
                            std::fs::create_dir(&daily).unwrap();
                        })))
                    }
                };
                let first = if rolls_over {
                    // Registration only, so that its startup removes nothing.
                    let mut first = build_log_writer(&daily, Retention::Register).unwrap();
                    if let LogWriter::Daily(log) = &mut first {
                        log.prunes = matches!(retention, Retention::Prune);
                        log.unpruned = false;
                    }
                    replace();
                    first.write_on(day, b"next day\n").unwrap();
                    first
                } else {
                    replace();
                    build_log_writer(&daily, retention).unwrap()
                };
                assert!(moved.join(daily_log_name(day)).exists());
                assert!(!daily.join(daily_log_name(day)).exists());
                let before = dated_logs(&moved);

                let mut second = build_log_writer(&moved, Retention::Prune).unwrap();
                second.write_on(utc_day(), b"started\n").unwrap();
                second.write_on(day + 30, b"much later\n").unwrap();

                let after = dated_logs(&moved);
                assert!(before.iter().all(|log| after.contains(log)), "{after:?}");
                drop((first, second));
                std::fs::remove_dir_all(&dir).unwrap();
            }
        }
    }

    // Intent: safe retention never keeps the app from starting, also where no log name is safe.
    #[test]
    fn a_log_that_cannot_be_opened_leaves_the_caller_running_without_one() {
        let dir = log_folder("blocked");
        std::fs::create_dir(dir.join(LOG_PRUNE_LOCK)).unwrap();
        std::fs::create_dir(dir.join(spare_log_name(utc_day()))).unwrap();

        assert!(open_log_writer(&dir, Retention::Prune).is_none());

        assert_eq!(dated_logs(&dir).len(), 20);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // Intent: safe retention never keeps the app from starting, also for a registered writer
    // whose day's name is a link and whose spare name cannot be opened.
    #[cfg(unix)]
    #[test]
    fn a_registered_writer_with_no_safe_name_leaves_the_caller_running_without_one() {
        let dir = log_folder("blocked-registered");
        let today = utc_day();
        let old = dir.join("fluux.2026-01-01.log");
        link_file(&old, &dir.join(daily_log_name(today)));
        std::fs::create_dir(dir.join(spare_log_name(today))).unwrap();

        assert!(open_log_writer(&dir, Retention::Register).is_none());

        assert_eq!(std::fs::read_to_string(&old).unwrap(), "old");
        // The writer did register, so both opens that failed were the registered ones.
        assert!(dir.join(LOG_PRUNE_LOCK).is_file());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(any(unix, windows))]
    fn link_file(target: &std::path::Path, link: &std::path::Path) {
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, link).unwrap();
        // Needs an administrator or developer mode.
        #[cfg(windows)]
        std::os::windows::fs::symlink_file(target, link).unwrap();
    }

    // Intent: the retention filter never removes the file receiving diagnostics, also where the
    // day's name is a link to an older log.
    #[cfg(any(unix, windows))]
    #[test]
    #[cfg_attr(
        windows,
        ignore = "needs permission to create file links: run with --ignored"
    )]
    fn a_linked_day_name_is_not_written_through() {
        for retention in [Retention::Prune, Retention::Register] {
            for rolls_over in [false, true] {
                let dir = log_folder("linked-day");
                let day = utc_day() + u64::from(rolls_over);
                let old = dir.join("fluux.2026-01-01.log");
                let before = std::fs::read_to_string(&old).unwrap();
                link_file(&old, &dir.join(daily_log_name(day)));

                let mut writer = build_log_writer(&dir, retention).unwrap();
                if let LogWriter::Daily(log) = &mut writer {
                    // The older log has to be there to be compared.
                    log.prunes = false;
                }
                writer.write_on(day, b"line\n").unwrap();

                assert_eq!(std::fs::read_to_string(&old).unwrap(), before);
                let spare = std::fs::read_to_string(dir.join(spare_log_name(day))).unwrap();
                assert_eq!(spare, "line\n", "rolls over: {rolls_over}");
                drop(writer);
                std::fs::remove_dir_all(&dir).unwrap();
            }
        }
    }

    // Intent: the retention filter never removes the file receiving diagnostics, also for a
    // writer that could not register because its folder was replaced while it waited to.
    #[cfg(target_os = "linux")]
    #[test]
    fn an_unregistered_writers_log_is_out_of_reach_of_pruning() {
        let (dir, gate) = daily_folder_with_gate("unregistered");
        let daily = dir.join("daily");
        let mut writer = behind_the_gate(
            gate,
            &daily.join(LOG_PRUNE_LOCK),
            || build_log_writer(&daily, Retention::Register).unwrap(),
            || {
                std::fs::rename(&daily, dir.join("moved")).unwrap();
                std::fs::create_dir(&daily).unwrap();
            },
        );
        assert!(!is_registered(&writer));
        let today = utc_day();
        writer.write_on(today, b"line\n").unwrap();
        // Closed, so that only its name can protect it.
        drop(writer);
        for later in 1..=13 {
            std::fs::write(daily.join(daily_log_name(today + later)), "later").unwrap();
        }

        let mut other = build_log_writer(&daily, Retention::Prune).unwrap();
        other.write_on(today, b"started\n").unwrap();
        other.write_on(today + 30, b"much later\n").unwrap();

        let spare = std::fs::read_to_string(daily.join(spare_log_name(today))).unwrap();
        assert_eq!(spare, "line\n");
        drop(other);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // Intent: the retention filter never unlinks a log another process is writing, wherever its
    // folder has been moved.
    #[cfg(unix)]
    #[test]
    fn a_writer_stays_registered_where_its_file_is_still_open() {
        use std::io::Write;
        let dir = log_folder("still-open");
        let daily = dir.join("daily");
        let moved = dir.join("moved");
        fill_log_folder(&daily);
        let mut first = build_log_writer(&daily, Retention::Register).unwrap();
        first.write_all(b"before\n").unwrap();
        std::fs::rename(&daily, &moved).unwrap();
        std::fs::create_dir(&daily).unwrap();
        // The same day, so the open file, now in the moved folder, takes the line.
        first.write_all(b"after\n").unwrap();

        let mut second = build_log_writer(&moved, Retention::Prune).unwrap();
        second.write_all(b"started\n").unwrap();

        assert_eq!(dated_logs(&moved).len(), 21);
        drop((first, second));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // Intent: nothing is created through a daily folder that is already a link, and none is kept
    // that became one while it was being pinned.
    #[test]
    fn a_folder_is_pinned_only_while_it_is_a_plain_one() {
        for (checks, made, kept) in [
            ([false, false], 0, false),
            ([true, false], 1, false),
            ([true, true], 1, true),
        ] {
            let asked = std::cell::Cell::new(0);
            let mut pins = 0;
            let is_plain = || {
                asked.set(asked.get() + 1);
                checks[asked.get() - 1]
            };

            let pinned = pin_if_plain(is_plain, || {
                pins += 1;
                Some(())
            });

            assert_eq!((pins, pinned.is_some()), (made, kept), "{checks:?}");
        }
    }

    #[test]
    fn a_log_file_launch_elsewhere_leaves_its_folder_alone() {
        let missing = std::env::temp_dir().join(format!("fluux-log-none-{}", std::process::id()));
        let elsewhere = log_folder("elsewhere");
        let path = elsewhere.join("fluux.log");

        // The default folder does not resolve, and a bare name means the current directory.
        let (dir, retention) = log_destination(path.to_str(), missing.clone());
        assert_eq!(dir, elsewhere);
        assert!(matches!(retention, Retention::Leave));
        let (dir, retention) = log_destination(Some("fluux.log"), missing);
        assert_eq!(dir, std::path::Path::new("."));
        assert!(matches!(retention, Retention::Leave));
        std::fs::remove_dir_all(&elsewhere).unwrap();
    }

    #[test]
    fn only_a_marker_fluux_made_is_cleared_as_left_over() {
        use std::io::Write;
        let dir = log_folder("markers");
        let ended = ".fluux-writer-0e9a2c8e-3f43-4a53-9b39-6b6b3b0f6a11.lock";
        let others = [".writer-notes.lock", ".fluux-writer-notes.lock"];
        for name in others.iter().chain([&ended]) {
            std::fs::write(dir.join(name), "").unwrap();
        }

        let mut writer = build_log_writer(&dir, Retention::Prune).unwrap();
        writer.write_all(b"started\n").unwrap();

        assert!(!dir.join(ended).exists());
        for name in others {
            assert!(dir.join(name).exists(), "{name} is not Fluux's");
        }
        assert_eq!(dated_logs(&dir).len(), 14);
        drop(writer);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_folder_that_cannot_take_locks_is_logged_to_and_never_pruned() {
        use std::io::Write;
        let dir = log_folder("unlockable");
        std::fs::create_dir(dir.join(LOG_PRUNE_LOCK)).unwrap();

        let mut writer = build_log_writer(&dir, Retention::Prune).unwrap();
        writer.write_all(b"still logged\n").unwrap();

        assert_eq!(dated_logs(&dir).len(), 20);
        let today = std::fs::read_to_string(dir.join(spare_log_name(utc_day()))).unwrap();
        assert_eq!(today, "still logged\n");
        drop(writer);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // A build from before registration holds its file with no lock.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_log_held_open_by_an_unregistered_writer_is_not_unlinked() {
        use std::io::Write;
        let dir = log_folder("held");
        let held = std::fs::OpenOptions::new()
            .append(true)
            .open(dir.join("fluux.2026-01-01.log"))
            .unwrap();

        let mut writer = build_log_writer(&dir, Retention::Prune).unwrap();
        writer.write_all(b"started\n").unwrap();

        let kept = dated_logs(&dir);
        assert_eq!(kept.len(), 15, "kept: {kept:?}");
        assert_eq!(kept[0], "fluux.2026-01-01.log");
        drop(held);
        drop(writer);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_new_day_prunes_again_and_a_chosen_folder_is_never_pruned() {
        use std::io::Write;
        let dir = log_folder("rotation");

        let mut chosen = build_log_writer(&dir, Retention::Leave).unwrap();
        chosen.write_on(utc_day() + 1, b"line\n").unwrap();
        assert_eq!(dated_logs(&dir).len(), 21);

        let mut writer = build_log_writer(&dir, Retention::Prune).unwrap();
        writer.write_all(b"started\n").unwrap();
        std::fs::write(dir.join("fluux.2026-01-21.log"), "old").unwrap();
        writer.write_all(b"same day\n").unwrap();
        assert_eq!(dated_logs(&dir).len(), 15);
        let today = utc_day();
        std::fs::write(dir.join("fluux.2026-01-22.log"), "old").unwrap();
        writer.write_on(today + 1, b"next day\n").unwrap();
        assert_eq!(dated_logs(&dir).len(), 14);
        drop((chosen, writer));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
