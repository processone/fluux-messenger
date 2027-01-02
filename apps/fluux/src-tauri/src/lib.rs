//! Mobile host with the shared native XMPP proxy and mobile-safe plugins.
#![cfg(any(target_os = "ios", target_os = "android"))]

#[cfg(target_os = "ios")]
mod credentials;
#[cfg(target_os = "ios")]
mod download;
mod e2ee_store;
#[cfg(target_os = "ios")]
mod invoke_headers;
#[cfg(target_os = "ios")]
mod ios_keychain;
#[cfg(target_os = "ios")]
#[path = "ios/notification_previews.rs"]
mod ios_notification_previews;
#[cfg(target_os = "ios")]
mod keychain_refusal;
#[cfg(target_os = "ios")]
mod link_preview;
#[cfg(target_os = "ios")]
mod native_storage;
#[cfg(target_os = "ios")]
mod openpgp;
#[cfg(target_os = "ios")]
mod openpgp_backup;
#[cfg(target_os = "ios")]
mod openpgp_storage;
mod tls;
#[cfg(target_os = "ios")]
mod upload;
mod xmpp_proxy;

#[cfg(target_os = "android")]
mod android_app_view;
#[cfg(target_os = "android")]
mod android_credentials;
#[cfg(target_os = "android")]
mod android_omemo_keys;
#[cfg(target_os = "android")]
mod android_push;
#[cfg(target_os = "android")]
mod android_status_bar;

#[cfg(target_os = "android")]
struct KeyboardInsets<R: tauri::Runtime>(tauri::plugin::PluginHandle<R>);

// Android consumes the IME inset before the page sees a resize. New documents also need
// the native state when a still-visible keyboard causes no further inset change.
#[cfg(target_os = "android")]
fn keyboard_insets<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    use tauri::Manager;
    tauri::plugin::Builder::new("keyboard-insets")
        .setup(|app, api| {
            app.manage(KeyboardInsets(api.register_android_plugin(
                "com.processone.fluux.keyboard",
                "KeyboardInsetsPlugin",
            )?));
            Ok(())
        })
        .on_page_load(|webview, payload| {
            if payload.event() != tauri::webview::PageLoadEvent::Finished {
                return;
            }
            let handle = webview.state::<KeyboardInsets<R>>().0.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(error) = handle.run_mobile_plugin_async::<()>("refresh", ()).await {
                    tracing::warn!("Could not refresh keyboard insets: {error}");
                }
            });
        })
        .build()
}

/// Keys live in the app data directory, unlocked by a passphrase in the
/// keychain, as on desktop. The remembered account's key starts unlocking at
/// launch so the Argon2id cost overlaps the XMPP login.
#[cfg(target_os = "ios")]
fn setup_openpgp(app: &mut tauri::App) {
    use credentials::SecretStore;
    use std::sync::Arc;
    use tauri::Manager;

    let data_dir = match app.path().app_data_dir() {
        Ok(dir) => dir,
        Err(e) => {
            tracing::warn!("openpgp: could not resolve app data dir ({e}); persisted keys will not survive restart");
            std::env::temp_dir().join("fluux-openpgp-ephemeral")
        }
    };
    let state = Arc::new(openpgp::OpenpgpState::new(data_dir));
    app.manage(Arc::clone(&state));

    tauri::async_runtime::spawn_blocking(move || {
        if let Ok(Some(jid)) = ios_keychain::IosKeychain.get("last_user") {
            // The XEP-0373 trust-anchor UID, as `accountUserId` builds it in
            // `packages/openpgp-plugin/src/openpgpUserId.ts`.
            let user_id = format!("xmpp:{jid}");
            state.prewarm_if_persisted(jid, user_id, || Ok(()));
        }
    });
}

/// Keeps the localStorage keys the webview may lose in the app data
/// directory. Without a data directory the commands stay unmanaged and the
/// app keeps those keys in the webview.
#[cfg(target_os = "ios")]
fn setup_native_storage(app: &mut tauri::App) {
    use std::sync::Arc;
    use tauri::Manager;

    match app.path().app_data_dir() {
        Ok(dir) => {
            app.manage(Arc::new(native_storage::NativeStorage::open(
                dir.join(native_storage::FILE_NAME),
            )));
        }
        Err(e) => tracing::warn!("native storage: could not resolve app data dir ({e})"),
    }
}

#[tauri::mobile_entry_point]
pub fn run() {
    tls::init_crypto_provider();
    xmpp_proxy::set_dangerous_insecure_tls(false);
    let builder = tauri::Builder::default();
    #[cfg(target_os = "android")]
    let builder = builder
        .plugin(keyboard_insets())
        .plugin(android_push::init())
        .plugin(android_credentials::init())
        .plugin(android_omemo_keys::init())
        .plugin(android_status_bar::init());
    #[cfg(target_os = "ios")]
    let builder = builder
        .plugin(tauri_plugin_push::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_share_sheet::init())
        .plugin(tauri_plugin_background_task::init())
        .plugin(tauri_plugin_ios_feedback::init())
        .plugin(tauri_plugin_widgets::init())
        .setup(|app| {
            setup_native_storage(app);
            setup_openpgp(app);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            xmpp_proxy::commands::start_xmpp_proxy,
            xmpp_proxy::commands::get_xmpp_tls_status,
            xmpp_proxy::commands::get_xmpp_minimum_levels,
            xmpp_proxy::commands::get_trusted_certificate,
            xmpp_proxy::commands::requires_native_certificate_tls,
            xmpp_proxy::commands::get_certificate_review,
            xmpp_proxy::commands::trust_certificate,
            xmpp_proxy::commands::withdraw_certificate_review,
            xmpp_proxy::commands::forget_trusted_certificate,
            xmpp_proxy::commands::stop_xmpp_proxy,
            e2ee_store::commands::e2ee_store_account_key,
            e2ee_store::commands::e2ee_store_get,
            e2ee_store::commands::e2ee_store_put,
            e2ee_store::commands::e2ee_store_delete,
            e2ee_store::commands::e2ee_store_list,
            e2ee_store::commands::e2ee_omemo_availability,
            e2ee_store::commands::e2ee_store_erase_account,
            e2ee_store::commands::e2ee_omemo_opt_in,
            e2ee_store::commands::e2ee_omemo_set_opt_in,
            credentials::commands::save_credentials,
            credentials::commands::get_credentials,
            credentials::commands::record_credential_erase,
            credentials::commands::delete_credentials,
            credentials::commands::get_secret,
            credentials::commands::set_secret,
            credentials::commands::delete_secret,
            native_storage::commands::native_storage_load,
            native_storage::commands::native_storage_apply,
            openpgp::openpgp_ensure_key,
            openpgp::openpgp_prewarm,
            openpgp::openpgp_encrypt,
            openpgp::openpgp_decrypt,
            ios_notification_previews::ios_notification_preview_policy,
            ios_notification_previews::ios_notification_preview_publish,
            ios_notification_previews::ios_notification_preview_material,
            ios_notification_previews::ios_notification_preview_provision,
            ios_notification_previews::ios_notification_preview_store_token,
            ios_notification_previews::ios_notification_preview_invalidate,
            openpgp::openpgp_fingerprint,
            openpgp::openpgp_validate_cert,
            openpgp::openpgp_forget_account,
            openpgp::openpgp_has_persisted_key,
            openpgp::openpgp_keychain_retry_available,
            openpgp::openpgp_retry_keychain_access,
            openpgp::openpgp_backup_encrypt,
            openpgp::openpgp_backup_import,
            openpgp::openpgp_backup_import_all,
            openpgp::openpgp_backup_import_selected,
            openpgp::openpgp_rotate_encryption_subkey,
            upload::upload_file,
            upload::cancel_upload,
            download::download_file,
            link_preview::fetch_url_metadata
        ]);
    #[cfg(target_os = "android")]
    let builder = builder.invoke_handler(tauri::generate_handler![
        android_push::android_push_update,
        e2ee_store::commands::e2ee_store_account_key,
        e2ee_store::commands::e2ee_store_get,
        e2ee_store::commands::e2ee_store_put,
        e2ee_store::commands::e2ee_store_delete,
        e2ee_store::commands::e2ee_store_list,
        e2ee_store::commands::e2ee_omemo_availability,
        e2ee_store::commands::e2ee_store_erase_account,
        e2ee_store::commands::e2ee_omemo_opt_in,
        e2ee_store::commands::e2ee_omemo_set_opt_in,
        android_credentials::save_credentials,
        android_credentials::get_credentials,
        android_credentials::delete_credentials,
        android_status_bar::android_status_bar_theme,
        xmpp_proxy::commands::start_xmpp_proxy,
        xmpp_proxy::commands::get_xmpp_tls_status,
        xmpp_proxy::commands::get_xmpp_minimum_levels,
        xmpp_proxy::commands::get_trusted_certificate,
        xmpp_proxy::commands::requires_native_certificate_tls,
        xmpp_proxy::commands::get_certificate_review,
        xmpp_proxy::commands::trust_certificate,
        xmpp_proxy::commands::withdraw_certificate_review,
        xmpp_proxy::commands::forget_trusted_certificate,
        xmpp_proxy::commands::stop_xmpp_proxy
    ]);
    let app = builder
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_os::init())
        .plugin(tauri_plugin_share_inbox::init())
        .plugin(tauri_plugin_opener::init())
        .build(tauri::generate_context!())
        .expect("error while building the mobile application");
    #[cfg(target_os = "ios")]
    app.run(|_, _| {});
    #[cfg(target_os = "android")]
    {
        // When the last activity is destroyed, as when Back closes the root screen, tao's
        // Android `run` ends the process with `std::process::exit`. `exit` runs the process's
        // atexit handlers and static destructors while WebView and runtime threads keep
        // running; one destroys a mutex those threads still lock, and bionic aborts
        // ("FORTIFY: pthread_mutex_lock called on a destroyed mutex"). `run_return` still
        // delivers Tauri's exit event and cleanup; `_exit` then ends the process without the
        // destructors, as the system does when it reclaims a cached app. Return to `run` once
        // tao no longer calls `exit` there.
        let code = app.run_return(|_, _| {});
        // SAFETY: `_exit` has no preconditions; it only ends the process.
        unsafe { libc::_exit(code) }
    }
}
