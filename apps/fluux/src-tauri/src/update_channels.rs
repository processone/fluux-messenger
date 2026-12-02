use semver::Version;
use serde::{Deserialize, Serialize};
use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{ipc::Channel as IpcChannel, Manager, State};
use tauri_plugin_updater::{Update, UpdaterExt};
use tokio::sync::Mutex as AsyncMutex;

const STABLE: &str =
    "https://github.com/processone/fluux-messenger/releases/latest/download/latest.json";
const BETA: &str = "https://raw.githubusercontent.com/processone/fluux-messenger/desktop-update-metadata/beta.json";
pub const INSTALLED: &str = env!("FLUUX_RELEASE_VERSION");

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Channel {
    #[default]
    Stable,
    Beta,
}

fn eligible(channel: Channel, version: &Version) -> bool {
    if version.major > 255
        || version.minor > 255
        || version.patch > 1023
        || !version.build.is_empty()
    {
        return false;
    }
    if version.pre.is_empty() {
        return true;
    }
    if channel == Channel::Stable {
        return false;
    }
    let pre = version.pre.as_str();
    let Some((kind, number)) = pre.split_once('.') else {
        return false;
    };
    matches!(kind, "beta" | "rc")
        && number
            .parse::<u8>()
            .is_ok_and(|n| n > 0 && n <= 31 && n.to_string() == number)
}

fn choice(bytes: Option<&[u8]>, installed: &str) -> Channel {
    match bytes {
        Some(bytes) => serde_json::from_slice(bytes).unwrap_or_default(),
        None => Version::parse(installed)
            .ok()
            .filter(|v| eligible(Channel::Beta, v) && !v.pre.is_empty())
            .map(|_| Channel::Beta)
            .unwrap_or_default(),
    }
}

#[derive(Default)]
pub struct Updates(AsyncMutex<Inner>);
#[derive(Default)]
struct Inner {
    channel: Option<Channel>,
    generation: u64,
    offer: Option<Update>,
    installing: bool,
    downloaded: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    channel: Channel,
    installed_version: &'static str,
    version: Option<String>,
    release_notes: Option<String>,
    waiting_for_stable: bool,
    no_release: bool,
    downloaded: bool,
}

fn path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_config_dir()
        .map_err(|e| e.to_string())?
        .join("update-channel.json"))
}
fn load(app: &tauri::AppHandle, state: &mut Inner) -> Result<Channel, String> {
    if let Some(channel) = state.channel {
        return Ok(channel);
    }
    let file = path(app)?;
    let bytes = match std::fs::read(&file) {
        Ok(bytes) => Some(bytes),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(e.to_string()),
    };
    let channel = choice(bytes.as_deref(), INSTALLED);
    save(&file, channel)?;
    state.channel = Some(channel);
    Ok(channel)
}
fn save(file: &std::path::Path, channel: Channel) -> Result<(), String> {
    std::fs::create_dir_all(file.parent().ok_or("Missing config directory")?)
        .map_err(|e| e.to_string())?;
    let temporary = file.with_extension("tmp");
    std::fs::write(
        &temporary,
        serde_json::to_vec(&channel).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    std::fs::rename(temporary, file).map_err(|e| e.to_string())
}
fn supported() -> Result<(), String> {
    if cfg!(any(target_os = "macos", target_os = "windows")) {
        Ok(())
    } else {
        Err("In-app updates unavailable".into())
    }
}
fn snapshot(state: &Inner, waiting: bool, no_release: bool) -> Snapshot {
    Snapshot {
        channel: state.channel.unwrap_or_default(),
        installed_version: INSTALLED,
        version: state.offer.as_ref().map(|u| u.version.clone()),
        release_notes: state.offer.as_ref().and_then(|u| u.body.clone()),
        waiting_for_stable: waiting,
        no_release,
        downloaded: state.downloaded,
    }
}

#[tauri::command]
pub async fn desktop_update_state(
    app: tauri::AppHandle,
    state: State<'_, Updates>,
) -> Result<Snapshot, String> {
    supported()?;
    let mut inner = state.0.lock().await;
    load(&app, &mut inner)?;
    Ok(snapshot(&inner, false, false))
}

#[tauri::command]
pub async fn desktop_update_channel(
    app: tauri::AppHandle,
    state: State<'_, Updates>,
    channel: Channel,
) -> Result<(), String> {
    supported()?;
    let mut inner = state.0.lock().await;
    if inner.installing || inner.downloaded {
        return Err("Update installation is locked".into());
    }
    save(&path(&app)?, channel)?;
    inner.channel = Some(channel);
    inner.generation += 1;
    inner.offer = None;
    Ok(())
}

async fn candidate(
    app: &tauri::AppHandle,
    channel: Channel,
) -> Result<(Option<Update>, bool, bool), String> {
    let current = Version::parse(INSTALLED).map_err(|e| e.to_string())?;
    let seen = Arc::new(Mutex::new(None));
    let observed = seen.clone();
    let comparator_current = current.clone();
    let updater = app
        .updater_builder()
        .endpoints(vec![if channel == Channel::Stable {
            STABLE
        } else {
            BETA
        }
        .parse()
        .map_err(|_| "Invalid fixed source")?])
        .map_err(|e| e.to_string())?
        .header("Cache-Control", "no-cache")
        .map_err(|e| e.to_string())?
        .timeout(Duration::from_secs(30))
        .version_comparator(move |_, remote| {
            *observed.lock().unwrap() = Some(remote.version.clone());
            eligible(channel, &remote.version) && remote.version > comparator_current
        })
        .build()
        .map_err(|e| e.to_string())?;
    let update = updater.check().await.map_err(|e| e.to_string())?;
    let remote = seen.lock().unwrap().clone();
    if let Some(remote) = &remote {
        if remote.to_string() != "0.0.0" && !eligible(channel, remote) {
            return Err("Ineligible update version".into());
        }
    }
    if let Some(update) = &update {
        let prefix = format!("https://github.com/processone/fluux-messenger/releases/download/v{}/Fluux-Messenger_{}_", update.version, update.version);
        if !update.download_url.as_str().starts_with(&prefix) {
            return Err("Invalid update artifact source".into());
        }
    }
    let no_release = remote.as_ref().is_none_or(|v| v.to_string() == "0.0.0");
    let waiting = channel == Channel::Stable
        && !current.pre.is_empty()
        && remote.is_some_and(|v| v < current);
    Ok((update, waiting, no_release))
}

#[tauri::command]
pub async fn desktop_update_check(
    app: tauri::AppHandle,
    state: State<'_, Updates>,
) -> Result<Snapshot, String> {
    supported()?;
    let (channel, generation) = {
        let mut inner = state.0.lock().await;
        if inner.installing || inner.downloaded {
            return Err("Update installation is locked".into());
        }
        let channel = load(&app, &mut inner)?;
        inner.generation += 1;
        inner.offer = None;
        (channel, inner.generation)
    };
    let result = candidate(&app, channel).await;
    let mut inner = state.0.lock().await;
    if generation != inner.generation {
        return Err("Obsolete update check".into());
    }
    let (offer, waiting, no_release) = result?;
    inner.offer = offer;
    Ok(snapshot(&inner, waiting, no_release))
}

#[derive(Clone, Serialize)]
#[serde(tag = "event", content = "data")]
pub enum DownloadEvent {
    Started {
        #[serde(rename = "contentLength")]
        content_length: Option<u64>,
    },
    Progress {
        #[serde(rename = "chunkLength")]
        chunk_length: usize,
    },
    Finished,
}

#[tauri::command]
pub async fn desktop_update_install(
    app: tauri::AppHandle,
    state: State<'_, Updates>,
    on_event: IpcChannel<DownloadEvent>,
) -> Result<(), String> {
    supported()?;
    let (channel, previous) = {
        let mut inner = state.0.lock().await;
        if inner.installing || inner.downloaded {
            return Err("Update installation is locked".into());
        }
        let previous = inner.offer.take().ok_or("No update selected")?;
        inner.installing = true;
        inner.generation += 1;
        (inner.channel.unwrap_or_default(), previous)
    };
    let result = async {
        let (fresh, _, _) = candidate(&app, channel).await?;
        let fresh = fresh.ok_or("Update no longer available")?;
        if fresh.version != previous.version
            || fresh.signature != previous.signature
            || fresh.download_url != previous.download_url
        {
            return Err("Update offer changed; check again".to_string());
        }
        let mut started = false;
        fresh
            .download_and_install(
                |chunk_length, content_length| {
                    if !started {
                        let _ = on_event.send(DownloadEvent::Started { content_length });
                        started = true;
                    }
                    let _ = on_event.send(DownloadEvent::Progress { chunk_length });
                },
                || {},
            )
            .await
            .map_err(|e| e.to_string())?;
        let _ = on_event.send(DownloadEvent::Finished);
        Ok(())
    }
    .await;
    let mut inner = state.0.lock().await;
    inner.installing = false;
    inner.downloaded = result.is_ok();
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    // The shared renderer tracker depends on these wire names even when the Rust type changes.
    #[test]
    fn download_events_keep_renderer_protocol() {
        let events = [
            (
                DownloadEvent::Started {
                    content_length: Some(107149),
                },
                serde_json::json!({"event": "Started", "data": {"contentLength": 107149}}),
            ),
            (
                DownloadEvent::Progress {
                    chunk_length: 26787,
                },
                serde_json::json!({"event": "Progress", "data": {"chunkLength": 26787}}),
            ),
            (
                DownloadEvent::Finished,
                serde_json::json!({"event": "Finished"}),
            ),
        ];
        for (event, expected) in events {
            assert_eq!(serde_json::to_value(event).unwrap(), expected);
        }
    }

    // Approved channel plan: saved local choice wins, even on a preview installer.
    #[test]
    fn installer_seed_never_overrides_choice() {
        assert_eq!(choice(None, "0.16.0-beta.5"), Channel::Beta);
        assert_eq!(choice(None, "0.19.0"), Channel::Stable);
        assert_eq!(
            choice(Some(b"\"stable\""), "0.16.0-beta.5"),
            Channel::Stable
        );
        assert_eq!(choice(Some(b"broken"), "0.16.0-beta.5"), Channel::Stable);
        assert_eq!(choice(None, "0.16.0-alpha.1"), Channel::Stable);
    }
    // Approved include-stable choice: Alpha is manual; Stable cannot cross to previews.
    #[test]
    fn eligibility_and_ordering() {
        let beta = Version::parse("0.16.0-beta.5").unwrap();
        assert!(!eligible(Channel::Stable, &beta));
        assert!(eligible(Channel::Beta, &beta));
        assert!(eligible(Channel::Beta, &Version::parse("0.16.0").unwrap()));
        assert!(!eligible(
            Channel::Beta,
            &Version::parse("0.16.0-alpha.1").unwrap()
        ));
        assert!(!eligible(
            Channel::Beta,
            &Version::parse("0.16.0-beta.32").unwrap()
        ));
        assert!(Version::parse("0.16.0-beta.10").unwrap() > beta);
        assert!(Version::parse("0.16.0").unwrap() > Version::parse("0.16.0-rc.31").unwrap());
    }
}
