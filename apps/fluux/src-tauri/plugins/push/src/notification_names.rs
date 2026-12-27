#![cfg_attr(not(target_os = "ios"), allow(dead_code))]

/// Account-owned metadata forwarded to the notification service extension.
#[derive(serde::Serialize, serde::Deserialize)]
pub struct SenderNames {
    #[serde(default)]
    pub conversations: Vec<ShortcutConversation>,
    contacts: std::collections::HashMap<String, String>,
    rooms: std::collections::HashMap<String, String>,
    #[serde(default)]
    avatars: std::collections::HashMap<String, String>,
    #[serde(default, rename = "roomParticipants")]
    room_participants: std::collections::HashMap<String, RoomParticipants>,
    #[serde(default, rename = "quietRooms")]
    quiet_rooms: Vec<String>,
    #[serde(default, rename = "mentionsOnlyRooms")]
    mentions_only_rooms: Vec<String>,
    pub account: Option<String>,
    #[serde(default, rename = "preserveIfEmpty")]
    preserve_if_empty: bool,
    /// Set only by an explicit logout: the extension may then drop pushes instead of
    /// showing a neutral alert, which it cannot do for an empty mirror alone.
    #[serde(default, rename = "signedOut", skip_serializing_if = "std::ops::Not::not")]
    signed_out: bool,
    /// Identifies the page that sent the write. The native side refuses a write whose page is no longer the
    /// one that last sent a `claim`, so a command still in flight from a replaced page cannot land after the
    /// new page's revocation or logout.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    document: Option<String>,
    /// Makes this page the active one and changes no names.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    claim: bool,
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RoomParticipants {
    own_nick: String,
    nicks: Vec<String>,
}

#[derive(serde::Serialize, serde::Deserialize)]
pub struct ShortcutConversation {
    pub id: String,
    name: String,
    pub kind: String,
    pub account: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bridge_preserves_real_room_participants() {
        let input = serde_json::json!({
            "contacts": {}, "rooms": { "team@muc.example.com": "Team" },
            "account": "me@example.com",
            "roomParticipants": {
                "team@muc.example.com": { "ownNick": "Me", "nicks": ["Alice", "Bob", "Me"] }
            }
        });
        let names: SenderNames = serde_json::from_value(input.clone()).unwrap();
        let forwarded = serde_json::to_value(names).unwrap();
        assert_eq!(forwarded["roomParticipants"], input["roomParticipants"]);
    }

    #[test]
    fn bridge_preserves_quiet_rooms() {
        let names: SenderNames = serde_json::from_value(serde_json::json!({
            "contacts": {}, "rooms": { "team@muc.example.com": "Team" },
            "account": "me@example.com", "quietRooms": ["team@muc.example.com"]
        }))
        .unwrap();
        let forwarded = serde_json::to_value(names).unwrap();
        assert_eq!(forwarded["quietRooms"], serde_json::json!(["team@muc.example.com"]));
    }

    #[test]
    fn bridge_preserves_mentions_only_rooms() {
        let names: SenderNames = serde_json::from_value(serde_json::json!({
            "contacts": {}, "rooms": { "team@muc.example.com": "Team" },
            "account": "me@example.com", "mentionsOnlyRooms": ["team@muc.example.com"]
        }))
        .unwrap();
        let forwarded = serde_json::to_value(names).unwrap();
        assert_eq!(forwarded["mentionsOnlyRooms"], serde_json::json!(["team@muc.example.com"]));
    }

    #[test]
    fn bridge_forwards_the_page_identity_and_claim_only_when_set() {
        let claimed: SenderNames = serde_json::from_value(serde_json::json!({
            "contacts": {}, "rooms": {}, "account": null, "document": "page-1", "claim": true
        }))
        .unwrap();
        let forwarded = serde_json::to_value(claimed).unwrap();
        assert_eq!(forwarded["document"], serde_json::json!("page-1"));
        assert_eq!(forwarded["claim"], serde_json::json!(true));
        let plain: SenderNames = serde_json::from_value(serde_json::json!({
            "contacts": {}, "rooms": {}, "account": null
        }))
        .unwrap();
        let plain = serde_json::to_value(plain).unwrap();
        assert!(plain.get("document").is_none() && plain.get("claim").is_none());
    }

    #[test]
    fn bridge_forwards_the_explicit_logout_marker_only_when_set() {
        let signed_out: SenderNames = serde_json::from_value(serde_json::json!({
            "contacts": {}, "rooms": {}, "account": null, "signedOut": true
        }))
        .unwrap();
        assert_eq!(serde_json::to_value(signed_out).unwrap()["signedOut"], serde_json::json!(true));
        let plain: SenderNames = serde_json::from_value(serde_json::json!({
            "contacts": {}, "rooms": {}, "account": null
        }))
        .unwrap();
        assert!(serde_json::to_value(plain).unwrap().get("signedOut").is_none());
    }

    #[test]
    fn bridge_accepts_legacy_mirrors_and_logout() {
        for account in [Some("me@example.com"), None] {
            let names: SenderNames = serde_json::from_value(serde_json::json!({
                "contacts": {}, "rooms": {}, "account": account
            }))
            .unwrap();
            let forwarded = serde_json::to_value(names).unwrap();
            assert_eq!(forwarded["account"], serde_json::json!(account));
            assert_eq!(forwarded["roomParticipants"], serde_json::json!({}));
        }
    }
}
