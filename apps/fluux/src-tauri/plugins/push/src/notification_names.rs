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
    /// Grows with every write of one generation; the native side ignores one older than it already applied.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sequence: Option<u64>,
    /// Orders WebView lifetimes: a reload takes a higher one than the WebView it replaces.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    generation: Option<u64>,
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
    fn bridge_forwards_the_write_sequence_only_when_set() {
        let numbered: SenderNames = serde_json::from_value(serde_json::json!({
            "contacts": {}, "rooms": {}, "account": null, "sequence": 7, "generation": 3
        }))
        .unwrap();
        let forwarded = serde_json::to_value(numbered).unwrap();
        assert_eq!(forwarded["sequence"], serde_json::json!(7));
        assert_eq!(forwarded["generation"], serde_json::json!(3));
        let plain: SenderNames = serde_json::from_value(serde_json::json!({
            "contacts": {}, "rooms": {}, "account": null
        }))
        .unwrap();
        let plain = serde_json::to_value(plain).unwrap();
        assert!(plain.get("sequence").is_none() && plain.get("generation").is_none());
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
