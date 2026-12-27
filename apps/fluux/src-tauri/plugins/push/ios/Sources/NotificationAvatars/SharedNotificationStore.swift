import Foundation
import ImageIO

/// Metadata only; an entry carries its owner across saved shortcuts and account switches.
struct ShortcutConversation: Codable, Equatable {
    let id: String
    let name: String
    let kind: String
    let account: String

    var destination: ConversationDestination {
        ConversationDestination(account: account, jid: id, type: kind)
    }

    static func available(in names: SharedNames) -> [Self] {
        names.conversations.filter { $0.account == names.account && $0.destination.isValid }
    }

    static func resolve(identifiers: [String], in names: SharedNames) -> [Self] {
        let current = available(in: names)
        return identifiers.compactMap { identifier in
            if let entry = current.first(where: { $0.destination.identifier == identifier }) { return entry }
            // A saved shortcut must still open the app after logout or removal.
            // Only the live WebView session can authorize navigation to its target.
            return ConversationDestination.decode(identifier).map(Self.init)
        }
    }

    func url(scheme: String) -> URL? {
        guard destination.isValid else { return nil }
        var url = URLComponents()
        url.scheme = scheme
        url.host = "shortcut"
        url.queryItems = [URLQueryItem(name: "account", value: account),
                          URLQueryItem(name: "kind", value: kind), URLQueryItem(name: "id", value: id)]
        // URLSearchParams in the WebView treats a raw plus as a form-encoded space.
        url.percentEncodedQuery = url.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        return url.url
    }
}

extension ShortcutConversation {
    /// An entry known only by its destination, named by its address.
    init(_ destination: ConversationDestination) {
        self.init(id: destination.jid, name: destination.jid, kind: destination.type, account: destination.account)
    }
}

/// Last known room occupancy, using room-scoped handles rather than exposing members' real JIDs.
struct SharedRoomParticipants: Codable {
    let ownNick: String
    let nicks: [String]
}

/// Orders the app's names writes. Tauri runs each command in its own task, so a write can arrive after a
/// newer one. Each WebView lifetime has a generation that only grows, kept by the app across reloads; within
/// one, writes are numbered from 1. A higher generation replaces the current one and a lower one is refused,
/// whether or not it was seen before, so a delayed write of an older WebView can never override a newer one.
/// Nothing here depends on the clock. A write without numbers (an app that could not keep a generation, or an
/// older build) always applies, and from then on every numbered write of the generations seen so far is
/// refused, so a late snapshot of the view it replaces cannot undo it.
final class NamesWriteOrder {
    private var generation: UInt64 = 0
    private var latest: UInt64 = 0
    private var refusedThrough: UInt64 = 0

    func accepts(generation: UInt64?, sequence: UInt64?) -> Bool {
        guard let generation, let sequence else {
            refusedThrough = self.generation
            return true
        }
        guard generation > refusedThrough else { return false }
        if generation > self.generation {
            self.generation = generation
            latest = 0
        }
        guard generation == self.generation, sequence >= latest else { return false }
        latest = sequence
        return true
    }
}

/// App Group schema shared by the push plugin, notification extension and App Intents.
struct SharedNames: Codable {
    var contacts: [String: String] = [:]
    var rooms: [String: String] = [:]
    var avatars: [String: String] = [:]
    var roomParticipants: [String: SharedRoomParticipants] = [:]
    /// Rooms whose notification level is Off: the extension drops their pushes, so they are never shown or counted.
    var quietRooms: [String] = []
    /// Rooms whose notification level is Mentions only. A room missing from both lists is not known to be at
    /// that level, so its pushes keep alerting.
    var mentionsOnlyRooms: [String] = []
    var conversations: [ShortcutConversation] = []
    var account: String?
    /// Set by the names writer: changes with the account and is never derived from it.
    var publication: String?
    var preserveIfEmpty = false
    /// Input only, from an explicit logout. It is never stored in the names file: the extension reads
    /// `NotificationMirror.isSignedOut` instead, because an unreadable names file also loads as empty.
    var signedOut = false
    /// Input only: the app numbers its writes within one WebView lifetime (`generation`) so the plugin can ignore a stale one.
    var sequence: UInt64?
    var generation: UInt64?

    init(contacts: [String: String] = [:], rooms: [String: String] = [:],
         avatars: [String: String] = [:], account: String? = nil) {
        self.contacts = contacts
        self.rooms = rooms
        self.avatars = avatars
        self.account = account
    }

    enum CodingKeys: String, CodingKey { case contacts, rooms, avatars, roomParticipants, quietRooms, mentionsOnlyRooms, conversations, account, publication, preserveIfEmpty, signedOut, sequence, generation }

    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        conversations = try values.decodeIfPresent([ShortcutConversation].self, forKey: .conversations) ?? []
        contacts = try values.decodeIfPresent([String: String].self, forKey: .contacts) ?? [:]
        rooms = try values.decodeIfPresent([String: String].self, forKey: .rooms) ?? [:]
        avatars = try values.decodeIfPresent([String: String].self, forKey: .avatars) ?? [:]
        roomParticipants = try values.decodeIfPresent([String: SharedRoomParticipants].self, forKey: .roomParticipants) ?? [:]
        quietRooms = try values.decodeIfPresent([String].self, forKey: .quietRooms) ?? []
        mentionsOnlyRooms = try values.decodeIfPresent([String].self, forKey: .mentionsOnlyRooms) ?? []
        account = try values.decodeIfPresent(String.self, forKey: .account)
        publication = try values.decodeIfPresent(String.self, forKey: .publication)
        preserveIfEmpty = try values.decodeIfPresent(Bool.self, forKey: .preserveIfEmpty) ?? false
        signedOut = try values.decodeIfPresent(Bool.self, forKey: .signedOut) ?? false
        sequence = try values.decodeIfPresent(UInt64.self, forKey: .sequence)
        generation = try values.decodeIfPresent(UInt64.self, forKey: .generation)
    }

    func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(conversations, forKey: .conversations)
        try values.encode(contacts, forKey: .contacts)
        try values.encode(rooms, forKey: .rooms)
        try values.encode(avatars, forKey: .avatars)
        try values.encode(roomParticipants, forKey: .roomParticipants)
        try values.encode(quietRooms, forKey: .quietRooms)
        try values.encode(mentionsOnlyRooms, forKey: .mentionsOnlyRooms)
        try values.encodeIfPresent(account, forKey: .account)
        try values.encodeIfPresent(publication, forKey: .publication)
    }

    @available(macOS 14.0, *)
    static func load(root: URL? = NotificationMirror.root) -> SharedNames {
        guard let root = root,
              let data = try? Data(contentsOf: root.appendingPathComponent("NotificationNames.json")),
              let names = try? JSONDecoder().decode(Self.self, from: data) else { return Self() }
        return names
    }
}

struct NotificationAvatar: Decodable {
    let account: String
    let hash: String
    let data: String
}

/// A disposable mirror: the WebView's avatar cache owns the source images.
@available(macOS 14.0, *)
enum NotificationMirror {
    static let maxImageBytes = 64 * 1024
    static let maxSourceBytes = 2 * 1024 * 1024

    static var root: URL? {
        guard let group = Bundle.main.object(forInfoDictionaryKey: "FluuxShareGroup") as? String else { return nil }
        return FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)
    }

    static func validHash(_ hash: String) -> Bool {
        hash.count == 40 && hash.unicodeScalars.allSatisfy { (48...57).contains($0.value) || (97...102).contains($0.value) }
    }

    static func imageURL(for jid: String, names: SharedNames, root: URL? = root) -> URL? {
        guard let root = root, let hash = names.avatars[jid], validHash(hash) else { return nil }
        let url = root.appendingPathComponent("Avatars", isDirectory: true).appendingPathComponent(hash + ".jpg")
        guard let values = try? url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey]),
              values.isRegularFile == true, values.isSymbolicLink != true,
              let size = values.fileSize, size > 0, size <= maxImageBytes else { return nil }
        return url
    }

    private static let signedOutFile = "NotificationSignedOut"

    /// True only when an explicit logout wrote the marker, no sign-in has withdrawn it since, and it is readable.
    /// A missing or unreadable marker (before first unlock) is false, so the extension keeps its neutral alert.
    static func isSignedOut(root: URL?) -> Bool {
        guard let root = root, let data = try? Data(contentsOf: root.appendingPathComponent(signedOutFile)) else { return false }
        return data == Data("1".utf8)
    }

    /// A sign-in withdraws the marker. A later empty write without the flag, such as the connection
    /// watcher's wipe that follows a logout, leaves it: only an account can end a signed-out state.
    private static func updateSignedOut(_ input: SharedNames, root: URL) throws {
        let url = root.appendingPathComponent(signedOutFile)
        if input.account == nil {
            guard input.signedOut else { return }
            try Data("1".utf8).write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        } else if FileManager.default.fileExists(atPath: url.path) {
            try FileManager.default.removeItem(at: url)
        }
    }

    static func writeNames(_ input: SharedNames, root: URL) throws {
        // Before the names change owner: a sign-in must never leave the marker behind a live account.
        try updateSignedOut(input, root: root)
        let files = FileManager.default
        let directory = root.appendingPathComponent("Avatars", isDirectory: true)
        let old = SharedNames.load(root: root)
        // The diagnostic journal records and shares only while this file names the published publication.
        // Withdrawing it before an account change is best effort: if it survives a failed publication, the
        // extension can keep recording, and only the export's account check keeps that from being shared.
        // Empty for names an earlier build published, which keeps the journal it recorded for them.
        let publication = old.account == input.account ? old.publication ?? "" : UUID().uuidString
        let owner = root.appendingPathComponent("NotificationOwner")
        if old.account != input.account { try? files.removeItem(at: owner) }
        func confirm() {
            let data = Data(publication.utf8)
            guard (try? Data(contentsOf: owner)) != data else { return }
            try? data.write(to: owner, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        }
        if input.preserveIfEmpty, input.account != nil, old.account == input.account,
           input.contacts.isEmpty, input.rooms.isEmpty, input.avatars.isEmpty { return confirm() }
        var names = input
        names.preserveIfEmpty = false
        if names.account == nil {
            names = SharedNames()
        } else {
            names.conversations = input.conversations.filter {
                $0.account == input.account && $0.destination.isValid
            }
            names.avatars = input.avatars.filter { validHash($0.value) }
            names.quietRooms = input.quietRooms.filter { input.rooms[$0] != nil }
            names.mentionsOnlyRooms = input.mentionsOnlyRooms.filter { input.rooms[$0] != nil && !input.quietRooms.contains($0) }
            // A suspended connection has no live occupancy; retain the last snapshot for retained rooms.
            let previous = old.account == input.account ? old.roomParticipants : [:]
            names.roomParticipants = previous.merging(input.roomParticipants) { _, current in current }
                .filter { input.rooms[$0.key] != nil }
        }
        names.publication = publication
        if old.account != names.account || names.account == nil {
            try JSONEncoder().encode(SharedNames()).write(to: root.appendingPathComponent("NotificationNames.json"),
                                                        options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            if files.fileExists(atPath: directory.path) { try files.removeItem(at: directory) }
        }
        try JSONEncoder().encode(names).write(to: root.appendingPathComponent("NotificationNames.json"),
                                             options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        let retained = Set(names.avatars.values.map { $0 + ".jpg" })
        for url in (try? files.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? [] {
            // The names are already published; a leftover image is unreferenced, so a failed removal must not
            // make the write look like it failed.
            if !retained.contains(url.lastPathComponent) { try? files.removeItem(at: url) }
        }
        confirm()
    }

    @discardableResult
    static func writeAvatar(_ avatar: NotificationAvatar, root: URL) throws -> Bool {
        let names = SharedNames.load(root: root)
        guard names.account == avatar.account, validHash(avatar.hash), names.avatars.values.contains(avatar.hash),
              avatar.data.utf8.count <= (maxSourceBytes * 4 / 3 + 4),
              let data = Data(base64Encoded: avatar.data), data.count <= maxSourceBytes,
              let reduced = thumbnail(data) else { return false }
        let files = FileManager.default
        let directory = root.appendingPathComponent("Avatars", isDirectory: true)
        try files.createDirectory(at: directory, withIntermediateDirectories: true)
        #if os(iOS)
        try files.setAttributes([.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication], ofItemAtPath: directory.path)
        #endif
        try reduced.write(to: directory.appendingPathComponent(avatar.hash + ".jpg"),
                          options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        return true
    }

    static func thumbnail(_ data: Data) -> Data? {
        guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: 160,
                kCGImageSourceShouldCacheImmediately: true,
              ] as CFDictionary) else { return nil }
        let output = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(output, "public.jpeg" as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: 0.8] as CFDictionary)
        guard CGImageDestinationFinalize(destination), output.length <= maxImageBytes else { return nil }
        return output as Data
    }
}
