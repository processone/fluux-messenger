use serde::{Deserialize, Serialize};
use tauri::{plugin::TauriPlugin, AppHandle, Manager, Runtime};

struct StatusBar<R: Runtime>(tauri::plugin::PluginHandle<R>);

pub(crate) fn init<R: Runtime>() -> TauriPlugin<R> {
    tauri::plugin::Builder::new("status-bar-appearance")
        .setup(|app, api| {
            app.manage(StatusBar(api.register_android_plugin(
                "com.processone.fluux.statusbar",
                "StatusBarAppearancePlugin",
            )?));
            Ok(())
        })
        .build()
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Theme {
    Light,
    Dark,
}

#[derive(Serialize)]
struct Appearance {
    theme: Theme,
}

/// Matches the status bar's clock and icons to the theme the page shows.
#[tauri::command]
pub(crate) async fn android_status_bar_theme<R: Runtime>(
    app: AppHandle<R>,
    theme: Theme,
) -> Result<(), String> {
    let status_bar = app.state::<StatusBar<R>>().0.clone();
    status_bar
        .run_mobile_plugin_async::<()>("setAppearance", Appearance { theme })
        .await
        .map_err(|error| error.to_string())
}
