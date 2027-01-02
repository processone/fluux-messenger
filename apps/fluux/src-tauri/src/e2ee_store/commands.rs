use super::{Store, B64};
use base64::Engine as _;
use tauri::{AppHandle, Manager, Runtime, WebviewWindow};

#[derive(Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum OmemoAvailability {
    Available,
    #[cfg(any(target_os = "linux", test))]
    FlatpakBtrfs,
    #[cfg(any(target_os = "linux", test))]
    FlatpakFilesystemUnknown,
}

#[cfg(any(target_os = "linux", test))]
fn flatpak_availability(
    is_flatpak: bool,
    filesystem: impl FnOnce() -> Option<u32>,
) -> OmemoAvailability {
    if !is_flatpak {
        return OmemoAvailability::Available;
    }
    match filesystem() {
        Some(super::BTRFS_SUPER_MAGIC) => OmemoAvailability::FlatpakBtrfs,
        Some(_) => OmemoAvailability::Available,
        None => OmemoAvailability::FlatpakFilesystemUnknown,
    }
}

#[cfg(target_os = "linux")]
fn profile_filesystem(path: &std::path::Path) -> Option<u32> {
    // The store is created on first use; a missing directory inherits its nearest existing parent's filesystem.
    for path in path.ancestors() {
        match std::fs::symlink_metadata(path) {
            Ok(_) => return rustix::fs::statfs(path).ok().map(|stat| stat.f_type as u32),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return None,
        }
    }
    None
}

#[tauri::command]
pub fn e2ee_omemo_availability<R: Runtime>(app: AppHandle<R>) -> OmemoAvailability {
    #[cfg(target_os = "linux")]
    return flatpak_availability(crate::linux_deep_link::is_flatpak(), || {
        profile_filesystem(&app.path().app_data_dir().ok()?.join("e2ee-store-v1"))
    });
    #[cfg(not(target_os = "linux"))]
    {
        let _ = app;
        OmemoAvailability::Available
    }
}

#[cfg(test)]
#[test]
fn omemo_availability_requires_known_non_btrfs_for_flatpak() {
    // The approved desktop OMEMO rollout excludes Flatpak-on-Btrfs, not native Linux on Btrfs.
    const EXT4: u32 = 0xef53;
    assert_eq!(
        flatpak_availability(true, || Some(0x9123_683e)),
        OmemoAvailability::FlatpakBtrfs
    );
    assert_eq!(
        flatpak_availability(true, || Some(EXT4)),
        OmemoAvailability::Available
    );
    assert_eq!(
        flatpak_availability(true, || None),
        OmemoAvailability::FlatpakFilesystemUnknown
    );
    assert_eq!(
        flatpak_availability(false, || panic!("No Flatpak filesystem check needed")),
        OmemoAvailability::Available
    );
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
fn desktop_store<R: Runtime>(app: &AppHandle<R>) -> anyhow::Result<Store> {
    #[cfg(test)]
    {
        use anyhow::Context as _;
        Ok(app.try_state::<Store>().context("No disposable sealed store configured")?.inner().clone())
    }
    #[cfg(not(test))]
    Ok(Store::system(app.path().app_data_dir()?))
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
fn admit<R: Runtime>(app: &AppHandle<R>, store: &Store) -> anyhow::Result<()> {
    use anyhow::Context as _;
    let lock = app.try_state::<super::ProfileLock>().context("No sealed store profile lock configured")?;
    // Keychain items cached before this process took over may predate
    // what the last holder saved, and must not be laid over its rows.
    lock.hold(&store.root, || {
        store.secrets.verify_cached_current().map_err(|error| {
            anyhow::anyhow!("{}: {error}", super::profile_lock::UNCONFIRMED)
        })
    })
}

/// Takes the profile lock for work outside the sealed store that a second
/// process must not do either, such as unlocking the OpenPGP key: a key
/// unlocked before the lock may predate what the holder saved.
#[cfg(not(any(target_os = "ios", target_os = "android")))]
pub fn claim_profile<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    desktop_store(app)
        .and_then(|store| admit(app, &store))
        .map_err(|error| error.to_string())
}

async fn run<R: Runtime, T: Send + 'static>(
    window: WebviewWindow<R>,
    operation: impl FnOnce(&Store) -> anyhow::Result<T> + Send + 'static,
) -> Result<T, String> {
    #[cfg(target_os = "android")]
    if !crate::android_app_view::is_app_view(&window) {
        return Err("OMEMO storage is only available to the app view".into());
    }
    let app = window.app_handle().clone();
    tokio::task::spawn_blocking(move || {
        #[cfg(not(any(target_os = "ios", target_os = "android")))]
        let store = desktop_store(&app)?;
        #[cfg(all(not(test), target_os = "ios"))]
        let store = Store::mobile(app.path().app_data_dir()?, crate::ios_keychain::IosOmemoKeys);
        #[cfg(all(not(test), target_os = "android"))]
        let store = {
            use anyhow::Context as _;
            let keys = app.try_state::<crate::android_omemo_keys::AndroidOmemoKeys<R>>()
                .context("No Android OMEMO key store configured")?;
            Store::mobile(keys.profile()?, keys.inner().clone())
        };
        #[cfg(not(any(target_os = "ios", target_os = "android")))]
        admit(&app, &store)?;
        #[cfg(any(target_os = "linux", test))]
        let store = {
            use super::storage_mode::CHANGED_EVENT;
            use tauri::Emitter as _;
            let modes = app.state::<super::StorageModes>().inner().clone();
            Store {
                // The event only invalidates the Settings view; it carries no account or mode.
                storage_modes: modes.with_notifier(move || {
                    let _ = app.emit(CHANGED_EVENT, ());
                }),
                ..store
            }
        };
        operation(&store)
    })
    .await
    .map_err(|error| format!("Sealed store task failed: {error}"))?
    .map_err(|error| error.to_string())
}

#[cfg(any(target_os = "linux", test))]
#[tauri::command]
pub fn e2ee_store_linux_status(
    account: String,
    modes: tauri::State<'_, super::StorageModes>,
) -> super::storage_mode::StorageMode {
    modes.status(&account)
}

#[tauri::command]
pub fn e2ee_store_account_key(account: String) -> Result<String, String> {
    super::canonical_account(&account).map_err(|error| error.to_string())
}

#[cfg(test)]
#[test]
fn omemo_fence_uses_the_canonical_store_account() {
    // FLM-1201 part 3: erasure retires aliases of the account, not other accounts.
    let alias = e2ee_store_account_key("Ｃamille@EXAMPLE.ORG.".into()).unwrap();
    assert_eq!(alias, "camille@example.org");
    assert_ne!(
        alias,
        e2ee_store_account_key("robin@example.org".into()).unwrap()
    );
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
#[tauri::command]
pub async fn openpgp_trust_reset_missing<R: Runtime>(
    window: WebviewWindow<R>,
    account: String,
    confirmed: bool,
) -> Result<(), String> {
    run(window, move |store| store.reset_missing_trust(&account, confirmed)).await
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
#[tauri::command]
pub async fn openpgp_trust_read<R: Runtime>(
    window: WebviewWindow<R>,
    account: String,
) -> Result<Option<super::openpgp_trust::TrustSnapshot>, String> {
    run(window, move |store| store.read_trust(&account)).await
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
#[tauri::command]
pub async fn openpgp_trust_commit<R: Runtime>(
    window: WebviewWindow<R>,
    account: String,
    expected: u64,
    entries: std::collections::BTreeMap<String, String>,
) -> Result<u64, String> {
    run(window, move |store| store.commit_trust(&account, expected, entries)).await
}

#[tauri::command]
pub async fn e2ee_store_get<R: Runtime>(
    window: WebviewWindow<R>,
    account: String,
    namespace: String,
    key: String,
) -> Result<Option<String>, String> {
    run(window, move |store| {
        Ok(store
            .get(&account, &namespace, &key)?
            .map(|value| B64.encode(value)))
    })
    .await
}

#[tauri::command]
pub async fn e2ee_store_put<R: Runtime>(
    window: WebviewWindow<R>,
    account: String,
    namespace: String,
    key: String,
    value_b64: String,
) -> Result<(), String> {
    run(window, move |store| {
        let value = B64
            .decode(value_b64)
            .map_err(|_| anyhow::anyhow!("Invalid record bytes"))?;
        store.put(&account, &namespace, key, &value)
    })
    .await
}

#[tauri::command]
pub async fn e2ee_store_delete<R: Runtime>(
    window: WebviewWindow<R>,
    account: String,
    namespace: String,
    key: String,
) -> Result<(), String> {
    run(window, move |store| store.delete(&account, &namespace, &key)).await
}

#[tauri::command]
pub async fn e2ee_store_list<R: Runtime>(
    window: WebviewWindow<R>,
    account: String,
    namespace: String,
    prefix: String,
) -> Result<Vec<String>, String> {
    run(window, move |store| store.list(&account, &namespace, &prefix)).await
}

#[tauri::command]
pub async fn e2ee_store_erase_account<R: Runtime>(
    window: WebviewWindow<R>,
    account: String,
    confirmed: bool,
) -> Result<(), String> {
    run(window, move |store| store.erase_account(&account, confirmed)).await
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn e2ee_store_retry_keychain_access<R: Runtime>(
    window: WebviewWindow<R>,
    account: String,
) -> Result<bool, String> {
    use crate::keychain_refusal::RefusedRetry;
    run(window, move |store| {
        let account = store.account(&account)?;
        match store
            .secrets
            .retry_refused_access(&account.secret)
            .map_err(|error| anyhow::anyhow!(error))?
        {
            RefusedRetry::Read => Ok(true),
            RefusedRetry::NothingRefused => Ok(false),
            RefusedRetry::RefusedAgain => {
                anyhow::bail!("e2ee-keychain-refused: access to protected items was refused again")
            }
        }
    })
    .await
}

#[cfg(any(target_os = "ios", target_os = "android"))]
#[tauri::command]
pub async fn e2ee_omemo_opt_in<R: Runtime>(window: WebviewWindow<R>, account: String) -> Result<bool, String> {
    run(window, move |store| store.mobile_opt_in(&account)).await
}

#[cfg(any(target_os = "ios", target_os = "android"))]
#[tauri::command]
pub async fn e2ee_omemo_set_opt_in<R: Runtime>(window: WebviewWindow<R>, account: String, enabled: bool) -> Result<(), String> {
    run(window, move |store| store.set_mobile_opt_in(&account, enabled)).await
}
