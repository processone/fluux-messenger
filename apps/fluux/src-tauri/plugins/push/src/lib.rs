//! Registers the device with the platform push service (APNs on iOS) and
//! returns the device token the XMPP push registration needs.

mod conversation_destination;
#[cfg(any(target_os = "ios", test))]
mod diagnostic_context;
mod notification_names;

#[cfg(target_os = "ios")]
mod platform {
    use super::conversation_destination::{valid_bare_jid, ConversationDestination};
    use super::diagnostic_context::{ExportDiagnosticArguments, PublisherDiagnostic};
    use super::notification_names::SenderNames;
    use tauri::{
        plugin::{Builder, PluginHandle, TauriPlugin},
        Manager, Runtime,
    };

    tauri::ios_plugin_binding!(init_plugin_push);

    struct Push<R: Runtime>(PluginHandle<R>);

    /// A device registration with the platform push service.
    #[derive(serde::Serialize, serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct Registration {
        /// Hex-encoded APNs device token.
        token: String,
        /// APNs environment the token belongs to: `development` or `production`.
        environment: String,
    }

    #[tauri::command]
    async fn export_notification_diagnostic<R: Runtime>(
        app: tauri::AppHandle<R>,
        account: Option<String>,
        publisher: Option<PublisherDiagnostic>,
    ) -> Result<(), String> {
        app.state::<Push<R>>()
            .0
            .run_mobile_plugin_async(
                "exportNotificationDiagnostic",
                ExportDiagnosticArguments { account, publisher },
            )
            .await
            .map_err(|e| e.to_string())
    }

    #[tauri::command]
    async fn register<R: Runtime>(app: tauri::AppHandle<R>) -> Result<Registration, String> {
        app.state::<Push<R>>()
            .0
            .run_mobile_plugin_async("register", ())
            .await
            .map_err(|e| e.to_string())
    }

    /// The payload of the remote or app-posted local notification the user
    /// last tapped, if the app has not taken it yet.
    #[derive(serde::Serialize, serde::Deserialize)]
    pub struct PendingTap {
        payload: Option<serde_json::Value>,
    }

    #[tauri::command]
    async fn take_pending_tap<R: Runtime>(app: tauri::AppHandle<R>) -> Result<PendingTap, String> {
        app.state::<Push<R>>()
            .0
            .run_mobile_plugin_async("takePendingTap", ())
            .await
            .map_err(|e| e.to_string())
    }

    #[derive(serde::Serialize, serde::Deserialize)]
    pub struct NotificationAvatar {
        account: String,
        hash: String,
        data: String,
    }

    #[derive(serde::Serialize, serde::Deserialize)]
    pub struct AvatarWriteResult {
        written: bool,
    }

    #[tauri::command]
    async fn set_notification_avatar<R: Runtime>(
        app: tauri::AppHandle<R>,
        avatar: NotificationAvatar,
    ) -> Result<AvatarWriteResult, String> {
        if avatar.data.len() > 2 * 1024 * 1024 * 4 / 3 + 4
            || avatar.hash.len() != 40
            || !avatar.hash.bytes().all(|byte| byte.is_ascii_hexdigit())
        {
            return Err("Invalid notification avatar".into());
        }
        app.state::<Push<R>>()
            .0
            .run_mobile_plugin_async("setNotificationAvatar", avatar)
            .await
            .map_err(|e| e.to_string())
    }

    /// What the app icon badge counts, for the notification service extension
    /// to raise it on pushes while the app is suspended.
    #[derive(serde::Serialize, serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct BadgeState {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        account: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        updated: Option<f64>,
        unread: Vec<String>,
        events: u32,
        notify_all_rooms: Vec<String>,
    }

    #[tauri::command]
    async fn set_badge<R: Runtime>(
        app: tauri::AppHandle<R>,
        badge: BadgeState,
    ) -> Result<(), String> {
        app.state::<Push<R>>()
            .0
            .run_mobile_plugin_async("setBadge", badge)
            .await
            .map_err(|e| e.to_string())
    }

    #[derive(serde::Serialize)]
    struct DismissTarget {
        target: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        read: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        account: Option<String>,
    }

    /// Removes the delivered notifications of a conversation that was read:
    /// pushes from its JID and the app's own notifications for it.
    #[tauri::command]
    async fn dismiss_notifications<R: Runtime>(
        app: tauri::AppHandle<R>,
        target: String,
        read: Option<bool>,
        account: Option<String>,
    ) -> Result<(), String> {
        app.state::<Push<R>>()
            .0
            .run_mobile_plugin_async(
                "dismissNotifications",
                DismissTarget {
                    target,
                    read,
                    account,
                },
            )
            .await
            .map_err(|e| e.to_string())
    }

    #[tauri::command]
    async fn set_sender_names<R: Runtime>(
        app: tauri::AppHandle<R>,
        names: SenderNames,
    ) -> Result<(), String> {
        if names.conversations.iter().any(|entry| {
            !valid_bare_jid(&entry.id)
                || !valid_bare_jid(&entry.account)
                || names.account.as_deref() != Some(entry.account.as_str())
                || !matches!(entry.kind.as_str(), "chat" | "groupchat")
        }) {
            return Err("Invalid shortcut conversation".into());
        }
        app.state::<Push<R>>()
            .0
            .run_mobile_plugin_async("setSenderNames", names)
            .await
            .map_err(|e| e.to_string())
    }

    #[derive(serde::Serialize, serde::Deserialize)]
    #[serde(rename_all = "lowercase")]
    pub enum NotificationTone {
        Default,
        Bell,
        Chime,
        Pulse,
        Silent,
    }

    #[derive(serde::Serialize, serde::Deserialize)]
    pub struct SoundSettings {
        account: Option<String>,
        enabled: bool,
        tone: NotificationTone,
    }

    #[tauri::command]
    async fn set_notification_sound<R: Runtime>(
        app: tauri::AppHandle<R>,
        settings: SoundSettings,
    ) -> Result<(), String> {
        if settings
            .account
            .as_ref()
            .is_some_and(|account| !valid_bare_jid(account))
        {
            return Err("Invalid notification sound account".into());
        }
        app.state::<Push<R>>()
            .0
            .run_mobile_plugin_async("setNotificationSound", settings)
            .await
            .map_err(|e| e.to_string())
    }

    #[tauri::command]
    async fn remove_conversation_donations<R: Runtime>(
        app: tauri::AppHandle<R>,
        destination: ConversationDestination,
    ) -> Result<(), String> {
        destination.validate()?;
        app.state::<Push<R>>()
            .0
            .run_mobile_plugin_async("removeConversationDonations", destination)
            .await
            .map_err(|e| e.to_string())
    }

    #[tauri::command]
    async fn donate_conversation<R: Runtime>(
        app: tauri::AppHandle<R>,
        destination: ConversationDestination,
    ) -> Result<(), String> {
        destination.validate()?;
        app.state::<Push<R>>()
            .0
            .run_mobile_plugin_async("donateConversation", destination)
            .await
            .map_err(|e| e.to_string())
    }

    async fn preview_command<R: Runtime>(
        app: &tauri::AppHandle<R>,
        input: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        app.state::<Push<R>>()
            .0
            .run_mobile_plugin_async("setNotificationPreview", input)
            .await
            .map_err(|error| error.to_string())
    }

    /// Publishes a capability prepared by the native connection policy owner.
    pub async fn write_preview<R: Runtime>(
        app: &tauri::AppHandle<R>,
        snapshot: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        if snapshot.to_string().len() > 512 * 1024 {
            return Err("Notification snapshot too large".into());
        }
        preview_command(
            app,
            serde_json::json!({"snapshot": snapshot, "operation": "publish"}),
        )
        .await
    }

    pub async fn preview_owner<R: Runtime>(
        app: &tauri::AppHandle<R>,
    ) -> Result<Option<String>, String> {
        #[derive(serde::Deserialize)]
        struct Owner {
            account: Option<String>,
        }
        let answer = preview_command(app, serde_json::json!({"operation": "owner"})).await?;
        serde_json::from_value::<Owner>(answer)
            .map(|owner| owner.account)
            .map_err(|error| error.to_string())
    }

    pub async fn revoke_preview_owner<R: Runtime>(
        app: &tauri::AppHandle<R>,
        owner: &str,
    ) -> Result<(), String> {
        preview_command(
            app,
            serde_json::json!({"operation": "revokeOwner", "account": owner}),
        )
        .await
        .map(|_| ())
    }

    pub async fn store_preview_token<R: Runtime>(
        app: &tauri::AppHandle<R>,
        token: serde_json::Value,
    ) -> Result<(), String> {
        preview_command(app, serde_json::json!({"operation": "storeFastToken", "fastToken": token}))
            .await
            .map(|_| ())
    }

    #[tauri::command]
    async fn set_notification_preview<R: Runtime>(
        app: tauri::AppHandle<R>,
        snapshot: Option<serde_json::Value>,
        expected: Option<serde_json::Value>,
        operation: Option<String>,
        deltas: Option<serde_json::Value>,
        request_id: Option<String>,
        account: Option<String>,
    ) -> Result<serde_json::Value, String> {
        if snapshot.is_some()
            || matches!(
                operation.as_deref(),
                Some("publish" | "owner" | "revokeOwner" | "storeFastToken")
            )
        {
            return Err(
                "Notification previews must be published under a native connection policy".into(),
            );
        }
        // Bounded like the snapshot it is compared with.
        if expected
            .as_ref()
            .is_some_and(|e| e.to_string().len() > 512 * 1024)
        {
            return Err("Notification snapshot too large".into());
        }
        if deltas
            .as_ref()
            .is_some_and(|d| d.to_string().len() > 256 * 1024)
        {
            return Err("Notification ledger delta too large".into());
        }
        app.state::<Push<R>>()
            .0
            .run_mobile_plugin_async::<serde_json::Value>(
                "setNotificationPreview",
                serde_json::json!({"snapshot": snapshot, "expected": expected, "operation": operation.unwrap_or_else(|| "revoke".into()), "deltas": deltas, "requestId": request_id, "account": account}),
            )
            .await
            .map_err(|e| e.to_string())
    }

    pub fn init<R: Runtime>() -> TauriPlugin<R> {
        Builder::new("push")
            .invoke_handler(tauri::generate_handler![
                register,
                take_pending_tap,
                set_sender_names,
                donate_conversation,
                remove_conversation_donations,
                set_notification_sound,
                set_notification_avatar,
                set_notification_preview,
                export_notification_diagnostic,
                set_badge,
                dismiss_notifications
            ])
            .setup(|app, api| {
                let handle = api.register_ios_plugin(init_plugin_push)?;
                // A bundled launch needs no call: the native side trusts only the bundle until told a server.
                // The origin cannot live in static plugin config, because the CLI rewrites only `devUrl` to the
                // device-reachable address; the web view is created after setup, so this lands before its first document.
                if tauri::is_dev() {
                    if let Some(origin) = app.config().build.dev_url.as_ref().map(|url| url.origin().ascii_serialization()) {
                        handle.run_mobile_plugin::<()>(
                            "configureOrigin",
                            serde_json::json!({ "developmentOrigin": origin }),
                        )?;
                    }
                }
                app.manage(Push(handle));
                Ok(())
            })
            .build()
    }
}

#[cfg(target_os = "ios")]
pub use platform::{init, preview_owner, revoke_preview_owner, store_preview_token, write_preview};
