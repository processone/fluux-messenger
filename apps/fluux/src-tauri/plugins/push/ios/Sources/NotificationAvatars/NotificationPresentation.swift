import Foundation
import UserNotifications
import Intents

struct SenderTitle {
    let title: String
    let subtitle: String?

    /// A room shows its name over the occupant's nick; a contact, its name. An
    /// unknown sender shows the local part of its JID.
    init(from: String, names: SharedNames) {
        let parts = from.split(separator: "/", maxSplits: 1).map(String.init)
        let bare = parts.first ?? from
        let resource = parts.count > 1 && !parts[1].isEmpty ? parts[1] : nil
        if let room = names.rooms[bare] {
            title = room
            subtitle = resource ?? ""
        } else if let contact = names.contacts[bare] {
            title = contact
            subtitle = nil
        } else {
            title = bare.split(separator: "@", maxSplits: 1).first.map(String.init) ?? bare
            subtitle = resource
        }
    }
}

/// Twin of `checkForMention` and `mentionsAll` in the SDK (`mentionDetection.ts`); only their tests
/// (the SDK vitest and the Swift `mentions-only` scenario) share `tests/fixtures/mention-detection.json`. A match here keeps the alert, so a difference
/// between the engines may only err toward matching.
enum RoomMention {
    /// Minimum nick length for a bare `nick ` at the start (UTF-16 units, as in JavaScript).
    static let bareNickMinLength = 5

    static func mentions(_ body: String, nick: String) -> Bool {
        guard !body.isEmpty else { return false }
        return mentionsNick(body, nick: nick) || mentionsAll(body)
    }

    /// JavaScript's `\s`, which differs from ICU's: it includes U+FEFF and leaves out U+0085.
    private static let space = "\\t\\n\\x0B\\f\\r \\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000\\uFEFF"

    static func mentionsNick(_ body: String, nick: String) -> Bool {
        guard !nick.isEmpty, !body.isEmpty else { return false }
        let escaped = NSRegularExpression.escapedPattern(for: nick)
        // `\z` is the end of input only, as JavaScript's `$` is.
        if matches("@\(escaped)(?=[\(space).,;:!?)\"'\\]|]|\\z)", in: body) { return true }
        if matches("^\(escaped)[,:]", in: body) { return true }
        return nick.utf16.count >= bareNickMinLength && matches("^\(escaped)[\(space)]", in: body)
    }

    /// `@all` not followed by an ASCII word character, which is JavaScript's `\b` after a letter. The successor is
    /// read case-sensitively: ICU would fold U+212A (Kelvin sign) to `k` and miss a mention the SDK finds.
    static func mentionsAll(_ body: String) -> Bool {
        guard let regex = try? NSRegularExpression(pattern: "@all", options: [.caseInsensitive]) else { return false }
        let text = body as NSString
        return regex.matches(in: body, range: NSRange(location: 0, length: text.length)).contains { match in
            let end = match.range.location + match.range.length
            guard end < text.length else { return true }
            let next = text.character(at: end)
            let isWord = (48...57).contains(next) || (65...90).contains(next) || (97...122).contains(next) || next == 95
            return !isWord
        }
    }

    private static func matches(_ pattern: String, in body: String) -> Bool {
        guard let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) else { return false }
        return regex.firstMatch(in: body, range: NSRange(body.startIndex..., in: body)) != nil
    }
}

/// Builds communication metadata without changing the APNs payload or conversation routing.
enum NotificationPresentation {
    static func belongsToSignedInAccount(_ content: UNNotificationContent, names: SharedNames) -> Bool {
        guard let account = names.account, bareJid(account) == account else { return false }
        guard let value = content.userInfo["to"] else { return true }
        guard let recipient = value as? String, let bare = bareJid(recipient) else { return false }
        return bare == account
    }

    /// Why a push is handed back empty. The entitlement turns empty content into no notification;
    /// without it the push shows anyway, so nothing here may depend on the drop succeeding.
    enum Drop: Equatable { case ownRoomMessage, otherAccount, signedOut, quietRoom, notMentioned }

    /// XMPP addresses are case-insensitive, so a `to` that differs from the mirrored account only in letter case
    /// is the same account and keeps today's alert.
    /// A drop needs a readable fact, never an absence: `SharedNames.load` returns an empty mirror for a
    /// missing or unreadable file too. `signedOut` comes from the explicit logout marker alone.
    static func drop(for content: UNNotificationContent, names: SharedNames, signedOut: Bool,
                     activity: @autoclosure () -> String = PreviewWords.localized.activity) -> Drop? {
        guard let account = names.account, bareJid(account) == account else {
            return names.account == nil && signedOut ? .signedOut : nil
        }
        if let value = content.userInfo["to"], let recipient = value as? String,
           let bare = bareJid(recipient), bare.lowercased() != account.lowercased() { return .otherAccount }
        guard belongsToSignedInAccount(content, names: names) else { return nil }
        if isOwnRoomMessage(content, names: names) { return .ownRoomMessage }
        if isQuietRoomMessage(content, names: names) { return .quietRoom }
        return isUnmentionedRoomMessage(content, names: names, activity: activity()) ? .notMentioned : nil
    }

    /// Bodies the gateway or app writes in place of a message's text. They say nothing about a mention.
    private static let genericBodies: Set<String> = ["New message", "New activity"]

    /// A readable push from a room at Mentions only whose text names neither the user's room nick (by the
    /// app's rule) nor everyone. The text is the whole push body, quoted lines included, so a doubtful case
    /// alerts. Anything this cannot judge answers false: encrypted, generic or blank text, an unknown own nick,
    /// a room the mirror does not list at Mentions only, and a room at All messages.
    /// `activity` is the generic wording the push would be shown with: the signed-in account's published wording,
    /// which can differ from the device language.
    static func isUnmentionedRoomMessage(_ content: UNNotificationContent, names: SharedNames,
                                         activity: @autoclosure () -> String = PreviewWords.localized.activity) -> Bool {
        guard let from = sender(of: content.userInfo, names: names), let bare = bareJid(from),
              names.rooms[bare] != nil, names.mentionsOnlyRooms.contains(bare), !names.quietRooms.contains(bare),
              let nick = names.roomParticipants[bare]?.ownNick, !nick.isEmpty else { return false }
        let text = NotificationContent.transportBody(content.body, encrypted: content.userInfo["encrypted"] as? Bool, activity: activity())
        guard text.transport == .preservedText,
              !genericBodies.union([PreviewWords.localized.activity]).contains(content.body.trimmingCharacters(in: .whitespacesAndNewlines)) else { return false }
        return !RoomMention.mentions(content.body, nick: nick)
    }

    /// The sender as `from`, with a known room's occupant nick taken from `muc_nick` when the
    /// gateway sends the room's bare address there. Without a usable `muc_nick`, `from` is kept
    /// as sent, so a full occupant JID still names its nick.
    static func sender(of userInfo: [AnyHashable: Any], names: SharedNames) -> String? {
        guard let from = userInfo["from"] as? String else { return nil }
        guard let bare = bareJid(from), names.rooms[bare] != nil,
              let nick = userInfo["muc_nick"] as? String, !nick.isEmpty else { return from }
        return bare + "/" + nick
    }

    /// A room sends each groupchat message back to every resource of its sender, so a message
    /// the user posts from another client can reach this device as a push.
    static func isOwnRoomMessage(_ content: UNNotificationContent, names: SharedNames) -> Bool {
        guard let from = sender(of: content.userInfo, names: names), let bare = bareJid(from), names.rooms[bare] != nil,
              let nick = from.split(separator: "/", maxSplits: 1).dropFirst().first.map(String.init),
              let participants = names.roomParticipants[bare] else { return false }
        return nick == participants.ownNick
    }

    /// A push from a room the user set to Off. Only a room the mirror also lists counts, so an Off entry left
    /// for a room the account no longer knows drops nothing.
    static func isQuietRoomMessage(_ content: UNNotificationContent, names: SharedNames) -> Bool {
        guard let from = sender(of: content.userInfo, names: names), let bare = bareJid(from) else { return false }
        return names.rooms[bare] != nil && names.quietRooms.contains(bare)
    }

    static func neutralContent() -> UNNotificationContent {
        let content = UNMutableNotificationContent()
        content.title = "Fluux"
        content.body = PreviewWords.localized.activity
        return content
    }

    /// The conversation a delivered notification belongs to: the `navTarget` the app
    /// gives its own notifications (the notification plugin keeps `extra` under
    /// `__EXTRA__`), or the bare JID a push comes from. A push whose `from` is not a
    /// JID with a local part belongs to none.
    static func conversation(of userInfo: [AnyHashable: Any]) -> String? {
        if let extra = userInfo["__EXTRA__"] as? [String: Any], let target = extra["navTarget"] as? String {
            return target.lowercased()
        }
        return (userInfo["from"] as? String).flatMap(bareJid)?.lowercased()
    }

    static func bareJid(_ from: String) -> String? {
        let bare = String(from.prefix { $0 != "/" })
        let parts = bare.split(separator: "@", omittingEmptySubsequences: false)
        guard parts.count == 2, parts.allSatisfy({ !$0.isEmpty }),
              bare.rangeOfCharacter(from: .whitespacesAndNewlines) == nil else { return nil }
        return bare
    }

    private static func avatarImage(for jid: String, names: SharedNames, root: URL?) -> INImage? {
        guard let url = NotificationMirror.imageURL(for: jid, names: names, root: root),
              let data = try? Data(contentsOf: url), NotificationMirror.thumbnail(data) != nil else { return nil }
        return INImage(imageData: data)
    }

    static func intent(from: String, body: String, names: SharedNames, root: URL? = NotificationMirror.root) -> INSendMessageIntent? {
        guard let bare = bareJid(from) else { return nil }
        let title = SenderTitle(from: from, names: names)
        let room = names.rooms[bare]
        let nick = from.split(separator: "/", maxSplits: 1).dropFirst().first.map(String.init)
        let image = avatarImage(for: bare, names: names, root: root)
        // A room image describes the conversation, never the occupant who sent the message.
        let senderName = room.map { nick ?? $0 } ?? title.title
        let sender = INPerson(personHandle: INPersonHandle(value: room == nil ? bare : from, type: .unknown),
                              nameComponents: nil, displayName: senderName,
                              image: room == nil ? image : nil, contactIdentifier: nil, customIdentifier: nil)
        let destination = names.account.flatMap { account -> String? in
            let destination = ConversationDestination(account: account, jid: bare, type: room == nil ? "chat" : "groupchat")
            return destination.belongs(to: names) ? destination.identifier : nil
        }
        var recipients: [INPerson]?
        if room != nil, let participants = names.roomParticipants[bare], let nick = nick,
           participants.nicks.contains(nick), participants.nicks.contains(participants.ownNick) {
            // Apple's incoming communication contract already represents the sender and current user.
            // Use the full last-known occupancy; an unknown sender leaves the existing fallback intact.
            recipients = participants.nicks.filter { $0 != nick && $0 != participants.ownNick }.map { recipient in
                INPerson(personHandle: INPersonHandle(value: bare + "/" + recipient, type: .unknown),
                         nameComponents: nil, displayName: recipient, image: nil,
                         contactIdentifier: nil, customIdentifier: nil)
            }
        }
        let intent = INSendMessageIntent(recipients: recipients, outgoingMessageType: .outgoingMessageText,
                                         content: body, speakableGroupName: room.map { INSpeakableString(spokenPhrase: $0) },
                                         conversationIdentifier: destination, serviceName: nil, sender: sender, attachments: nil)
        #if os(iOS)
        if room != nil, let image = image { intent.setImage(image, forParameterNamed: \.speakableGroupName) }
        #endif
        return intent
    }

    /// Incoming room alerts belong to the room, not an occupant. iOS renders that
    /// origin's name and image first; the nickname starts the message text instead
    /// of becoming a sender-first group heading. Outgoing group suggestions are separate.
    static func incomingIntent(from: String, body: String, names: SharedNames,
                               root: URL? = NotificationMirror.root) -> INSendMessageIntent? {
        guard let bare = bareJid(from) else { return nil }
        guard let room = names.rooms[bare] else { return intent(from: from, body: body, names: names, root: root) }
        let nick = SenderTitle(from: from, names: names).subtitle ?? ""
        let message = nick.isEmpty ? body : nick + "\n" + body
        let origin = INPerson(personHandle: INPersonHandle(value: bare, type: .unknown),
                              nameComponents: nil, displayName: room,
                              image: avatarImage(for: bare, names: names, root: root),
                              contactIdentifier: nil, customIdentifier: bare)
        let destination = names.account.flatMap { account -> String? in
            let destination = ConversationDestination(account: account, jid: bare, type: "groupchat")
            return destination.belongs(to: names) ? destination.identifier : nil
        }
        return INSendMessageIntent(recipients: nil, outgoingMessageType: .outgoingMessageText,
                                   content: message, speakableGroupName: nil, conversationIdentifier: destination,
                                   serviceName: nil, sender: origin, attachments: nil)
    }

    /// `classified` hears how the pushed body was handled. `badgeAdded` hears of a conversation a push
    /// adds to the badge: its bare JID, whether it is a room, and the badge's new count.
    static func content(for original: UNNotificationContent, names: SharedNames = SharedNames.load(),
                        activity: String = PreviewWords.localized.activity,
                        badge current: SharedBadge? = SharedBadge.load(),
                        badgeRoot: URL? = NotificationMirror.root,
                        classified: (NotificationContent.Transport) -> Void = { _ in },
                        badgeAdded: ((String, Bool, Int) -> Void)? = nil) -> UNNotificationContent {
        guard let content = original.mutableCopy() as? UNMutableNotificationContent else { return original }
        let handled = NotificationContent.transportBody(content.body, encrypted: content.userInfo["encrypted"] as? Bool,
                                                        activity: activity)
        content.body = handled.body
        classified(handled.transport)
        guard let from = sender(of: content.userInfo, names: names) else { return content }
        if content.threadIdentifier.isEmpty, let bare = bareJid(from) { content.threadIdentifier = bare }
        if let settings = NotificationSoundSettings.load(root: NotificationMirror.root), settings.account != nil, settings.account == names.account {
            let sound = settings.soundName(originalHasSound: content.sound != nil, owner: names.account)
            content.sound = sound.map { $0 == "default" ? .default : UNNotificationSound(named: UNNotificationSoundName(rawValue: $0)) }
        }
        let sender = SenderTitle(from: from, names: names)
        content.title = sender.title
        if let subtitle = sender.subtitle { content.subtitle = subtitle }
        if var badge = current {
            let change = badge.counting(adding: from, rooms: names.rooms, root: badgeRoot)
            content.badge = NSNumber(value: change.count)
            if change.added, let bare = bareJid(from) {
                badgeAdded?(bare, names.rooms[bare] != nil || badge.notifyAllRooms.contains(bare), badge.count)
            }
        }
        #if os(iOS)
        if #available(iOS 15.0, *), let intent = incomingIntent(from: from, body: content.body, names: names) {
            let interaction = INInteraction(intent: intent, response: nil)
            interaction.direction = .incoming
            if let id = intent.conversationIdentifier {
                interaction.groupIdentifier = id
                interaction.donate(completion: nil)
            }
            if let updated = try? content.updating(from: intent).mutableCopy() as? UNMutableNotificationContent {
                if let bare = bareJid(from), names.rooms[bare] != nil {
                    updated.body = intent.content ?? content.body
                    updated.subtitle = ""
                }
                // Preserve the server's grouping id and the app's badge across the system update.
                updated.threadIdentifier = content.threadIdentifier
                updated.badge = content.badge
                updated.sound = content.sound
                updated.userInfo = content.userInfo
                return updated
            }
        }
        #endif
        return content
    }
}
