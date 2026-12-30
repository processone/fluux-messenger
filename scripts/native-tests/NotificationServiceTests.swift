import Foundation
import SQLite3
import UserNotifications
import Intents
import CoreGraphics
import ImageIO
import UniformTypeIdentifiers
#if os(macOS)
import AppKit
import WebKit
#endif

@main struct CheckNotifications {
    static func check(from: Any? = nil, existing: String = "", expected: String) {
        let content = UNMutableNotificationContent()
        content.threadIdentifier = existing
        content.userInfo = ["to": "fixture@example.com"]
        if let from = from { content.userInfo["from"] = from }
        let request = UNNotificationRequest(identifier: "fixture", content: content, trigger: nil)
        var delivered = false
        let service = NotificationService()
        service.loadNames = { SharedNames(account: "fixture@example.com") }
        service.didReceive(request) { result in
            precondition(result.threadIdentifier == expected,
                         "Expected thread '\(expected)', got '\(result.threadIdentifier)'")
            delivered = true
        }
        precondition(delivered, "The extension must deliver the notification")
        precondition(request.content.threadIdentifier == existing, "The request must remain unchanged")
    }

    static func accountGuard() {
        let content = UNMutableNotificationContent()
        content.title = "Private sender"
        content.subtitle = "Private room"
        content.body = "Private message"
        content.sound = .default
        content.badge = 9
        content.threadIdentifier = "private-thread"
        content.userInfo = ["from": "alice@example.com", "to": "old@example.com"]
        for recipient: Any? in [nil, 42, "", "invalid", "old@example.com", "next@example.com/phone"] {
            content.userInfo["to"] = recipient
            let service = NotificationService()
            service.loadNames = { SharedNames(account: "next@example.com") }
            var delivered = false
            service.didReceive(UNNotificationRequest(identifier: "guard", content: content, trigger: nil)) { result in
                if recipient as? String == "old@example.com" {
                    precondition(result.title.isEmpty && result.body.isEmpty && result.subtitle.isEmpty
                                 && result.userInfo.isEmpty && result.sound == nil && result.badge == nil,
                                 "A push naming another account is dropped, not shown")
                } else if recipient == nil || recipient as? String == "next@example.com/phone" {
                    precondition(result.body == "Private message", "A matching account must retain its push")
                    precondition(result.threadIdentifier == "private-thread")
                    precondition(result.userInfo["from"] as? String == "alice@example.com")
                    precondition(result.sound != nil)
                } else {
                    precondition(result.title == "Fluux" && result.body != "Private message" && !result.body.isEmpty)
                    precondition(result.subtitle.isEmpty && result.userInfo.isEmpty && result.attachments.isEmpty)
                    precondition(result.sound == nil && result.badge == nil && result.threadIdentifier.isEmpty)
                }
                delivered = true
            }
            precondition(delivered)
        }
        content.userInfo["to"] = "old@example.com"
        let service = NotificationService()
        var reads = 0
        service.loadNames = {
            reads += 1
            return SharedNames(account: reads == 1 ? "old@example.com" : nil)
        }
        var delivered = false
        service.didReceive(UNNotificationRequest(identifier: "revoked-during-delivery", content: content, trigger: nil)) { result in
            precondition(result.body != "Private message", "Logout before handoff must revoke content")
            delivered = true
        }
        precondition(delivered)
    }

    static func stalledMirrorCleanup() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        try NotificationMirror.writeNames(SharedNames(contacts: ["alice@example.com": "Alice"], account: "old@example.com"), root: root)
        let entered = DispatchSemaphore(value: 0)
        ShareSuggestions.update(SharedNames(), root: root, deleteAll: { _ in entered.signal() }, delete: { _, _ in entered.signal() }) { _ in
            preconditionFailure("The fixture's system callback must remain stalled")
        }
        precondition(entered.wait(timeout: .now() + 2) == .success)
        precondition(SharedNames.load(root: root).account == nil, "Logout must revoke ownership before suggestion callbacks")
        let content = UNMutableNotificationContent()
        content.body = "Private message"
        content.userInfo = ["to": "old@example.com", "from": "alice@example.com"]
        let service = NotificationService()
        service.loadNames = { SharedNames.load(root: root) }
        service.didReceive(UNNotificationRequest(identifier: "stalled-cleanup", content: content, trigger: nil)) { result in
            precondition(result.body != "Private message")
        }
    }

    /// FLM-418 R8: the widget is told when the names change owner, and only then.
    static func widgetReloadOnAccountChange() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        func update(_ account: String?) {
            let done = DispatchSemaphore(value: 0)
            ShareSuggestions.update(SharedNames(account: account), root: root, deleteAll: { $0(nil) }, delete: { $1(nil) },
                                    accountChanged: { reloads += 1 }) { _ in done.signal() }
            precondition(done.wait(timeout: .now() + 5) == .success)
        }
        var reloads = 0
        update("me@example.com")
        precondition(reloads == 1, "Signing in reloads the widget")
        update("me@example.com")
        precondition(reloads == 1, "The same account leaves it alone")
        update(nil)
        precondition(reloads == 2, "Signing out reloads it")
    }

    /// An opted-in snapshot that does not cover the sender leaves the server's body alone.
    static func uncoveredBody() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let session: [String: Any] = ["account": "me@example.com", "epoch": "fixture", "revision": "", "activated": 0]
        let snapshot = try JSONSerialization.data(withJSONObject: [
            "account": "me@example.com", "opt_in": true, "peers": ["bob@example.com": []], "ledger": session])
        let content = UNMutableNotificationContent()
        content.body = "Plain message"
        content.userInfo = ["from": "alice@example.com/phone", "to": "me@example.com"]
        let service = NotificationService()
        service.loadNames = { SharedNames(account: "me@example.com") }
        service.readSnapshot = { snapshot }
        service.ledgerRoot = { root }
        var delivered = false
        service.didReceive(UNNotificationRequest(identifier: "uncovered", content: content, trigger: nil)) { result in
            precondition(result.body == "Plain message", "Got '\(result.body)'")
            delivered = true
        }
        precondition(delivered)
    }

    /// A push the server marks as unencrypted keeps its body without an archive fetch.
    static func serverPlaintext() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let session: [String: Any] = ["account": "me@example.com", "epoch": "fixture", "revision": "", "activated": 0]
        let snapshot = try JSONSerialization.data(withJSONObject: [
            "account": "me@example.com", "opt_in": true, "peers": ["alice@example.com": []], "ledger": session])
        let content = UNMutableNotificationContent()
        content.body = "Plain message"
        content.userInfo = ["from": "alice@example.com/phone", "to": "me@example.com", "encrypted": false]
        let service = NotificationService()
        service.loadNames = { SharedNames(account: "me@example.com") }
        service.readSnapshot = { snapshot }
        service.ledgerRoot = { root }
        var delivered = false
        service.didReceive(UNNotificationRequest(identifier: "server-plaintext", content: content, trigger: nil)) { result in
            precondition(result.body == "Plain message", "Got '\(result.body)'")
            delivered = true
        }
        precondition(delivered)
    }

    /// Intent: a push the extension skips records only its own decision in the diagnostic
    /// journal, never a trailing `noEngineResult`; an engine that ran without output still does.
    static func skipJournal() throws {
        let account = "me@example.com"
        let peer = "alice@example.com"
        let room = "team@muc.example.com"
        let names = SharedNames(contacts: [peer: "Alice"], rooms: [room: "Team"], account: account)
        var failures: [String] = []
        func run(_ name: String, expected: PreviewDecision, userInfo: [String: Any] = [:], allowed: Bool = true,
                 engine: Bool = false, setup: (URL, PreviewLedger) throws -> Data?) throws {
            let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
            try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
            defer { try? FileManager.default.removeItem(at: root) }
            let journal = try NotificationDiagnostic(root: root)
            try journal.activate()
            let snapshot = try setup(root, PreviewLedger(root: root))
            let original = UNMutableNotificationContent()
            original.body = "[OpenPGP-encrypted message]"
            let push: [String: Any] = ["from": peer + "/phone", "to": account]
            original.userInfo = push.merging(userInfo) { $1 }
            if original.userInfo["encrypted"] as? Bool == false { original.body = "Are we still on for lunch?" }
            if userInfo["from"] is NSNull { original.userInfo["from"] = nil }
            let service = NotificationService()
            service.loadNames = { names }
            service.readSnapshot = { snapshot }
            service.ledgerRoot = { root }
            service.previewsAllowed = { $0(allowed) }
            var fetches = 0
            service.runPreview = { _, _, _, _, complete in
                fetches += 1
                complete(nil)
                return {}
            }
            var delivered: [UNNotificationContent] = []
            service.didReceive(UNNotificationRequest(identifier: name, content: original, trigger: nil)) { delivered.append($0) }
            let entries = try JSONDecoder().decode([NotificationDiagnostic.Entry].self, from: journal.export())
            // Widget publication decisions share the journal and the correlation; this scenario owns the preview decisions.
            let decisions = entries.map(\.decision.rawValue).filter { !$0.hasPrefix("widget") }
            print("\(name): \(decisions.joined(separator: ", "))")
            let fallback = NotificationPresentation.content(for: original, names: names, activity: PreviewWords.localized.activity)
            if decisions != [PreviewDecision.received.rawValue, expected.rawValue] { failures.append("\(name) recorded \(decisions)") }
            if Set(entries.map(\.correlation)).count != 1 { failures.append("\(name) split across processing runs") }
            if delivered.count != 1 || delivered.first?.body != fallback.body || delivered.first?.title != fallback.title {
                failures.append("\(name) delivered \(delivered.map { "\($0.title) / \($0.body)" })")
            }
            if fetches != (engine ? 1 : 0) { failures.append("\(name) ran the preview engine \(fetches) times") }
        }
        func snapshotData(_ session: PreviewLedger.Session?, account snapshotAccount: String = "me@example.com",
                      peers: [String] = ["alice@example.com"]) throws -> Data {
            var values: [String: Any] = ["account": snapshotAccount, "opt_in": true, "peers": Dictionary(uniqueKeysWithValues: peers.map { ($0, [String]()) })]
            if let session { values["ledger"] = try JSONSerialization.jsonObject(with: JSONEncoder().encode(session)) }
            return try JSONSerialization.data(withJSONObject: values)
        }
        func activated(_ ledger: PreviewLedger, now: Date = Date()) throws -> PreviewLedger.Session {
            try ledger.capability(account: account, purge: false, now: now.timeIntervalSince1970)!
        }
        try run("room", expected: .groupChat, userInfo: ["from": room + "/Alice"]) { _, ledger in try snapshotData(activated(ledger)) }
        try run("not encrypted", expected: .notEncrypted, userInfo: ["encrypted": false]) { _, ledger in try snapshotData(activated(ledger)) }
        try run("no sender", expected: .noSender, userInfo: ["from": NSNull()]) { _, ledger in try snapshotData(activated(ledger)) }
        try run("previews off", expected: .previewsOff) { _, _ in nil }
        try run("sender not covered", expected: .senderNotCovered) { _, ledger in try snapshotData(activated(ledger), peers: ["bob@example.com"]) }
        try run("snapshot for another account", expected: .snapshotChanged) { _, ledger in
            try snapshotData(activated(ledger), account: "other@example.com")
        }
        try run("no session", expected: .noSession) { _, _ in try snapshotData(nil) }
        try run("ledger unavailable", expected: .ledgerUnavailable) { root, ledger in
            let data = try snapshotData(activated(ledger))
            // A store that is no longer a database cannot be opened by the extension.
            try Data("not a database".utf8).write(to: root.appendingPathComponent("NotificationLedger.sqlite"))
            return data
        }
        try run("previews hidden", expected: .previewsHidden, allowed: false) { _, ledger in try snapshotData(activated(ledger)) }
        try run("capability changed", expected: .capabilityChanged) { _, ledger in
            let data = try snapshotData(activated(ledger))
            // The app refreshed the capability after writing this snapshot.
            _ = try activated(ledger)
            return data
        }
        try run("window unavailable", expected: .windowUnavailable) { _, ledger in
            // A capability activated after the device clock's current time has no archive window yet.
            try snapshotData(activated(ledger, now: Date().addingTimeInterval(3600)))
        }
        try run("engine without result", expected: .noEngineResult, engine: true) { _, ledger in try snapshotData(activated(ledger)) }
        for failure in failures { print(failure) }
        fflush(stdout)
        precondition(failures.isEmpty, "skip journal")
        print("skip journal passed")
    }

    /// Intent (the approved diagnostic plan for "pushes still show as new activity"): the export says,
    /// beside the same skip decision, whether the alert kept the pushed text or showed the fallback and
    /// why, and carries nothing from the push itself.
    static func transportExport() throws {
        let account = "juliet@capulet.example"
        let peer = "romeo@montague.example"
        let room = "garden@muc.capulet.example"
        let names = SharedNames(contacts: [peer: "Romeo"], rooms: [room: "Orchard"], account: account)
        let published = ["activity": "Nouvelle activité", "reaction": "{{nickname}} a réagi {{text}}",
                         "edit": "{{nickname}} a modifié un message : {{text}}",
                         "retraction": "{{nickname}} a supprimé un message", "messages": "{{nickname}} : {{count}} nouveaux messages"]
        let allowedKeys: Set<String> = ["version", "time", "correlation", "decision", "durationMs", "transport"]
        let privateInput = ["juliet", "capulet", "romeo", "montague", "garden", "Orchard", "Mercutio", "balcony",
                            "OpenPGP", "This message", "Nouvelle", "New activity", "push-request-7f3a", "item-not-found"]
        enum Route { case room, uncovered, previewsOff, covered, found, plaintext, ownRoomMessage, otherAccount }
        var failures: [String] = []
        func run(_ route: Route, body: String, encrypted: Bool?, shows: String?, transport: String?) throws {
            let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
            try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
            defer { try? FileManager.default.removeItem(at: root) }
            let journal = try NotificationDiagnostic(root: root)
            try journal.activate()
            var snapshot: Data?
            if route != .previewsOff {
                let session = try PreviewLedger(root: root).capability(account: account, purge: false, now: Date().timeIntervalSince1970)!
                snapshot = try JSONSerialization.data(withJSONObject: [
                    "account": account, "opt_in": true, "words": published,
                    "peers": [route == .uncovered ? "tybalt@capulet.example" : peer: [String]()],
                    "ledger": try JSONSerialization.jsonObject(with: JSONEncoder().encode(session))])
            }
            let content = UNMutableNotificationContent()
            content.body = body
            var userInfo: [String: Any] = ["from": peer + "/balcony-phone", "to": account, "error": "item-not-found for juliet"]
            if route == .room { userInfo["from"] = room + "/Mercutio" }
            if route == .ownRoomMessage { userInfo["from"] = room + "/Juliet" }
            if route == .otherAccount { userInfo["to"] = "tybalt@capulet.example" }
            if let encrypted { userInfo["encrypted"] = encrypted }
            content.userInfo = userInfo
            var signedIn = names
            signedIn.roomParticipants = [room: SharedRoomParticipants(ownNick: "Juliet", nicks: ["Juliet", "Mercutio"])]
            let service = NotificationService()
            service.loadNames = { signedIn }
            service.readSnapshot = { snapshot }
            service.ledgerRoot = { root }
            service.previewsAllowed = { $0(true) }
            let archived = PreviewEvent(uid: "romeo-archive-1", id: "", kind: "newMessage", body: "The orchard walls are high",
                                        mutation: nil, target: nil, text: nil)
            service.runPreview = { _, _, _, _, complete in
                complete(route == .found ? PreviewResult(events: [archived], complete: true) : nil)
                return {}
            }
            var delivered: [String] = []
            service.didReceive(UNNotificationRequest(identifier: "push-request-7f3a", content: content, trigger: nil)) { delivered.append($0.body) }

            let data = try journal.export()
            let raw = try JSONSerialization.jsonObject(with: data) as! [[String: Any]]
            // Widget publication shares the journal; only preview decisions describe the alert.
            let preview = raw.filter { !($0["decision"] as! String).hasPrefix("widget") }
            let recorded = preview.map { "\($0["decision"]!):\($0["transport"] ?? "-")" }
            let decision: String
            switch route {
            case .room: decision = "groupChat"
            case .uncovered: decision = "senderNotCovered"
            case .previewsOff: decision = "previewsOff"
            case .covered: decision = "noEngineResult"
            case .found: decision = "preview"
            case .plaintext: decision = "notEncrypted"
            case .ownRoomMessage: decision = "droppedOwnRoomMessage"
            case .otherAccount: decision = "droppedOtherAccount"
            }
            let name = "\(route) \(transport ?? "unclassified")"
            print("\(name): shows \(delivered), exports \(recorded.joined(separator: ", "))")
            if let shows, delivered != [shows] { failures.append("\(name) showed \(delivered)") }
            if recorded != ["received:-", "\(decision):\(transport ?? "-")"] { failures.append("\(name) recorded \(recorded)") }
            if Set(preview.map { $0["correlation"] as! String }).count != 1 { failures.append("\(name) split across runs") }
            if raw.contains(where: { !Set($0.keys).isSubset(of: allowedKeys) }) { failures.append("\(name) exported an unknown field") }
            if raw.contains(where: { ($0["decision"] as! String).hasPrefix("widget") && $0["transport"] != nil }) {
                failures.append("\(name) classified a widget decision")
            }
            let text = String(data: data, encoding: .utf8)!
            for word in privateInput where text.localizedCaseInsensitiveContains(word) { failures.append("\(name) exported \(word)") }
        }
        for route in [Route.room, .uncovered, .previewsOff, .covered] {
            // Without a snapshot there is no published wording; the extension's own is the fallback.
            let activity = route == .previewsOff ? "New activity" : "Nouvelle activité"
            try run(route, body: "Meet me under the balcony", encrypted: true, shows: activity, transport: "encryptedFlag")
            try run(route, body: " \n ", encrypted: nil, shows: activity, transport: "blankBody")
            try run(route, body: "[OpenPGP-encrypted message]", encrypted: nil, shows: activity, transport: "legacyPlaceholder")
            try run(route, body: activity, encrypted: nil, shows: activity, transport: "preservedFallbackText")
            try run(route, body: "> Where art thou?\nUnder the balcony", encrypted: nil, shows: "Under the balcony", transport: "preservedText")
        }
        try run(.plaintext, body: "This message is encrypted", encrypted: false, shows: "This message is encrypted", transport: "preservedText")
        // The archive text replaces the alert body; the category still describes what the push carried.
        try run(.found, body: "Meet me under the balcony", encrypted: true, shows: "The orchard walls are high", transport: "encryptedFlag")
        try run(.found, body: "[OpenPGP-encrypted message]", encrypted: nil, shows: "The orchard walls are high", transport: "legacyPlaceholder")
        // Neither of these takes the transport step, so neither may claim a category.
        // A drop hands back empty content, whose body is empty.
        try run(.ownRoomMessage, body: "[OpenPGP-encrypted message]", encrypted: true, shows: "", transport: nil)
        try run(.otherAccount, body: "[OpenPGP-encrypted message]", encrypted: true, shows: "", transport: nil)
        for failure in failures { print(failure) }
        fflush(stdout)
        precondition(failures.isEmpty, "transport export")
        print("transport export passed")
    }

    /// Intent (the same plan): account isolation holds. The app switches accounts while the extension,
    /// another process, handles a push of the old account, while its journal writes fail, when the new
    /// names or their confirmation cannot be written, or when the app stops between the two; nothing
    /// about the old account may reach the share export afterwards.
    static func accountSwitchJournal() throws {
        let old = "juliet@capulet.example"
        let new = "nurse@capulet.example"
        var failures: [String] = []
        enum Switch { case pushBefore, pushDuring, locked, lockedFromEarlierBuild, lockedSignOut, unpublished, unpublishedSignOut, unpublishedLocked, stuck, stuckUnpublished, stuckLocked, interrupted }
        for kind in [Switch.pushBefore, .pushDuring, .locked, .lockedFromEarlierBuild, .lockedSignOut,
                     .unpublished, .unpublishedSignOut, .unpublishedLocked, .stuck, .stuckUnpublished, .stuckLocked, .interrupted] {
            // Each case starts with no publication remembered, as an app launch does.
            NotificationDiagnostic.confirmedAccount = nil
            let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
            try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
            defer { try? FileManager.default.removeItem(at: root) }
            let namesFile = root.appendingPathComponent("NotificationNames.json")
            if kind == .lockedFromEarlierBuild || kind == .interrupted {
                // An earlier build left a journal and names, and no confirmation of their owner.
                let journal = try NotificationDiagnostic(root: root)
                try journal.activate()
                try journal.append(.init(version: "0.19.0 (0.19.0)", time: Date().timeIntervalSince1970, correlation: UUID(),
                                         decision: .previewsOff, durationMs: nil), session: journal.session()!)
                try JSONSerialization.data(withJSONObject: ["account": old]).write(to: namesFile)
                // A cleanup that runs before that publication must leave the earlier history alone.
                try NotificationDiagnostic(root: root).activate()
                // The updated app's first publication for the same account keeps that history.
                var launch = SharedNames(account: old)
                launch.preserveIfEmpty = true
                try NotificationMirror.writeNames(launch, root: root)
                let kept = try JSONDecoder().decode([NotificationDiagnostic.Entry].self, from: NotificationDiagnostic(root: root).export())
                if kept.map(\.decision) != [.previewsOff] { failures.append("the update dropped the earlier journal: \(kept.map(\.decision))") }
            } else {
                try NotificationMirror.writeNames(SharedNames(account: old), root: root)
                try NotificationDiagnostic(root: root).activate()
            }
            func deliver(to account: String, loadNames: @escaping () -> SharedNames) {
                let content = UNMutableNotificationContent()
                content.body = "[OpenPGP-encrypted message]"
                content.userInfo = ["from": "romeo@montague.example/balcony-phone", "to": account]
                let service = NotificationService()
                service.loadNames = loadNames
                service.readSnapshot = { nil }
                service.ledgerRoot = { root }
                service.didReceive(UNNotificationRequest(identifier: "switch", content: content, trigger: nil)) { _ in }
            }
            let current = { SharedNames.load(root: root) }
            let next = kind == .lockedSignOut || kind == .unpublishedSignOut ? nil : new
            /// The app's own steps: publish the names, then follow the publication in the journal.
            func publish(_ names: SharedNames) {
                let changed = current().account != names.account || names.account == nil
                try? NotificationMirror.writeNames(names, root: root)
                NotificationDiagnostic.published(root: root, account: names.account, changed: changed)
            }
            func switchAccount(beforePublishing: () -> Void = {}) {
                beforePublishing()
                publish(SharedNames(account: next))
            }
            // Another connection holds the journal past its busy timeout: the app cannot clear it.
            func switchWhileLocked() {
                var locker: OpaquePointer?
                precondition(sqlite3_open_v2(NotificationDiagnostic.databaseURL(root: root).path, &locker, SQLITE_OPEN_READWRITE, nil) == SQLITE_OK)
                precondition(sqlite3_exec(locker, "BEGIN IMMEDIATE", nil, nil, nil) == SQLITE_OK)
                switchAccount()
                sqlite3_close(locker)
            }
            let confirmation = root.appendingPathComponent("NotificationOwner")
            /// The filesystem refuses to replace or remove the file: names keep the old account,
            /// a confirmation stays as it was.
            func setImmutable(_ value: Bool, _ files: [URL]) throws {
                for file in files { try FileManager.default.setAttributes([.immutable: value], ofItemAtPath: file.path) }
            }
            /// Simulates a relaunch in this process: no publication remembered, then the launch cleanup.
            func relaunch() {
                NotificationDiagnostic.confirmedAccount = nil
                NotificationDiagnostic.clean(root: root)
            }
            /// Everything the journal holds under the session the files still confirm, shared or not.
            func journalHolds() throws -> Int {
                try JSONDecoder().decode([NotificationDiagnostic.Entry].self, from: NotificationDiagnostic(root: root).export()).count
            }
            switch kind {
            case .pushBefore:
                var switched = false
                deliver(to: old) {
                    let names = current()
                    if !switched { switched = true; switchAccount() }
                    return names
                }
            case .pushDuring:
                switchAccount { deliver(to: old, loadNames: current) }
            case .locked, .lockedFromEarlierBuild, .lockedSignOut:
                deliver(to: old, loadNames: current)
                switchWhileLocked()
            case .unpublished, .unpublishedSignOut, .unpublishedLocked:
                deliver(to: old, loadNames: current)
                try setImmutable(true, [namesFile])
                if kind == .unpublishedLocked { switchWhileLocked() } else { switchAccount() }
                precondition(current().account == old, "The old names must still be published")
                relaunch()
                // The extension still sees the old owner and keeps receiving that account's pushes.
                deliver(to: old, loadNames: current)
                // The withdrawn confirmation closes the journal to the extension too, cleared or not.
                let held = try journalHolds()
                if held != 0 { failures.append("\(kind): the extension still records under the old confirmation: \(held) entries") }
            case .stuck:
                deliver(to: old, loadNames: current)
                try setImmutable(true, [confirmation])
                switchAccount()
                precondition(current().account == new, "The new names must be published")
                deliver(to: old, loadNames: current)
            case .stuckUnpublished, .stuckLocked:
                // Neither the confirmation nor the names can change, so the files keep confirming the old owner.
                deliver(to: old, loadNames: current)
                try setImmutable(true, [confirmation, namesFile])
                if kind == .stuckLocked { switchWhileLocked() } else { switchAccount() }
                precondition(current().account == old, "The old names must still be published")
                relaunch()
                deliver(to: old, loadNames: current)
                // With a locked journal the old session survives on disk; only the share path is closed to it.
                let held = try journalHolds()
                if kind == .stuckUnpublished, held != 0 { failures.append("\(kind): the relaunched app reopened the old journal with \(held) entries") }
            case .interrupted:
                // The app stops once the new names are written, before it confirms them or resets the journal.
                try NotificationMirror.writeNames(SharedNames(account: new), root: root)
                try FileManager.default.removeItem(at: confirmation)
                var relaunch = SharedNames(account: new)
                relaunch.preserveIfEmpty = true
                publish(relaunch)
            }
            /// What the share sheet would hand out, without the group of current observations it adds.
            func shared(asking account: String? = next ?? old) throws -> [String] {
                let data = try WidgetDiagnostic.export(root: root, account: account, publisher: nil, badgeWrites: .init())
                return try JSONDecoder().decode([NotificationDiagnostic.Entry].self, from: data)
                    .filter { !$0.decision.rawValue.hasPrefix("widgetSnapshot") }
                    .map { "\($0.decision.rawValue):\($0.transport?.rawValue ?? "-")" }
            }
            let atOnce = try shared()
            // The app's periodic cleanup, which opens a session again once the account is confirmed.
            NotificationDiagnostic.clean(root: root)
            if [.unpublished, .unpublishedSignOut, .unpublishedLocked].contains(kind) {
                deliver(to: old, loadNames: current)
            }
            let afterCleanup = try shared()
            if kind == .unpublishedSignOut { try setImmutable(false, [namesFile]) }
            print("\(kind): the share export holds \(atOnce), after cleanup \(afterCleanup)")
            if !atOnce.isEmpty || !afterCleanup.isEmpty { failures.append("\(kind): the share export holds \(atOnce + afterCleanup)") }
            if let next {
                if [.unpublished, .unpublishedLocked, .stuck, .stuckUnpublished, .stuckLocked].contains(kind) {
                    // Storage recovers, and the app publishes the account again.
                    if kind != .stuck { try setImmutable(false, [namesFile]) }
                    if [.stuck, .stuckUnpublished, .stuckLocked].contains(kind) { try setImmutable(false, [confirmation]) }
                    publish(SharedNames(account: next))
                }
                deliver(to: next, loadNames: current)
                let recorded = try shared().filter { !$0.hasPrefix("widget") }
                if recorded != ["received:-", "previewsOff:legacyPlaceholder"] { failures.append("\(kind): the new account recorded \(recorded)") }
                // A sign-out that timed out leaves one account published while another one asks.
                let others = try shared(asking: old) + shared(asking: nil)
                if !others.isEmpty { failures.append("\(kind): the app shared \(others) with another account") }
                relaunch()
                let unconfirmed = try shared()
                publish(SharedNames(account: next))
                let confirmed = try shared().filter { !$0.hasPrefix("widget") }
                if !unconfirmed.isEmpty || confirmed != recorded {
                    failures.append("\(kind): after a relaunch the app shared \(unconfirmed), then \(confirmed)")
                }
            }
        }
        for failure in failures { print(failure) }
        fflush(stdout)
        precondition(failures.isEmpty, "account switch journal")
        print("account switch journal passed")
    }

    static func fixtureImage() -> Data {
        // The mirror/image contracts use real project bytes, shared with the iOS fixture.
        let project = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
        return try! Data(contentsOf: project.appendingPathComponent("assets/readme/fluux-logo.png"))
    }

    static func mirror() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let hash = String(repeating: "a", count: 40)
        let jid = "alice@example.com"
        var names = SharedNames(contacts: [jid: "Alice"], avatars: [jid: hash], account: "fixture@example.com")
        try NotificationMirror.writeNames(names, root: root)
        precondition(NotificationMirror.imageURL(for: jid, names: names, root: root) == nil)
        let payload = "{\"account\":\"fixture@example.com\",\"hash\":\"\(hash)\",\"data\":\"\(fixtureImage().base64EncodedString())\"}"
        let avatar = try JSONDecoder().decode(NotificationAvatar.self, from: Data(payload.utf8))
        try NotificationMirror.writeAvatar(avatar, root: root)
        let url = NotificationMirror.imageURL(for: jid, names: names, root: root)!
        let source = CGImageSourceCreateWithURL(url as CFURL, nil)!
        let image = CGImageSourceCreateImageAtIndex(source, 0, nil)!
        precondition(max(image.width, image.height) == 160)
        #if os(iOS)
        let protection = try FileManager.default.attributesOfItem(atPath: url.path)[.protectionKey] as? FileProtectionType
        precondition(protection == .completeUntilFirstUserAuthentication)
        #endif
        let intent = NotificationPresentation.intent(from: jid, body: "Fixture", names: names, root: root)!
        precondition(intent.sender?.image != nil)
        let saved = try Data(contentsOf: url)
        try Data("invalid image".utf8).write(to: url)
        precondition(NotificationPresentation.intent(from: jid, body: "Fixture", names: names, root: root)?.sender?.image == nil)
        try saved.write(to: url)
        let roomJid = "team@conference.example.com"
        names.rooms[roomJid] = "Team"
        names.avatars[roomJid] = hash
        let room = NotificationPresentation.intent(from: roomJid + "/Alice", body: "Fixture", names: names, root: root)!
        precondition(room.sender?.image == nil)
        #if os(iOS)
        precondition(room.image(forParameterNamed: \.speakableGroupName) != nil)
        #endif
        try NotificationMirror.writeNames(names, root: root)
        var launch = SharedNames(account: names.account)
        launch.preserveIfEmpty = true
        try NotificationMirror.writeNames(launch, root: root)
        precondition(SharedNames.load(root: root).contacts[jid] == "Alice")
        precondition(SharedNames.load(root: root).rooms[roomJid] == "Team")
        precondition(SharedNames.load(root: root).avatars == names.avatars)
        precondition(FileManager.default.fileExists(atPath: url.path))
        try NotificationMirror.writeNames(SharedNames(account: names.account), root: root)
        let empty = SharedNames.load(root: root)
        precondition(empty.contacts.isEmpty && empty.rooms.isEmpty && empty.avatars.isEmpty)
        precondition(!FileManager.default.fileExists(atPath: url.path))
        let staleWrite = try NotificationMirror.writeAvatar(avatar, root: root)
        precondition(!staleWrite)
        try NotificationMirror.writeNames(names, root: root)
        try NotificationMirror.writeAvatar(avatar, root: root)
        names.avatars.removeAll()
        try NotificationMirror.writeNames(names, root: root)
        precondition(!FileManager.default.fileExists(atPath: url.path))
        names.avatars[jid] = hash
        try NotificationMirror.writeNames(names, root: root)
        try NotificationMirror.writeAvatar(avatar, root: root)
        names.account = "other@example.com"
        try NotificationMirror.writeNames(names, root: root)
        precondition(!FileManager.default.fileExists(atPath: url.path))
        try NotificationMirror.writeAvatar(avatar, root: root)
        precondition(!FileManager.default.fileExists(atPath: url.path), "An old account must not repopulate the mirror")
        try NotificationMirror.writeNames(SharedNames(), root: root)
        precondition(SharedNames.load(root: root).avatars.isEmpty)
        let legacy = try JSONDecoder().decode(SharedNames.self, from: Data("{\"contacts\":{},\"rooms\":{}}".utf8))
        precondition(legacy.avatars.isEmpty)
        precondition(!NotificationMirror.validHash("../secret"))
        precondition(NotificationMirror.thumbnail(Data("invalid".utf8)) == nil)
        let many = Dictionary(uniqueKeysWithValues: (0...200).map {
            ("contact\($0)@example.com", String(format: "%040x", $0))
        })
        try NotificationMirror.writeNames(SharedNames(avatars: many, account: "bounds@example.com"), root: root)
        precondition(SharedNames.load(root: root).avatars.count == many.count)
        try NotificationMirror.writeNames(SharedNames(), root: root)
        precondition(!FileManager.default.fileExists(atPath: root.appendingPathComponent("Avatars").path))
    }

    static func conversations() {
        precondition(NotificationPresentation.conversation(of: ["__EXTRA__": ["navTarget": "Alice@Example.com"]]) == "alice@example.com")
        precondition(NotificationPresentation.conversation(of: ["from": "Alice@Example.com/phone"]) == "alice@example.com")
        precondition(NotificationPresentation.conversation(of: ["from": "team@conference.example.com/Bob"]) == "team@conference.example.com")
        for userInfo: [AnyHashable: Any] in [[:], ["from": "example.com"], ["from": ""], ["from": 42], ["to": "me@example.com"]] {
            precondition(NotificationPresentation.conversation(of: userInfo) == nil, "\(userInfo)")
        }
    }

    static func intents() {
        let names = SharedNames(contacts: ["alice@example.com": "Alice"], rooms: ["team@muc.example.com": "Team"], account: "me@example.com")
        let direct = NotificationPresentation.intent(from: "alice@example.com/phone", body: "Fixture", names: names)!
        precondition(direct.sender?.displayName == "Alice")
        precondition(direct.sender?.personHandle?.value == "alice@example.com")
        precondition(direct.sender?.image == nil)
        precondition(direct.speakableGroupName == nil)
        precondition(direct.recipients == nil && direct.donationMetadata == nil)
        precondition(ConversationDestination.decode(direct.conversationIdentifier) == ConversationDestination(account: "me@example.com", jid: "alice@example.com", type: "chat"))
        let room = NotificationPresentation.intent(from: "team@muc.example.com/Alice", body: "Fixture", names: names)!
        precondition(room.sender?.displayName == "Alice")
        precondition(room.sender?.personHandle?.value == "team@muc.example.com/Alice")
        precondition(room.speakableGroupName?.spokenPhrase == "Team")
        precondition(ConversationDestination.decode(room.conversationIdentifier) == ConversationDestination(account: "me@example.com", jid: "team@muc.example.com", type: "groupchat"))
        precondition(NotificationPresentation.intent(from: "unknown@example.com", body: "Fixture", names: names)?.conversationIdentifier == nil)
        precondition(NotificationPresentation.intent(from: "invalid", body: "Fixture", names: names) == nil)
    }

    /// Captain's report: tapping the Siri suggestion "Envoyer un message à Babette"
    /// opened the app on its current screen instead of Babette's conversation.
    static func suggestionLaunch() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let names = SharedNames(contacts: ["babette@example.com": "Babette"], rooms: ["team@muc.example.com": "Team"], account: "me+work@example.com")
        for destination in [ConversationDestination(account: "me+work@example.com", jid: "babette@example.com", type: "chat"),
                            ConversationDestination(account: "me+work@example.com", jid: "team@muc.example.com", type: "groupchat")] {
            let donated = INInteraction(intent: ShareSuggestions.intent(for: destination, names: names, root: root)!, response: nil)
            // iOS keeps the donation archived and hands a decoded copy back with the tap.
            let archive = try NSKeyedArchiver.archivedData(withRootObject: donated, requiringSecureCoding: true)
            let tapped = try NSKeyedUnarchiver.unarchivedObject(ofClass: INInteraction.self, from: archive)!
            let opened = ShareSuggestions.destination(of: tapped.intent)
            precondition(opened == destination, "A tapped suggestion must name its own conversation")
            let link = URLComponents(url: ShortcutConversation(opened!).url(scheme: "net.processone.fluux")!, resolvingAgainstBaseURL: false)!
            precondition(link.scheme == "net.processone.fluux" && link.host == "shortcut")
            precondition(Set(link.queryItems!) == [URLQueryItem(name: "account", value: destination.account),
                                                   URLQueryItem(name: "kind", value: destination.type),
                                                   URLQueryItem(name: "id", value: destination.jid)])
        }
        precondition(ShareSuggestions.intent(for: ConversationDestination(account: "other@example.com", jid: "babette@example.com", type: "chat"), names: names, root: root) == nil,
                     "Only the signed-in account's conversations are suggested")
        let other = INSendMessageIntent(recipients: nil, outgoingMessageType: .outgoingMessageText, content: nil, speakableGroupName: nil,
                                        conversationIdentifier: "babette@example.com", serviceName: nil, sender: nil, attachments: nil)
        precondition(ShareSuggestions.destination(of: other) == nil, "A conversation id Fluux did not donate opens nothing")
        precondition(ShareSuggestions.destination(of: INIntent()) == nil, "Only a message suggestion names a conversation")
        precondition(ShareSuggestions.destination(of: nil) == nil)
    }

    static func roomParticipants() throws {
        let json = #"{"account":"me@example.com","rooms":{"team@muc.example.com":"Team"},"roomParticipants":{"team@muc.example.com":{"ownNick":"Me","nicks":["Alice","Bob","Me"]}}}"#
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let jid = "team@muc.example.com"
        let from = jid + "/Alice"
        let hash = String(repeating: "c", count: 40)
        var input = try JSONDecoder().decode(SharedNames.self, from: Data(json.utf8))
        input.avatars[jid] = hash
        try NotificationMirror.writeNames(input, root: root)
        let names = SharedNames.load(root: root)
        precondition(NotificationPresentation.bareJid(from) == jid && names.rooms[jid] == "Team" && names.avatars[jid] == hash)
        let missing = NotificationPresentation.intent(from: from, body: "Fixture", names: names, root: root)!
        precondition(missing.sender?.image == nil && missing.speakableGroupName?.spokenPhrase == "Team")
        #if os(iOS)
        precondition(missing.image(forParameterNamed: \.speakableGroupName) == nil)
        #endif
        let payload = "{\"account\":\"me@example.com\",\"hash\":\"\(hash)\",\"data\":\"\(fixtureImage().base64EncodedString())\"}"
        let avatar = try JSONDecoder().decode(NotificationAvatar.self, from: Data(payload.utf8))
        let written = try NotificationMirror.writeAvatar(avatar, root: root)
        precondition(written)
        let url = NotificationMirror.imageURL(for: jid, names: names, root: root)!
        let saved = try Data(contentsOf: url)
        precondition(NotificationMirror.thumbnail(saved) != nil)
        let room = NotificationPresentation.intent(from: from, body: "Fixture", names: names, root: root)!
        precondition(room.recipients?.map { $0.personHandle!.value! } == ["team@muc.example.com/Bob"],
                     "A group intent must carry the other real recipients; sender and current user are implicit")
        precondition(room.recipients?.first?.displayName == "Bob")
        precondition(room.sender?.personHandle?.value == "team@muc.example.com/Alice")
        precondition(room.speakableGroupName?.spokenPhrase == "Team")
        precondition(room.sender?.image == nil)
        #if os(iOS)
        precondition(room.image(forParameterNamed: \.speakableGroupName) != nil)
        #endif
        try Data("corrupt".utf8).write(to: url)
        let corrupt = NotificationPresentation.intent(from: from, body: "Fixture", names: names, root: root)!
        precondition(corrupt.sender?.image == nil && corrupt.recipients?.count == 1)
        #if os(iOS)
        precondition(corrupt.image(forParameterNamed: \.speakableGroupName) == nil)
        #endif
        let unknown = NotificationPresentation.intent(from: "team@muc.example.com/Newcomer", body: "Fixture", names: names, root: root)!
        precondition(unknown.recipients == nil, "An unknown sender must not turn a partial snapshot into a full recipient list")
        let legacy = try JSONDecoder().decode(SharedNames.self, from: Data(#"{"rooms":{"team@muc.example.com":"Team"},"account":"me@example.com"}"#.utf8))
        precondition(legacy.roomParticipants.isEmpty)
        precondition(NotificationPresentation.intent(from: from, body: "Fixture", names: legacy, root: root)?.recipients == nil)
        try NotificationMirror.writeNames(legacy, root: root)
        precondition(SharedNames.load(root: root).roomParticipants[jid]?.nicks == ["Alice", "Bob", "Me"], "Suspension preserves last-known occupancy")
        var updated = input
        updated.roomParticipants[jid] = SharedRoomParticipants(ownNick: "Me", nicks: ["Alice", "Me"])
        try NotificationMirror.writeNames(updated, root: root)
        precondition(SharedNames.load(root: root).roomParticipants[jid]?.nicks == ["Alice", "Me"])
        precondition(NotificationPresentation.intent(from: from, body: "Fixture", names: SharedNames.load(root: root), root: root)?.recipients?.isEmpty == true,
                     "A two-person room must not invent an additional recipient")
        try NotificationMirror.writeNames(SharedNames(account: names.account), root: root)
        precondition(SharedNames.load(root: root).roomParticipants.isEmpty, "Removing a room removes its participants")
        try NotificationMirror.writeNames(input, root: root)
        var other = legacy
        other.account = "other@example.com"
        try NotificationMirror.writeNames(other, root: root)
        precondition(SharedNames.load(root: root).roomParticipants.isEmpty, "Account switches must not retain participants")
        try NotificationMirror.writeNames(input, root: root)
        try NotificationMirror.writeNames(SharedNames(), root: root)
        precondition(SharedNames.load(root: root).roomParticipants.isEmpty, "Logout wipes participants")
    }

    /// push_gate sends the room's bare address in `from` and the occupant's nick in `muc_nick`.
    static func mucNick() {
        let room = "team@muc.example.com"
        let json = #"{"account":"me@example.com","contacts":{"alice@example.com":"Alice"},"rooms":{"team@muc.example.com":"Team"},"roomParticipants":{"team@muc.example.com":{"ownNick":"Me","nicks":["Alice","Bob","Me"]}}}"#
        let names = try! JSONDecoder().decode(SharedNames.self, from: Data(json.utf8))
        func deliver(_ from: String, _ extra: [String: Any], body: String = "Hello") -> UNNotificationContent {
            let content = UNMutableNotificationContent()
            content.body = body
            content.userInfo = ["from": from, "to": "me@example.com"].merging(extra) { $1 }
            var output: UNNotificationContent?
            let service = NotificationService()
            service.loadNames = { names }
            service.readSnapshot = { nil }
            service.ledgerRoot = { nil }
            service.didReceive(UNNotificationRequest(identifier: "muc-nick", content: content, trigger: nil)) { output = $0 }
            return output!
        }
        let shown = deliver(room, ["muc_nick": "Alice"])
        precondition(shown.title == "Team" && shown.subtitle == "Alice" && shown.interruptionLevel != .passive)
        let legacy = deliver(room + "/Alice", [:])
        precondition(legacy.title == shown.title && legacy.subtitle == shown.subtitle)
        precondition(deliver(room + "/Alice", ["muc_nick": "Bob"]).subtitle == "Bob", "muc_nick wins over the from resource")
        let own = deliver(room, ["muc_nick": "Me"], body: "> old\nMy reply")
        precondition(own.title.isEmpty && own.body.isEmpty && own.userInfo.isEmpty, "An own-room push from another client is dropped")
        for absent: [String: Any] in [[:], ["muc_nick": ""], ["muc_nick": 42]] {
            let result = deliver(room, absent)
            precondition(result.title == "Team" && result.subtitle.isEmpty, "\(absent)")
        }
        let direct = deliver("alice@example.com", ["muc_nick": "Mallory"])
        precondition(direct.title == "Alice" && direct.subtitle.isEmpty)
        let unknown = deliver("other@muc.example.com", ["muc_nick": "Mallory"])
        precondition(unknown.title == "other" && unknown.subtitle.isEmpty)
        let intent = NotificationPresentation.intent(from: NotificationPresentation.sender(of: ["from": room, "muc_nick": "Alice"], names: names)!, body: "Hello", names: names)!
        precondition(intent.sender?.displayName == "Alice" && intent.recipients?.map { $0.displayName } == ["Bob"])
        print("muc_nick passed")
    }

    /// FLM-1970 "Rooms set to Off": the push of a room set to Off is dropped, recorded as its own decision, and
    /// stays out of the shared badge and the unread widget list.
    static func quietRoom() throws {
        let json = #"{"account":"me@example.com","contacts":{"alice@example.com":"Alice"},"rooms":{"quiet@muc.example.com":"Quiet","team@muc.example.com":"Team"},"quietRooms":["quiet@muc.example.com","gone@muc.example.com"]}"#
        let names = try JSONDecoder().decode(SharedNames.self, from: Data(json.utf8))
        let badge = SharedBadge(unread: [], events: 2, notifyAllRooms: ["team@muc.example.com", "quiet@muc.example.com"], account: "me@example.com")
        let list = UnreadList(account: "me@example.com", total: badge.count, rows: [], updated: 1)
        struct Delivered { let content: UNNotificationContent; let decisions: [String]; let badge: SharedBadge?; let list: UnreadList? }
        func deliver(_ from: String, _ extra: [String: Any] = [:], names: SharedNames = names) throws -> Delivered {
            let root = FileManager.default.temporaryDirectory.appendingPathComponent("quiet-room-\(UUID().uuidString)")
            try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
            defer { try? FileManager.default.removeItem(at: root) }
            try badge.writeIfChanged(root: root)
            try list.write(root: root)
            let journal = try NotificationDiagnostic(root: root)
            try journal.activate()
            let content = UNMutableNotificationContent()
            content.title = "Quiet"
            content.body = "Hello"
            content.sound = .default
            content.userInfo = ["from": from, "to": "me@example.com"].merging(extra) { $1 }
            var output: [UNNotificationContent] = []
            let service = NotificationService()
            service.loadNames = { names }
            service.isSignedOut = { false }
            service.readSnapshot = { nil }
            service.ledgerRoot = { root }
            service.didReceive(UNNotificationRequest(identifier: "quiet-room", content: content, trigger: nil)) { output.append($0) }
            precondition(output.count == 1, "exactly one hand-off")
            let raw = try JSONSerialization.jsonObject(with: journal.export()) as! [[String: Any]]
            return Delivered(content: output[0], decisions: raw.map { $0["decision"] as! String }.filter { !$0.hasPrefix("widget") },
                             badge: SharedBadge.load(root: root), list: UnreadList.load(root: root))
        }
        func isEmpty(_ c: UNNotificationContent) -> Bool {
            c.title.isEmpty && c.subtitle.isEmpty && c.body.isEmpty && c.userInfo.isEmpty && c.sound == nil
                && c.badge == nil && c.threadIdentifier.isEmpty && c.attachments.isEmpty
        }
        for from in ["quiet@muc.example.com", "quiet@muc.example.com/Alice"] {
            let quiet = try deliver(from, from.contains("/") ? [:] : ["muc_nick": "Alice"])
            precondition(isEmpty(quiet.content), "An Off room's push is dropped: \(from)")
            precondition(quiet.decisions == ["received", "droppedQuietRoom"], "\(from): \(quiet.decisions)")
            precondition(quiet.badge == badge, "An Off room never joins the shared badge")
            precondition(quiet.list == list, "An Off room adds no unread widget row")
        }
        // The same push counts and alerts from a room at another level, so the checks above can see a write.
        let loud = try deliver("team@muc.example.com", ["muc_nick": "Alice"])
        precondition(!isEmpty(loud.content) && loud.content.interruptionLevel != .passive && loud.content.sound != nil,
                     "Another room keeps its alert and sound")
        precondition(loud.badge != badge && loud.list != list && !loud.decisions.contains { $0.hasPrefix("dropped") })
        let unknown = try deliver("gone@muc.example.com", ["muc_nick": "Alice"])
        precondition(!isEmpty(unknown.content) && unknown.content.interruptionLevel != .passive && unknown.content.sound != nil,
                     "An Off entry for a room the account does not know drops nothing")
        let direct = try deliver("alice@example.com")
        precondition(direct.content.title == "Alice" && direct.content.interruptionLevel != .passive && direct.content.sound != nil,
                     "A contact keeps its alert")
        // Without a confirmed account, or with a `to` that names no usable account, the mirror's Off list proves
        // nothing: today's neutral alert stays.
        var unconfirmed = names; unconfirmed.account = nil
        let cases: [(SharedNames, [String: Any])] = [(unconfirmed, [:])] + ([42, "", "invalid", "ME@Example.com/phone"] as [Any]).map { (names, ["to": $0]) }
        for (mirror, extra) in cases {
            let neutral = try deliver("quiet@muc.example.com", ["muc_nick": "Alice"].merging(extra) { $1 }, names: mirror)
            precondition(neutral.content.title == "Fluux" && neutral.decisions == ["received", "wrongAccount"],
                         "\(extra): \(neutral.decisions)")
        }
        print("quiet-room passed")
    }

    /// Accepted room-attribution layout: room identity first, independent of occupancy.
    static func roomFirst() {
        let room = "xsf@muc.xmpp.org"
        for participants in [[:], [room: SharedRoomParticipants(ownNick: "Me", nicks: ["Seve", "Me"])]] {
            var names = SharedNames(contacts: ["seve@example.com": "Seve"], rooms: [room: "XSF"], account: "me@example.com")
            names.roomParticipants = participants
            for nick in ["Seve", ""] {
                let original = UNMutableNotificationContent()
                original.subtitle = "Stale server subtitle"
                original.body = "> finally, XSF funding!"
                original.threadIdentifier = "server-room-thread"
                original.sound = .default
                original.userInfo = ["from": room, "muc_nick": nick, "to": "me@example.com"]
                let from = NotificationPresentation.sender(of: original.userInfo, names: names)!
                let incoming = NotificationPresentation.incomingIntent(from: from, body: original.body, names: names)!
                precondition(incoming.sender?.personHandle?.value == room && incoming.sender?.displayName == names.rooms[room],
                             "The notification origin is the room, never an occupant")
                precondition(incoming.speakableGroupName == nil, "Do not restore an occupant-first group heading")
                let result = NotificationPresentation.content(for: original, names: names)
                precondition(result.title == names.rooms[room])
                #if os(iOS)
                precondition(result.subtitle.isEmpty && result.body == incoming.content)
                #else
                precondition(result.subtitle == nick && result.body == original.body)
                #endif
                precondition(result.threadIdentifier == original.threadIdentifier)
                precondition(result.sound != nil && result.userInfo["to"] as? String == "me@example.com")
                precondition(original.subtitle == "Stale server subtitle", "Do not mutate the request")
                print("Room alert: title=\(result.title), subtitle=\(result.subtitle), body=\(result.body)")
            }
            let direct = NotificationPresentation.incomingIntent(from: "seve@example.com", body: "Hello", names: names)
            precondition(direct?.sender?.displayName == "Seve" && direct?.content == "Hello")
        }
        print("room-first passed")
    }


    /// What iOS shows nothing for: the fields this suite checks are all absent, a zero badge included.
    static func isEmpty(_ c: UNNotificationContent) -> Bool {
        c.title.isEmpty && c.subtitle.isEmpty && c.body.isEmpty && c.userInfo.isEmpty && c.sound == nil
            && c.badge == nil && c.threadIdentifier.isEmpty && c.attachments.isEmpty
    }

    /// FLM-1970: the three ticked cases hand iOS empty content; every case where the mirror cannot say who is
    /// signed in, and the deadline, keep delivering today's alert.
    static func filtering() throws {
        let account = "me@example.com", other = "tybalt@capulet.example", room = "team@muc.example.com"
        func scratch() throws -> URL {
            let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
            try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
            return root
        }
        /// Delivers one push and returns what iOS would receive plus the preview decisions recorded for it.
        func push(root: URL, userInfo: [String: Any], names: @escaping () -> SharedNames,
                  signedOut: @escaping () -> Bool = { false }) throws -> (UNNotificationContent, [String]) {
            let journal = try NotificationDiagnostic(root: root)
            try journal.activate()
            let content = UNMutableNotificationContent()
            content.title = "Private sender"
            content.body = "Private message"
            content.sound = .default
            content.userInfo = userInfo
            let service = NotificationService()
            service.loadNames = names
            service.isSignedOut = signedOut
            service.readSnapshot = { nil }
            service.ledgerRoot = { root }
            var delivered: [UNNotificationContent] = []
            service.didReceive(UNNotificationRequest(identifier: "filtering", content: content, trigger: nil)) { delivered.append($0) }
            precondition(delivered.count == 1, "exactly one hand-off")
            let raw = try JSONSerialization.jsonObject(with: journal.export()) as! [[String: Any]]
            return (delivered[0], raw.map { $0["decision"] as! String }.filter { !$0.hasPrefix("widget") })
        }
        var signedIn = SharedNames(contacts: ["alice@example.com": "Alice"], rooms: [room: "Team"], account: account)
        signedIn.roomParticipants = [room: SharedRoomParticipants(ownNick: "Me", nicks: ["Alice", "Me"])]

        // Ticked case 1: a room message the user sent from another client.
        var root = try scratch(); defer { try? FileManager.default.removeItem(at: root) }
        var (result, decisions) = try push(root: root, userInfo: ["from": room, "muc_nick": "Me", "to": account], names: { signedIn })
        precondition(isEmpty(result), "own room message must be dropped")
        precondition(decisions == ["received", "droppedOwnRoomMessage"], "\(decisions)")
        // Another occupant's message and an unknown own nick keep alerting.
        root = try scratch()
        (result, decisions) = try push(root: root, userInfo: ["from": room, "muc_nick": "Alice", "to": account], names: { signedIn })
        precondition(!isEmpty(result) && !decisions.contains { $0.hasPrefix("dropped") })
        var unknownNick = signedIn; unknownNick.roomParticipants = [:]
        root = try scratch()
        (result, decisions) = try push(root: root, userInfo: ["from": room, "muc_nick": "Me", "to": account], names: { unknownNick })
        precondition(!isEmpty(result) && !decisions.contains { $0.hasPrefix("dropped") }, "unknown own nick keeps alerting")

        // Ticked case 2: the push names another account while the mirror names a signed-in one.
        root = try scratch()
        (result, decisions) = try push(root: root, userInfo: ["from": "alice@example.com", "to": other], names: { signedIn })
        precondition(isEmpty(result), "another account's push must be dropped")
        precondition(decisions == ["received", "droppedOtherAccount"], "\(decisions)")
        // An unusable `to`, or one that differs from the account only in letter case, names no other account:
        // today's neutral alert stays.
        for to: Any in [42, "", "invalid", "ME@Example.com/phone"] {
            root = try scratch()
            (result, decisions) = try push(root: root, userInfo: ["from": "alice@example.com", "to": to], names: { signedIn })
            precondition(result.title == "Fluux" && result.body != "Private message" && !decisions.contains { $0.hasPrefix("dropped") }, "to \(to)")
        }

        // Ticked case 3: only the explicit logout marker drops; every other empty mirror stays neutral.
        let mirror = try scratch(); defer { try? FileManager.default.removeItem(at: mirror) }
        func inbound() throws -> (UNNotificationContent, [String]) {
            let journalRoot = try scratch(); defer { try? FileManager.default.removeItem(at: journalRoot) }
            return try push(root: journalRoot, userInfo: ["from": "alice@example.com", "to": account],
                            names: { SharedNames.load(root: mirror) }, signedOut: { NotificationMirror.isSignedOut(root: mirror) })
        }
        (result, decisions) = try inbound()
        precondition(result.title == "Fluux" && decisions.contains("wrongAccount"), "a missing mirror keeps the neutral alert")
        try Data("not json".utf8).write(to: mirror.appendingPathComponent("NotificationNames.json"))
        (result, decisions) = try inbound()
        precondition(result.title == "Fluux" && !decisions.contains { $0.hasPrefix("dropped") }, "an unreadable mirror keeps the neutral alert")
        try NotificationMirror.writeNames(SharedNames(contacts: ["alice@example.com": "Alice"], account: account), root: mirror)
        (result, decisions) = try inbound()
        precondition(result.body == "Private message", "a signed-in account still receives its push")
        var logout = SharedNames(); logout.signedOut = true
        try NotificationMirror.writeNames(logout, root: mirror)
        (result, decisions) = try inbound()
        precondition(isEmpty(result) && decisions == ["received", "droppedSignedOut"], "\(decisions)")
        // The connection watcher's wipe after logout carries no flag and must not withdraw the marker.
        try NotificationMirror.writeNames(SharedNames(), root: mirror)
        (result, decisions) = try inbound()
        precondition(isEmpty(result), "a later plain wipe keeps the logout marker")
        // An unreadable marker is no marker.
        try Data("garbage".utf8).write(to: mirror.appendingPathComponent("NotificationSignedOut"))
        (result, decisions) = try inbound()
        precondition(result.title == "Fluux" && !decisions.contains { $0.hasPrefix("dropped") }, "an unreadable marker keeps the neutral alert")
        try NotificationMirror.writeNames(logout, root: mirror)
        // Signing in withdraws the marker, so the account's push shows and the stale marker cannot drop it.
        try NotificationMirror.writeNames(SharedNames(contacts: ["alice@example.com": "Alice"], account: account), root: mirror)
        precondition(!NotificationMirror.isSignedOut(root: mirror))
        (result, decisions) = try inbound()
        precondition(result.body == "Private message")
        // A marker that outlives a failed removal never drops a push while an account is signed in.
        try Data("1".utf8).write(to: mirror.appendingPathComponent("NotificationSignedOut"))
        (result, _) = try inbound()
        precondition(result.body == "Private message", "the marker only counts while no account is named")

        // Expiry is not a drop: a push whose preview never finishes is handed back with its alert on the deadline.
        root = try scratch()
        let session = try PreviewLedger(root: root).capability(account: account, purge: false, now: Date().timeIntervalSince1970)!
        let snapshot = try JSONSerialization.data(withJSONObject: [
            "account": account, "opt_in": true, "peers": ["alice@example.com": [String]()],
            "ledger": try JSONSerialization.jsonObject(with: JSONEncoder().encode(session))])
        let content = UNMutableNotificationContent()
        content.body = "Meet me"
        content.userInfo = ["from": "alice@example.com", "to": account, "encrypted": true]
        let service = NotificationService()
        service.loadNames = { signedIn }
        service.readSnapshot = { snapshot }
        service.ledgerRoot = { root }
        service.previewsAllowed = { $0(true) }
        service.runPreview = { _, _, _, _, _ in { } }
        var delivered: [UNNotificationContent] = []
        service.didReceive(UNNotificationRequest(identifier: "expiry", content: content, trigger: nil)) { delivered.append($0) }
        service.serviceExtensionTimeWillExpire()
        precondition(delivered.count == 1 && !isEmpty(delivered[0]), "system expiry must deliver, never drop")
        print("filtering passed")
    }

    /// FLM-2115: the app orders its names writes on the acknowledgement, so the production writer reports the
    /// names as published once they are saved, even while a share-suggestion callback never returns. A save that
    /// fails is reported as an error and never as published. After a successful save, a failed share-suggestion
    /// deletion or a failed avatar cleanup leaves the write published, and the first still reaches the completion.
    static func namesAcknowledgement() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: root.path); try? FileManager.default.removeItem(at: root) }
        let account = "me@example.com", room = "team@muc.example.com"
        struct Result { var published = false; var completed = false; var error: Error? }
        func write(in root: URL, filtered: Bool = true, signedOut: Bool = false, stalls: Bool = false, deleteAll: @escaping (@escaping (Error?) -> Void) -> Void = { $0(nil) }) -> Result {
            var payload: [String: Any] = ["contacts": [:], "rooms": signedOut ? [:] : [room: "Team"], "avatars": [:],
                                          "account": signedOut ? NSNull() : account]
            if signedOut { payload["signedOut"] = true } else if filtered { payload["mentionsOnlyRooms"] = [room] }
            let names = try! JSONDecoder().decode(SharedNames.self, from: JSONSerialization.data(withJSONObject: payload))
            var result = Result()
            let done = DispatchSemaphore(value: 0)
            ShareSuggestions.update(names, root: root, deleteAll: deleteAll, delete: { $1(nil) }, accountChanged: {},
                                    published: { result.published = true }) { error in result.completed = true; result.error = error; done.signal() }
            // A stalled suggestion step never completes; the others finish well within the wait.
            _ = done.wait(timeout: .now() + (stalls ? 0.5 : 10))
            return result
        }
        struct Refused: Error {}
        let refused = write(in: root, deleteAll: { $0(Refused()) })
        precondition(refused.published && refused.completed && refused.error is Refused,
                     "a failed suggestion deletion is reported to the completion without undoing the published write")

        // The suggestion queue is serial: this stalls every later suggestion step, never the acknowledgement.
        let stalled = write(in: root, stalls: true, deleteAll: { _ in })
        precondition(stalled.published && !stalled.completed, "published is reported while the suggestion callback stalls")
        precondition(SharedNames.load(root: root).mentionsOnlyRooms == [room], "the names were saved by then")

        // Removing an unreferenced avatar can fail; the names are published all the same. This update changes the
        // saved filter, so a published result that kept the old names would show.
        let avatars = root.appendingPathComponent("Avatars", isDirectory: true)
        try FileManager.default.createDirectory(at: avatars, withIntermediateDirectories: true)
        try Data("x".utf8).write(to: avatars.appendingPathComponent("stale.jpg"))
        try FileManager.default.setAttributes([.posixPermissions: 0o555], ofItemAtPath: avatars.path)
        defer { try? FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: avatars.path) }
        let cleaned = write(in: root, filtered: false, stalls: true)
        precondition(cleaned.published && SharedNames.load(root: root).mentionsOnlyRooms.isEmpty,
                     "a failed avatar cleanup does not make published names look unpublished")
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: avatars.path)

        let loggedOut = write(in: root, signedOut: true, stalls: true, deleteAll: { _ in })
        precondition(loggedOut.published && NotificationMirror.isSignedOut(root: root), "a logout is acknowledged without the suggestion callback")

        // A save that fails: a folder that cannot take the names file.
        let locked = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: locked, withIntermediateDirectories: true)
        try FileManager.default.setAttributes([.posixPermissions: 0o555], ofItemAtPath: locked.path)
        defer { try? FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: locked.path); try? FileManager.default.removeItem(at: locked) }
        let failed = write(in: locked)
        precondition(!failed.published && failed.completed && failed.error != nil, "a failed save is an error, never published")
    }

    /// FLM-2115: only the page registered last may write names, so a command still in flight from a replaced page
    /// restores neither a removed filter nor the signed-in state after a logout. Registration reaches the plugin
    /// through the web view's message channel in page-lifecycle order, and a names write cannot register: a
    /// payload from a replaced page that says it claims the mirror is refused all the same. The writer is the
    /// production one and payloads are decoded from the JSON the app sends.
    static func staleDocuments() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let gate = ActiveDocument()
        let account = "me@example.com", room = "team@muc.example.com"
        struct Result { var published = false; var error: Error? }
        func write(_ document: String?, filtered: Bool = false, signedOut: Bool = false, claiming: Bool = false) -> Result {
            var payload: [String: Any] = ["contacts": [:], "rooms": signedOut ? [:] : [room: "Team"], "avatars": [:],
                                          "account": signedOut ? NSNull() : account]
            if filtered { payload["mentionsOnlyRooms"] = [room] }
            if signedOut { payload["signedOut"] = true }
            if let document { payload["document"] = document }
            if claiming { payload["claim"] = true }
            let names = try! JSONDecoder().decode(SharedNames.self, from: JSONSerialization.data(withJSONObject: payload))
            var result = Result()
            let done = DispatchSemaphore(value: 0)
            ShareSuggestions.update(names, root: root, document: gate, deleteAll: { $0(nil) }, delete: { $1(nil) },
                                    accountChanged: {}, published: { result.published = true }) { error in result.error = error; done.signal() }
            precondition(done.wait(timeout: .now() + 10) == .success, "update completes")
            return result
        }
        precondition(write("page-1", filtered: true).error is StaleDocument, "a page that never registered is refused")
        precondition(SharedNames.load(root: root).account == nil, "and changes nothing")
        gate.register("page-1")
        precondition(write("page-1", filtered: true).published && SharedNames.load(root: root).mentionsOnlyRooms == [room])
        gate.register("page-2")
        precondition(write("page-2").published && SharedNames.load(root: root).mentionsOnlyRooms.isEmpty)
        for claiming in [false, true] {
            let late = write("page-1", filtered: true, claiming: claiming)
            precondition(!late.published && late.error is StaleDocument, "the replaced page's late write is refused (claiming: \(claiming))")
            precondition(SharedNames.load(root: root).mentionsOnlyRooms.isEmpty, "it does not restore the filter")
        }
        precondition(write("page-2", signedOut: true).published && NotificationMirror.isSignedOut(root: root))
        precondition(write("page-1", filtered: true, claiming: true).error is StaleDocument)
        precondition(NotificationMirror.isSignedOut(root: root) && SharedNames.load(root: root).account == nil,
                     "a late signed-in write cannot clear the logout marker")
        precondition(write("page-2", filtered: true).published && SharedNames.load(root: root).account == account,
                     "the current page can write again")
        // A write that names no document is never admitted, before any page was reported or after.
        let unregistered = write(nil, filtered: true)
        precondition(!unregistered.published && unregistered.error is StaleDocument, "a write without a document is refused")
        precondition(write("page-2").published && SharedNames.load(root: root).mentionsOnlyRooms.isEmpty)
        precondition(write(nil, filtered: true).error is StaleDocument && SharedNames.load(root: root).mentionsOnlyRooms.isEmpty,
                     "it does not restore a filter saved off")
        precondition(write("page-2", signedOut: true).published && NotificationMirror.isSignedOut(root: root))
        precondition(write(nil, filtered: true).error is StaleDocument && NotificationMirror.isSignedOut(root: root)
                     && SharedNames.load(root: root).account == nil, "nor a logout")
        precondition(ActiveDocument().registered == nil && !ActiveDocument().admit(try! JSONDecoder().decode(
            SharedNames.self, from: JSONSerialization.data(withJSONObject: ["contacts": [:], "rooms": [:], "avatars": [:]]))),
                     "before any page, nothing is admitted")
    }

    #if os(macOS)
    /// Intent (FLM-2115): page ownership follows the real web view, for the bundled app and a live-reload server
    /// alike. The production `DocumentChannel` is installed on a real `WKWebView`; each main-frame document gets
    /// its identity from WebKit before its own code runs, a reload replaces the page, and the production writer
    /// then refuses the retired page's late write and keeps the new page's saved state. A frame inside a page
    /// and a message from another web view do not take ownership. This proves the production handler and writer
    /// on a macOS web view navigated from page to page; the iPhone's own reload is covered by the real-phone proof.
    static func reloadedPages() throws {
        _ = NSApplication.shared
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let gate = ActiveDocument()
        let account = "me@example.com", room = "team@muc.example.com"
        /// Serves the pages the way the app's schemes do: `tauri` for the bundle, `other` standing for the
        /// live-reload server's different origin.
        final class Pages: NSObject, WKURLSchemeHandler {
            var html: [String: String] = [:]
            func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
                let body = Data((html[task.request.url?.absoluteString ?? ""] ?? "").utf8)
                task.didReceive(URLResponse(url: task.request.url!, mimeType: "text/html", expectedContentLength: body.count, textEncodingName: "utf-8"))
                task.didReceive(body)
                task.didFinish()
            }
            func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}
        }
        let pages = Pages()
        func makeView() -> WKWebView {
            let configuration = WKWebViewConfiguration()
            for scheme in ["tauri", "other"] { configuration.setURLSchemeHandler(pages, forURLScheme: scheme) }
            return WKWebView(frame: .zero, configuration: configuration)
        }
        let view = makeView()
        DocumentChannel(gate, owner: view, developmentOrigin: "http://127.0.0.1:1420").install(on: view)
        func spin(_ until: () -> Bool, _ what: String) {
            let limit = Date().addingTimeInterval(20)
            while !until() && Date() < limit { RunLoop.main.run(until: Date().addingTimeInterval(0.05)) }
            precondition(until(), what)
        }
        func evaluate(_ web: WKWebView, _ script: String) -> String {
            var value = ""
            var answered = false
            web.evaluateJavaScript(script) { result, _ in value = result as? String ?? ""; answered = true }
            spin({ answered }, "the page answers")
            return value
        }
        /// Loads a new document and returns the identity its first inline script saw, which only an injection at
        /// document start can provide. `server` shows the page from an http origin, as a live-reload server does.
        func load(_ name: String, in web: WKWebView = view, scheme: String = "tauri", server: String? = nil, body: String = "") -> String {
            let html = "<html><head><title>\(name)</title><script>window.__seen = window.__fluuxDocument || ''</script></head><body>\(body)</body></html>"
            if let server {
                web.loadHTMLString(html, baseURL: URL(string: server))
            } else {
                let url = "\(scheme)://localhost/\(name)"
                pages.html[url] = html
                web.load(URLRequest(url: URL(string: url)!))
            }
            spin({ evaluate(web, "document.title") == name }, "page \(name) loads")
            let seen = evaluate(web, "window.__seen")
            precondition(seen == evaluate(web, "window.__fluuxDocument || ''"), "the identity existed before the page's own code ran")
            return seen
        }
        /// Lets a page's message reach the plugin, for the cases where it must not register.
        func idle() { RunLoop.main.run(until: Date().addingTimeInterval(0.5)) }
        func write(_ document: String, filtered: Bool, signedOut: Bool = false, into target: ActiveDocument? = nil, at base: URL? = nil) -> Bool {
            var payload: [String: Any] = ["contacts": [:], "rooms": signedOut ? [:] : [room: "Team"], "avatars": [:],
                                          "account": signedOut ? NSNull() : account, "document": document]
            if filtered { payload["mentionsOnlyRooms"] = [room] }
            if signedOut { payload["signedOut"] = true }
            let names = try! JSONDecoder().decode(SharedNames.self, from: JSONSerialization.data(withJSONObject: payload))
            var published = false
            let finished = DispatchSemaphore(value: 0)
            ShareSuggestions.update(names, root: base ?? root, document: target ?? gate, deleteAll: { $0(nil) }, delete: { $1(nil) },
                                    accountChanged: {}, published: { published = true }) { _ in finished.signal() }
            precondition(finished.wait(timeout: .now() + 10) == .success, "the write completes")
            return published
        }
        func registered(_ id: String) { spin({ gate.registered == id }, "the plugin records \(id)") }
        let pageA = load("page-A")
        precondition(!pageA.isEmpty, "a document is given an identity before its own code runs")
        registered(pageA)
        precondition(write(pageA, filtered: true) && SharedNames.load(root: root).mentionsOnlyRooms == [room])
        // The reload lands on a live-reload server's http origin.
        let pageB = load("page-B", server: "http://127.0.0.1:1420")
        precondition(!pageB.isEmpty && pageB != pageA)
        registered(pageB)
        precondition(write(pageB, filtered: false) && SharedNames.load(root: root).mentionsOnlyRooms.isEmpty)
        precondition(!write(pageA, filtered: true) && SharedNames.load(root: root).mentionsOnlyRooms.isEmpty,
                     "the retired page's late write does not bring the filter back")
        precondition(write(pageB, filtered: false, signedOut: true) && NotificationMirror.isSignedOut(root: root))
        precondition(!write(pageA, filtered: true) && NotificationMirror.isSignedOut(root: root), "nor undo the logout")
        // A document outside the app's own origins cannot take the mirror, even when it is the web view's main frame.
        for (name, server) in [("page-other-site", "http://example.com"), ("page-other-port", "http://127.0.0.1:9999")] {
            let stranger = load(name, server: server)
            precondition(!stranger.isEmpty)
            idle()
            precondition(gate.registered == pageB, "\(name) does not take ownership")
        }
        precondition(!write(load("page-private", scheme: "other"), filtered: true) && gate.registered == pageB, "another scheme does not either")
        let pageC = load("page-C", server: "http://127.0.0.1:1420", body: "<iframe srcdoc=\"<p>inner</p>\"></iframe>")
        registered(pageC)
        precondition(evaluate(view, "String(frames[0].__fluuxDocument)") == "undefined", "a frame inside the page gets no identity")
        let outsider = makeView()
        DocumentChannel(gate, owner: view, developmentOrigin: "http://127.0.0.1:1420").install(on: outsider)
        let foreign = load("page-D", in: outsider)
        idle()
        precondition(!foreign.isEmpty && gate.registered == pageC, "a message from another web view does not take ownership")
        // A stranger shown first cannot claim the configured server, which still registers and saves afterwards.
        let firstGate = ActiveDocument()
        let firstView = makeView()
        DocumentChannel(firstGate, owner: firstView, developmentOrigin: "http://127.0.0.1:1420").install(on: firstView)
        let first = load("page-stranger-first", in: firstView, server: "http://example.com")
        precondition(!first.isEmpty)
        idle()
        precondition(firstGate.registered == nil, "a stranger seen first does not take ownership")
        let real = load("page-real", in: firstView, server: "http://127.0.0.1:1420")
        spin({ firstGate.registered == real }, "the configured server's page registers after a stranger")
        let freshRoot = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: freshRoot, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: freshRoot) }
        precondition(write(real, filtered: true, into: firstGate, at: freshRoot)
                     && SharedNames.load(root: freshRoot).mentionsOnlyRooms == [room], "and its save reaches the mirror")
        let release = AppOrigin(developmentOrigin: nil)
        precondition(release.trusts(scheme: "tauri", host: "localhost", port: 0) && !release.trusts(scheme: "http", host: "127.0.0.1", port: 1420),
                     "a release build trusts only the bundled app")
    }
    #endif

    /// Intent (FLM-2115): in a Mentions-only room the extension drops a readable push that neither names the own
    /// room nick by the app's rule nor contains @all, and keeps every push it cannot judge. The mention examples
    /// are `tests/fixtures/mention-detection.json`, which the SDK's tests read too.
    static func mentionsOnly(fixture: String) throws {
        struct Case: Decodable { let id: String; let nick: String; let body: String; let mention: Bool; let all: Bool }
        struct Fixture: Decodable { let cases: [Case] }
        let cases = try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: URL(fileURLWithPath: fixture))).cases
        precondition(cases.count > 10)
        for c in cases {
            precondition(RoomMention.mentionsNick(c.body, nick: c.nick) == c.mention, "\(c.id): mention")
            precondition(RoomMention.mentionsAll(c.body) == c.all, "\(c.id): all")
        }

        let account = "me@example.com", room = "team@muc.example.com"
        var names = SharedNames(contacts: ["alice@example.com": "Alice"], rooms: [room: "Team", "quiet@muc.example.com": "Quiet", "loud@muc.example.com": "Loud"], account: account)
        names.roomParticipants = [room: SharedRoomParticipants(ownNick: "Me", nicks: ["Alice", "Me"]),
                                  "quiet@muc.example.com": SharedRoomParticipants(ownNick: "Me", nicks: ["Me"]),
                                  "loud@muc.example.com": SharedRoomParticipants(ownNick: "Me", nicks: ["Me"])]
        names.mentionsOnlyRooms = [room]
        names.quietRooms = ["quiet@muc.example.com"]
        let french = try JSONSerialization.data(withJSONObject: ["account": account, "words": [
            "activity": "Nouvelle activité", "reaction": "r", "edit": "e", "retraction": "d", "messages": "m"]])
        let seeded = SharedBadge(unread: [room], events: 2, notifyAllRooms: [], account: account)
        var badgeBefore: SharedBadge?
        var badgeAfter: SharedBadge?
        /// Every decision recorded for the push, widget entries included.
        var allDecisions: [String] = []
        func push(_ body: String, from: String = room, encrypted: Bool? = nil, names: SharedNames = names, snapshot: Data? = nil) throws -> (UNNotificationContent, [String]) {
            let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
            try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
            defer { try? FileManager.default.removeItem(at: root) }
            let journal = try NotificationDiagnostic(root: root)
            try journal.activate()
            try seeded.writeIfChanged(root: root)
            badgeBefore = SharedBadge.load(root: root)
            let content = UNMutableNotificationContent()
            content.body = body
            content.sound = .default
            content.userInfo = ["from": from, "muc_nick": "Alice", "to": account]
            if let encrypted { content.userInfo["encrypted"] = encrypted }
            let service = NotificationService()
            service.loadNames = { names }
            service.readSnapshot = { snapshot }
            service.ledgerRoot = { root }
            var delivered: [UNNotificationContent] = []
            service.didReceive(UNNotificationRequest(identifier: "mentions-only", content: content, trigger: nil)) { delivered.append($0) }
            precondition(delivered.count == 1, "exactly one hand-off")
            let raw = try JSONSerialization.jsonObject(with: journal.export()) as! [[String: Any]]
            allDecisions = raw.map { $0["decision"] as! String }
            badgeAfter = SharedBadge.load(root: root)
            return (delivered[0], allDecisions.filter { !$0.hasPrefix("widget") })
        }
        func dropped(_ body: String, _ why: String, encrypted: Bool? = nil) throws {
            let (result, decisions) = try push(body, encrypted: encrypted)
            precondition(isEmpty(result), "\(why): a drop is fully empty content")
            precondition(decisions == ["received", "droppedNotMentioned"] && allDecisions == decisions, "\(why): \(allDecisions)")
            precondition(badgeBefore != nil && badgeAfter == badgeBefore, "\(why): a drop leaves the badge and widget list alone")
        }
        func kept(_ body: String, _ why: String, from: String = room, encrypted: Bool? = nil, names: SharedNames = names,
                  snapshot: Data? = nil, neutral: Bool = false) throws {
            let (result, decisions) = try push(body, from: from, encrypted: encrypted, names: names, snapshot: snapshot)
            precondition(!isEmpty(result) && !decisions.contains { $0.hasPrefix("dropped") }, "\(why): \(decisions)")
            if !neutral {
                precondition(result.title == (names.rooms[from] ?? names.contacts[from]) && result.interruptionLevel != .passive && result.sound != nil,
                             "\(why): a kept push shows the room's active alert, not a neutral or passive one")
            }
        }

        let zeroBadge = UNMutableNotificationContent()
        zeroBadge.badge = 0
        precondition(!isEmpty(zeroBadge), "a drop that returns a badge of zero is not empty")
        try staleDocuments()
        #if os(macOS)
        try reloadedPages()
        #endif
        // The suggestion queue is shared and this one stalls it on purpose, so it runs after the others.
        try namesAcknowledgement()

        // The five pushes of the real-iPhone proof.
        try kept("@Me lunch?", "@nick")
        try kept("me: lunch?", "nick at the start")
        try kept("@all standup moved", "@all")
        try dropped("Anyone up for lunch?", "a plain message")
        try kept("[OpenPGP-encrypted message]", "an encrypted placeholder")
        // The account's own generic wording, in another language than the device's, is a placeholder too.
        try kept("Nouvelle activité", "the account's localized placeholder", snapshot: french)
        // The whole text counts, quoted lines included.
        try kept("> @Me said hi\nsure", "a mention in a quoted line")
        try dropped("> hello\nsure", "a quote without a mention")
        // Text it cannot judge keeps alerting.
        try kept("Anyone up for lunch?", "encrypted flag", encrypted: true)
        try kept("  \n ", "blank text")
        try kept("New message", "generic text")
        try kept("This message is encrypted", "legacy placeholder")
        var unknownNick = names; unknownNick.roomParticipants = [:]
        try kept("Anyone up for lunch?", "unknown own nick", names: unknownNick)
        var unlisted = names; unlisted.mentionsOnlyRooms = []
        try kept("Anyone up for lunch?", "room not listed at Mentions only", names: unlisted)
        try kept("Anyone up for lunch?", "room at All messages", from: "loud@muc.example.com")
        try kept("Anyone up for lunch?", "a contact", from: "alice@example.com")
        // An Off room is dropped by its own rule and never judged by its mentions.
        let (off, offDecisions) = try push("Anyone up for lunch?", from: "quiet@muc.example.com")
        precondition(isEmpty(off) && offDecisions == ["received", "droppedQuietRoom"], "\(offDecisions)")
        var offAlsoListed = names; offAlsoListed.mentionsOnlyRooms = [room, "quiet@muc.example.com"]
        let (offListed, listedDecisions) = try push("Anyone up for lunch?", from: "quiet@muc.example.com", names: offAlsoListed)
        precondition(isEmpty(offListed) && listedDecisions == ["received", "droppedQuietRoom"], "Off wins over a stale Mentions-only entry")
        // Publishing the mirror keeps only listed rooms, and never a room that is Off.
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        var input = names; input.mentionsOnlyRooms = [room, "gone@muc.example.com", "quiet@muc.example.com"]
        try NotificationMirror.writeNames(input, root: root)
        precondition(SharedNames.load(root: root).mentionsOnlyRooms == [room])
        print("mentions-only passed")
    }

    static func main() {
        switch CommandLine.arguments[1] {
        case "room-first":
            roomFirst()
        case "quiet-room":
            try! quietRoom()
        case "muc-nick":
            mucNick()
        case "room-participants":
            try! roomParticipants()
        case "filtering":
            try! filtering()
        case "mentions-only":
            try! mentionsOnly(fixture: CommandLine.arguments[2])
        case "account-guard":
            accountGuard()
        case "widget-reload":
            try! widgetReloadOnAccountChange()
        case "stalled-mirror-cleanup":
            try! stalledMirrorCleanup()
        case "signed-out":
            let content = UNMutableNotificationContent()
            content.title = "Private sender"
            content.subtitle = "Private room"
            content.body = "Private message"
            content.sound = .default
            content.badge = 9
            content.threadIdentifier = "private-thread"
            content.userInfo = ["from": "alice@example.com", "to": "signedout@example.com"]
            var delivered = false
            NotificationService().didReceive(UNNotificationRequest(identifier: "signed-out", content: content, trigger: nil)) { result in
                precondition(result.body != "Private message", "Signed-out push must not expose its body")
                precondition(result.title == "Fluux" && result.subtitle.isEmpty)
                precondition(result.sound == nil && result.badge == nil && result.threadIdentifier.isEmpty)
                precondition(result.userInfo.isEmpty && result.attachments.isEmpty)
                delivered = true
            }
            precondition(delivered)
        case "server-plaintext":
            try! serverPlaintext()
        case "uncovered-body":
            try! uncoveredBody()
        case "skip-journal":
            try! skipJournal()
        case "transport-export":
            try! transportExport()
        case "account-switch":
            try! accountSwitchJournal()
        case "mirror":
            try! mirror()
        case "intents":
            intents()
        case "suggestion-launch":
            try! suggestionLaunch()
        case "conversations":
            conversations()
        case "direct":
            check(from: "alice@example.com/phone", expected: "alice@example.com")
            check(from: "alice@example.com", expected: "alice@example.com")
        case "room":
            check(from: "team@conference.example.com/alice", expected: "team@conference.example.com")
            check(from: "team@conference.example.com/bob", expected: "team@conference.example.com")
            check(from: "team@conference.example.com", expected: "team@conference.example.com")
        case "existing":
            check(from: "alice@example.com/phone", existing: "server-thread", expected: "server-thread")
            check(from: "team@conference.example.com/alice", existing: "room-thread", expected: "room-thread")
            check(existing: "server-thread", expected: "server-thread")
        case "missing":
            check(expected: "")
            for invalid: Any in [42, "", "example.com", "/alice@example.com", "@example.com", "alice@", " "] {
                check(from: invalid, expected: "")
            }
        default:
            preconditionFailure("Unknown fixture")
        }
        print("Notification grouping passed")
    }
}
