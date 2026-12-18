use super::{Store, B64};
use base64::Engine as _;
use tauri::{AppHandle, Runtime};

async fn run<R: Runtime, T: Send + 'static>(
    app: AppHandle<R>,
    operation: impl FnOnce(&Store) -> anyhow::Result<T> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(move || {
        #[cfg(test)]
        {
            use anyhow::Context as _;
            use tauri::Manager;
            let store = app
                .try_state::<Store>()
                .context("No disposable sealed store configured")?;
            operation(&store)
        }
        #[cfg(not(test))]
        {
            let _ = app;
            operation(&Store::system()?)
        }
    })
    .await
    .map_err(|error| format!("Sealed store task failed: {error}"))?
    .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn e2ee_store_get<R: Runtime>(
    app: AppHandle<R>,
    account: String,
    namespace: String,
    key: String,
) -> Result<Option<String>, String> {
    run(app, move |store| {
        Ok(store
            .get(&account, &namespace, &key)?
            .map(|value| B64.encode(value)))
    })
    .await
}

#[tauri::command]
pub async fn e2ee_store_put<R: Runtime>(
    app: AppHandle<R>,
    account: String,
    namespace: String,
    key: String,
    value_b64: String,
) -> Result<(), String> {
    run(app, move |store| {
        let value = B64
            .decode(value_b64)
            .map_err(|_| anyhow::anyhow!("Invalid record bytes"))?;
        store.put(&account, &namespace, key, &value)
    })
    .await
}

#[tauri::command]
pub async fn e2ee_store_delete<R: Runtime>(
    app: AppHandle<R>,
    account: String,
    namespace: String,
    key: String,
) -> Result<(), String> {
    run(app, move |store| store.delete(&account, &namespace, &key)).await
}

#[tauri::command]
pub async fn e2ee_store_list<R: Runtime>(
    app: AppHandle<R>,
    account: String,
    namespace: String,
    prefix: String,
) -> Result<Vec<String>, String> {
    run(app, move |store| store.list(&account, &namespace, &prefix)).await
}

#[tauri::command]
pub async fn e2ee_store_erase_account<R: Runtime>(
    app: AppHandle<R>,
    account: String,
    confirmed: bool,
) -> Result<(), String> {
    run(app, move |store| store.erase_account(&account, confirmed)).await
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn e2ee_store_retry_keychain_access<R: Runtime>(
    app: AppHandle<R>,
    account: String,
) -> Result<bool, String> {
    use crate::keychain_refusal::RefusedRetry;
    run(app, move |store| {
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
