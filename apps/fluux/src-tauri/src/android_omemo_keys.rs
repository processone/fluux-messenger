use std::path::PathBuf;

use serde::Deserialize;
use serde_json::json;
use tauri::{
    plugin::{PluginHandle, TauriPlugin},
    Manager, Runtime,
};

use crate::e2ee_store::MasterKeys;

pub(crate) struct AndroidOmemoKeys<R: Runtime>(PluginHandle<R>);

impl<R: Runtime> Clone for AndroidOmemoKeys<R> {
    fn clone(&self) -> Self {
        Self(self.0.clone())
    }
}

pub(crate) fn init<R: Runtime>() -> TauriPlugin<R> {
    tauri::plugin::Builder::new("android-omemo-keys")
        .setup(|app, api| {
            app.manage(AndroidOmemoKeys(api.register_android_plugin(
                "com.processone.fluux.omemo",
                "OmemoKeysPlugin",
            )?));
            Ok(())
        })
        .build()
}

impl<R: Runtime> AndroidOmemoKeys<R> {
    pub(crate) fn profile(&self) -> anyhow::Result<PathBuf> {
        #[derive(Deserialize)]
        struct Profile {
            path: PathBuf,
        }
        Ok(self.0.run_mobile_plugin::<Profile>("profile", ())?.path)
    }
}

impl<R: Runtime> MasterKeys for AndroidOmemoKeys<R> {
    fn read_key(&self, account: &str) -> Result<Option<String>, String> {
        #[derive(Deserialize)]
        struct Slot {
            key: Option<String>,
        }
        self.0
            .run_mobile_plugin::<Slot>("get", json!({ "account": account }))
            .map(|slot| slot.key)
            .map_err(|error| error.to_string())
    }

    fn write_key(&self, account: &str, key: &str) -> Result<(), String> {
        self.0
            .run_mobile_plugin::<()>("put", json!({ "account": account, "key": key }))
            .map_err(|error| error.to_string())
    }

    fn delete_key(&self, account: &str) -> Result<(), String> {
        self.0
            .run_mobile_plugin::<()>("delete", json!({ "account": account }))
            .map_err(|error| error.to_string())
    }
}
