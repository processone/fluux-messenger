//! The remembered sign-in on Android: one record, sealed by
//! `mobile/android/CredentialStorePlugin.kt`.

use serde::{Deserialize, Serialize};
use tauri::{
    plugin::{PluginHandle, TauriPlugin},
    Manager, Runtime, State, WebviewWindow,
};

/// The JSON record the plugin seals, in the shape the web app's keychain reads.
#[derive(Serialize, Deserialize)]
pub(crate) struct StoredCredentials {
    jid: String,
    password: String,
    server: Option<String>,
}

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

#[derive(Deserialize)]
struct Found {
    #[serde(default)]
    record: Option<String>,
}

impl<R: Runtime> AndroidCredentialStore<R> {
    fn read(&self) -> Result<Option<StoredCredentials>, String> {
        let found = self
            .0
            .run_mobile_plugin::<Found>("get", serde_json::json!({}))
            .map_err(|e| e.to_string())?;
        found
            .record
            .map(|record| {
                serde_json::from_str(&record)
                    .map_err(|e| format!("Failed to parse credentials: {e}"))
            })
            .transpose()
    }

    fn write(&self, credentials: &StoredCredentials) -> Result<(), String> {
        let record = serde_json::to_string(credentials)
            .map_err(|e| format!("Failed to serialize credentials: {e}"))?;
        self.0
            .run_mobile_plugin::<()>("set", serde_json::json!({ "record": record }))
            .map_err(|e| e.to_string())
    }

    fn erase(&self) -> Result<(), String> {
        self.0
            .run_mobile_plugin::<()>("delete", serde_json::json!({}))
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
        store.write(&StoredCredentials { jid, password, server })
    })
    .await
}

#[tauri::command]
pub(crate) async fn get_credentials<R: Runtime>(
    window: WebviewWindow<R>,
    store: State<'_, AndroidCredentialStore<R>>,
) -> Result<Option<StoredCredentials>, String> {
    blocking(&window, store, "read", AndroidCredentialStore::read).await
}

#[tauri::command]
pub(crate) async fn delete_credentials<R: Runtime>(
    window: WebviewWindow<R>,
    store: State<'_, AndroidCredentialStore<R>>,
) -> Result<(), String> {
    blocking(&window, store, "delete", AndroidCredentialStore::erase).await
}
