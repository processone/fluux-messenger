use tauri::{plugin::TauriPlugin, Manager, Runtime, State, WebviewWindow};

pub(crate) struct AndroidPush<R: Runtime>(tauri::plugin::PluginHandle<R>);

pub(crate) fn init<R: Runtime>() -> TauriPlugin<R> {
    tauri::plugin::Builder::new("android-push")
        .setup(|app, api| {
            app.manage(AndroidPush(api.register_android_plugin(
                "com.processone.fluux.push",
                "AndroidPushPlugin",
            )?));
            Ok(())
        })
        .build()
}

#[tauri::command]
pub(crate) async fn android_push_update<R: Runtime>(
    window: WebviewWindow<R>,
    push: State<'_, AndroidPush<R>>,
    args: serde_json::Value,
) -> Result<serde_json::Value, String> {
    if window.label() != "main"
        || !window.url().is_ok_and(|url| {
            matches!(url.scheme(), "tauri" | "http" | "https")
                && matches!(
                    url.host_str(),
                    Some("tauri.localhost" | "localhost" | "127.0.0.1")
                )
        })
    {
        return Err("Android push bridge requires the app view".into());
    }
    push.0
        .run_mobile_plugin_async("update", args)
        .await
        .map_err(|_| "Android push state unavailable".into())
}
