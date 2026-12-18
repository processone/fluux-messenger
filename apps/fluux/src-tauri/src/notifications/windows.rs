//! Windows WinRT notifications with in-process activation routing.
//!
//! Local Fluux notifications are produced while the process is alive. The
//! callback therefore covers visible, minimized, and hidden-to-tray states
//! without requiring a Windows App SDK runtime or COM cold-start activator.

use crate::notifications::backend::NativeNotification;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use sha2::{Digest, Sha256};
use std::path::Path;
use tauri::AppHandle;
use tauri_winrt_notification::{IconCrop, Toast};
use windows::{
    core::{h, HSTRING},
    Data::Xml::Dom::XmlDocument,
    Foundation::TypedEventHandler,
    UI::Notifications::{ToastNotification, ToastNotificationManager},
};

pub fn setup(_app: &AppHandle) {}

fn application_id() -> HSTRING {
    HSTRING::from(
        super::APP_HANDLE
            .get()
            .map_or("net.processone.fluux", |app| {
                app.config().identifier.as_str()
            }),
    )
}

fn message_group(kind: &str, address: &str, account: Option<&str>) -> Option<HSTRING> {
    if !matches!(kind, "conversation" | "room") {
        return None;
    }
    let account = account?.split('/').next()?;
    let address = address.split('/').next()?;
    if account.is_empty() || address.is_empty() || account.contains('\0') || address.contains('\0')
    {
        return None;
    }
    let digest = Sha256::digest(format!("{account}\0{kind}\0{address}"));
    // Twelve bytes encode to sixteen characters, the older WinRT group limit.
    Some(HSTRING::from(URL_SAFE_NO_PAD.encode(&digest[..12])))
}

pub fn post(n: NativeNotification) -> Result<(), String> {
    let identifier = application_id().to_string_lossy();
    let target = n.target;
    let mut toast = Toast::new(&identifier)
        .title(&n.title)
        .text1(&n.body)
        .on_activated(move |_arguments| {
            super::activate_target(target.clone());
            Ok(())
        });

    if let Some(path) = n.avatar_path.as_deref() {
        toast = toast.icon(Path::new(path), IconCrop::Circular, "");
    }

    // A toast without an audio element plays the system default sound.
    if n.silent {
        toast = toast.sound(None);
    }

    toast.show().map_err(|e| e.to_string())?;
    #[cfg(feature = "windows-gui-test")]
    tracing::info!("Windows GUI test: native toast submitted");
    Ok(())
}

fn prepare_message(
    n: &NativeNotification,
    group: &HSTRING,
    tag: &str,
) -> windows::core::Result<ToastNotification> {
    let xml = XmlDocument::new()?;
    xml.LoadXml(h!("<toast><visual><binding template=\"ToastGeneric\"><text/><text/></binding></visual></toast>"))?;
    let binding = xml.SelectSingleNode(h!("/toast/visual/binding"))?;
    binding
        .SelectSingleNode(h!("text[1]"))?
        .SetInnerText(&HSTRING::from(&n.title))?;
    binding
        .SelectSingleNode(h!("text[2]"))?
        .SetInnerText(&HSTRING::from(&n.body))?;
    if let Some(path) = n.avatar_path.as_deref() {
        let image = xml.CreateElement(h!("image"))?;
        image.SetAttribute(h!("src"), &HSTRING::from(format!("file:///{path}")))?;
        image.SetAttribute(h!("alt"), h!(""))?;
        image.SetAttribute(h!("placement"), h!("appLogoOverride"))?;
        image.SetAttribute(h!("hint-crop"), h!("circle"))?;
        binding.AppendChild(&image)?;
    }
    if n.silent {
        let audio = xml.CreateElement(h!("audio"))?;
        audio.SetAttribute(h!("silent"), h!("true"))?;
        xml.DocumentElement()?.AppendChild(&audio)?;
    }
    let toast = ToastNotification::CreateToastNotification(&xml)?;
    toast.SetGroup(group)?;
    // Windows replaces a toast with the same tag and group, so each delivery needs its own tag.
    toast.SetTag(&HSTRING::from(tag))?;
    let target = n.target.clone();
    toast.Activated(&TypedEventHandler::new(move |_, _| {
        super::activate_target(target.clone());
        Ok(())
    }))?;
    Ok(toast)
}

pub fn post_message(n: NativeNotification, tag: Option<String>) -> Result<(), String> {
    let Some(group) = message_group(
        &n.target.nav_type,
        &n.target.nav_target,
        n.target.account_id.as_deref(),
    ) else {
        return post(n);
    };
    let tag = tag.unwrap_or_else(|| URL_SAFE_NO_PAD.encode(&uuid::Uuid::new_v4().as_bytes()[..12]));
    let toast = match prepare_message(&n, &group, &tag) {
        Ok(toast) => toast,
        Err(error) => {
            tracing::warn!(
                code = error.code().0,
                "Could not prepare grouped Windows toast"
            );
            // No Show has been attempted, so ungrouped delivery cannot duplicate the alert.
            return post(n);
        }
    };
    let result = ToastNotificationManager::CreateToastNotifierWithId(&application_id())
        .and_then(|notifier| notifier.Show(&toast));
    result.map_err(|error| {
        format!(
            "Windows message toast submission failed ({:#010x})",
            error.code().0 as u32
        )
    })?;
    #[cfg(feature = "windows-gui-test")]
    tracing::info!("Windows GUI test: native toast submitted");
    Ok(())
}

pub fn dismiss(
    nav_type: &str,
    nav_target: &str,
    account_id: Option<&str>,
    tags: Option<Vec<String>>,
) -> Result<(), String> {
    let Some(group) = message_group(nav_type, nav_target, account_id) else {
        return Ok(());
    };
    let app_id = application_id();
    ToastNotificationManager::History()
        .and_then(|history| match tags {
            None => history.RemoveGroupWithId(&group, &app_id),
            // An empty or failed selective request must never become group removal.
            Some(tags) => tags.into_iter().try_for_each(|tag| {
                history.RemoveGroupedTagWithId(&HSTRING::from(tag), &group, &app_id)
            }),
        })
        .map_err(|error| {
            tracing::warn!(
                code = error.code().0,
                "Could not remove Windows message toast history"
            );
            "Windows message toast dismissal failed".to_string()
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_message_group_is_stable_and_scoped_to_account_kind_and_bare_address() {
        // These are the first twelve SHA-256 bytes of the NUL-delimited input,
        // in URL-safe base64, as required by the Windows message grouping design.
        let account = Some("alex@example.org");
        let key = message_group("conversation", "morgan@example.org/phone", account).unwrap();
        assert_eq!(key.to_string_lossy(), "RvMmy9_byzNq1kcC");
        assert_eq!(
            message_group(
                "conversation",
                "morgan@example.org",
                Some("alex@example.org/laptop")
            ),
            Some(key.clone())
        );
        assert_ne!(
            message_group("room", "morgan@example.org", account),
            Some(key.clone())
        );
        assert_ne!(
            message_group("conversation", "taylor@example.org", account),
            Some(key.clone())
        );
        assert_ne!(
            message_group(
                "conversation",
                "morgan@example.org",
                Some("taylor@example.net")
            ),
            Some(key)
        );
        assert!(message_group("conversation", "morgan@example.org", None).is_none());
        assert!(message_group("room-invitation", "morgan@example.org", account).is_none());
    }
}
