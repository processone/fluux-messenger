//! Remembered credentials on Android, in the Keystore-sealed store of
//! `mobile/android/CredentialStorePlugin.kt`, with the iPhone item layout
//! (`credentials.rs`).

use crate::credentials::{SecretStore, StoredCredentials};
use tauri::{
    plugin::{PluginHandle, TauriPlugin},
    Manager, Runtime, State, WebviewWindow,
};

pub(crate) struct AndroidCredentialStore<R: Runtime>(PluginHandle<R>);

pub(crate) fn init<R: Runtime>() -> TauriPlugin<R> {
    tauri::plugin::Builder::new("android-credentials")
        .setup(|app, api| {
            app.manage(AndroidCredentialStore(api.register_android_plugin(
                "com.processone.fluux.credentials",
                "CredentialStorePlugin",
            )?));
            Ok(())
        })
        .build()
}

#[derive(serde::Deserialize)]
struct Found {
    #[serde(default)]
    secret: Option<String>,
}

impl<R: Runtime> SecretStore for AndroidCredentialStore<R> {
    fn get(&self, account: &str) -> Result<Option<String>, String> {
        self.0
            .run_mobile_plugin::<Found>("get", serde_json::json!({ "account": account }))
            .map(|found| found.secret)
            .map_err(|e| e.to_string())
    }

    fn set(&self, account: &str, secret: &str) -> Result<(), String> {
        self.0
            .run_mobile_plugin::<()>(
                "set",
                serde_json::json!({ "account": account, "secret": secret }),
            )
            .map_err(|e| e.to_string())
    }

    fn delete(&self, account: &str) -> Result<(), String> {
        self.0
            .run_mobile_plugin::<()>("delete", serde_json::json!({ "account": account }))
            .map_err(|e| e.to_string())
    }
}

/// Runs a store operation off the async runtime: the plugin call blocks until
/// the Keystore answers.
async fn blocking<R: Runtime, T: Send + 'static>(
    window: &WebviewWindow<R>,
    store: State<'_, AndroidCredentialStore<R>>,
    operation: &'static str,
    task: impl FnOnce(&AndroidCredentialStore<R>) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    if !crate::android_app_view::is_app_view(window) {
        return Err("Saved credentials are only available to the app view".into());
    }
    let store = AndroidCredentialStore(store.0.clone());
    let result = tokio::task::spawn_blocking(move || task(&store))
        .await
        .map_err(|e| format!("Credential store task panicked: {e}"))?;
    if let Err(e) = &result {
        tracing::error!("Credential store: {operation} failed: {e}");
    }
    result
}

#[tauri::command]
pub(crate) async fn save_credentials<R: Runtime>(
    window: WebviewWindow<R>,
    store: State<'_, AndroidCredentialStore<R>>,
    jid: String,
    password: String,
    server: Option<String>,
) -> Result<(), String> {
    blocking(&window, store, "save", move |store| {
        crate::credentials::save(store, &StoredCredentials { jid, password, server })
    })
    .await
}

#[tauri::command]
pub(crate) async fn get_credentials<R: Runtime>(
    window: WebviewWindow<R>,
    store: State<'_, AndroidCredentialStore<R>>,
) -> Result<Option<StoredCredentials>, String> {
    blocking(&window, store, "read", crate::credentials::load).await
}

#[tauri::command]
pub(crate) async fn delete_credentials<R: Runtime>(
    window: WebviewWindow<R>,
    store: State<'_, AndroidCredentialStore<R>>,
) -> Result<(), String> {
    blocking(&window, store, "delete", crate::credentials::delete).await
}
